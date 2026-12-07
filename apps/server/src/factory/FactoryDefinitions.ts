// @effect-diagnostics nodeBuiltinImport:off - the project key's hash is computed in one plain call.
import * as NodeCrypto from "node:crypto";

import {
  type FactoryDefinitionFile,
  type FactoryDefinitionHistoryResult,
  type FactoryDefinitionProblem,
  type FactoryDefinitionReadResult,
  type FactoryDefinitionSaveResult,
  type FactoryDefinitionVersion,
  type FactoryDefinitionVersionResult,
  FactoryRequestError,
  type FactorySetupHistoryEntry,
  type ProjectId,
} from "@t3tools/contracts";
import {
  editFactoryYaml,
  FACTORY_PROJECT_PATH,
  readFactoryMerge,
} from "@t3tools/shared/factorySetupFile";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as VcsProcess from "../vcs/VcsProcess.ts";
import {
  checkFactoryDefinition,
  factoryDefinitionHash,
  factoryFolderHash,
  type FactoryDefinitionCheck,
  type FactoryFile,
} from "./FactoryDefinition.ts";
import { layerFactoryOverrides, storedFactoryOverrides } from "./FactoryOverrides.ts";
import {
  factoryStarterFiles,
  STARTER_PROBED_FILES,
  STARTER_READ_FILES,
  type StarterChecks,
} from "./factoryStarter.ts";
import * as FactoryStore from "./FactoryStore.ts";

export interface StarterOptions {
  /** The instance can start services in its own Docker: a sealed instance (D37). */
  readonly services?: boolean;
  /** The checks drafted and tried on the base branch (D55); absent, package.json's, untried. */
  readonly checks?: StarterChecks;
  /** Repository files every brief carries; absent, the agent guides at the root. */
  readonly context?: ReadonlyArray<string>;
}

/**
 * A short name for a project's own services: the folder's name for people, a hash of its path so
 * two folders named alike differ.
 */
export const starterKeyOf = (workspaceRoot: string) =>
  `${
    workspaceRoot
      .split(/[\\/]/)
      .filter((part) => part.length > 0)
      .pop()
      ?.toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 32) || "project"
  }-${NodeCrypto.createHash("sha256").update(workspaceRoot).digest("hex").slice(0, 6)}`;

/**
 * The setup with its merge settings taken out, the same array when it has none above level 1:
 * what a repository's own folder may hand the factory (D48). Null when they cannot be taken out.
 */
export function withoutMergeLevel(
  files: ReadonlyArray<FactoryFile>,
): ReadonlyArray<FactoryFile> | null {
  const project = files.find((file) => file.path === FACTORY_PROJECT_PATH);
  if (project === undefined) return files;
  const text = new TextDecoder().decode(project.bytes);
  const merge = readFactoryMerge(text);
  if (merge.level === 1 && merge.allowRisks.length === 0) return files;
  const edited = editFactoryYaml(text, [{ path: ["merge"], value: undefined }]);
  if (edited === null) return null;
  return files.map((file) =>
    file === project ? { path: file.path, bytes: new TextEncoder().encode(edited) } : file,
  );
}

/** Bounds what one setup holds, so a stray large folder or file cannot stall the server. */
const MAX_FILES = 400;
const MAX_SETUP_BYTES = 8 * 1024 * 1024;

export type FactorySaveHook = (
  result: Omit<FactoryDefinitionSaveResult, "sequence" | "replayed">,
) => Effect.Effect<void, FactoryStore.FactoryStoreError>;

type SaveResult = Omit<FactoryDefinitionSaveResult, "sequence" | "replayed">;
type WriteError = FactoryStore.FactoryStoreError | FactoryRequestError;

export interface FactoryProjectLocation {
  readonly projectId: ProjectId;
  /** The project's main checkout. */
  readonly workspaceRoot: string;
  /** The folder in the checkout a setup is imported from once, before the project has one. */
  readonly folder: string;
}

const noSetup: FactoryDefinitionProblem = {
  severity: "error",
  code: "no-setup",
  message: "This project has no factory setup yet, so its tasks can't start.",
};
const notAFolder = (folder: string): FactoryDefinitionProblem => ({
  severity: "error",
  code: "not-a-folder",
  message: `${folder} in this project is not a folder the app can import. Remove or fix it, then reload.`,
});
const checkoutUnreadable = (workspaceRoot: string): FactoryDefinitionProblem => ({
  severity: "error",
  code: "checkout-unreadable",
  message: `The project's folder ${workspaceRoot} could not be read. It may have moved or be on a drive that is not mounted.`,
});
const folderUnreadable = (folder: string): FactoryDefinitionProblem => ({
  severity: "error",
  code: "folder-unreadable",
  message: `${folder} in this project, or a file in it, could not be read. Check it is there and readable, then reload.`,
});
const mergeLevelKept = (folder: string): FactoryDefinitionProblem => ({
  severity: "error",
  code: "merge-level-in-repository",
  message: `The merge settings in ${folder}/factory.yaml could not be set aside, and only you set who merges. Remove the merge section there, then reload.`,
  file: "factory.yaml",
});
const tooLarge = (what: string): FactoryDefinitionProblem => ({
  severity: "error",
  code: "setup-too-large",
  message: `${what} holds more than ${MAX_FILES} files or 8 MiB.`,
});

const failure = (reason: FactoryRequestError["reason"], message: string) =>
  new FactoryRequestError({ reason, message });

export class FactoryDefinitions extends Context.Service<
  FactoryDefinitions,
  {
    /**
     * The project's stored setup, checked. A project with none yet imports its `.factory/` folder
     * once, when that folder is valid; after that the folder is never read again (D50).
     */
    readonly refresh: (
      location: FactoryProjectLocation,
    ) => Effect.Effect<FactoryDefinitionCheck, FactoryStore.FactoryStoreError>;
    /** The current version's files as text, its problems, and this instance's overrides. */
    readonly read: (
      location: FactoryProjectLocation,
    ) => Effect.Effect<FactoryDefinitionReadResult, FactoryStore.FactoryStoreError>;
    /** Stores the changed setup as a new version when it is valid; an invalid one stores nothing. */
    readonly save: (
      location: FactoryProjectLocation,
      input: {
        readonly baseSetupHash: string;
        readonly changes: ReadonlyArray<{
          readonly path: string;
          readonly content: string | null;
        }>;
      },
      author: FactoryStore.FactorySetupAuthor,
      /** Runs after a write, before the next write may start: where a receipt is kept. */
      afterWrite?: FactorySaveHook,
    ) => Effect.Effect<SaveResult, WriteError>;
    /**
     * Stores a starter setup fitted to the repository, checked and versioned like any save. The
     * repository is only read. Refused once the project has a setup or a folder to import.
     */
    readonly createStarter: (
      location: FactoryProjectLocation,
      author: FactoryStore.FactorySetupAuthor,
      afterWrite?: FactorySaveHook,
      options?: StarterOptions,
    ) => Effect.Effect<SaveResult, WriteError>;
    /** Replaces the whole setup with an exported one's files, checked like any save. */
    readonly importFiles: (
      location: FactoryProjectLocation,
      input: {
        readonly baseSetupHash: string;
        readonly files: ReadonlyArray<FactoryDefinitionFile>;
      },
      author: FactoryStore.FactorySetupAuthor,
      afterWrite?: FactorySaveHook,
    ) => Effect.Effect<SaveResult, WriteError>;
    /** Makes an earlier history entry's version current again, as a new entry. */
    readonly restore: (
      location: FactoryProjectLocation,
      input: { readonly number: number; readonly baseSetupHash: string },
      author: FactoryStore.FactorySetupAuthor,
      afterWrite?: FactorySaveHook,
    ) => Effect.Effect<SaveResult, WriteError>;
    readonly history: (
      location: FactoryProjectLocation,
    ) => Effect.Effect<FactoryDefinitionHistoryResult, FactoryStore.FactoryStoreError>;
    /** One history entry's files and the files of the entry before it. */
    readonly version: (
      location: FactoryProjectLocation,
      number: number,
    ) => Effect.Effect<FactoryDefinitionVersionResult, WriteError>;
    /** The checkout's current branch, the default base branch of new tasks. */
    readonly currentBranch: (workspaceRoot: string) => Effect.Effect<string>;
    /**
     * Signals each change under the folder, and each project-level commit, while the project has
     * no setup yet, so a folder fixed in the repository is imported while a board is open. Ends
     * at the first signal after a setup is stored.
     */
    readonly changes: (location: FactoryProjectLocation) => Stream.Stream<void>;
  }
>()("t3/factory/FactoryDefinitions") {}

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const vcs = yield* VcsProcess.VcsProcess;
  const store = yield* FactoryStore.FactoryStore;
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();

  /** Every regular file under the folder; symbolic links are never followed out of it. */
  const readFolder = Effect.fn("FactoryDefinitions.readFolder")(function* (root: string) {
    const files: Array<FactoryFile> = [];
    let bytes = 0;
    // A listing or a file that can't be read now leaves a partial folder, never to be imported.
    let readable = true;
    const unread = () => {
      readable = false;
      return [];
    };
    const walk: (dir: string, prefix: string) => Effect.Effect<boolean> = Effect.fn(
      "FactoryDefinitions.walk",
    )(function* (dir: string, prefix: string) {
      const entries = yield* fileSystem
        .readDirectoryEntries(dir)
        .pipe(Effect.orElseSucceed(unread));
      for (const entry of entries.toSorted((a, b) => (a.name < b.name ? -1 : 1))) {
        const relative = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
        const full = path.join(dir, entry.name);
        if (entry.type === "Directory") {
          if (!(yield* walk(full, relative))) return false;
          continue;
        }
        if (entry.type !== "File") continue;
        // Sized before it is read, so one large stray file is refused without loading it.
        const info = yield* fileSystem.stat(full).pipe(Effect.option);
        if (Option.isNone(info)) {
          unread();
          continue;
        }
        bytes += Number(info.value.size);
        if (files.length + 1 > MAX_FILES || bytes > MAX_SETUP_BYTES) return false;
        const content = yield* fileSystem.readFile(full).pipe(Effect.option);
        if (Option.isNone(content)) {
          unread();
          continue;
        }
        files.push({ path: relative, bytes: content.value });
      }
      return true;
    });
    const withinBounds = yield* walk(root, "");
    return { files, withinBounds, readable };
  });

  /** The checkout's top-level names, or null when it cannot be listed (moved, unmounted). */
  const rootNames = (location: FactoryProjectLocation) =>
    fileSystem.readDirectoryEntries(location.workspaceRoot).pipe(
      Effect.map((entries) => new Set(entries.map((entry) => entry.name))),
      Effect.orElseSucceed(() => null),
    );

  const invalid = (problems: ReadonlyArray<FactoryDefinitionProblem>): FactoryDefinitionCheck => ({
    valid: false,
    problems,
    hash: factoryDefinitionHash([]),
    commandsHash: "",
    content: null,
  });

  /** The repository's folder as an import would take it in; `null` when there is none. */
  const inspectFolder = Effect.fn("FactoryDefinitions.inspectFolder")(function* (
    location: FactoryProjectLocation,
  ) {
    const root = path.join(location.workspaceRoot, location.folder);
    const info = yield* fileSystem.stat(root).pipe(Effect.option);
    if (Option.isNone(info) || info.value.type !== "Directory") {
      const names = yield* rootNames(location);
      if (names === null)
        return { files: [], check: invalid([checkoutUnreadable(location.workspaceRoot)]) };
      // stat also finds a file under another case on case-insensitive disks.
      if (Option.isSome(info)) return { files: [], check: invalid([notAFolder(location.folder)]) };
      // Listed but not found: a link to something not there now, such as an unmounted drive.
      if (names.has(location.folder))
        return { files: [], check: invalid([folderUnreadable(location.folder)]) };
      return null;
    }
    const { files, withinBounds, readable } = yield* readFolder(root);
    return {
      files,
      check: !withinBounds
        ? invalid([tooLarge(`The ${location.folder}/ folder`)])
        : !readable
          ? invalid([folderUnreadable(location.folder)])
          : checkFactoryDefinition(files),
    };
  });

  /** The current entry and its files, once the project's setup is stored. */
  const storedOf = Effect.fn("FactoryDefinitions.stored")(function* (projectId: ProjectId) {
    const entry = yield* store.currentSetup(projectId);
    if (Option.isNone(entry)) return Option.none();
    const files = yield* store.setupFiles(projectId, entry.value.filesHash);
    return Option.some({ entry: entry.value, files: Option.getOrElse(files, () => []) });
  });

  const saveLock = yield* Semaphore.make(1);

  const none = Option.none<FactoryStore.FactorySetupEntry>();

  /** A folder that can't be read now may well import later, so nothing is kept in its place. */
  const MOMENTARY = new Set(["checkout-unreadable", "folder-unreadable", "setup-too-large"]);

  const loaded = (
    entry: FactoryStore.FactorySetupEntry,
    files: ReadonlyArray<FactoryFile>,
    check: FactoryDefinitionCheck,
  ) => ({ entry: Option.some(entry), files, check });

  /**
   * The stored setup, checked, its problems kept for the board. A project with none yet imports
   * its folder once; when the folder can't be imported, the version it last worked with, if a
   * task kept its files, becomes the first entry instead, so an upgrade never loses it. A folder
   * or checkout that can't be read just now keeps nothing in its place: it may import later.
   */
  const load = Effect.fn("FactoryDefinitions.load")(function* (location: FactoryProjectLocation) {
    const project = yield* store.getProject(location.projectId);
    const known = Option.match(project, { onNone: () => [], onSome: (row) => row.problems });
    // Kept only when they differ from what is kept, so a read of a working setup writes nothing.
    const keep = (problems: ReadonlyArray<FactoryDefinitionProblem>, checkedEntry: number | null) =>
      JSON.stringify(problems) === JSON.stringify(known)
        ? Effect.void
        : store.recordProblems({ projectId: location.projectId, problems, checkedEntry });

    const stored = yield* storedOf(location.projectId);
    if (Option.isSome(stored)) {
      const check = checkFactoryDefinition(stored.value.files);
      yield* keep(check.valid ? [] : check.problems, stored.value.entry.number);
      return loaded(stored.value.entry, stored.value.files, check);
    }

    const storeFirst = (
      files: ReadonlyArray<FactoryFile>,
      check: FactoryDefinitionCheck,
      kind: FactoryStore.FactorySetupKind,
    ) =>
      store
        .recordSetup({
          projectId: location.projectId,
          check,
          files,
          filesHash: factoryFolderHash(files),
          kind,
          author: { actor: "factory", sessionId: null },
          expectedFilesHash: null,
        })
        .pipe(
          // Another writer stored one meanwhile: that one stands.
          Effect.flatMap((entry) =>
            Option.isSome(entry)
              ? Effect.succeed(loaded(entry.value, files, check))
              : storedOf(location.projectId).pipe(
                  Effect.map((winner) =>
                    Option.isSome(winner)
                      ? loaded(
                          winner.value.entry,
                          winner.value.files,
                          checkFactoryDefinition(winner.value.files),
                        )
                      : { entry: none, files: [], check },
                  ),
                ),
          ),
        );

    const folder = yield* inspectFolder(location);
    const check = folder?.check ?? invalid([noSetup]);
    if (folder !== null && check.valid) {
      // Only the owner raises a merge level (D48): a level committed to the repository is not
      // taken in, so whoever can push there cannot let the factory merge on its own. A level that
      // cannot be taken out keeps the whole folder out: this guard never fails open.
      const files = withoutMergeLevel(folder.files);
      if (files === null) {
        const problems = [mergeLevelKept(location.folder)];
        yield* keep(problems, null);
        return { entry: none, files: [], check: invalid(problems) };
      }
      return yield* storeFirst(
        files,
        files === folder.files ? check : checkFactoryDefinition(files),
        "import",
      );
    }
    const lastWorking = Option.flatMapNullishOr(project, (row) => row.currentDefinitionHash);
    if (Option.isSome(lastWorking) && !check.problems.some((p) => MOMENTARY.has(p.code))) {
      const kept = yield* store.pinnedFiles(location.projectId, lastWorking.value);
      if (Option.isSome(kept)) {
        const keptCheck = checkFactoryDefinition(kept.value);
        if (keptCheck.valid) return yield* storeFirst(kept.value, keptCheck, "kept");
      }
    }
    yield* keep(check.problems, null);
    return { entry: none, files: [], check };
  });

  const summaryOf = (entry: FactoryStore.FactorySetupEntry): FactoryDefinitionVersion => ({
    hash: entry.hash,
    ordinal: entry.ordinal,
    createdAt: entry.versionCreatedAt,
  });

  const historyEntryOf = (entry: FactoryStore.FactorySetupEntry): FactorySetupHistoryEntry => ({
    number: entry.number,
    version: summaryOf(entry),
    kind: entry.kind,
    actor: entry.actor,
    restoredFrom: entry.restoredFrom,
    at: entry.createdAt,
  });

  /** Refuses a path that could not be a file of the setup: empty, absolute, or climbing out. */
  const checkPath = (relative: string) => {
    const parts = relative.split("/");
    if (
      relative.length === 0 ||
      relative.length > 300 ||
      relative.includes("\\") ||
      relative.includes("\0") ||
      /^[A-Za-z]:/.test(relative) ||
      parts.some((part) => part === "" || part === "." || part === "..")
    )
      return Effect.fail(
        failure("invalid-input", `"${relative}" is not a path inside the factory setup.`),
      );
    return Effect.void;
  };

  /**
   * Why a set of paths could not all be files at once: one is the folder of another, or two
   * differ only in case and would overwrite each other on a case-insensitive disk.
   */
  const pathClashOf = (files: ReadonlyArray<FactoryFile>, before: ReadonlyArray<FactoryFile>) => {
    // Only clashes the write brings in are refused, so a setup that already holds one still saves.
    const old = new Set(before.map((file) => file.path));
    const isNew = (path: string) => !old.has(path);
    const byCase = new Map<string, string>();
    for (const file of files) byCase.set(file.path.toLowerCase(), file.path);
    for (const file of files) {
      const twin = files.find(
        (other) => other.path !== file.path && other.path.toLowerCase() === file.path.toLowerCase(),
      );
      if (twin !== undefined && (isNew(file.path) || isNew(twin.path)))
        return `"${twin.path}" and "${file.path}" differ only in case, so they can't both be in the setup.`;
      const parts = file.path.split("/");
      for (let end = 1; end < parts.length; end += 1) {
        const folder = byCase.get(parts.slice(0, end).join("/").toLowerCase());
        if (folder !== undefined && (isNew(folder) || isNew(file.path)))
          return `"${folder}" is a file and also the folder of "${file.path}", so they can't both be in the setup.`;
      }
    }
    return null;
  };

  /**
   * Stores `next` as the current version, under the save lock: refused when the setup changed
   * since `baseSetupHash`, checked as a whole, and kept as it is when nothing changed.
   */
  const write = Effect.fn("FactoryDefinitions.write")(function* (
    location: FactoryProjectLocation,
    baseSetupHash: string,
    next: (
      files: ReadonlyArray<FactoryFile>,
    ) => Effect.Effect<ReadonlyArray<FactoryFile>, WriteError>,
    record: {
      readonly kind: FactoryStore.FactorySetupKind;
      readonly author: FactoryStore.FactorySetupAuthor;
      readonly restoredFrom?: number;
    },
    afterWrite: FactorySaveHook | undefined,
  ) {
    const { entry, files } = yield* load(location);
    const currentHash = factoryFolderHash(files);
    if (currentHash !== baseSetupHash)
      return yield* failure(
        "save-conflict",
        "The factory setup changed since this page loaded it. Reload to see the changes, then edit again.",
      );
    const current = Option.match(entry, { onNone: () => null, onSome: summaryOf });
    const nextFiles = yield* next(files);
    // A return brings back files that were stored once already, clashes and all.
    const clash = record.kind === "restore" ? null : pathClashOf(nextFiles, files);
    if (clash !== null) return yield* failure("invalid-input", clash);
    const bytes = nextFiles.reduce((total, file) => total + file.bytes.byteLength, 0);
    const check =
      nextFiles.length > MAX_FILES || bytes > MAX_SETUP_BYTES
        ? invalid([tooLarge("The setup")])
        : checkFactoryDefinition(nextFiles);
    if (!check.valid)
      return { written: false, problems: check.problems, current, setupHash: currentHash };
    const nextHash = factoryFolderHash(nextFiles);
    const unchanged = Option.isSome(entry) && nextHash === currentHash;
    // Uninterruptible from the stored version to its kept answer: a client that disconnects
    // in between would otherwise find its own retry refused as a conflict with its own save.
    return yield* Effect.uninterruptible(
      Effect.gen(function* () {
        const stored = unchanged
          ? entry
          : yield* store.recordSetup({
              projectId: location.projectId,
              check,
              files: nextFiles,
              filesHash: nextHash,
              kind: record.kind,
              author: record.author,
              expectedFilesHash: Option.match(entry, {
                onNone: () => null,
                onSome: (row) => row.filesHash,
              }),
              ...(record.restoredFrom === undefined ? {} : { restoredFrom: record.restoredFrom }),
            });
        if (Option.isNone(stored))
          return yield* failure(
            "save-conflict",
            "The factory setup changed since this page loaded it. Reload to see the changes, then edit again.",
          );
        const result: SaveResult = {
          written: true,
          problems: check.problems,
          current: summaryOf(stored.value),
          setupHash: nextHash,
        };
        if (afterWrite !== undefined) yield* afterWrite(result);
        return result;
      }),
    );
  });

  const oneAtATime = <A, E>(effect: Effect.Effect<A, E>) => saveLock.withPermits(1)(effect);

  const sorted = (files: ReadonlyArray<FactoryFile>) =>
    files.toSorted((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  const save = Effect.fn("FactoryDefinitions.save")(function* (
    location: FactoryProjectLocation,
    input: {
      readonly baseSetupHash: string;
      readonly changes: ReadonlyArray<{ readonly path: string; readonly content: string | null }>;
    },
    author: FactoryStore.FactorySetupAuthor,
    afterWrite?: FactorySaveHook,
  ) {
    const seen = new Set<string>();
    for (const change of input.changes) {
      if (seen.has(change.path))
        return yield* failure("invalid-input", `"${change.path}" is changed twice in one save.`);
      seen.add(change.path);
      yield* checkPath(change.path);
    }
    return yield* write(
      location,
      input.baseSetupHash,
      (files) => {
        const next = new Map(files.map((file) => [file.path, file.bytes]));
        for (const change of input.changes) {
          if (change.content === null) next.delete(change.path);
          else next.set(change.path, encoder.encode(change.content));
        }
        return Effect.succeed(
          sorted([...next.entries()].map(([filePath, bytes]) => ({ path: filePath, bytes }))),
        );
      },
      { kind: "save", author },
      afterWrite,
    );
  });

  const importFiles = Effect.fn("FactoryDefinitions.importFiles")(function* (
    location: FactoryProjectLocation,
    input: {
      readonly baseSetupHash: string;
      readonly files: ReadonlyArray<FactoryDefinitionFile>;
    },
    author: FactoryStore.FactorySetupAuthor,
    afterWrite?: FactorySaveHook,
  ) {
    const seen = new Set<string>();
    for (const file of input.files) {
      if (seen.has(file.path))
        return yield* failure("invalid-input", `"${file.path}" is in the file twice.`);
      seen.add(file.path);
      yield* checkPath(file.path);
    }
    const files = sorted(
      input.files.map((file) => ({ path: file.path, bytes: encoder.encode(file.content) })),
    );
    return yield* write(
      location,
      input.baseSetupHash,
      () => Effect.succeed(files),
      { kind: "file", author },
      afterWrite,
    );
  });

  const restore = Effect.fn("FactoryDefinitions.restore")(function* (
    location: FactoryProjectLocation,
    input: { readonly number: number; readonly baseSetupHash: string },
    author: FactoryStore.FactorySetupAuthor,
    afterWrite?: FactorySaveHook,
  ) {
    return yield* write(
      location,
      input.baseSetupHash,
      () =>
        Effect.gen(function* () {
          const history = yield* store.setupHistory(location.projectId);
          const target = history.find((entry) => entry.number === input.number);
          const files =
            target === undefined
              ? Option.none()
              : yield* store.setupFiles(location.projectId, target.filesHash);
          if (Option.isNone(files))
            return yield* failure("not-found", "That version is not in this setup's history.");
          return files.value;
        }),
      { kind: "restore", author, restoredFrom: input.number },
      afterWrite,
    );
  });

  const createStarter = Effect.fn("FactoryDefinitions.createStarter")(function* (
    location: FactoryProjectLocation,
    author: FactoryStore.FactorySetupAuthor,
    afterWrite?: FactorySaveHook,
    options?: StarterOptions,
  ) {
    // Read, never written: the starter is fitted to the repository's own scripts and files.
    const names = yield* rootNames(location);
    if (names === null)
      return yield* failure(
        "setup-problem",
        `The project's folder ${location.workspaceRoot} could not be read, so no starter was made.`,
      );
    const { entry, check } = yield* load(location);
    if (Option.isSome(entry))
      return yield* failure(
        "save-conflict",
        "This project already has a factory setup, so no starter was made. Reload to see it.",
      );
    // A folder that could not be imported is the owner's to fix or remove; a starter would hide it.
    if (!check.problems.some((problem) => problem.code === "no-setup"))
      return yield* failure(
        "setup-problem",
        `This project has a ${location.folder} that could not be imported, so no starter was made. Fix or remove it, or import a setup from a file.`,
      );
    const packageJson = names.has("package.json")
      ? yield* fileSystem
          .readFileString(path.join(location.workspaceRoot, "package.json"))
          .pipe(Effect.orElseSucceed(() => null))
      : null;
    const texts = new Map<string, string>();
    for (const file of STARTER_READ_FILES) {
      if (!names.has(file)) continue;
      const text = yield* fileSystem
        .readFileString(path.join(location.workspaceRoot, file))
        .pipe(Effect.orElseSucceed(() => null));
      if (text !== null) texts.set(file, text);
    }
    const project = {
      packageJson,
      rootNames: names,
      rootFiles: new Set(STARTER_PROBED_FILES.filter((file) => names.has(file))),
      texts,
      services: options?.services === true,
      ...(options?.checks === undefined ? {} : { checks: options.checks }),
      ...(options?.context === undefined ? {} : { context: options.context }),
      key: starterKeyOf(location.workspaceRoot),
    };
    const files = sorted(
      factoryStarterFiles(project).flatMap((change) =>
        change.content === null
          ? []
          : [{ path: change.path, bytes: encoder.encode(change.content) }],
      ),
    );
    return yield* write(
      location,
      factoryFolderHash([]),
      () => Effect.succeed(files),
      { kind: "starter", author },
      afterWrite,
    );
  });

  const git = (operation: string, cwd: string, args: ReadonlyArray<string>) =>
    vcs
      .run({ operation, command: "git", args, cwd, allowNonZeroExit: true, timeoutMs: 10_000 })
      .pipe(
        Effect.map((output) => (output.exitCode === 0 ? output.stdout.trim() : null)),
        Effect.orElseSucceed(() => null),
      );

  const textOf = (files: ReadonlyArray<FactoryFile>): ReadonlyArray<FactoryDefinitionFile> =>
    files.map((file) => ({ path: file.path, content: decoder.decode(file.bytes) }));

  return FactoryDefinitions.of({
    refresh: Effect.fn("FactoryDefinitions.refresh")(function* (location) {
      return (yield* load(location)).check;
    }),
    read: Effect.fn("FactoryDefinitions.read")(function* (location) {
      const { entry, files, check } = yield* load(location);
      const project = yield* store.getProject(location.projectId);
      const overrides = storedFactoryOverrides(
        Option.match(project, { onNone: () => ({}), onSome: (row) => row.overrides }),
      );
      return {
        files: textOf(files),
        setupHash: factoryFolderHash(files),
        current: Option.match(entry, { onNone: () => null, onSome: summaryOf }),
        problems: check.problems,
        overrides,
        revision: Option.match(project, { onNone: () => 0, onSome: (row) => row.revision }),
        effective:
          check.content === null || Option.isNone(entry)
            ? null
            : layerFactoryOverrides(check.content, overrides),
      };
    }),
    save: Effect.fn("FactoryDefinitions.saveOneAtATime")((location, input, author, afterWrite) =>
      oneAtATime(save(location, input, author, afterWrite)),
    ),
    createStarter: Effect.fn("FactoryDefinitions.createStarterOneAtATime")(
      (location, author, afterWrite, options) =>
        oneAtATime(createStarter(location, author, afterWrite, options)),
    ),
    importFiles: Effect.fn("FactoryDefinitions.importFilesOneAtATime")(
      (location, input, author, afterWrite) =>
        oneAtATime(importFiles(location, input, author, afterWrite)),
    ),
    restore: Effect.fn("FactoryDefinitions.restoreOneAtATime")(
      (location, input, author, afterWrite) =>
        oneAtATime(restore(location, input, author, afterWrite)),
    ),
    history: Effect.fn("FactoryDefinitions.history")(function* (location) {
      yield* load(location);
      const entries = yield* store.setupHistory(location.projectId);
      return { entries: entries.map(historyEntryOf) };
    }),
    version: Effect.fn("FactoryDefinitions.version")(function* (location, number) {
      const history = yield* store.setupHistory(location.projectId);
      const index = history.findIndex((entry) => entry.number === number);
      const entry = history[index];
      if (entry === undefined)
        return yield* failure("not-found", "That version is not in this setup's history.");
      const previous = history[index + 1];
      const files = yield* store.setupFiles(location.projectId, entry.filesHash);
      const previousFiles =
        previous === undefined
          ? Option.some([])
          : yield* store.setupFiles(location.projectId, previous.filesHash);
      return {
        entry: historyEntryOf(entry),
        files: textOf(Option.getOrElse(files, () => [])),
        previousFiles: textOf(Option.getOrElse(previousFiles, () => [])),
      };
    }),
    currentBranch: Effect.fn("FactoryDefinitions.currentBranch")(function* (workspaceRoot) {
      const branch = yield* git("factory.branch", workspaceRoot, [
        "rev-parse",
        "--abbrev-ref",
        "HEAD",
      ]);
      return branch === null || branch === "HEAD" ? "main" : branch;
    }),
    changes: (location) =>
      Stream.unwrap(
        storedOf(location.projectId).pipe(
          Effect.map((stored) => {
            if (Option.isSome(stored)) return Stream.empty;
            const folder = path.join(location.workspaceRoot, location.folder);
            // A watch on a deleted folder stays silent once it is created again (Linux), so the
            // inside watch starts over whenever the top level sees the folder come or go. A failed
            // watch (no folder yet, no inotify watches left) is tried again rather than given up.
            const again = Schedule.spaced(Duration.seconds(3));
            const appearing = fileSystem.watch(location.workspaceRoot).pipe(
              Stream.retry(again),
              Stream.filter((event) => path.basename(event.path) === location.folder),
              Stream.catch(() => Stream.empty),
            );
            const notStored = storedOf(location.projectId).pipe(
              Effect.map(Option.isNone),
              Effect.orElseSucceed(() => true),
            );
            // The project's own wake-ups too, so a starter or an imported file with no folder
            // around still ends the watch.
            const projectWakeUps = Stream.fromPubSub(store.wakeUps).pipe(
              // Only a project-level commit can store a setup; task events never end the watch.
              Stream.filter(
                (wakeUp) => wakeUp.projectId === location.projectId && wakeUp.taskId === null,
              ),
              Stream.as(undefined),
            );
            return Stream.concat(Stream.make(undefined), appearing).pipe(
              Stream.switchMap((reason) =>
                Stream.concat(
                  reason === undefined ? Stream.empty : Stream.make(undefined),
                  fileSystem.watch(folder, { recursive: true }).pipe(
                    Stream.retry(again),
                    Stream.as(undefined),
                    Stream.catch(() => Stream.empty),
                  ),
                ),
              ),
              Stream.merge(projectWakeUps),
              // Once a setup is stored the folder is never read again, so the watch ends.
              Stream.mapEffect(() => notStored),
              Stream.takeWhile((waiting) => waiting),
              Stream.as(undefined),
            );
          }),
          Effect.orElseSucceed(() => Stream.empty),
        ),
      ),
  });
});

export const layer = Layer.effect(FactoryDefinitions, make);
