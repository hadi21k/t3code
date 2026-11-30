import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as Workflows from "../../workflows/Workflows.ts";
import { factoryTaskDetailOf } from "../factoryCards.ts";
import { checkFactoryDefinition } from "../FactoryDefinition.ts";
import * as FactoryDefinitions from "../FactoryDefinitions.ts";
import * as FactoryStore from "../FactoryStore.ts";
import { FACTORY_WORKFLOW } from "./factoryTask.ts";
import * as FactoryRunStore from "./FactoryRunStore.ts";
import * as FactoryRuns from "./FactoryRuns.ts";
import { holdsSlot } from "./FactoryRuns.ts";
import * as FactoryRunView from "./FactoryRunView.ts";

const encoder = new TextEncoder();
const AT = "2026-01-01T00:00:00.000Z";
const FILES: Record<string, string> = {
  "factory.yaml": "format: 1\nworkflow: default\ncoordinator:\n  agent: coordinator\n",
  "workflows/default.yaml":
    "start: build\nstages:\n  build:\n    kind: agent\n    agent: builder\n    next: [pr]\n  pr:\n    kind: pr\n    next: [build]\n",
  "agents/builder.md": "---\ndescription: Builds.\n---\n\nBuild it.\n",
  "agents/coordinator.md": "---\ndescription: Picks.\n---\n\nPick.\n",
};
const checked = checkFactoryDefinition(
  Object.entries(FILES).map(([path, text]) => ({ path, bytes: encoder.encode(text) })),
);

interface FakeRun {
  status: string;
  detail: string | null;
  endedAt?: string | null;
  steps?: ReadonlyArray<{ kind: string; status: string; threadId: string | null }>;
}

/** `FactoryRuns` over a real factory database, with the engine, settings and projections played. */
const setup = Effect.fn("setup")(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-factory-runs-" });
  const database = NodeSqliteClient.layer({ filename: path.join(home, "state.sqlite") });
  const stores = FactoryRunStore.layer.pipe(
    Layer.provideMerge(FactoryStore.layer),
    Layer.provideMerge(database),
  );

  const limit = { value: 1 };
  const settingsReads = { count: 0, reconciled: Deferred.makeUnsafe<void>() };
  const engineRuns = new Map<string, FakeRun>();
  const startedRuns: Array<string> = [];
  const dispatched = yield* Queue.unbounded<{
    readonly requestId: string;
    readonly decision: string;
  }>();
  const domainEvents = yield* Queue.unbounded<unknown>();
  const shells = new Map<string, unknown>();
  const requests = new Map<string, unknown>();
  const records = new Map<string, ReadonlyArray<unknown>>();
  const questions: Array<unknown> = [];
  const cancelled: Array<string> = [];
  const answered: Array<string> = [];
  const engineReads = { get: 0, questions: 0 };
  const watch = yield* Queue.unbounded<unknown>();

  const fakes = Layer.mergeAll(
    Layer.succeed(ServerSettings.ServerSettingsService, {
      getSettings: Effect.sync(() => {
        // The second read is the scheduler's first, which follows the startup reconcile.
        settingsReads.count += 1;
        if (settingsReads.count === 2) Deferred.doneUnsafe(settingsReads.reconciled, Effect.void);
        return { factoryEnabled: true, factoryMaxConcurrentRuns: limit.value };
      }),
      subscribeChanges: Effect.succeed(Stream.empty),
    } as never),
    Layer.succeed(FactoryDefinitions.FactoryDefinitions, {
      read: () =>
        Effect.succeed({
          current: { hash: checked.hash },
          diskHash: checked.hash,
          files: Object.entries(FILES).map(([filePath, content]) => ({ path: filePath, content })),
        }),
    } as never),
    Layer.succeed(ProjectStore.ProjectStoreV2, {
      get: () => Effect.succeedSome({ title: "Shop", workspaceRoot: "/work/shop" }),
    } as never),
    Layer.succeed(Orchestrator.OrchestratorV2, {
      dispatch: (command: { readonly requestId: string; readonly decision: string }) =>
        Queue.offer(dispatched, command),
      streamDomainEvents: Stream.fromQueue(domainEvents),
    } as never),
    Layer.succeed(ProjectionStore.ProjectionStoreV2, {
      getThreadShell: (threadId: string) => Effect.succeed(shells.get(threadId) ?? null),
      getRuntimeRequest: (threadId: string, requestId: string) =>
        Effect.succeed(requests.get(`${threadId}:${requestId}`) ?? null),
      getThreadRecords: (threadId: string) =>
        Effect.succeed({ runtimeRequests: records.get(threadId) ?? [] }),
    } as never),
    Layer.succeed(Workflows.Workflows, {
      get: (runId: string) => {
        engineReads.get += 1;
        const run = engineRuns.get(runId);
        return run === undefined
          ? Effect.fail("no such run" as const)
          : Effect.succeed({
              run: { status: run.status, detail: run.detail, endedAt: run.endedAt ?? null },
              steps: run.steps ?? [],
            });
      },
      start: () =>
        Effect.sync(() => {
          const runId = `run-${startedRuns.length + 1}`;
          startedRuns.push(runId);
          engineRuns.set(runId, { status: "running", detail: null });
          return { runId };
        }),
      questions: Effect.sync(() => {
        engineReads.questions += 1;
        return questions;
      }),
      watch: Stream.fromQueue(watch),
      cancel: (runId: string) => Effect.sync(() => void cancelled.push(runId)),
      answer: (_runId: string, question: string) => Effect.sync(() => void answered.push(question)),
      resume: () => Effect.void,
    } as never),
  );
  const services = Layer.mergeAll(FactoryRuns.layer, FactoryRunView.layer).pipe(
    Layer.provideMerge(stores),
    Layer.provide(fakes),
  );

  /** A project with the setup as its current version, and its tasks (`state`, `priority`). */
  const seed = Effect.fn("seed")(function* (
    projectId: string,
    tasks: ReadonlyArray<{
      readonly id: string;
      readonly priority: string;
      readonly state: "ready" | "started" | "backlog";
      readonly runId?: string;
      readonly attempt?: number;
      readonly finishedAt?: string;
    }>,
  ) {
    const sql = yield* SqlClient.SqlClient;
    const store = yield* FactoryStore.FactoryStore;
    yield* store.ready;
    const content = JSON.stringify(checked.content);
    yield* sql`INSERT INTO factory_projects (project_id, task_prefix, current_definition_hash, created_at, updated_at) VALUES (${projectId}, 'SF', ${checked.hash}, ${AT}, ${AT})`;
    yield* sql`INSERT INTO factory_definition_versions (project_id, hash, ordinal, format, dirty, content_json, commands_hash, created_at) VALUES (${projectId}, ${checked.hash}, 1, 1, 0, ${content}, ${checked.commandsHash}, ${AT})`;
    for (const [index, task] of tasks.entries()) {
      const ran = task.runId !== undefined || task.state === "started";
      yield* sql`INSERT INTO factory_tasks (task_id, project_id, number, title, priority, repository, base_branch, state, run_id, attempt, definition_hash, started_at, finished_at, ready_at, created_at, updated_at) VALUES (${task.id}, ${projectId}, ${index + 1}, 'Export', ${task.priority}, 'shop', 'main', ${task.state}, ${task.runId ?? null}, ${task.attempt ?? (ran ? 1 : 0)}, ${ran ? checked.hash : null}, ${ran ? AT : null}, ${task.finishedAt ?? null}, ${AT}, ${AT}, ${AT})`;
    }
  });

  /** A task event as a past run left it. */
  const event = (taskId: string, runId: string | null, kind: string, data: unknown = {}) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const [row] = yield* sql<{
        readonly project_id: string;
      }>`SELECT project_id FROM factory_tasks WHERE task_id = ${taskId}`;
      const [count] = yield* sql<{
        readonly n: number;
      }>`SELECT count(*) AS n FROM factory_task_events WHERE task_id = ${taskId}`;
      yield* sql`INSERT INTO factory_task_events (project_id, task_id, run_id, dedupe_key, kind, actor, data_json, at) VALUES (${row!.project_id}, ${taskId}, ${runId}, ${`seed:${count!.n}`}, ${kind}, 'engine', ${JSON.stringify(data)}, ${AT})`;
    });

  const eventKinds = (taskId: string) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return (yield* sql<{
        readonly kind: string;
      }>`SELECT kind FROM factory_task_events WHERE task_id = ${taskId} ORDER BY seq`).map(
        (row) => row.kind,
      );
    });

  const stateOf = (taskId: string) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const [row] = yield* sql<{
        readonly state: string;
      }>`SELECT state FROM factory_tasks WHERE task_id = ${taskId}`;
      return row?.state;
    });

  return {
    services,
    limit,
    settingsReads,
    engineRuns,
    startedRuns,
    dispatched,
    domainEvents,
    shells,
    requests,
    records,
    questions,
    cancelled,
    answered,
    engineReads,
    watch,
    seed,
    event,
    eventKinds,
    stateOf,
  };
});

const run = <A, E>(
  effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | import("effect/Scope").Scope>,
) => effect.pipe(Effect.provide(NodeServices.layer), Effect.scoped);

it.effect("a task whose run is missing at startup is flagged once, and not left to run", () =>
  run(
    Effect.gen(function* () {
      const harness = yield* setup();
      yield* Effect.gen(function* () {
        yield* harness.seed("project-1", [
          { id: "task-1", priority: "normal", state: "started", runId: "run-gone" },
        ]);
        const factoryRuns = yield* FactoryRuns.FactoryRuns;
        yield* factoryRuns.start;
        yield* Deferred.await(harness.settingsReads.reconciled);
        assert.deepStrictEqual(yield* harness.eventKinds("task-1"), ["run.reconciled"]);
        // The task stays started, with no run, until the owner resumes it.
        assert.equal(yield* harness.stateOf("task-1"), "started");
        assert.equal(harness.startedRuns.length, 0);
      }).pipe(Effect.provide(harness.services));
    }),
  ),
);

it.effect("with one run slot, the higher priority of two projects starts first", () =>
  run(
    Effect.gen(function* () {
      const harness = yield* setup();
      yield* Effect.gen(function* () {
        yield* harness.seed("project-a", [{ id: "task-a", priority: "normal", state: "ready" }]);
        yield* harness.seed("project-b", [{ id: "task-b", priority: "high", state: "ready" }]);
        const factoryRuns = yield* FactoryRuns.FactoryRuns;
        yield* factoryRuns.tick;
        assert.equal(yield* harness.stateOf("task-b"), "started");
        assert.equal(yield* harness.stateOf("task-a"), "ready");
        assert.deepStrictEqual(harness.startedRuns, ["run-1"]);
      }).pipe(Effect.provide(harness.services));
    }),
  ),
);

it.effect("a task whose stage has helpers at work holds one run slot, however many helpers", () =>
  run(
    Effect.gen(function* () {
      const harness = yield* setup();
      yield* Effect.gen(function* () {
        // Helpers are subagents inside the stage's one thread: the run is still one agent step.
        harness.engineRuns.set("run-0", { status: "waiting", detail: "agent stage:build:1" });
        yield* harness.seed("project-1", [
          { id: "task-0", priority: "normal", state: "started", runId: "run-0" },
          { id: "task-1", priority: "urgent", state: "ready" },
        ]);
        const factoryRuns = yield* FactoryRuns.FactoryRuns;
        yield* factoryRuns.tick;
        assert.equal(yield* harness.stateOf("task-1"), "ready");
        harness.limit.value = 2;
        yield* factoryRuns.tick;
        assert.equal(yield* harness.stateOf("task-1"), "started");
        assert.deepStrictEqual(harness.startedRuns, ["run-1"]);
        // A run waiting on the owner, a timer or a gate holds none.
        assert.isFalse(holdsSlot({ status: "waiting", detail: "gate:approve:1" }));
        assert.isTrue(holdsSlot({ status: "waiting", detail: "agent stage:build:1" }));
      }).pipe(Effect.provide(harness.services));
    }),
  ),
);

const permissionEvent = (threadId: string, requestId: string) => ({
  type: "runtime-request.updated",
  threadId,
  payload: { id: requestId },
});

it.effect(
  "a read-only stage's write request is declined once however often it is seen, and no other request is",
  () =>
    run(
      Effect.gen(function* () {
        const harness = yield* setup();
        yield* Effect.gen(function* () {
          yield* harness.seed("project-1", [
            { id: "task-1", priority: "normal", state: "started", runId: "run-1" },
          ]);
          const origin = (step: string) => ({ workflow: FACTORY_WORKFLOW, runId: "run-1", step });
          harness.shells.set("t-write", {
            workflowRun: origin("agent:build:1"),
            interactionMode: "default",
          });
          harness.shells.set("t-plan", {
            workflowRun: origin("agent:review:1"),
            interactionMode: "plan",
          });
          harness.shells.set("t-other", {
            workflowRun: { workflow: "someone-elses", runId: "run-1", step: "agent:build:1" },
            interactionMode: "plan",
          });
          for (const thread of ["t-write", "t-plan", "t-other"]) {
            harness.requests.set(`${thread}:r1`, { status: "pending", kind: "command" });
          }
          const factoryRuns = yield* FactoryRuns.FactoryRuns;
          yield* factoryRuns.start;
          // In order: a thread the factory did not launch, a stage that may write, then the
          // read-only stage, seen twice (as after a restart).
          for (const thread of ["t-other", "t-write", "t-plan", "t-plan"]) {
            yield* Queue.offer(harness.domainEvents, permissionEvent(thread, "r1"));
          }
          const first = yield* Queue.take(harness.dispatched);
          const again = yield* Queue.take(harness.dispatched);
          assert.deepStrictEqual([first.decision, again.decision], ["decline", "decline"]);
          const kinds = yield* harness.eventKinds("task-1");
          assert.equal(kinds.filter((kind) => kind === "permission.refused").length, 1);
          // The writing stage's request was shown to the owner instead of declined.
          assert.equal(kinds.filter((kind) => kind === "permission.asked").length, 1);
          assert.equal(Option.isNone(yield* Queue.poll(harness.dispatched)), true);
        }).pipe(Effect.provide(harness.services));
      }),
    ),
);
