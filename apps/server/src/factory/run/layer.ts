import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import type * as Path from "effect/Path";

import type * as GitManager from "../../git/GitManager.ts";
import type * as GitWorkflow from "../../git/GitWorkflowService.ts";
import type { ProcessRunner } from "../../processRunner.ts";
import type * as PullRequests from "../../pullRequest/PullRequestService.ts";
import { WorkflowBuiltIns } from "../../workflows/WorkflowRuntime.ts";
import * as FactoryOutbound from "../containers/FactoryOutbound.ts";
import * as TaskContainers from "../containers/TaskContainers.ts";
import * as FactoryStore from "../FactoryStore.ts";
import * as FactoryTaskFiles from "../FactoryTaskFiles.ts";
import * as FactoryFileStore from "../record/FactoryFileStore.ts";
import * as FactoryRunRecord from "../record/FactoryRunRecord.ts";
import * as FactoryForge from "./FactoryForge.ts";
import * as FactoryRunStore from "./FactoryRunStore.ts";
import { FactoryStepPort } from "./FactoryStepPort.ts";
import { factoryTask } from "./factoryTask.ts";
import * as Port from "./port.ts";
import * as FactoryDefinitions from "../FactoryDefinitions.ts";
import { factoryStarter, FactoryStarterPort } from "../starter/factoryStarterRun.ts";
import * as FactoryBenchStore from "../bench/FactoryBenchStore.ts";
import { factoryBench, factoryBenchNightly } from "../bench/benchWorkflow.ts";
import * as StarterPort from "../starter/starterPort.ts";
import { objectivePlan, ObjectivePlanPort } from "../objectives/objectivePlan.ts";
import * as ObjectivePlanPortLayer from "../objectives/objectivePlanPort.ts";
import * as ObjectiveStore from "../objectives/ObjectiveStore.ts";

/**
 * A file the fake forge keeps its pull requests in, for local walks and scenarios with no
 * forge account. Unset, the factory opens real pull requests through T3's source control.
 */
const fakeForgeFile = process.env.T3CODE_FACTORY_FAKE_FORGE;

const forgeLayer: Layer.Layer<
  FactoryForge.FactoryForge,
  never,
  | GitManager.GitManager
  | GitWorkflow.GitWorkflowService
  | PullRequests.PullRequestService
  | FileSystem.FileSystem
  | Path.Path
  | ProcessRunner
> =
  fakeForgeFile === undefined || fakeForgeFile.length === 0
    ? FactoryForge.layer
    : FactoryForge.layerFake(fakeForgeFile);

/** One set of task containers for task runs and starter drafts, built once. */
const containersLayer = TaskContainers.layer.pipe(Layer.provide(FactoryOutbound.layer));

/** The built-in `factory-task` workflow, handed to the engine at boot (tech-spec 5.1). */
export const FactoryBuiltIns = Layer.effect(
  WorkflowBuiltIns,
  Effect.gen(function* () {
    const port = yield* FactoryStepPort;
    const starter = yield* FactoryStarterPort;
    const benches = yield* FactoryBenchStore.FactoryBenchStore;
    const current = factoryTask(port, 8);
    const bench = factoryBench(benches, current);
    const objectives = yield* ObjectivePlanPort;
    // Older versions stay registered for runs started under them.
    return [
      factoryTask(port, 1),
      factoryTask(port, 2),
      factoryTask(port, 3),
      factoryTask(port, 4),
      factoryTask(port, 5),
      factoryTask(port, 6),
      factoryTask(port, 7),
      current,
      factoryStarter(starter),
      bench,
      factoryBenchNightly(benches, bench),
      objectivePlan(objectives),
    ];
  }),
).pipe(
  Layer.provide(ObjectivePlanPortLayer.layer.pipe(Layer.provide(FactoryDefinitions.layer))),
  Layer.provide(
    StarterPort.layer.pipe(Layer.provide(FactoryDefinitions.layer), Layer.provide(containersLayer)),
  ),
  Layer.provide(
    Port.layer.pipe(
      Layer.provide(FactoryTaskFiles.layer),
      Layer.provide(containersLayer),
      Layer.provide(FactoryRunRecord.layer.pipe(Layer.provideMerge(FactoryFileStore.layer))),
    ),
  ),
  Layer.provide(forgeLayer),
  Layer.provide(FactoryBenchStore.layer),
  Layer.provideMerge(ObjectiveStore.layer),
  Layer.provideMerge(FactoryRunStore.layer),
  Layer.provideMerge(FactoryStore.layer),
);
