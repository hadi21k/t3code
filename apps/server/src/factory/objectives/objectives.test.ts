import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { type FactoryTaskId, ProjectId } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import * as FactoryStore from "../FactoryStore.ts";
import { blockerBranchesOf } from "./blockers.ts";
import {
  advanceObjectives,
  approveBreakdown,
  objectiveBriefOf,
  objectiveViewsOf,
} from "./objectiveRecord.ts";
import * as ObjectiveStore from "./ObjectiveStore.ts";

const AT = "2026-01-01T00:00:00.000Z";
const PROJECT = ProjectId.make("project-1");

/** A factory database in a file, so a second runtime over it plays a restarted server. */
const databaseIn = (file: string) =>
  ObjectiveStore.layer.pipe(
    Layer.provideMerge(FactoryStore.layer),
    Layer.provideMerge(NodeSqliteClient.layer({ filename: file })),
  );

const deps = Effect.gen(function* () {
  return {
    objectives: yield* ObjectiveStore.ObjectiveStore,
    store: yield* FactoryStore.FactoryStore,
  };
});

/** What a run leaves when its pull request merged: its last work turn and the merge itself. */
const mergeTask = Effect.fn("mergeTask")(function* (taskId: string, number: number, work: string) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`UPDATE factory_tasks SET started_at = ${AT} WHERE task_id = ${taskId}`;
  yield* sql`
    INSERT INTO factory_stage_results (task_id, run_id, step_name, stage, stage_kind, iteration,
      outcome, summary, output_json, started_at, ended_at)
    VALUES (${taskId}, ${`run-${taskId}`}, 'agent:build:1', 'build', 'agent', 1, 'pass', ${work},
      '{}', ${AT}, ${AT})
  `;
  yield* sql`
    INSERT INTO factory_task_events (project_id, task_id, dedupe_key, kind, actor, data_json, at)
    VALUES (${PROJECT}, ${taskId}, ${`opened-${taskId}`}, 'pr.opened', 'factory',
      ${JSON.stringify({ number, url: `https://example.test/pull/${number}` })}, ${AT})
  `;
  yield* sql`
    INSERT INTO factory_task_events (project_id, task_id, dedupe_key, kind, actor, data_json, at)
    VALUES (${PROJECT}, ${taskId}, ${`merged-${taskId}`}, 'pr.merged', 'engine', '{}', ${AT})
  `;
});

it.effect(
  "an approved breakdown runs in dependency order, stops at each milestone, and carries on after a restart",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-factory-objectives-" });
      const file = path.join(home, "state.sqlite");

      const ids = yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const { objectives, store } = yield* deps;
        yield* store.ready;
        yield* sql`
          INSERT INTO factory_projects (project_id, task_prefix, created_at, updated_at)
          VALUES (${PROJECT}, 'SF', ${AT}, ${AT})
        `;
        const created = yield* objectives.create({
          projectId: PROJECT,
          title: "Orders export",
          goal: "Owners can export their orders as CSV.",
          criteria: ["A CSV with every order downloads"],
          baseBranch: "main",
          event: { kind: "objective.created", actor: "owner", data: {}, dedupeKey: "cmd:1" },
        });
        const planned = Option.getOrThrow(
          yield* objectives.change(
            created.objectiveId,
            created.revision,
            {
              state: "breakdown",
              milestones: ["Data", "Screen"],
              breakdown: [
                {
                  ref: "t1",
                  title: "Endpoint",
                  description: "",
                  criteria: ["Returns CSV"],
                  blockedBy: [],
                  milestone: 0,
                },
                {
                  ref: "t2",
                  title: "Formatter",
                  description: "",
                  criteria: [],
                  blockedBy: [],
                  milestone: 0,
                },
                {
                  ref: "t3",
                  title: "Export button",
                  description: "",
                  criteria: [],
                  blockedBy: ["t1"],
                  milestone: 1,
                },
              ],
            },
            null,
          ),
        );
        const approved = yield* approveBreakdown(yield* deps, {
          objective: planned,
          expectedRevision: planned.revision,
          repository: "shop",
          actor: "owner",
          sessionId: "session-1",
          dedupeKey: "cmd:2",
        });
        assert.isTrue(approved.applied);

        const tasks = yield* objectives.tasks(created.objectiveId);
        const [endpoint, formatter, button] = tasks;
        assert.deepStrictEqual(
          tasks.map((task) => [task.title, task.state, task.milestone]),
          [
            ["Endpoint", "backlog", 0],
            ["Formatter", "backlog", 0],
            ["Export button", "backlog", 1],
          ],
        );
        assert.deepStrictEqual(button!.blockedBy, [endpoint!.taskId]);
        assert.deepStrictEqual(yield* blockerBranchesOf(store, button!.taskId), [
          "factory/sf-1-a1",
        ]);

        // The two independent tasks of the first milestone go to Ready together.
        yield* advanceObjectives(yield* deps);
        const first = yield* objectives.tasks(created.objectiveId);
        assert.deepStrictEqual(
          first.map((task) => task.state),
          ["ready", "ready", "backlog"],
        );

        yield* sql`
          INSERT INTO factory_task_events (project_id, task_id, dedupe_key, kind, actor, data_json, at)
          VALUES (${PROJECT}, ${endpoint!.taskId}, 'decided-1', 'decision.recorded', 'agent',
            ${JSON.stringify({ stage: "build", title: "Build", text: "Dates are written in UTC." })}, ${AT})
        `;
        yield* mergeTask(endpoint!.taskId, 11, "Added GET /orders.csv with every order.");
        yield* advanceObjectives(yield* deps);
        // The button waits on the endpoint, merged, but its milestone waits for the review.
        assert.strictEqual((yield* objectives.tasks(created.objectiveId))[2]!.state, "backlog");
        yield* mergeTask(formatter!.taskId, 12, "");
        // The factory reverted the formatter's merge (D48): it is off the base, so not merged.
        yield* sql`
          INSERT INTO factory_task_events (project_id, task_id, dedupe_key, kind, actor, data_json, at)
          VALUES (${PROJECT}, ${formatter!.taskId}, 'reverted-1', 'merge.reverted', 'factory',
            ${JSON.stringify({ number: 12, revert: 13, merged: true })}, ${AT})
        `;
        yield* advanceObjectives(yield* deps);
        assert.notStrictEqual(
          (yield* objectiveViewsOf(yield* deps, PROJECT))[0]!.state,
          "milestone-review",
        );
        // Its rework merged again.
        yield* sql`
          INSERT INTO factory_task_events (project_id, task_id, dedupe_key, kind, actor, data_json, at)
          VALUES (${PROJECT}, ${formatter!.taskId}, 'merged-again-1', 'pr.merged', 'engine', '{}', ${AT})
        `;
        yield* advanceObjectives(yield* deps);

        const [view] = yield* objectiveViewsOf(yield* deps, PROJECT);
        assert.strictEqual(view!.state, "milestone-review");
        assert.deepStrictEqual(
          view!.milestones.map((milestone) => milestone.state),
          ["review", "waiting"],
        );
        assert.deepStrictEqual(
          view!.review!.tasks.map((task) => [task.key, task.summary, task.pullRequest?.number]),
          [
            ["SF-1", "Added GET /orders.csv with every order.", 11],
            ["SF-2", "Formatter", 12],
          ],
        );
        assert.deepStrictEqual(view!.decisions, [
          { taskKey: "SF-1", stage: "Build", text: "Dates are written in UTC." },
        ]);
        return { objectiveId: created.objectiveId, button: button!.taskId };
      }).pipe(Effect.provide(databaseIn(file)));

      // A restarted server reads the objective back and carries on from the owner's review.
      yield* Effect.gen(function* () {
        const { objectives } = yield* deps;
        const stored = Option.getOrThrow(yield* objectives.get(ids.objectiveId));
        assert.strictEqual(stored.state, "milestone-review");
        yield* objectives.change(
          ids.objectiveId,
          stored.revision,
          { state: "running", reviewedThrough: 0 },
          {
            kind: "milestone.approved",
            actor: "owner",
            data: { milestone: 0 },
            dedupeKey: "cmd:3",
          },
        );
        yield* advanceObjectives(yield* deps);
        const button = (yield* objectives.tasks(ids.objectiveId))[2]!;
        assert.strictEqual(button.state, "ready");

        const brief = yield* objectiveBriefOf(yield* deps, ids.button as FactoryTaskId);
        assert.include(brief!, "## Objective: Orders export");
        assert.include(brief!, "Owners can export their orders as CSV.");
        assert.include(brief!, "- SF-1, Build: Dates are written in UTC.");
        assert.include(
          brief!,
          "- SF-1 Endpoint (pull request #11, merged): Added GET /orders.csv with every order.",
        );
        assert.include(brief!, "Task SF-3 is one task of this objective.");

        yield* mergeTask(ids.button, 13, "Added the Export button.");
        yield* advanceObjectives(yield* deps);
        const last = Option.getOrThrow(yield* objectives.get(ids.objectiveId));
        assert.strictEqual(last.state, "milestone-review");
        yield* objectives.change(
          ids.objectiveId,
          last.revision,
          { state: "running", reviewedThrough: 1 },
          null,
        );
        yield* advanceObjectives(yield* deps);
        assert.strictEqual(Option.getOrThrow(yield* objectives.get(ids.objectiveId)).state, "done");
      }).pipe(Effect.provide(databaseIn(file)));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("a stop archives the tasks that never started and leaves running ones alone", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-factory-objectives-" });
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const { objectives, store } = yield* deps;
      yield* store.ready;
      yield* sql`
        INSERT INTO factory_projects (project_id, task_prefix, created_at, updated_at)
        VALUES (${PROJECT}, 'SF', ${AT}, ${AT})
      `;
      const created = yield* objectives.create({
        projectId: PROJECT,
        title: "Two tasks",
        goal: "Goal",
        criteria: [],
        baseBranch: "main",
        event: { kind: "objective.created", actor: "owner", data: {}, dedupeKey: "cmd:1" },
      });
      const planned = Option.getOrThrow(
        yield* objectives.change(
          created.objectiveId,
          created.revision,
          {
            state: "breakdown",
            milestones: ["Only"],
            breakdown: [
              {
                ref: "t1",
                title: "First",
                description: "",
                criteria: [],
                blockedBy: [],
                milestone: 0,
              },
              {
                ref: "t2",
                title: "Second",
                description: "",
                criteria: [],
                blockedBy: ["t1"],
                milestone: 0,
              },
            ],
          },
          null,
        ),
      );
      yield* approveBreakdown(yield* deps, {
        objective: planned,
        expectedRevision: planned.revision,
        repository: "shop",
        actor: "owner",
        sessionId: null,
        dedupeKey: "cmd:2",
      });
      const [first] = yield* objectives.tasks(created.objectiveId);
      yield* sql`UPDATE factory_tasks SET started_at = ${AT} WHERE task_id = ${first!.taskId}`;
      const running = Option.getOrThrow(yield* objectives.get(created.objectiveId));
      const stopped = yield* objectives.stop(created.objectiveId, running.revision, {
        kind: "objective.stopped",
        actor: "owner",
        data: {},
        dedupeKey: "cmd:3",
      });
      assert.strictEqual(Option.getOrThrow(stopped).state, "stopped");
      assert.isTrue(yield* objectives.hasEvent(created.objectiveId, "cmd:3"));
      // The same stop again finds the objective moved on and changes nothing.
      assert.isTrue(
        Option.isNone(
          yield* objectives.stop(created.objectiveId, running.revision, {
            kind: "objective.stopped",
            actor: "owner",
            data: {},
            dedupeKey: "cmd:3",
          }),
        ),
      );
      assert.deepStrictEqual(
        (yield* objectives.tasks(created.objectiveId)).map((task) => task.state),
        ["backlog", "archived"],
      );
      yield* advanceObjectives(yield* deps);
      assert.strictEqual(
        (yield* objectives.tasks(created.objectiveId))[0]!.state,
        "backlog",
        "a stopped objective moves nothing",
      );
    }).pipe(Effect.provide(databaseIn(path.join(home, "state.sqlite"))));
  }).pipe(Effect.provide(NodeServices.layer)),
);
