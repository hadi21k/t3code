import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

/** A task worktree's git folders: the project's store and the worktree's own folder in it. */
export interface TaskGit {
  readonly store: string;
  readonly admin: string;
}

/**
 * Where a task worktree's git lives, read from the project's store, never from the worktree's
 * `.git` pointer: inside its container a task can rewrite that pointer, and git run by the server
 * would then read config and hooks the task chose (D49). Null when the store does not list it.
 */
export const taskGitOf = Effect.fn("TaskGit.of")(function* (projectRoot: string, worktree: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const store = path.join(projectRoot, ".git");
  const kind = yield* fileSystem.stat(store).pipe(
    Effect.map((info) => info.type),
    Effect.orElseSucceed(() => null),
  );
  if (kind !== "Directory") return null;
  const pointer = path.join(worktree, ".git");
  const names = yield* fileSystem
    .readDirectory(path.join(store, "worktrees"))
    .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
  for (const name of names) {
    const admin = path.join(store, "worktrees", name);
    const listed = yield* fileSystem
      .readFileString(path.join(admin, "gitdir"))
      .pipe(Effect.orElseSucceed(() => ""));
    if (listed.trim() === pointer) return { store, admin } satisfies TaskGit;
  }
  return null;
});

/** Environment that makes git use the worktree's real folders whatever its `.git` says. */
export const taskGitEnv = (git: TaskGit, worktree: string): Record<string, string> => ({
  GIT_DIR: git.admin,
  GIT_WORK_TREE: worktree,
});

/** Puts the worktree's `.git` pointer back to the folder git made for it. */
export const restorePointer = Effect.fn("TaskGit.restorePointer")(function* (
  git: TaskGit,
  worktree: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const pointer = path.join(worktree, ".git");
  yield* fileSystem.remove(pointer, { recursive: true }).pipe(Effect.ignore);
  yield* fileSystem.writeFileString(pointer, `gitdir: ${git.admin}\n`);
});
