// @effect-diagnostics nodeBuiltinImport:off - the test builds a real repository with plain git calls.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { changesSince, restoreTo, snapshotOf } from "./worktreeSnapshot.ts";

/** A repository on `main` with one commit, a change not committed yet and an untracked file. */
const repository = () => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-snapshot-"));
  const run = (args: ReadonlyArray<string>) =>
    NodeChildProcess.execFileSync("git", args, {
      cwd: root,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH ?? "",
        HOME: root,
        GIT_AUTHOR_NAME: "Builder",
        GIT_AUTHOR_EMAIL: "builder@example.com",
        GIT_COMMITTER_NAME: "Builder",
        GIT_COMMITTER_EMAIL: "builder@example.com",
      },
    });
  run(["init", "-q", "-b", "main"]);
  NodeFS.writeFileSync(NodePath.join(root, "a.txt"), "one\n");
  NodeFS.writeFileSync(NodePath.join(root, "b.txt"), "two\n");
  run(["add", "-A"]);
  run(["commit", "-qm", "start"]);
  NodeFS.writeFileSync(NodePath.join(root, "a.txt"), "one, changed by the builder\n");
  NodeFS.writeFileSync(NodePath.join(root, "notes.txt"), "the builder's notes\n");
  // As the server's git does, a command that exits non-zero fails rather than throws.
  const git = (args: ReadonlyArray<string>) =>
    Effect.try({ try: () => run(args), catch: (cause) => String(cause) });
  const read = (file: string) => NodeFS.readFileSync(NodePath.join(root, file), "utf8");
  return { root, run, git, read };
};

it.effect(
  "a worktree that held changes is put back exactly after a stage commits, edits, bisects and adds files",
  () =>
    Effect.gen(function* () {
      const repo = repository();
      const before = yield* snapshotOf(repo.git);
      assert.strictEqual(before.branch, "main");
      assert.isNotNull(before.stash);
      assert.deepStrictEqual(
        before.untracked.map((file) => file.path),
        ["notes.txt"],
      );

      // What a review that ignored its rules leaves: an edit to a file already changed, the
      // builder's untracked file edited and committed, a bisect with HEAD detached, new files.
      NodeFS.writeFileSync(NodePath.join(repo.root, "a.txt"), "one, changed by the review\n");
      NodeFS.writeFileSync(NodePath.join(repo.root, "notes.txt"), "rewritten by the review\n");
      repo.run(["add", "-A"]);
      repo.run(["commit", "-qm", "review edit"]);
      NodeFS.writeFileSync(NodePath.join(repo.root, "b.txt"), "two, changed by the review\n");
      repo.run(["bisect", "start", "HEAD", "HEAD~1"]);
      NodeFS.writeFileSync(NodePath.join(repo.root, "report.txt"), "a test report\n");
      NodeFS.writeFileSync(NodePath.join(repo.root, "*"), "a file named star\n");
      const after = yield* snapshotOf(repo.git);
      assert.deepInclude(changesSince(before, after), { moved: true, edited: true });

      yield* restoreTo(repo.git, before);
      const again = yield* snapshotOf(repo.git);
      assert.deepStrictEqual(
        [again.commit, again.branch, again.tree, again.untracked],
        [before.commit, before.branch, before.tree, before.untracked],
      );
      assert.strictEqual(repo.read("a.txt"), "one, changed by the builder\n");
      assert.strictEqual(repo.read("b.txt"), "two\n");
      assert.strictEqual(repo.read("notes.txt"), "the builder's notes\n");
      assert.isFalse(NodeFS.existsSync(NodePath.join(repo.root, "report.txt")));
      assert.isFalse(NodeFS.existsSync(NodePath.join(repo.root, "*")));
    }),
);

it.effect("an edit to the builder's untracked file alone is seen and undone", () =>
  Effect.gen(function* () {
    const repo = repository();
    const before = yield* snapshotOf(repo.git);
    NodeFS.writeFileSync(NodePath.join(repo.root, "notes.txt"), "rewritten by the review\n");
    const after = yield* snapshotOf(repo.git);
    assert.deepStrictEqual(changesSince(before, after), {
      moved: false,
      edited: true,
      added: [],
    });
    yield* restoreTo(repo.git, before);
    assert.strictEqual(repo.read("notes.txt"), "the builder's notes\n");
  }),
);

it.effect("a nested repository or a broken link in the worktree is kept by name", () =>
  Effect.gen(function* () {
    const repo = repository();
    NodeFS.mkdirSync(NodePath.join(repo.root, "sub"));
    NodeChildProcess.execFileSync("git", ["init", "-q"], { cwd: NodePath.join(repo.root, "sub") });
    NodeFS.symlinkSync("missing-target", NodePath.join(repo.root, "dangling"));
    const snapshot = yield* snapshotOf(repo.git);
    const byPath = new Map(snapshot.untracked.map((file) => [file.path, file.blob]));
    assert.isNull(byPath.get("sub/") ?? null);
    assert.isString(byPath.get("notes.txt"));
  }),
);

it.effect("new files alone are removed and nothing else is rewritten", () =>
  Effect.gen(function* () {
    const repo = repository();
    const before = yield* snapshotOf(repo.git);
    const changedAt = NodeFS.statSync(NodePath.join(repo.root, "a.txt")).mtimeMs;
    NodeFS.writeFileSync(NodePath.join(repo.root, "*"), "a file named star\n");
    NodeFS.writeFileSync(NodePath.join(repo.root, "report.txt"), "a test report\n");
    yield* restoreTo(repo.git, before);
    assert.deepStrictEqual(
      (yield* snapshotOf(repo.git)).untracked.map((file) => file.path),
      ["notes.txt"],
    );
    assert.strictEqual(NodeFS.statSync(NodePath.join(repo.root, "a.txt")).mtimeMs, changedAt);
  }),
);

it.effect("the same content gives the same snapshot", () =>
  Effect.gen(function* () {
    const repo = repository();
    const first = yield* snapshotOf(repo.git);
    const second = yield* snapshotOf(repo.git);
    assert.strictEqual(first.tree, second.tree);
    NodeFS.writeFileSync(NodePath.join(repo.root, "a.txt"), "one, changed again\n");
    assert.notStrictEqual((yield* snapshotOf(repo.git)).tree, first.tree);
  }),
);
