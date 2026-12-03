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
    if (input.command !== "docker") return ok("/data/projects/shop/.git\n");
    calls.push(args);
    const name = args.at(-1) ?? "";
    if (args[0] === "container" && args[1] === "inspect") {
      if (!containers.has(name)) {
        return Effect.succeed({ stdout: "", stderr: "No such container", code: 1 } as never);
      }
      return ok(args.includes("{{.State.Pid}}") ? "4242\n" : "true\n");
    }
    if (args[0] === "run" && args[1] === "--detach") {
      containers.add(args[args.indexOf("--name") + 1] ?? "");
    }
    if (args[0] === "rm") containers.delete(name);
    return ok();
  };
  return { calls, containers, run };
};

const layerOf = (docker: ReturnType<typeof scriptedDocker>) =>
  TaskContainers.layer.pipe(
    Layer.provide(TaskContainerRegistry.layer),
    Layer.provide(Layer.mock(FactoryOutbound)({ record: () => Effect.void })),
    Layer.provide(Layer.mock(ProcessRunner)({ run: docker.run })),
    Layer.provide(ServerSettings.layerTest({ factorySealedInstance: true })),
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-task-containers-" })),
    Layer.provide(
      ConfigProvider.layer(
        ConfigProvider.fromUnknown({
          DOCKER_HOST: "unix:///tmp/t3-task-containers-test/docker.sock",
          T3CODE_FACTORY_TASK_IMAGE: "registry.example/t3code-server:sha-1",
          HOME: "/data/home",
        }),
      ),
    ),
    Layer.provide(NodeServices.layer),
  );

const enter = (runId: string) => ({
  taskId: "task-1",
  runId,
  stage: "build",
  kind: "agent" as const,
  worktree: process.cwd(),
  readOnly: [],
});

it.effect("a run that has ended never gets its task's container back", () => {
  const docker = scriptedDocker();
  return Effect.gen(function* () {
    const containers = yield* TaskContainers.TaskContainers;
    assert.isTrue(yield* containers.enter(enter("run-1")));
    assert.isTrue(docker.containers.has("t3-factory-task-1"));
    yield* containers.remove("task-1", "run-1");
    assert.isFalse(docker.containers.has("t3-factory-task-1"));
    // The cancelled run's body may still be unwinding and reach its next stage.
    const late = yield* containers.enter(enter("run-1")).pipe(Effect.flip);
    assert.include(late.message, "the run has ended");
    assert.isFalse(docker.containers.has("t3-factory-task-1"));
    // The task's next run gets a container of its own.
    assert.isTrue(yield* containers.enter(enter("run-2")));
    assert.isTrue(docker.containers.has("t3-factory-task-1"));
  }).pipe(Effect.provide(layerOf(docker)), Effect.scoped);
});
