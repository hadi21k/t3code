import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ProcessRunner from "../../processRunner.ts";
import { worktreeDiffOf } from "./FactoryChanges.ts";

it.live(
  "lists a worktree's new files by their own paths, in one diff, leaving its index alone",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const real = yield* ProcessRunner.ProcessRunner;
      let spawned = 0;
      const runner = ProcessRunner.ProcessRunner.of({
        run: (input) => Effect.suspend(() => ((spawned += 1), real.run(input))),
      });
      const repo = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-factory-changes-" });
      const git = (...args: Array<string>) =>
        real.run({
          command: "git",
          args: ["-c", "user.name=t", "-c", "user.email=t@t", ...args],
          cwd: repo,
        });
      yield* git("init", "-q", "-b", "main");
      yield* fileSystem.writeFileString(path.join(repo, "a.txt"), "one\n");
      yield* git("add", ".");
      yield* git("commit", "-q", "-m", "init");
      yield* git("checkout", "-q", "-b", "factory/sf-1-a1");
      yield* fileSystem.writeFileString(path.join(repo, "a.txt"), "one\ntwo\n");
      yield* git("commit", "-q", "-am", "work");
      yield* fileSystem.writeFileString(path.join(repo, "new.txt"), "fresh\n");
      yield* fileSystem.makeDirectory(path.join(repo, "dir"));
      yield* fileSystem.writeFileString(path.join(repo, "dir", "café *.txt"), "x\ny\n");
      yield* fileSystem.writeFileString(path.join(repo, 'note "draft".md'), "d\n");
      const indexBefore = yield* fileSystem.readFile(path.join(repo, ".git", "index"));

      const diff = yield* worktreeDiffOf({ runner, fileSystem, path }, repo, "main");

      assert.deepStrictEqual(diff?.numstat.split("\0").filter(Boolean).toSorted(), [
        "1\t0\ta.txt",
        "1\t0\tnew.txt",
        '1\t0\tnote "draft".md',
        "2\t0\tdir/café *.txt",
      ]);
      assert.include(diff?.patch, "+fresh");
      assert.include(diff?.patch, "+two");
      // Its count does not grow with the number of new files.
      assert.equal(spawned, 6);
      assert.deepStrictEqual(
        yield* fileSystem.readFile(path.join(repo, ".git", "index")),
        indexBefore,
      );
      assert.equal(
        (yield* git("status", "--porcelain")).stdout,
        '?? dir/\n?? new.txt\n?? "note \\"draft\\".md"\n',
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(ProcessRunner.layer.pipe(Layer.provideMerge(NodeServices.layer))),
    ),
);

it.live("still lists the new files when git refuses one of them", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const runner = yield* ProcessRunner.ProcessRunner;
    const repo = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-factory-changes-" });
    const git = (cwd: string, ...args: Array<string>) =>
      runner.run({
        command: "git",
        args: ["-c", "user.name=t", "-c", "user.email=t@t", ...args],
        cwd,
      });
    yield* git(repo, "init", "-q", "-b", "main");
    yield* fileSystem.writeFileString(path.join(repo, "a.txt"), "one\n");
    yield* git(repo, "add", ".");
    yield* git(repo, "commit", "-q", "-m", "init");
    yield* fileSystem.writeFileString(path.join(repo, "new.txt"), "fresh\n");
    // A nested repository with no commit makes a batch add fail as a whole.
    yield* fileSystem.makeDirectory(path.join(repo, "nested"));
    yield* git(path.join(repo, "nested"), "init", "-q");

    const diff = yield* worktreeDiffOf({ runner, fileSystem, path }, repo, "main");

    assert.include((diff?.numstat ?? "").split("\0"), "1\t0\tnew.txt");
  }).pipe(
    Effect.scoped,
    Effect.provide(ProcessRunner.layer.pipe(Layer.provideMerge(NodeServices.layer))),
  ),
);
