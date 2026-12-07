import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  FactoryRequestError as FactoryRequestErrorClass,
  FactoryRequestId,
  FactoryTaskId,
  type FactoryRequestError,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as FactoryBoard from "./FactoryBoard.ts";
import * as FactoryDefinitions from "./FactoryDefinitions.ts";
import * as FactoryRpc from "./FactoryRpc.ts";
import * as FactoryStore from "./FactoryStore.ts";
import * as FactoryTasks from "./FactoryTasks.ts";
import * as FactoryRunRecord from "./record/FactoryRunRecord.ts";
import * as FactoryChanges from "./run/FactoryChanges.ts";
import * as FactoryRuns from "./run/FactoryRuns.ts";
import * as FactoryBenchStore from "./bench/FactoryBenchStore.ts";
import * as FactoryObjectives from "./objectives/FactoryObjectives.ts";
import * as ObjectiveStore from "./objectives/ObjectiveStore.ts";
import * as Workflows from "../workflows/Workflows.ts";

const AT = "2026-01-01T00:00:00.000Z";
const session = { sessionId: "session-1" };

const setup = Effect.fn("setup")(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-factory-rpc-" });
  const database = NodeSqliteClient.layer({ filename: path.join(home, "state.sqlite") });
  const calls = { cancels: 0 };
  const mocks = Layer.mergeAll(
    Layer.succeed(ServerSettings.ServerSettingsService, {
      getSettings: Effect.succeed({ factoryEnabled: true }),
    } as never),
    Layer.succeed(ProjectStore.ProjectStoreV2, {} as never),
    Layer.succeed(FactoryDefinitions.FactoryDefinitions, {} as never),
    Layer.succeed(FactoryTasks.FactoryTasks, {} as never),
    Layer.succeed(FactoryBoard.FactoryBoard, {} as never),
    Layer.succeed(FactoryChanges.FactoryChanges, {} as never),
    Layer.succeed(FactoryRunRecord.FactoryRunRecord, {} as never),
    Layer.succeed(Workflows.Workflows, {} as never),
    Layer.succeed(FactoryBenchStore.FactoryBenchStore, {} as never),
    Layer.succeed(FactoryRuns.FactoryRuns, {
      // A task already off its run refuses, as the real cancel does.
      cancel: (_taskId: string, _session: unknown, requestId: string) =>
        requestId === "req-1"
          ? Effect.sync(() => {
              calls.cancels += 1;
            })
          : Effect.fail(
              new FactoryRequestErrorClass({
                reason: "move-refused",
                message: "This task is not running.",
              }),
            ),
    } as never),
  );
  const services = FactoryRpc.layerForTest.pipe(
    Layer.provide(mocks),
    // Objectives are tested on their own; cancelling a task never reaches them.
    Layer.provide(
      Layer.succeed(FactoryObjectives.FactoryObjectives, {
        command: () => Effect.die("not used"),
      } as never),
    ),
    Layer.provideMerge(ObjectiveStore.layer),
    Layer.provideMerge(FactoryStore.layer),
    Layer.provideMerge(database),
  );
  return { services, calls };
});

const cancel = (requestId: string, taskId = "task-1") => ({
  requestId: FactoryRequestId.make(requestId),
  taskId: FactoryTaskId.make(taskId),
});

it.effect(
  "a retried cancel replays its first ack without cancelling again, and a changed payload under its id is refused",
  () =>
    Effect.gen(function* () {
      const { services, calls } = yield* setup();
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const store = yield* FactoryStore.FactoryStore;
        yield* store.ready;
        yield* sql`INSERT INTO factory_projects (project_id, task_prefix, created_at, updated_at) VALUES ('project-1', 'SF', ${AT}, ${AT})`;
        yield* sql`INSERT INTO factory_tasks (task_id, project_id, number, title, priority, repository, base_branch, state, created_at, updated_at) VALUES ('task-1', 'project-1', 1, 'Export', 'normal', 'shop', 'main', 'backlog', ${AT}, ${AT})`;
        const rpc = yield* FactoryRpc.FactoryRpc;
        const first = yield* rpc.cancelTask(cancel("req-1"), session);
        assert.isFalse(first.replayed);
        const again = yield* rpc.cancelTask(cancel("req-1"), session);
        assert.deepStrictEqual(again, { ...first, replayed: true });
        assert.equal(calls.cancels, 1);
        const reused = yield* Effect.flip(rpc.cancelTask(cancel("req-1", "task-2"), session));
        assert.equal((reused as FactoryRequestError).reason, "request-reused");
        assert.equal(calls.cancels, 1);
        // A first send that changed the task but never wrote its receipt (still waiting on the
        // engine, or interrupted): its retry finds the task moved, and answers from the change.
        yield* sql`INSERT INTO factory_task_events (project_id, task_id, dedupe_key, kind, actor, data_json, at) VALUES ('project-1', 'task-1', 'cmd:req-2', 'run.cancelled', 'owner', '{}', ${AT})`;
        const retried = yield* rpc.cancelTask(cancel("req-2"), session);
        assert.isTrue(retried.replayed);
        const fresh = yield* Effect.flip(rpc.cancelTask(cancel("req-3"), session));
        assert.equal((fresh as FactoryRequestError).reason, "move-refused");
      }).pipe(Effect.provide(services));
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);
