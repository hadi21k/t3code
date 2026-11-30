import type {
  FactoryDefinitionProblem,
  FactoryDefinitionReadResult,
  ProjectId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";

import * as VcsProcess from "../vcs/VcsProcess.ts";
import {
  checkFactoryDefinition,
  factoryDefinitionHash,
  type FactoryDefinitionCheck,
  type FactoryFile,
} from "./FactoryDefinition.ts";
import * as FactoryStore from "./FactoryStore.ts";

/** Bounds what one read takes in, so a stray large folder cannot stall the server. */
const MAX_FILES = 400;
const MAX_FOLDER_BYTES = 8 * 1024 * 1024;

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

  const inspect = Effect.fn("FactoryDefinitions.inspect")(function* (
    location: FactoryProjectLocation,
  ) {
    const root = path.join(location.workspaceRoot, location.folder);
    const exists = yield* fileSystem.exists(root).pipe(Effect.orElseSucceed(() => false));
    if (!exists) {
      const check: FactoryDefinitionCheck = {
        valid: false,
        problems: [noFolder(location.folder)],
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

  const load = Effect.fn("FactoryDefinitions.load")(function* (location: FactoryProjectLocation) {
    const inspected = yield* inspect(location);
    const { check } = inspected;
    const commitSha = yield* git("factory.head", location.workspaceRoot, ["rev-parse", "HEAD"]);
    // Saves are left uncommitted, so a version can exist before it is committed.
    const status = yield* git("factory.status", location.workspaceRoot, [
      "status",
      "--porcelain",
      "--",
      location.folder,
    ]);
    yield* store.recordDefinition({
      projectId: location.projectId,
      check,
      commitSha,
      dirty: status === null || status.length > 0,
    });
    return inspected;
  });

  const decoder = new TextDecoder();

  return FactoryDefinitions.of({
    refresh: Effect.fn("FactoryDefinitions.refresh")(function* (location) {
      return (yield* load(location)).check;
    }),
    read: Effect.fn("FactoryDefinitions.read")(function* (location) {
      const { exists, files, check } = yield* load(location);
      const project = yield* store.getProject(location.projectId);
      const currentHash = Option.flatMapNullishOr(project, (row) => row.currentDefinitionHash);
      const current = Option.isSome(currentHash)
        ? yield* store.getVersion(location.projectId, currentHash.value)
        : Option.none();
      return {
        folder: location.folder,
        exists,
        files: files.map((file) => ({ path: file.path, content: decoder.decode(file.bytes) })),
        diskHash: check.hash,
        current: Option.match(current, {
          onNone: () => null,
          onSome: (version) => ({
            hash: version.hash,
            ordinal: version.ordinal,
            commitSha: version.commitSha,
            dirty: version.dirty,
            createdAt: version.createdAt,
          }),
        }),
        problems: check.problems,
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
