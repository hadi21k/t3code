// @effect-diagnostics nodeBuiltinImport:off - the project key's hash is computed in one plain call.
import * as NodeCrypto from "node:crypto";

import {
  type FactoryDefinitionProblem,
  type FactoryDefinitionReadResult,
  type FactoryDefinitionSaveInput,
  type FactoryDefinitionSaveResult,
  type FactoryDefinitionVersion,
  FactoryRequestError,
  type ProjectId,
} from "@t3tools/contracts";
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
import { factoryStarterFiles, STARTER_PROBED_FILES, STARTER_READ_FILES } from "./factoryStarter.ts";

export interface StarterOptions {
  /** The instance can start services in its own Docker: a sealed instance (D37). */
  readonly services?: boolean;
}
import * as FactoryStore from "./FactoryStore.ts";

/** Bounds what one read takes in, so a stray large folder cannot stall the server. */
const MAX_FILES = 400;
const MAX_FOLDER_BYTES = 8 * 1024 * 1024;

export type FactorySaveHook = (
  result: Omit<FactoryDefinitionSaveResult, "sequence" | "replayed">,
) => Effect.Effect<void, FactoryStore.FactoryStoreError>;

export interface FactoryProjectLocation {
  readonly projectId: ProjectId;
  /** The project's main checkout. */
  readonly workspaceRoot: string;
  readonly folder: string;
}

const noFolder = (folder: string): FactoryDefinitionProblem => ({
  severity: "error",
  code: "no-folder",
  message: `This project has no ${folder}/ folder yet, so its tasks can't start.`,
});
const notAFolder = (folder: string): FactoryDefinitionProblem => ({
  severity: "error",
  code: "not-a-folder",
  message: `${folder} in this project is not a folder the app can read. Remove or fix it, then reload.`,
});
const checkoutUnreadable = (workspaceRoot: string): FactoryDefinitionProblem => ({
  severity: "error",
  code: "checkout-unreadable",
  message: `The project's folder ${workspaceRoot} could not be read. It may have moved or be on a drive that is not mounted.`,
});
const tooLarge = (folder: string): FactoryDefinitionProblem => ({
  severity: "error",
  code: "folder-too-large",
  message: `The ${folder}/ folder holds more than ${MAX_FILES} files or 8 MiB.`,
});

export class FactoryDefinitions extends Context.Service<
  FactoryDefinitions,
  {
    /** Reads and checks the folder on disk, and records the result for the project. */
    readonly refresh: (
      location: FactoryProjectLocation,
    ) => Effect.Effect<FactoryDefinitionCheck, FactoryStore.FactoryStoreError>;
    /** The folder's files as text, with the current version and the folder's problems. */
    readonly read: (
      location: FactoryProjectLocation,
    ) => Effect.Effect<FactoryDefinitionReadResult, FactoryStore.FactoryStoreError>;
    /**
     * Writes the changed files when the folder after them is valid, and records the new version.
     * An invalid result writes nothing. Never stages or commits.
     */
    readonly save: (
      location: FactoryProjectLocation,
      input: Pick<FactoryDefinitionSaveInput, "baseDiskHash" | "changes">,
      /** Runs after a write, before the next save may start: where a receipt is kept. */
      afterWrite?: FactorySaveHook,
    ) => Effect.Effect<
      Omit<FactoryDefinitionSaveResult, "sequence" | "replayed">,
      FactoryStore.FactoryStoreError | FactoryRequestError
    >;
    /**
     * Writes a starter setup fitted to the repository through `save`, so it is checked, versioned
     * and left uncommitted like any save. Refused once anything by the folder's name exists.
     */
    readonly createStarter: (
      location: FactoryProjectLocation,
      afterWrite?: FactorySaveHook,
      options?: StarterOptions,
    ) => Effect.Effect<
      Omit<FactoryDefinitionSaveResult, "sequence" | "replayed">,
      FactoryStore.FactoryStoreError | FactoryRequestError
    >;
    /** The checkout's current branch, the default base branch of new tasks. */
    readonly currentBranch: (workspaceRoot: string) => Effect.Effect<string>;
    /** Signals each change under the folder, for live checks while a board is open. */
    readonly changes: (location: FactoryProjectLocation) => Stream.Stream<void>;
  }
>()("t3/factory/FactoryDefinitions") {}

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const vcs = yield* VcsProcess.VcsProcess;
  const store = yield* FactoryStore.FactoryStore;

  const git = (operation: string, cwd: string, args: ReadonlyArray<string>) =>
    vcs
      .run({ operation, command: "git", args, cwd, allowNonZeroExit: true, timeoutMs: 10_000 })
      .pipe(
        Effect.map((output) => (output.exitCode === 0 ? output.stdout.trim() : null)),
        Effect.orElseSucceed(() => null),
      );

  /** Every regular file under the folder; symbolic links are never followed out of it. */
  const readFolder = Effect.fn("FactoryDefinitions.readFolder")(function* (root: string) {
    const files: Array<FactoryFile> = [];
    let bytes = 0;
    const walk: (dir: string, prefix: string) => Effect.Effect<boolean> = Effect.fn(
      "FactoryDefinitions.walk",
    )(function* (dir: string, prefix: string) {
      const entries = yield* fileSystem
        .readDirectoryEntries(dir)
        .pipe(Effect.orElseSucceed(() => []));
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
        if (Option.isNone(info)) continue;
        bytes += Number(info.value.size);
        if (files.length + 1 > MAX_FILES || bytes > MAX_FOLDER_BYTES) return false;
        const content = yield* fileSystem.readFile(full).pipe(Effect.option);
        if (Option.isNone(content)) continue;
        files.push({ path: relative, bytes: content.value });
      }
      return true;
    });
    const withinBounds = yield* walk(root, "");
    return { files, withinBounds };
  });

  /** The checkout's top-level names, or null when it cannot be listed (moved, unmounted). */
  const rootNames = (location: FactoryProjectLocation) =>
    fileSystem.readDirectoryEntries(location.workspaceRoot).pipe(
      Effect.map((entries) => new Set(entries.map((entry) => entry.name))),
      Effect.orElseSucceed(() => null),
    );

  const inspect = Effect.fn("FactoryDefinitions.inspect")(function* (
    location: FactoryProjectLocation,
  ) {
    const root = path.join(location.workspaceRoot, location.folder);
    const info = yield* fileSystem.stat(root).pipe(Effect.option);
    const exists = Option.isSome(info) && info.value.type === "Directory";
    if (!exists) {
      // Only a truly missing folder is "no folder", the one case a starter may fill.
      const names = yield* rootNames(location);
      const problem =
        names === null
          ? checkoutUnreadable(location.workspaceRoot)
          : // stat also finds a file under another case on case-insensitive disks.
            Option.isSome(info) || names.has(location.folder)
            ? notAFolder(location.folder)
            : noFolder(location.folder);
      const check: FactoryDefinitionCheck = {
        valid: false,
        problems: [problem],
        hash: factoryDefinitionHash([]),
        commandsHash: "",
        content: null,
      };
      return { exists, files: [] as ReadonlyArray<FactoryFile>, check };
    }
    const { files, withinBounds } = yield* readFolder(root);
    const check: FactoryDefinitionCheck = withinBounds
      ? checkFactoryDefinition(files)
      : {
          valid: false,
          problems: [tooLarge(location.folder)],
          hash: factoryDefinitionHash(files),
          commandsHash: "",
          content: null,
        };
    return { exists, files, check };
  });

  /** Paths under the folder that differ from HEAD, relative to the checkout; null off git. */
  const uncommittedOf = Effect.fn("FactoryDefinitions.uncommitted")(function* (
    location: FactoryProjectLocation,
  ) {
    // git prints paths from the repository root, which may hold the project in a subfolder.
    const prefix =
      (yield* git("factory.prefix", location.workspaceRoot, ["rev-parse", "--show-prefix"])) ?? "";
    // Not trimmed: each entry starts with a two-column status that may begin with a space.
    const status = yield* vcs
      .run({
        operation: "factory.status",
        command: "git",
        args: ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--", location.folder],
        cwd: location.workspaceRoot,
        allowNonZeroExit: true,
        timeoutMs: 10_000,
      })
      .pipe(
        Effect.map((output) => (output.exitCode === 0 ? output.stdout : null)),
        Effect.orElseSucceed(() => null),
      );
    if (status === null) return null;
    const entries = status.split("\0").filter((entry) => entry.length > 3);
    const paths: Array<string> = [];
    for (let index = 0; index < entries.length; index += 1) {
      const entry = entries[index]!;
      const fromRoot = entry.slice(3);
      paths.push(fromRoot.startsWith(prefix) ? fromRoot.slice(prefix.length) : fromRoot);
      // A rename or copy is followed by its source path, which is not a separate change.
      if (entry[0] === "R" || entry[0] === "C") index += 1;
    }
    return paths;
  });

  const load = Effect.fn("FactoryDefinitions.load")(function* (location: FactoryProjectLocation) {
    const inspected = yield* inspect(location);
    const { check } = inspected;
    const commitSha = yield* git("factory.head", location.workspaceRoot, ["rev-parse", "HEAD"]);
    // Saves are left uncommitted, so a version can exist before it is committed.
    const uncommitted = yield* uncommittedOf(location);
    yield* store.recordDefinition({
      projectId: location.projectId,
      check,
      commitSha,
      dirty: uncommitted === null || uncommitted.length > 0,
    });
    return { ...inspected, uncommitted: uncommitted ?? [] };
  });

  const currentOf = Effect.fn("FactoryDefinitions.current")(function* (projectId: ProjectId) {
    const project = yield* store.getProject(projectId);
    const currentHash = Option.flatMapNullishOr(project, (row) => row.currentDefinitionHash);
    const version = Option.isSome(currentHash)
      ? yield* store.getVersion(projectId, currentHash.value)
      : Option.none();
    return { project, version };
  });

  const summaryOf = (version: FactoryStore.FactoryVersionRow): FactoryDefinitionVersion => ({
    hash: version.hash,
    ordinal: version.ordinal,
    commitSha: version.commitSha,
    dirty: version.dirty,
    createdAt: version.createdAt,
  });

  const invalidPath = (path: string) =>
    new FactoryRequestError({
      reason: "invalid-input",
      message: `"${path}" is not a path inside the factory folder.`,
    });

  /** Refuses a path that leaves the folder by its text, or through a symbolic link on disk. */
  const checkInside = Effect.fn("FactoryDefinitions.checkInside")(function* (
    root: string,
    relative: string,
  ) {
    const parts = relative.split("/");
    if (
      relative.length === 0 ||
      relative.length > 300 ||
      relative.includes("\\") ||
      relative.includes("\0") ||
      /^[A-Za-z]:/.test(relative) ||
      parts.some((part) => part === "" || part === "." || part === "..")
    )
      return yield* invalidPath(relative);
    const realRoot = yield* fileSystem.realPath(root).pipe(Effect.option);
    if (Option.isNone(realRoot)) return;
    let at = root;
    for (const part of parts) {
      at = path.join(at, part);
      const real = yield* fileSystem.realPath(at).pipe(Effect.option);
      // The rest does not exist yet, so nothing below can be a link.
      if (Option.isNone(real)) return;
      if (real.value !== path.join(realRoot.value, path.relative(root, at)))
        return yield* invalidPath(relative);
    }
  });

  const saveLock = yield* Semaphore.make(1);
  const encoder = new TextEncoder();

  const save = Effect.fn("FactoryDefinitions.save")(function* (
    location: FactoryProjectLocation,
    input: Pick<FactoryDefinitionSaveInput, "baseDiskHash" | "changes">,
    afterWrite?: FactorySaveHook,
  ) {
    const root = path.join(location.workspaceRoot, location.folder);
    // Writing would recreate a checkout that was moved or is on a drive that is not mounted.
    if ((yield* rootNames(location)) === null)
      return yield* new FactoryRequestError({
        reason: "setup-problem",
        message: `The project's folder ${location.workspaceRoot} could not be read, so nothing was saved.`,
      });
    const realWorkspace = yield* fileSystem
      .realPath(location.workspaceRoot)
      .pipe(Effect.orElseSucceed(() => location.workspaceRoot));
    const realRoot = yield* fileSystem.realPath(root).pipe(Effect.option);
    // The folder itself may not be a link out of the checkout.
    if (Option.isSome(realRoot) && realRoot.value !== path.join(realWorkspace, location.folder))
      return yield* invalidPath(".");
    const seen = new Set<string>();
    for (const change of input.changes) {
      if (seen.has(change.path))
        return yield* new FactoryRequestError({
          reason: "invalid-input",
          message: `"${change.path}" is changed twice in one save.`,
        });
      seen.add(change.path);
      yield* checkInside(root, change.path);
    }

    const { files, check: before } = yield* inspect(location);
    const beforeHash = factoryFolderHash(files);
    if (beforeHash !== input.baseDiskHash)
      return yield* new FactoryRequestError({
        reason: "save-conflict",
        message: `The ${location.folder}/ folder changed on disk since this page loaded it. Reload to see the changes, then edit again.`,
      });
    const { version: currentVersion } = yield* currentOf(location.projectId);
    const refused = Effect.fn("FactoryDefinitions.refused")(function* (
      problems: ReadonlyArray<FactoryDefinitionProblem>,
    ) {
      return {
        written: false,
        problems,
        current: Option.match(currentVersion, { onNone: () => null, onSome: summaryOf }),
        diskHash: beforeHash,
        uncommitted: (yield* uncommittedOf(location)) ?? [],
      };
    });
    // Only part of an over-large folder was read, so no edit of it can be checked as a whole.
    if (before.problems.some((problem) => problem.code === "folder-too-large"))
      return yield* refused(before.problems);

    const next = new Map(files.map((file) => [file.path, file.bytes]));
    for (const change of input.changes) {
      if (change.content === null) next.delete(change.path);
      else next.set(change.path, encoder.encode(change.content));
    }
    const nextFiles = [...next.entries()].map(([filePath, bytes]) => ({ path: filePath, bytes }));
    const bytes = nextFiles.reduce((total, file) => total + file.bytes.byteLength, 0);
    const check =
      nextFiles.length > MAX_FILES || bytes > MAX_FOLDER_BYTES
        ? {
            valid: false,
            problems: [tooLarge(location.folder)],
          }
        : checkFactoryDefinition(nextFiles);
    if (!check.valid) return yield* refused(check.problems);

    // Writes the files and stops there: the owner reviews and commits them (D19). New content goes
    // first and deletions last, so a failed write never leaves a rename with neither file; on any
    // failure the files already touched get their old bytes back.
    const original = new Map(files.map((file) => [file.path, file.bytes]));
    const ordered = [
      ...input.changes.filter((change) => change.content !== null),
      ...input.changes.filter((change) => change.content === null),
    ];
    const touched: Array<string> = [];
    // True when every touched file got its old bytes back.
    // A path that cannot even be looked up (its parent is a file) holds nothing to remove.
    const removeIfThere = (target: string) =>
      fileSystem.exists(target).pipe(
        Effect.orElseSucceed(() => false),
        Effect.flatMap((exists) => (exists ? fileSystem.remove(target) : Effect.void)),
      );
    const restore = Effect.forEach(touched, (relative) => {
      const target = path.join(root, relative);
      const bytes = original.get(relative);
      // A new file that was never created is already restored.
      return (
        bytes === undefined ? removeIfThere(target) : fileSystem.writeFile(target, bytes)
      ).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );
    }).pipe(Effect.map((results) => results.every(Boolean)));
    const failed = (change: { readonly path: string }, cause: { readonly message: string }) =>
      restore.pipe(
        // The reload only refreshes the stored state; the client must still get this refusal.
        Effect.tap(() => load(location).pipe(Effect.ignore)),
        Effect.flatMap((restored) =>
          Effect.fail(
            new FactoryRequestError({
              reason: "setup-problem",
              message: restored
                ? `Could not save ${location.folder}/${change.path}, so nothing was saved: ${cause.message}`
                : `Could not save ${location.folder}/${change.path}, and some files could not be put back. Reload to see the folder as it is: ${cause.message}`,
            }),
          ),
        ),
      );
    // Uninterruptible from the first write to the kept answer: a client that disconnects mid-save
    // never leaves the folder half written, unrecorded, or without the answer its retry needs.
    return yield* Effect.uninterruptible(
      Effect.gen(function* () {
        yield* Effect.forEach(
          ordered,
          (change) => {
            const target = path.join(root, change.path);
            const write =
              change.content === null
                ? // Already gone is what a deletion wants.
                  removeIfThere(target)
                : fileSystem
                    .makeDirectory(path.dirname(target), { recursive: true })
                    .pipe(Effect.andThen(fileSystem.writeFileString(target, change.content)));
            return Effect.sync(() => touched.push(change.path)).pipe(
              Effect.andThen(write),
              Effect.catch((cause) => failed(change, cause)),
            );
          },
          { discard: true },
        );
        const loaded = yield* load(location);
        const { version } = yield* currentOf(location.projectId);
        const result = {
          written: true,
          problems: loaded.check.problems,
          current: Option.match(version, { onNone: () => null, onSome: summaryOf }),
          diskHash: factoryFolderHash(loaded.files),
          uncommitted: loaded.uncommitted,
        };
        // Still under the save lock, so a duplicate of this request finds the answer kept.
        if (afterWrite !== undefined) yield* afterWrite(result);
        return result;
      }),
    );
  });

  const decoder = new TextDecoder();

  const createStarter = Effect.fn("FactoryDefinitions.createStarter")(function* (
    location: FactoryProjectLocation,
    afterWrite?: FactorySaveHook,
    options?: StarterOptions,
  ) {
    // Listed rather than stat'ed, so a file or a dangling link by that name also counts as there.
    const names = yield* rootNames(location);
    // Writing would recreate a checkout that was moved or is on a drive that is not mounted.
    if (names === null)
      return yield* new FactoryRequestError({
        reason: "setup-problem",
        message: `The project's folder ${location.workspaceRoot} could not be read, so no starter was written.`,
      });
    // A case-insensitive disk also finds the name under another case.
    const found = yield* fileSystem
      .exists(path.join(location.workspaceRoot, location.folder))
      .pipe(Effect.orElseSucceed(() => false));
    if (found || names.has(location.folder))
      return yield* new FactoryRequestError({
        reason: "save-conflict",
        message: `This project already has a ${location.folder}/ folder, so no starter was written. Reload to see it.`,
      });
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
      rootFiles: new Set(STARTER_PROBED_FILES.filter((file) => names.has(file))),
      texts,
      services: options?.services === true,
      // The folder's name for people, a hash of its path so two folders named alike differ.
      key: `${
        path
          .basename(location.workspaceRoot)
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, "-")
          .replace(/^-+|-+$/g, "")
          .slice(0, 32) || "project"
      }-${NodeCrypto.createHash("sha256").update(location.workspaceRoot).digest("hex").slice(0, 6)}`,
    };
    return yield* save(
      location,
      { baseDiskHash: factoryFolderHash([]), changes: factoryStarterFiles(project) },
      afterWrite,
    );
  });

  return FactoryDefinitions.of({
    refresh: Effect.fn("FactoryDefinitions.refresh")(function* (location) {
      return (yield* load(location)).check;
    }),
    read: Effect.fn("FactoryDefinitions.read")(function* (location) {
      const { exists, files, check, uncommitted } = yield* load(location);
      const { project, version } = yield* currentOf(location.projectId);
      const overrides = storedFactoryOverrides(
        Option.match(project, { onNone: () => ({}), onSome: (row) => row.overrides }),
      );
      return {
        folder: location.folder,
        exists,
        files: files.map((file) => ({ path: file.path, content: decoder.decode(file.bytes) })),
        diskHash: factoryFolderHash(files),
        current: Option.match(version, { onNone: () => null, onSome: summaryOf }),
        problems: check.problems,
        uncommitted,
        overrides,
        revision: Option.match(project, { onNone: () => 0, onSome: (row) => row.revision }),
        effective: Option.match(version, {
          onNone: () => null,
          onSome: (row) => layerFactoryOverrides(row.content, overrides),
        }),
      };
    }),
    save: Effect.fn("FactoryDefinitions.saveOneAtATime")((location, input, afterWrite) =>
      saveLock.withPermits(1)(save(location, input, afterWrite)),
    ),
    createStarter: Effect.fn("FactoryDefinitions.createStarterOneAtATime")(
      (location, afterWrite, options) =>
        saveLock.withPermits(1)(createStarter(location, afterWrite, options)),
    ),
    currentBranch: Effect.fn("FactoryDefinitions.currentBranch")(function* (workspaceRoot) {
      const branch = yield* git("factory.branch", workspaceRoot, [
        "rev-parse",
        "--abbrev-ref",
        "HEAD",
      ]);
      return branch === null || branch === "HEAD" ? "main" : branch;
    }),
    changes: (location) => {
      const folder = path.join(location.workspaceRoot, location.folder);
      // A watch on a deleted folder stays silent once it is created again (Linux), so the inside
      // watch starts over whenever the top level sees the folder come or go. A failed watch (no
      // folder yet, no inotify watches left) is tried again rather than given up.
      const again = Schedule.spaced(Duration.seconds(3));
      const appearing = fileSystem.watch(location.workspaceRoot).pipe(
        Stream.retry(again),
        Stream.filter((event) => path.basename(event.path) === location.folder),
        Stream.catch(() => Stream.empty),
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
      );
    },
  });
});

export const layer = Layer.effect(FactoryDefinitions, make);
