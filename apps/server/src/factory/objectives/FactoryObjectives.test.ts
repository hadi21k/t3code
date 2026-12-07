import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { type FactoryObjectiveCommandInput, FactoryRequestId, ProjectId } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import * as Workflows from "../../workflows/Workflows.ts";
import * as FactoryDefinitions from "../FactoryDefinitions.ts";
import * as FactoryStore from "../FactoryStore.ts";
import * as FactoryObjectives from "./FactoryObjectives.ts";
import * as ObjectiveStore from "./ObjectiveStore.ts";

const AT = "2026-01-01T00:00:00.000Z";
const PROJECT = ProjectId.make("project-1");
const session = { sessionId: "session-1" };
const project = { projectId: PROJECT, title: "shop", workspaceRoot: "/nowhere" };

/** The service over a real factory database; the engine and the setup are played. */
const setup = Effect.fn("setup")(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-factory-commands-" });
  const started: Array<string> = [];
  const cancelled: Array<string> = [];
  const workflows = Layer.succeed(Workflows.Workflows, {
    start: (_name: string, _input: unknown, options: { readonly idempotencyKey: string }) =>
      Effect.sync(() => {
        started.push(options.idempotencyKey);
        return { runId: `run-${started.length}` };
      }),
    cancel: (runId: string) => Effect.sync(() => void cancelled.push(runId)),
  } as never);
  const definitions = Layer.succeed(FactoryDefinitions.FactoryDefinitions, {
    currentBranch: () => Effect.succeed("main"),
  } as never);
  const services = FactoryObjectives.layer.pipe(
    Layer.provide(Layer.merge(workflows, definitions)),
    Layer.provideMerge(ObjectiveStore.layer),
    Layer.provideMerge(FactoryStore.layer),
    Layer.provideMerge(NodeSqliteClient.layer({ filename: path.join(home, "state.sqlite") })),
  );
  return { services, started, cancelled };
});

const send = (input: FactoryObjectiveCommandInput) =>
  Effect.gen(function* () {
    const service = yield* FactoryObjectives.FactoryObjectives;
    return yield* service.command(() => Effect.succeed(project), input, session);
  });

const seedProject = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* (yield* FactoryStore.FactoryStore).ready;
  yield* sql`
    INSERT INTO factory_projects (project_id, task_prefix, created_at, updated_at)
    VALUES (${PROJECT}, 'SF', ${AT}, ${AT})
  `;
});

const request = (id: string) => FactoryRequestId.make(id);

it.effect("a command sent again with its request id answers as it did and changes nothing", () =>
  Effect.gen(function* () {
    const { services, started } = yield* setup();
    yield* Effect.gen(function* () {
      yield* seedProject;
      const create = {
        action: "create",
        requestId: request("req-1"),
        projectId: PROJECT,
        title: "Orders export",
        goal: "Owners export their orders.",
        criteria: [],
      } as const;
      const first = yield* send(create);
      const again = yield* send(create);
      assert.deepStrictEqual(again.objectiveId, first.objectiveId);
      assert.deepStrictEqual(started, [`factory-objective-plan:${first.objectiveId}:1`]);

      const store = yield* ObjectiveStore.ObjectiveStore;
      const planning = Option.getOrThrow(yield* store.get(first.objectiveId));
      const drafted = Option.getOrThrow(
        yield* store.change(
          first.objectiveId,
          planning.revision,
          {
            state: "breakdown",
            milestones: ["Only"],
            breakdown: [
              {
                ref: "t1",
                title: "Endpoint",
                description: "",
                criteria: [],
                blockedBy: [],
                milestone: 0,
              },
            ],
          },
          null,
        ),
      );
      const approve = {
        action: "approve",
        requestId: request("req-2"),
        objectiveId: first.objectiveId,
        expectedRevision: drafted.revision,
      } as const;
      const approved = yield* send(approve);
      // Its answer was lost: the same request again finds its approval and answers the same.
      const retried = yield* send(approve);
      assert.strictEqual(retried.revision, approved.revision);
      // The same request id for a different change is refused, never answered as done.
      const reused = yield* send({
        action: "stop",
        requestId: request("req-2"),
        objectiveId: first.objectiveId,
        expectedRevision: approved.revision,
      }).pipe(Effect.flip);
      assert.strictEqual((reused as { readonly reason: string }).reason, "request-reused");
      assert.strictEqual((yield* store.tasks(first.objectiveId)).length, 1);
    }).pipe(Effect.provide(services));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("a stop while planning cancels the Planner's run and ends the objective", () =>
  Effect.gen(function* () {
    const { services, cancelled } = yield* setup();
    yield* Effect.gen(function* () {
      yield* seedProject;
      const created = yield* send({
        action: "create",
        requestId: request("req-1"),
        projectId: PROJECT,
        title: "Orders export",
        goal: "Owners export their orders.",
        criteria: [],
      });
      const stopped = yield* send({
        action: "stop",
        requestId: request("req-2"),
        objectiveId: created.objectiveId,
        expectedRevision: created.revision,
      });
      const store = yield* ObjectiveStore.ObjectiveStore;
      assert.strictEqual(Option.getOrThrow(yield* store.get(created.objectiveId)).state, "stopped");
      assert.deepStrictEqual(cancelled, ["run-1"]);
      assert.isAbove(stopped.revision, created.revision);
    }).pipe(Effect.provide(services));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("an edit cannot drop or rename a milestone the owner already reviewed", () =>
  Effect.gen(function* () {
    const { services } = yield* setup();
    yield* Effect.gen(function* () {
      yield* seedProject;
      const created = yield* send({
        action: "create",
        requestId: request("req-1"),
        projectId: PROJECT,
        title: "Orders export",
        goal: "Owners export their orders.",
        criteria: [],
      });
      const store = yield* ObjectiveStore.ObjectiveStore;
      const planning = Option.getOrThrow(yield* store.get(created.objectiveId));
      const replanning = Option.getOrThrow(
        yield* store.change(
          created.objectiveId,
          planning.revision,
          { state: "breakdown", milestones: ["Data", "Screen"], reviewedThrough: 0, breakdown: [] },
          null,
        ),
      );
      const refused = yield* send({
        action: "edit",
        requestId: request("req-2"),
        objectiveId: created.objectiveId,
        expectedRevision: replanning.revision,
        milestones: [],
        breakdown: [],
      }).pipe(Effect.flip);
      assert.strictEqual(refused._tag, "FactoryRequestError");
      assert.include((refused as { readonly message: string }).message, "already reviewed");
    }).pipe(Effect.provide(services));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "Adjust while running re-plans the work left, keeping the milestones already reviewed",
  () =>
    Effect.gen(function* () {
      const { services, started } = yield* setup();
      yield* Effect.gen(function* () {
        yield* seedProject;
        const created = yield* send({
          action: "create",
          requestId: request("req-1"),
          projectId: PROJECT,
          title: "Orders export",
          goal: "Owners export their orders.",
          criteria: [],
        });
        const store = yield* ObjectiveStore.ObjectiveStore;
        const planning = Option.getOrThrow(yield* store.get(created.objectiveId));
        // Running in its second milestone, with a task that waits on an archived one.
        const running = Option.getOrThrow(
          yield* store.change(
            created.objectiveId,
            planning.revision,
            { state: "running", milestones: ["Data", "Screen"], reviewedThrough: 0 },
            null,
          ),
        );
        yield* send({
          action: "adjust",
          requestId: request("req-2"),
          objectiveId: created.objectiveId,
          expectedRevision: running.revision,
          note: "The export task was archived; plan the screen without it.",
        });
        const adjusted = Option.getOrThrow(yield* store.get(created.objectiveId));
        assert.strictEqual(adjusted.state, "planning");
        assert.strictEqual(adjusted.reviewedThrough, 0);
        assert.strictEqual(
          adjusted.note,
          "The export task was archived; plan the screen without it.",
        );
        assert.strictEqual(started.length, 2);
      }).pipe(Effect.provide(services));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
