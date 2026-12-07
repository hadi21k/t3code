import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import { runMigrations } from "../../persistence/Migrations.ts";
import * as ProcessRunner from "../../processRunner.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { checkFactoryDefinition, factoryFolderHash } from "../FactoryDefinition.ts";
import * as FactoryStore from "../FactoryStore.ts";
import { DEFAULT_SETUP, encoder } from "../run/FactoryRun.testkit.ts";
import * as FactoryRunStore from "../run/FactoryRunStore.ts";
import {
  candidateOverrides,
  FactoryBenchStore,
  layer as benchLayer,
  planOf,
} from "./FactoryBenchStore.ts";
import { STOP_CASES } from "./stopCases.ts";

const PROJECT = ProjectId.make("project-1");
const AT = "2026-12-03T10:00:00.000Z";
const SETUP_FILES = Object.entries(DEFAULT_SETUP).map(([path, text]) => ({
  path,
  bytes: encoder.encode(text),
}));
const SAVED_CHECK = "Run `wc -w README.md`; it prints 4.";

const withStore = <A, E>(
  use: Effect.Effect<
    A,
    E,
    FactoryBenchStore | FactoryRunStore.FactoryRunStore | SqlClient.SqlClient
  >,
  settings: Parameters<typeof ServerSettings.layerTest>[0] = {},
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-factory-bench-" });
    const checkFile = path.join(home, "check.md");
    yield* fileSystem.writeFileString(checkFile, SAVED_CHECK);
    const database = NodeSqliteClient.layer({ filename: path.join(home, "state.sqlite") });
    const stores = FactoryRunStore.layer.pipe(
      Layer.provideMerge(FactoryStore.layer),
      Layer.provideMerge(database),
    );
    const services = benchLayer.pipe(
      Layer.provide(ProcessRunner.layer),
      Layer.provide(ServerSettings.layerTest({ factoryEnabled: true, ...settings })),
      Layer.provide(
        Layer.succeed(ProjectStore.ProjectStoreV2, {
          get: () => Effect.succeedNone,
        } as never),
      ),
      Layer.provideMerge(stores),
    );
    return yield* Effect.gen(function* () {
      yield* runMigrations();
      const store = yield* FactoryStore.FactoryStore;
      const sql = yield* SqlClient.SqlClient;
      yield* store.ready;
      yield* sql`INSERT INTO factory_projects (project_id, task_prefix, enabled, created_at, updated_at) VALUES (${PROJECT}, 'SF', 1, ${AT}, ${AT})`;
      const recorded = yield* store.recordSetup({
        projectId: PROJECT,
        check: checkFactoryDefinition(SETUP_FILES),
        files: SETUP_FILES,
        filesHash: factoryFolderHash(SETUP_FILES),
        kind: "save",
        author: { actor: "owner", sessionId: null },
        expectedFilesHash: null,
      });
      const hash = Option.getOrThrow(recorded).hash;
      // A merged task, with its first stage's commit and the verifier's saved check.
      yield* sql`INSERT INTO factory_tasks (task_id, project_id, number, title, description, acceptance_criteria_json, repository, base_branch, state, definition_hash, run_id, attempt, started_at, created_at, updated_at, task_type, risk) VALUES ('task-1', ${PROJECT}, 1, 'Count words', 'Print the word count.', '[{"id":"AC1","text":"It prints 4"}]', 'shop', 'main', 'started', ${hash}, 'run-1', 1, ${AT}, ${AT}, ${AT}, 'feature', 'low')`;
      yield* sql`INSERT INTO factory_task_events (project_id, task_id, run_id, dedupe_key, kind, actor, data_json, at) VALUES (${PROJECT}, 'task-1', 'run-1', 'merged', 'pr.merged', 'engine', '{}', ${AT})`;
      yield* sql`INSERT INTO factory_stage_runs (run_id, step_name, task_id, project_id, stage, kind, definition_hash, setup_version, attempt, iteration, start_commit, started_at, ended_at, usage, outcome, actor, recorded_at) VALUES ('run-1', 'stage:build:1', 'task-1', ${PROJECT}, 'build', 'agent', ${hash}, 1, 1, 1, 'b45e0000c0ffee', ${AT}, ${AT}, 'none', 'pass', 'agent', ${AT})`;
      yield* sql`INSERT INTO factory_evidence (evidence_id, task_id, run_id, step_name, stage, phase, kind, file, name, actor, created_at) VALUES ('e-1', 'task-1', 'run-1', 'stage:verify:1', 'verify', 'after', 'check', ${checkFile}, 'check.md', 'agent', ${AT})`;
      // A task that never merged is no case.
      yield* sql`INSERT INTO factory_tasks (task_id, project_id, number, title, repository, base_branch, state, created_at, updated_at) VALUES ('task-2', ${PROJECT}, 2, 'Not merged', 'shop', 'main', 'backlog', ${AT}, ${AT})`;
      return yield* use;
    }).pipe(Effect.provide(services));
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped);

it.effect(
  "every merged task becomes a case with its base, criteria, saved check and the version that solved it",
  () =>
    withStore(
      Effect.gen(function* () {
        const bench = yield* FactoryBenchStore;
        const options = yield* bench.options(PROJECT);
        const tasks = options.cases.filter((entry) => entry.kind === "task");
        assert.deepStrictEqual(tasks, [
          {
            caseId: "task:task-1",
            kind: "task",
            title: "Count words",
            taskKey: "SF-1",
            taskType: "feature",
            risk: "low",
            criteria: 1,
            savedChecks: 1,
            solvedVersion: 1,
            unavailable: null,
          },
        ]);
        // The D39 stops join, and say when this instance has no test agent to run them on.
        const stops = options.cases.filter((entry) => entry.kind === "stop");
        assert.equal(stops.length, STOP_CASES.length);
        assert.isTrue(stops.every((entry) => entry.unavailable === "no-test-agent"));
        // Taken once: reading again adds nothing.
        assert.equal((yield* bench.options(PROJECT)).cases.length, options.cases.length);
        const sql = yield* SqlClient.SqlClient;
        const [kept] = yield* sql<{ readonly base_commit: string; readonly checks_json: string }>`
          SELECT base_commit, checks_json FROM factory_bench_cases WHERE case_id = 'task:task-1'
        `;
        assert.equal(kept?.base_commit, "b45e0000c0ffee");
        assert.deepStrictEqual(JSON.parse(kept?.checks_json ?? "[]"), [SAVED_CHECK]);
      }),
    ),
);

it.effect("a benchmark stops at its usage cap and says so; the rest is left unrun", () =>
  withStore(
    Effect.gen(function* () {
      const bench = yield* FactoryBenchStore;
      const sql = yield* SqlClient.SqlClient;
      const benchId = yield* bench.create({
        projectId: PROJECT,
        kind: "candidate",
        candidate: { version: null, agents: {} },
        cases: ["task:task-1", "task:unknown"],
        capUsd: 0.05,
        actor: "owner",
      });
      const plan = yield* bench.plan(benchId, "wf-1");
      assert.deepStrictEqual(
        plan.map((entry) => `${entry.repeat}:${entry.side}`),
        [
          "1:production",
          "1:candidate",
          "2:production",
          "2:candidate",
          "3:production",
          "3:candidate",
        ],
      );
      assert.isFalse(yield* bench.atCap(benchId));
      const first = yield* bench.prepare(plan[0]!);
      assert.isFalse("failed" in first);
      const taskId = "failed" in first ? "" : first.taskId;
      assert.equal("failed" in first ? null : first.bench?.attemptId, plan[0]!.attemptId);
      // The run's task is off the board and starts from the case's base commit.
      const [task] = yield* sql<{ readonly base_branch: string; readonly number: number }>`
        SELECT base_branch, number FROM factory_tasks WHERE task_id = ${taskId}
      `;
      assert.equal(task?.base_branch, "b45e0000c0ffee");
      assert.isAbove(task?.number ?? 0, 1_000_000);
      yield* sql`INSERT INTO factory_stage_runs (run_id, step_name, task_id, project_id, stage, kind, definition_hash, attempt, iteration, started_at, ended_at, usage, cost_usd, outcome, actor, recorded_at) VALUES ('run-b', 'stage:build:1', ${taskId}, ${PROJECT}, 'build', 'agent', 'x', 1, 1, ${AT}, ${AT}, 'loaded', 0.07, 'pass', 'agent', ${AT})`;
      assert.isTrue(yield* bench.atCap(benchId));
      yield* bench.stopAtCap(benchId);
      const listed = yield* bench.list(PROJECT);
      assert.equal(listed.benches[0]?.status, "capped");
      assert.equal(listed.benches[0]?.spentUsd, 0.07);
      assert.deepStrictEqual(listed.usage.candidates, { running: 0, spentUsd: 0, capUsd: null });
      const detail = yield* bench.detail(PROJECT, benchId);
      assert.equal(detail?.attempts.filter((entry) => entry.reason === "cap").length, 5);
    }),
  ),
);

it.effect(
  "a benchmark cancelled before it starts a run starts none, and its tasks are never the board's",
  () =>
    withStore(
      Effect.gen(function* () {
        const bench = yield* FactoryBenchStore;
        const sql = yield* SqlClient.SqlClient;
        const benchId = yield* bench.create({
          projectId: PROJECT,
          kind: "candidate",
          candidate: { version: null, agents: {} },
          cases: ["task:task-1"],
          capUsd: null,
          actor: "owner",
        });
        const plan = yield* bench.plan(benchId, "wf-1");
        // One run started, then the owner cancels: the next one is not started.
        const first = yield* bench.prepare(plan[0]!);
        assert.isFalse("failed" in first);
        yield* bench.cancel(benchId);
        assert.deepStrictEqual(yield* bench.prepare(plan[1]!), { failed: "cancelled" });
        const runs = yield* FactoryRunStore.FactoryRunStore;
        assert.deepStrictEqual(yield* runs.readyCandidates, []);
        const started = yield* runs.startedTasks;
        assert.isFalse(
          started.some((task) => task.taskId === ("failed" in first ? "" : first.taskId)),
        );
        const [row] = yield* sql<{ readonly status: string }>`
          SELECT status FROM factory_bench_runs WHERE bench_id = ${benchId}
        `;
        assert.equal(row?.status, "cancelled");
        assert.deepStrictEqual(yield* bench.ownerOf(benchId), {
          projectId: PROJECT,
          runId: "wf-1",
          status: "cancelled",
        });
      }),
    ),
);

it.effect("a run that could not finish counts against its side, not as missing", () =>
  withStore(
    Effect.gen(function* () {
      const bench = yield* FactoryBenchStore;
      const sql = yield* SqlClient.SqlClient;
      const benchId = yield* bench.create({
        projectId: PROJECT,
        kind: "candidate",
        candidate: { version: null, agents: {} },
        cases: ["task:task-1"],
        capUsd: null,
        actor: "owner",
      });
      const plan = yield* bench.plan(benchId, "wf-1");
      for (const planned of plan) {
        const started = yield* bench.prepare(planned);
        const taskId = "failed" in started ? null : started.taskId;
        if (planned.side === "candidate") {
          yield* bench.measure(planned.attemptId, { outcome: "stopped", reason: "unknown-stage" });
          continue;
        }
        yield* sql`INSERT INTO factory_stage_results (task_id, run_id, step_name, stage, stage_kind, iteration, outcome, summary, output_json, criteria_json, started_at, ended_at) VALUES (${taskId}, ${`run-${planned.attemptId}`}, 'result:bench-reference:1', 'bench-reference', 'agent', 1, 'pass', '', '{"verdict":"pass","summary":"ok","criteria":[{"id":"AC1","verdict":"pass","evidence":"ran"}]}', '[]', ${AT}, ${AT})`;
        yield* sql`INSERT INTO factory_task_events (project_id, task_id, run_id, dedupe_key, kind, actor, data_json, at) VALUES (${PROJECT}, ${taskId}, 'r', 'graded', 'bench.graded', 'engine', '{"verdict":"pass","regressions":[]}', ${AT})`;
        yield* bench.measure(planned.attemptId, { outcome: "completed", reason: "" });
      }
      const detail = yield* bench.detail(PROJECT, benchId);
      const solved = detail?.rows.find((row) => row.measure === "solved");
      assert.equal(solved?.baseline?.mean, 1);
      assert.equal(solved?.candidate?.mean, 0);
      assert.equal(solved?.result, "worse");
    }),
  ),
);

it.effect("a run whose grade ended in an error is measured as a failed run", () =>
  withStore(
    Effect.gen(function* () {
      const bench = yield* FactoryBenchStore;
      const sql = yield* SqlClient.SqlClient;
      const benchId = yield* bench.create({
        projectId: PROJECT,
        kind: "candidate",
        candidate: { version: null, agents: {} },
        cases: ["task:task-1"],
        capUsd: null,
        actor: "owner",
      });
      const [planned] = yield* bench.plan(benchId, "wf-1");
      const started = yield* bench.prepare(planned!);
      const taskId = "failed" in started ? "" : started.taskId;
      yield* sql`INSERT INTO factory_task_events (project_id, task_id, run_id, dedupe_key, kind, actor, data_json, at) VALUES (${PROJECT}, ${taskId}, 'r', 'graded', 'bench.graded', 'engine', '{"verdict":null,"regressions":null,"error":"the reference could not start"}', ${AT})`;
      yield* bench.measure(planned!.attemptId, { outcome: "completed", reason: "" });
      const [row] = yield* sql<{ readonly status: string; readonly reason: string | null }>`
        SELECT status, reason FROM factory_bench_attempts WHERE attempt_id = ${planned!.attemptId}
      `;
      assert.deepStrictEqual(row, { status: "failed", reason: "error" });
    }),
  ),
);

it("a candidate changes only what it names, over the instance's own overrides", () => {
  const instance = {
    models: { reviewer: { instanceId: "claudeAgent", model: "claude-opus-5-5" } },
    gates: [],
    maxRuntimeMode: "auto-accept-edits" as const,
  };
  const overrides = candidateOverrides(instance, {
    version: null,
    agents: {
      builder: {
        model: { instanceId: "claudeAgent", model: "claude-haiku-5-5", effort: "low" },
        instructions: "Write the test first.",
      },
    },
  });
  assert.deepStrictEqual(overrides.models, {
    reviewer: { instanceId: "claudeAgent", model: "claude-opus-5-5" },
    builder: { instanceId: "claudeAgent", model: "claude-haiku-5-5", options: { effort: "low" } },
  });
  assert.deepStrictEqual(overrides.instructions, { builder: "Write the test first." });
  assert.equal(overrides.maxRuntimeMode, "auto-accept-edits");
  assert.equal(planOf(["a"], ["production"], 3).length, 3);
});

it.effect("the nightly sample and the caps are the instance's, and a project's override wins", () =>
  withStore(
    Effect.gen(function* () {
      const bench = yield* FactoryBenchStore;
      const listed = yield* bench.list(PROJECT);
      assert.deepStrictEqual(listed.settings, {
        nightly: true,
        nightCapUsd: 0.5,
        candidateCapUsd: 1,
      });
      // A benchmark asking for more than the cap per benchmark gets the cap.
      const benchId = yield* bench.create({
        projectId: PROJECT,
        kind: "candidate",
        candidate: { version: null, agents: {} },
        cases: ["task:task-1"],
        capUsd: 3,
        actor: "owner",
      });
      assert.equal(
        (yield* bench.list(PROJECT)).benches.find((row) => row.benchId === benchId)?.capUsd,
        1,
      );
      const [nightly] = yield* bench.startNightly(AT, true);
      assert.isDefined(nightly);
      const started = (yield* bench.list(PROJECT)).benches.find((row) => row.kind === "nightly");
      assert.equal(started?.capUsd, 0.5);
    }),
    {
      factoryBenchNightly: true,
      factoryBenchNightCapUsd: 2,
      factoryBenchCapUsd: 1,
      projectSettingsOverrides: { [PROJECT]: { factoryBenchNightCapUsd: 0.5 } },
    },
  ),
);

it.effect(
  "a project that turns the nightly sample off gets none, though the instance has it on",
  () =>
    withStore(
      Effect.gen(function* () {
        const bench = yield* FactoryBenchStore;
        assert.isFalse((yield* bench.list(PROJECT)).settings.nightly);
        assert.deepStrictEqual(yield* bench.startNightly(AT, true), []);
      }),
      {
        factoryBenchNightly: true,
        projectSettingsOverrides: { [PROJECT]: { factoryBenchNightly: false } },
      },
    ),
);
