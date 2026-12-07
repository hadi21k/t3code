// @effect-diagnostics nodeBuiltinImport:off -- a project's git store is laid out on disk.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../../config.ts";
import { ProcessRunner, type ProcessRunInput } from "../../processRunner.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { FactoryOutbound } from "./FactoryOutbound.ts";
import * as TaskContainerRegistry from "./TaskContainerRegistry.ts";
import * as TaskContainers from "./TaskContainers.ts";

/** A Docker engine that answers every command and remembers which containers exist. */
const scriptedDocker = () => {
  const calls: Array<ReadonlyArray<string>> = [];
  const containers = new Set<string>();
  const ok = (stdout = "") =>
    Effect.succeed({ stdout, stderr: "", code: 0, timedOut: false } as never);
  const run = (input: ProcessRunInput) => {
    const args = input.args;
    if (input.command !== "docker") return ok();
    calls.push(args);
    const name = args.at(-1) ?? "";
    if (args[0] === "container" && args[1] === "inspect") {
      if (!containers.has(name)) {
        return Effect.succeed({ stdout: "", stderr: "No such container", code: 1 } as never);
      }
      return ok(`true\t4242\t2026-12-03T10:00:00Z\ttask-1\t${worktree}\n`);
    }
    if (args[0] === "image" && args[1] === "inspect") return ok("sha256:0123abcd\n");
    if (args[0] === "run" && args[1] === "--detach") {
      containers.add(args[args.indexOf("--name") + 1] ?? "");
    }
    if (args[0] === "rm") for (const target of args.slice(2)) containers.delete(target);
    return ok();
  };
  return { calls, containers, run };
};

// A project whose git store lists the task's worktree, as `git worktree add` leaves it.
const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-task-containers-"));
const project = NodePath.join(root, "project");
const worktree = NodePath.join(root, "worktrees", "sh-1");
NodeFS.mkdirSync(NodePath.join(project, ".git", "worktrees", "sh-1"), { recursive: true });
NodeFS.mkdirSync(NodePath.join(project, ".git", "objects"), { recursive: true });
NodeFS.mkdirSync(worktree, { recursive: true });
NodeFS.writeFileSync(
  NodePath.join(project, ".git", "worktrees", "sh-1", "gitdir"),
  `${NodePath.join(worktree, ".git")}\n`,
);
NodeFS.writeFileSync(
  NodePath.join(worktree, ".git"),
  `gitdir: ${NodePath.join(project, ".git", "worktrees", "sh-1")}\n`,
);

const layerOf = (docker: ReturnType<typeof scriptedDocker>) =>
  TaskContainers.layer.pipe(
    Layer.provideMerge(TaskContainerRegistry.layer),
    Layer.provide(Layer.mock(FactoryOutbound)({ record: () => Effect.void })),
    Layer.provide(Layer.mock(ProcessRunner)({ run: docker.run })),
    Layer.provide(ServerSettings.layerTest({ factorySealedInstance: true })),
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-task-containers-" })),
    Layer.provide(
      ConfigProvider.layer(
        ConfigProvider.fromUnknown({
          DOCKER_HOST: `unix://${NodePath.join(root, "engine.sock")}`,
          T3CODE_FACTORY_TASK_IMAGE: "registry.example/t3code-server:sha-1",
          HOME: NodePath.join(root, "home"),
        }),
      ),
    ),
    Layer.provide(NodeServices.layer),
  );

const entering = (runId: string) => ({
  taskId: "task-1",
  runId,
  stage: "build",
  kind: "agent" as const,
  projectRoot: project,
  worktree,
  readOnly: [],
});

const check = { command: "true", cwd: worktree, env: {}, timeoutSeconds: 10 };

it.effect("a task's container is made when its first process starts, never by a replay", () => {
  const docker = scriptedDocker();
  return Effect.gen(function* () {
    const containers = yield* TaskContainers.TaskContainers;
    // A replayed run enters every stage it passed: none of that reaches the engine.
    for (const stage of ["specification", "build", "review"]) {
      assert.isTrue(yield* containers.enter({ ...entering("run-1"), stage }));
    }
    yield* containers.pause("task-1");
    // At most the registry's one look at what the engine holds; no container is made or stopped.
    assert.deepStrictEqual(
      docker.calls.filter((args) => args[0] !== "ps"),
      [],
    );
    yield* containers.run(check);
    assert.isTrue(docker.containers.has("t3-factory-task-1"));
    const made = docker.calls.filter((args) => args[0] === "run" && args[1] === "--detach");
    assert.strictEqual(made.length, 1);
    // A home of its own, with the server's Claude settings read-only.
    assert.include(
      made[0]?.join(" ") ?? "",
      `${NodePath.join(root, "home")}/.claude/settings.json:ro`,
    );
    yield* containers.run(check);
    assert.strictEqual(
      docker.calls.filter((args) => args[0] === "run" && args[1] === "--detach").length,
      1,
    );
  }).pipe(Effect.provide(layerOf(docker)), Effect.scoped);
});

it.effect("a run that has ended never gets its task's container back", () => {
  const docker = scriptedDocker();
  return Effect.gen(function* () {
    const containers = yield* TaskContainers.TaskContainers;
    assert.isTrue(yield* containers.enter(entering("run-1")));
    yield* containers.run(check);
    assert.isTrue(docker.containers.has("t3-factory-task-1"));
    yield* containers.remove("task-1", "run-1");
    assert.isFalse(docker.containers.has("t3-factory-task-1"));
    // The cancelled run's body may still be unwinding and reach its next stage.
    const late = yield* containers.enter(entering("run-1")).pipe(Effect.flip);
    assert.include(late.message, "the run has ended");
    assert.isFalse(docker.containers.has("t3-factory-task-1"));
    // The task's next run gets a container of its own.
    assert.isTrue(yield* containers.enter(entering("run-2")));
    yield* containers.run(check);
    assert.isTrue(docker.containers.has("t3-factory-task-1"));
  }).pipe(Effect.provide(layerOf(docker)), Effect.scoped);
});

it.effect(
  "a benchmark's agents are asked to stop before its container stops or goes; a task's are not",
  () => {
    const docker = scriptedDocker();
    const asksFirst = (verb: "rm" | "stop") => {
      const end = docker.calls.findIndex((args) => args[0] === verb);
      const ask = docker.calls.findIndex(
        (args) => args[0] === "exec" && args.some((arg) => arg.includes("kill -TERM")),
      );
      return ask !== -1 && end !== -1 && ask < end;
    };
    return Effect.gen(function* () {
      const containers = yield* TaskContainers.TaskContainers;
      yield* containers.enter(entering("run-1"));
      yield* containers.run(check);
      yield* containers.pause("task-1");
      assert.isFalse(asksFirst("stop"));
      yield* containers.run(check);
      yield* containers.remove("task-1", "run-1");
      assert.isFalse(asksFirst("rm"));

      docker.calls.length = 0;
      yield* containers.enter({ ...entering("run-2"), local: true });
      yield* containers.run(check);
      // A run's work ends before it is graded: its container stops, then goes.
      yield* containers.pause("task-1");
      assert.isTrue(asksFirst("stop"));
      docker.calls.length = 0;
      yield* containers.run(check);
      yield* containers.remove("task-1", "run-2");
      assert.isTrue(asksFirst("rm"));
    }).pipe(Effect.provide(layerOf(docker)), Effect.scoped);
  },
);
