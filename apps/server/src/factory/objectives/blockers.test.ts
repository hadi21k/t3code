import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ProcessRunner from "../../processRunner.ts";
import { diffBaseOf, remoteBaseOf, startOnBlockers } from "./blockers.ts";

const IDENTITY = { name: "Test", email: "test@example.invalid" };

/** A repository with `main` and one branch per blocker, each adding or changing one file. */
const repository = Effect.fn("repository")(function* (
  blockers: Record<string, { readonly file: string; readonly text: string }>,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const runner = yield* ProcessRunner.ProcessRunner;
  const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-factory-blockers-" });
  const git = (cwd: string, ...args: Array<string>) =>
    runner
      .run({
        command: "git",
        args: ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args],
        cwd,
      })
      .pipe(
        Effect.tap((out) => Effect.sync(() => assert.strictEqual(Number(out.code), 0, out.stderr))),
      );
  yield* git(root, "init", "-q", "-b", "main");
  yield* fileSystem.writeFileString(path.join(root, "shared.txt"), "base\n");
  yield* git(root, "add", "-A");
  yield* git(root, "commit", "-q", "-m", "base");
  for (const [branch, change] of Object.entries(blockers)) {
    yield* git(root, "checkout", "-q", "-b", branch, "main");
    yield* fileSystem.writeFileString(path.join(root, change.file), change.text);
    yield* git(root, "add", "-A");
    yield* git(root, "commit", "-q", "-m", branch);
  }
  yield* git(root, "checkout", "-q", "main");
  const worktree = path.join(root, "..", `${path.basename(root)}-task`);
  yield* git(root, "worktree", "add", "-q", "-b", "factory/sf-3-a1", worktree, "main");
  return { worktree, fileSystem, path, runner };
});

const services = ProcessRunner.layer.pipe(Layer.provideMerge(NodeServices.layer));

it.effect("a task's new branch starts with the work of every task it waits on", () =>
  Effect.gen(function* () {
    const { worktree, fileSystem, path, runner } = yield* repository({
      "factory/sf-1-a1": { file: "counts.txt", text: "counts\n" },
      "factory/sf-2-a1": { file: "docs.txt", text: "docs\n" },
    });
    const started = yield* startOnBlockers(
      runner,
      worktree,
      ["factory/sf-1-a1", "factory/sf-2-a1"],
      IDENTITY,
    );
    assert.deepStrictEqual(started, {
      merged: ["factory/sf-1-a1", "factory/sf-2-a1"],
      stopped: null,
    });
    assert.strictEqual(
      yield* fileSystem.readFileString(path.join(worktree, "counts.txt")),
      "counts\n",
    );
    assert.strictEqual(yield* fileSystem.readFileString(path.join(worktree, "docs.txt")), "docs\n");
    // Done again, as a retry does, it merges nothing twice.
    assert.deepStrictEqual(
      yield* startOnBlockers(runner, worktree, ["factory/sf-1-a1", "factory/sf-2-a1"], IDENTITY),
      { merged: [], stopped: null },
    );
    // A blocker whose branch the repository lacks stops the start rather than being skipped.
    assert.deepStrictEqual(
      yield* startOnBlockers(runner, worktree, ["factory/sf-9-a1"], IDENTITY),
      { merged: [], stopped: { branch: "factory/sf-9-a1", why: "missing" } },
    );
  }).pipe(Effect.scoped, Effect.provide(services)),
);

it.effect("blockers whose work conflicts are named, and the worktree is left clean", () =>
  Effect.gen(function* () {
    const { worktree, fileSystem, path, runner } = yield* repository({
      "factory/sf-1-a1": { file: "shared.txt", text: "one\n" },
      "factory/sf-2-a1": { file: "shared.txt", text: "two\n" },
    });
    const started = yield* startOnBlockers(
      runner,
      worktree,
      ["factory/sf-1-a1", "factory/sf-2-a1"],
      IDENTITY,
    );
    assert.deepStrictEqual(started, {
      merged: ["factory/sf-1-a1"],
      stopped: { branch: "factory/sf-2-a1", why: "conflict" },
    });
    assert.strictEqual(
      yield* fileSystem.readFileString(path.join(worktree, "shared.txt")),
      "one\n",
    );
    const status = yield* runner.run({
      command: "git",
      args: ["status", "--porcelain"],
      cwd: worktree,
    });
    assert.strictEqual(status.stdout.trim(), "");
  }).pipe(Effect.scoped, Effect.provide(services)),
);

it.effect(
  "a base with a remote starts from the remote's base, which holds the squash-merged work",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const runner = yield* ProcessRunner.ProcessRunner;
      const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-factory-remote-" });
      const git = (cwd: string, ...args: Array<string>) =>
        runner.run({
          command: "git",
          args: ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args],
          cwd,
        });
      const forge = path.join(home, "forge.git");
      const checkout = path.join(home, "checkout");
      const other = path.join(home, "other");
      yield* git(home, "init", "-q", "--bare", "-b", "main", forge);
      yield* git(home, "clone", "-q", forge, checkout);
      yield* fileSystem.writeFileString(path.join(checkout, "a.txt"), "a\n");
      yield* git(checkout, "add", "-A");
      yield* git(checkout, "commit", "-q", "-m", "base");
      yield* git(checkout, "push", "-q", "origin", "main");
      // The forge squash-merges a blocker: a commit on its main the checkout has not fetched.
      yield* git(home, "clone", "-q", forge, other);
      yield* fileSystem.writeFileString(path.join(other, "b.txt"), "b\n");
      yield* git(other, "add", "-A");
      yield* git(other, "commit", "-q", "-m", "squashed blocker");
      yield* git(other, "push", "-q", "origin", "main");

      assert.strictEqual(yield* remoteBaseOf(runner, checkout, "main"), "origin/main");
      const fetched = yield* git(checkout, "show", "origin/main:b.txt");
      assert.strictEqual(fetched.stdout, "b\n");
      assert.isNull(yield* remoteBaseOf(runner, checkout, "no-such-branch"));
    }).pipe(Effect.scoped, Effect.provide(services)),
);

it("a task that started from the remote's base is measured against it", () => {
  assert.strictEqual(diffBaseOf("origin/main", "main"), "origin/main");
  assert.strictEqual(diffBaseOf("merged", "main"), "main");
  assert.strictEqual(diffBaseOf("", "main"), "main");
});
