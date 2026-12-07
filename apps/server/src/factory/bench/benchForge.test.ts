// @effect-diagnostics nodeBuiltinImport:off - the test sets up a real repository and remote.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProjectId } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ProcessRunner from "../../processRunner.ts";
import * as FactoryForge from "../run/FactoryForge.ts";

const git = (args: ReadonlyArray<string>, cwd: string) =>
  NodeChildProcess.spawnSync("git", args, { cwd, encoding: "utf8" }).stdout.trim();

it.effect(
  "a benchmark's run gets the local forge: it commits in the worktree and pushes nothing anywhere",
  () =>
    Effect.gen(function* () {
      const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-bench-forge-"));
      const remote = NodePath.join(root, "remote.git");
      const work = NodePath.join(root, "work");
      git(["init", "-q", "--bare", remote], root);
      git(["clone", "-q", remote, work], root);
      git(
        [
          "-c",
          "user.name=t",
          "-c",
          "user.email=t@t",
          "commit",
          "-q",
          "--allow-empty",
          "-m",
          "base",
        ],
        work,
      );
      git(["push", "-q", "origin", "HEAD:refs/heads/main"], work);
      git(["checkout", "-q", "-b", "factory/sf-1000001-a1"], work);
      NodeFS.writeFileSync(NodePath.join(work, "change.txt"), "the candidate's work\n");
      const before = git(["ls-remote", remote], root);

      const local = yield* FactoryForge.makeFake(null);
      const real = { ...local };
      assert.strictEqual(FactoryForge.forgeOf(undefined, { real, local }), real);
      assert.strictEqual(FactoryForge.forgeOf({ attemptId: "a" }, { real, local }), local);
      const opened = yield* local.open({
        projectId: ProjectId.make("project-1"),
        actionId: "a-1",
        round: 0,
        worktree: work,
        branch: "factory/sf-1000001-a1",
        baseBranch: "main",
        title: "SF-1000001 Benchmark",
        body: "",
        draft: false,
        existing: null,
      });

      assert.match(opened.url, /^https:\/\/forge\.invalid\//);
      assert.equal(git(["log", "-1", "--format=%s"], work), "SF-1000001 Benchmark");
      assert.equal(git(["ls-remote", remote], root), before);
      NodeFS.rmSync(root, { recursive: true, force: true });
    }).pipe(Effect.provide(ProcessRunner.layer.pipe(Layer.provideMerge(NodeServices.layer)))),
);
