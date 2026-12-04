import * as Effect from "effect/Effect";

import type { WorktreeSnapshot } from "./FactoryStepPort.ts";

/** Git in one worktree: its arguments in, its standard output back. */
type Git<E> = (args: ReadonlyArray<string>) => Effect.Effect<string, E>;

/** Untracked files kept by content; past this many, the rest are kept by name only. */
const UNTRACKED_KEPT = 2_000;
/** Paths per git call, well under any system's argument limit. */
const BATCH = 200;

const batches = <A>(items: ReadonlyArray<A>) =>
  Array.from({ length: Math.ceil(items.length / BATCH) }, (_, i) =>
    items.slice(i * BATCH, (i + 1) * BATCH),
  );

/** Paths read literally: a file named `*` or `:x` is that file, never a pattern. */
const literal =
  <E>(git: Git<E>) =>
  (args: ReadonlyArray<string>) =>
    git(["--literal-pathspecs", ...args]);

const listUntracked = <E>(git: Git<E>) =>
  git(["ls-files", "--others", "--exclude-standard", "-z"]).pipe(
    Effect.map((out) => out.split("\0").filter((file) => file.length > 0)),
  );

/** Each untracked file with the blob of its content, written to the object store. */
const untrackedOf = Effect.fn("worktreeSnapshot.untrackedOf")(function* <E>(git: Git<E>) {
  const paths = yield* listUntracked(git);
  const hashed = paths.slice(0, UNTRACKED_KEPT);
  const blobs = new Map<string, string>();
  const hashAll = (batch: ReadonlyArray<string>) =>
    literal(git)(["hash-object", "-w", "--", ...batch]).pipe(
      Effect.map((out) => out.split("\n").filter((line) => line.length > 0)),
    );
  // A nested repository (`sub/`) or a broken link cannot be hashed: it is kept by name only.
  for (const batch of batches(hashed.filter((path) => !path.endsWith("/")))) {
    const out = yield* hashAll(batch).pipe(Effect.option);
    if (out._tag === "Some" && out.value.length === batch.length) {
      batch.forEach((path, i) => blobs.set(path, out.value[i]!));
      continue;
    }
    for (const path of batch) {
      const one = yield* hashAll([path]).pipe(Effect.option);
      if (one._tag === "Some" && one.value[0] !== undefined) blobs.set(path, one.value[0]);
    }
  }
  return paths.map((path) => ({ path, blob: blobs.get(path) ?? null }));
});

/** The worktree's content by git's own hashes: the same content gives the same snapshot. */
export const snapshotOf = Effect.fn("worktreeSnapshot.snapshotOf")(function* <E>(git: Git<E>) {
  const commit = (yield* git(["rev-parse", "HEAD"])).trim();
  const branch = yield* git(["symbolic-ref", "--quiet", "--short", "HEAD"]).pipe(
    Effect.map((name) => name.trim() || null),
    Effect.orElseSucceed(() => null),
  );
  // It needs an author even where git has none; the commit is never pushed or named by a ref.
  const stash =
    (yield* git([
      "-c",
      "user.name=Factory",
      "-c",
      "user.email=factory@localhost",
      "stash",
      "create",
    ])).trim() || null;
  const tree = (yield* git(["rev-parse", `${stash ?? commit}^{tree}`])).trim();
  const untracked = yield* untrackedOf(git);
  return { commit, branch, tree, stash, untracked } satisfies WorktreeSnapshot;
});

/** What changed since `before`: history or tracked content, untracked content, new files. */
export const changesSince = (before: WorktreeSnapshot, after: WorktreeSnapshot) => {
  const kept = new Map(before.untracked.map((file) => [file.path, file.blob]));
  const now = new Map(after.untracked.map((file) => [file.path, file.blob]));
  return {
    moved: after.commit !== before.commit || after.branch !== before.branch,
    edited:
      after.tree !== before.tree ||
      before.untracked.some((file) => !now.has(file.path) || now.get(file.path) !== file.blob),
    added: after.untracked.filter((file) => !kept.has(file.path)).map((file) => file.path),
  };
};

/**
 * Puts the worktree back to `snapshot`: its branch, commit, uncommitted changes and untracked
 * files. When only new files appeared, only those are removed, so nothing else is rewritten.
 */
export const restoreTo = Effect.fn("worktreeSnapshot.restoreTo")(function* <E>(
  git: Git<E>,
  snapshot: WorktreeSnapshot,
) {
  const removeAdded = Effect.fn("worktreeSnapshot.removeAdded")(function* () {
    const kept = new Set(snapshot.untracked.map((file) => file.path));
    const added = (yield* listUntracked(git)).filter((path) => !kept.has(path));
    for (const batch of batches(added)) yield* literal(git)(["clean", "-f", "-q", "--", ...batch]);
  });
  const current = changesSince(snapshot, yield* snapshotOf(git));
  if (!current.moved && !current.edited) return yield* removeAdded();
  // Nothing names the stash or the blobs: if a prune took them, stop before resetting anything.
  for (const object of [
    snapshot.commit,
    ...(snapshot.stash === null ? [] : [snapshot.stash]),
    ...snapshot.untracked.flatMap((file) => (file.blob === null ? [] : [file.blob])),
  ]) {
    yield* git(["cat-file", "-e", object]);
  }
  // A bisect leaves HEAD detached and its state behind; ending one that is not running is a no-op.
  yield* git(["bisect", "reset"]).pipe(Effect.ignore);
  if (snapshot.branch === null) {
    yield* git(["update-ref", "--no-deref", "HEAD", snapshot.commit]);
  } else {
    yield* git(["symbolic-ref", "HEAD", `refs/heads/${snapshot.branch}`]);
  }
  yield* git(["reset", "-q", "--hard", snapshot.commit]);
  // New files go first, so none stands where the stash or a kept file returns.
  yield* removeAdded();
  if (snapshot.stash !== null) yield* git(["stash", "apply", "-q", snapshot.stash]);
  // Untracked files come back from their blobs through the index, byte for byte, and leave it.
  const files = snapshot.untracked.filter(
    (file): file is { readonly path: string; readonly blob: string } => file.blob !== null,
  );
  for (const batch of batches(files)) {
    for (const file of batch) {
      yield* literal(git)([
        "update-index",
        "--add",
        "--cacheinfo",
        `100644,${file.blob},${file.path}`,
      ]);
    }
    const paths = batch.map((file) => file.path);
    yield* literal(git)(["checkout-index", "-f", "--", ...paths]);
    yield* literal(git)(["rm", "-q", "--cached", "--", ...paths]);
  }
});
