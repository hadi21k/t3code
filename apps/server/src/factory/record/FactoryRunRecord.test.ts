import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { FactoryTaskId, ProviderInstanceId } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../../config.ts";
import { runMigrations } from "../../persistence/Migrations.ts";
import * as ProcessRunner from "../../processRunner.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as FactoryStore from "../FactoryStore.ts";
import { DEFAULT_SETUP, bareGit, encoder } from "../run/FactoryRun.testkit.ts";
import * as FactoryRunStore from "../run/FactoryRunStore.ts";
import { freezeDefinition, storeFiles } from "../run/frozen.ts";
import * as FactoryFileStore from "./FactoryFileStore.ts";
import { queryReadOnly, readOnlyDatabase } from "./FactoryQuery.ts";
import { FactoryRunRecord, findingOf, layer, stepNameOf } from "./FactoryRunRecord.ts";

const SESSION = "5a128faa-8253-489e-b935-6c08e8e670c0";
const RUN = "run-1";
const at = (time: string) => `2026-12-03T${time}.000Z`;

const sessionText = [
  { type: "user", timestamp: at("10:00:00"), message: { content: "Build" } },
  {
    type: "assistant",
    timestamp: at("10:00:01"),
    message: {
      id: "msg_1",
      model: "claude-haiku-5-5",
      content: [{ type: "tool_use", id: "toolu_1", name: "Bash" }],
      usage: {
        input_tokens: 2,
        cache_creation_input_tokens: 900,
        cache_read_input_tokens: 0,
        output_tokens: 40,
      },
    },
  },
  {
    type: "user",
    timestamp: at("10:00:03"),
    message: { content: [{ type: "tool_result", tool_use_id: "toolu_1", is_error: false }] },
  },
  {
    type: "cost-state",
    totalCostUSD: 0.0012,
    modelUsage: {
      "claude-haiku-5-5": {
        inputTokens: 2,
        cacheCreationInputTokens: 900,
        cacheReadInputTokens: 0,
        outputTokens: 40,
        thinkingTokens: 0,
        costUSD: 0.0012,
      },
    },
  },
]
  .map((row) => JSON.stringify(row))
  .join("\n");

/** A started task with a run that built, waited for a run slot, a retry and a gate. */
const seed = Effect.fn("seed")(function* (repo: string) {
  const sql = yield* SqlClient.SqlClient;
  const runs = yield* FactoryRunStore.FactoryRunStore;
  const store = yield* FactoryStore.FactoryStore;
  yield* store.ready;
  const files = Object.entries(DEFAULT_SETUP).map(([path, text]) => ({
    path,
    bytes: encoder.encode(text),
  }));
  const definition = freezeDefinition(files);
  const t = at("09:00:00");
  yield* sql`INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at) VALUES ('project-1', 'shop', ${repo}, '[]', ${t}, ${t})`;
  yield* sql`INSERT INTO factory_projects (project_id, task_prefix, created_at, updated_at) VALUES ('project-1', 'SF', ${t}, ${t})`;
  // Version 1 titles the build "Build"; version 2 renamed it, then version 1 was restored.
  const stages = (title: string) => JSON.stringify({ stages: [{ name: "build", title }] });
  yield* sql`INSERT INTO factory_definition_versions (project_id, hash, ordinal, format, dirty, content_json, commands_hash, created_at) VALUES ('project-1', ${definition.hash}, 1, 1, 0, ${stages("Build")}, ${definition.commandsHash}, ${t})`;
  yield* sql`INSERT INTO factory_definition_versions (project_id, hash, ordinal, format, dirty, content_json, commands_hash, created_at) VALUES ('project-1', 'renamed', 2, 1, 0, ${stages("Implement")}, ${definition.commandsHash}, ${t})`;
  yield* sql`INSERT INTO factory_setup_versions (project_id, number, hash, files_hash, kind, actor, created_at) VALUES ('project-1', 2, 'renamed', 'files', 'save', 'owner', ${t})`;
  yield* sql`INSERT INTO factory_setup_versions (project_id, number, hash, files_hash, kind, actor, created_at) VALUES ('project-1', 3, ${definition.hash}, 'files', 'restore', 'owner', ${t})`;
  yield* sql`INSERT INTO factory_tasks (task_id, project_id, number, title, description, priority, repository, base_branch, state, ready_at, created_at, updated_at) VALUES ('task-1', 'project-1', 1, 'Export as CSV', '', 'normal', 'shop', 'main', 'ready', ${at("09:59:50")}, ${t}, ${t})`;
  Option.getOrThrow(
    yield* runs.startTask(FactoryTaskId.make("task-1"), definition.hash, storeFiles(files)),
  );
  yield* runs.setRunId(FactoryTaskId.make("task-1"), 1, RUN);

  const step = (
    name: string,
    kind: string,
    start: string,
    end: string,
    thread: string | null = null,
  ) =>
    sql`INSERT INTO workflow_steps (run_id, name, kind, status, attempts, thread_id, started_at, ended_at) VALUES (${RUN}, ${name}, ${kind}, 'completed', 1, ${thread}, ${at(start)}, ${at(end)})`;
  yield* step("@pool:factory", "queue", "09:59:58", "10:00:00");
  yield* step("stage:build:1", "agent", "10:00:00", "10:00:05", "workflow:t1");
  yield* step("machine-wait:build:1:1", "sleep", "10:00:06", "10:00:36");
  yield* step("checks:checks:1", "step", "10:00:40", "10:00:44");
  // After the owner retried, the retry count started again while the run's loop kept counting.
  yield* step("machine-wait:build:1:5", "sleep", "10:02:00", "10:02:30");
  yield* step("fixer:build:1", "agent", "10:03:00", "10:03:10");

  yield* runs.recordStage(
    FactoryTaskId.make("task-1"),
    RUN,
    "result:build:1",
    {
      stage: "build",
      kind: "agent",
      iteration: 1,
      outcome: "pass",
      summary: "Built",
      findings: [],
      criteria: [],
      question: null,
      threadId: "workflow:t1",
      requestedRuntimeMode: "full-access",
      runtimeMode: "full-access",
      output: {
        findings: [
          "apps/web/src/a.ts:12 reads a null row",
          { text: "Slow query", severity: "high", category: "performance", file: "db.ts", line: 3 },
        ],
      },
    },
    at("10:00:05"),
  );
  const event = (kind: string, time: string, data: unknown) =>
    sql`INSERT INTO factory_task_events (project_id, task_id, run_id, dedupe_key, kind, actor, data_json, at) VALUES ('project-1', 'task-1', ${RUN}, ${`${kind}:${time}`}, ${kind}, 'factory', ${JSON.stringify(data)}, ${at(time)})`;
  yield* event("stage.retried", "10:00:06", {
    stage: "build",
    iteration: 1,
    retry: 1,
    cause: "The provider process exited",
    causeKind: "not-started",
    wait: "30 seconds",
  });
  yield* event("stage.retried", "10:02:00", {
    stage: "build",
    iteration: 1,
    retry: 1,
    cause: "The provider process exited",
    causeKind: "died",
    wait: "30 seconds",
  });
  yield* event("run.ended", "10:04:00", {
    runId: RUN,
    outcome: "stopped",
    reason: "no-next-stage",
  });
  yield* event("gate.asked", "10:01:00", {
    question: "gate:approve:1",
    reason: "gate",
    stage: "approve",
  });
  yield* sql`INSERT INTO factory_approvals (approval_id, task_id, run_id, question, kind, stage, iteration, decision, answered_by_session, answered_by_label, answered_at, request_id) VALUES ('a1', 'task-1', ${RUN}, 'gate:approve:1', 'gate', 'approve', 1, 'approve', 's', 'Owner', ${at("10:01:40")}, 'r1')`;
  yield* sql`INSERT INTO orchestration_v2_projection_provider_threads (provider_thread_id, thread_id, provider, status, updated_at, payload_json) VALUES ('pt1', 'workflow:t1', 'claudeAgent', 'idle', ${t}, ${JSON.stringify(
    {
      driver: "claudeAgent",
      providerInstanceId: "claudeAgent",
      nativeThreadRef: { driver: "claudeAgent", nativeId: SESSION },
    },
  )})`;
});

/** A repository whose task branch moved at 10:00:02, inside the build. */
const repository = (root: string) => {
  bareGit(["init", "-q", "-b", "main"], root);
  const dated = (time: string) => ({
    GIT_COMMITTER_DATE: at(time),
    GIT_AUTHOR_DATE: at(time),
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.invalid",
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.invalid",
  });
  const commit = (message: string, time: string) => {
    bareGit(["commit", "-q", "--allow-empty", "-m", message], root, dated(time));
    return bareGit(["rev-parse", "HEAD"], root).stdout.trim();
  };
  const base = commit("base", "09:00:00");
  bareGit(["branch", "factory/sf-1-a1"], root, dated("09:30:00"));
  bareGit(["checkout", "-q", "factory/sf-1-a1"], root);
  const built = commit("build", "10:00:02");
  return { base, built };
};

const withRecord = <A, E>(
  use: (dirs: {
    repo: string;
    claude: string;
  }) => Effect.Effect<
    A,
    E,
    | FactoryRunRecord
    | SqlClient.SqlClient
    | FactoryRunStore.FactoryRunStore
    | FactoryStore.FactoryStore
    | FileSystem.FileSystem
    | Path.Path
  >,
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-factory-record-" });
    const repo = path.join(home, "repo");
    const claude = path.join(home, "claude");
    yield* fileSystem.makeDirectory(repo);
    yield* fileSystem.makeDirectory(path.join(claude, "projects", "-repo"), { recursive: true });
    yield* fileSystem.writeFileString(
      path.join(claude, "projects", "-repo", `${SESSION}.jsonl`),
      sessionText,
    );
    const database = NodeSqliteClient.layer({ filename: path.join(home, "state.sqlite") });
    const stores = FactoryRunStore.layer.pipe(
      Layer.provideMerge(FactoryStore.layer),
      Layer.provideMerge(database),
    );
    const record = layer.pipe(
      Layer.provide(FactoryFileStore.layer),
      Layer.provide(ServerConfig.layerTest(home, path.join(home, "base"))),
      Layer.provide(ProcessRunner.layer),
      Layer.provide(
        ServerSettings.layerTest({
          providerInstances: {
            [ProviderInstanceId.make("claudeAgent")]: {
              driver: "claudeAgent",
              enabled: true,
              config: { homePath: claude },
            },
          },
        }),
      ),
    );
    return yield* Effect.gen(function* () {
      yield* runMigrations();
      return yield* use({ repo, claude });
    }).pipe(Effect.provide(Layer.provideMerge(record, stores)));
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped);

describe("FactoryRunRecord", () => {
  it.effect("records each step with its real times, commits, waits and Claude's usage", () =>
    withRecord(({ repo }) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const commits = repository(repo);
        yield* seed(repo);
        const record = yield* FactoryRunRecord;
        yield* record.sweep("task-1", RUN);
        yield* record.sweep("task-1", RUN);

        const steps = yield* sql<Record<string, unknown>>`
          SELECT step_name, kind, stage, agent, setup_version, attempt, iteration, start_commit,
            end_commit, started_at, ended_at, queue_wait_ms, input_tokens, cache_write_tokens,
            cache_read_tokens, output_tokens, cost_usd, usage, claude_session_id, model, outcome,
            actor, duration_ms
          FROM factory_view_steps WHERE kind <> 'fixer' ORDER BY started_at
        `;
        assert.deepStrictEqual(steps, [
          {
            step_name: "stage:build:1",
            kind: "agent",
            stage: "build",
            agent: "builder",
            setup_version: 3,
            attempt: 1,
            iteration: 1,
            start_commit: commits.base,
            end_commit: commits.built,
            started_at: at("10:00:00"),
            ended_at: at("10:00:05"),
            queue_wait_ms: 2000,
            input_tokens: 2,
            cache_write_tokens: 900,
            cache_read_tokens: 0,
            output_tokens: 40,
            cost_usd: 0.0012,
            usage: "loaded",
            claude_session_id: SESSION,
            model: "claude-haiku-5-5",
            outcome: "pass",
            actor: "agent",
            duration_ms: 5000,
          },
          {
            step_name: "checks:checks:1",
            kind: "check",
            stage: "checks",
            agent: null,
            setup_version: 3,
            attempt: 1,
            iteration: 1,
            start_commit: commits.built,
            end_commit: commits.built,
            started_at: at("10:00:40"),
            ended_at: at("10:00:44"),
            queue_wait_ms: 0,
            input_tokens: 0,
            cache_write_tokens: 0,
            cache_read_tokens: 0,
            output_tokens: 0,
            cost_usd: null,
            usage: "none",
            claude_session_id: null,
            model: null,
            outcome: "completed",
            actor: "engine",
            duration_ms: 4000,
          },
        ]);

        const calls = yield* sql`
          SELECT tool, agent, started_at, duration_ms, failed FROM factory_tool_calls
        `;
        assert.deepStrictEqual(calls, [
          { tool: "Bash", agent: "main", started_at: at("10:00:01"), duration_ms: 2000, failed: 0 },
        ]);

        const waits = yield* sql`
          SELECT kind, cause, duration_ms FROM factory_view_waits ORDER BY kind, cause
        `;
        assert.deepStrictEqual(waits, [
          { kind: "machine", cause: "died", duration_ms: 30000 },
          { kind: "machine", cause: "not-started", duration_ms: 30000 },
          { kind: "owner", cause: "gate", duration_ms: 40000 },
          { kind: "queue", cause: "ready", duration_ms: 8000 },
          { kind: "queue", cause: "run-slot", duration_ms: 2000 },
        ]);

        const findings = yield* sql`
          SELECT severity, category, file, line FROM factory_findings ORDER BY finding_key
        `;
        assert.deepStrictEqual(findings, [
          { severity: null, category: null, file: "apps/web/src/a.ts", line: 12 },
          { severity: "high", category: "performance", file: "db.ts", line: 3 },
        ]);

        assert.strictEqual(yield* record.stageStart(RUN, "build", 1), at("10:00:00"));

        // A fixer turn's outcome is its own, not the stage result of the same number.
        assert.deepStrictEqual(
          yield* sql`SELECT kind, stage, outcome FROM factory_stage_runs WHERE step_name = 'fixer:build:1'`,
          [{ kind: "fixer", stage: "build", outcome: "completed" }],
        );

        // A run that stopped with nowhere to go is a failure of its own kind, never a first pass.
        const reports = yield* record.reports("project-1", 3650);
        // The restored version is current, so its title wins over the later-numbered rename.
        assert.strictEqual(
          reports.time.stages.find((stage) => stage.stage === "build")?.title,
          "Build",
        );
        assert.deepStrictEqual(
          { runs: reports.runs, firstPass: reports.firstPass, failures: reports.failures },
          {
            runs: 1,
            firstPass: 0,
            failures: [
              { reason: "gate", count: 1 },
              { reason: "other", count: 1 },
            ],
          },
        );

        // The window counts back from now: the run ended at 10:04, so a day later it has left the
        // past 24 hours and is still in the past 7 days.
        yield* TestClock.setTime(Date.parse(at("09:00:00").replace("12-03", "12-04")));
        assert.strictEqual((yield* record.reports("project-1", 1)).runs, 1);
        yield* TestClock.setTime(Date.parse(at("11:00:00").replace("12-03", "12-04")));
        assert.strictEqual((yield* record.reports("project-1", 1)).runs, 0);
        assert.strictEqual((yield* record.reports("project-1", 7)).runs, 1);
      }),
    ),
  );

  it.effect("records each check command with the commit it ran on", () =>
    withRecord(({ repo }) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        repository(repo);
        yield* seed(repo);
        const record = yield* FactoryRunRecord;
        yield* record.recordChecks({
          taskId: "task-1",
          runId: RUN,
          step: "checks:checks:1",
          commit: "c0ffee",
          onBase: false,
          commands: [
            { name: "tests", required: true, exitCode: 1, durationMs: 900, logPath: "l", tail: "" },
          ],
        });
        assert.deepStrictEqual(
          yield* sql`SELECT name, commit_sha, exit_code, actor FROM factory_check_runs`,
          [{ name: "tests", commit_sha: "c0ffee", exit_code: 1, actor: "engine" }],
        );
      }),
    ),
  );

  it.effect("measures the pull request's waits from the forge's own times", () =>
    withRecord(({ repo }) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        repository(repo);
        yield* seed(repo);
        const record = yield* FactoryRunRecord;
        yield* record.recordPullRequest({
          taskId: "task-1",
          step: "pr",
          number: 7,
          look: {
            state: "open",
            comments: [
              {
                id: "c1",
                author: "owner",
                body: "Rename this",
                path: "src/a.ts",
                line: 4,
                url: null,
                createdAt: at("11:00:00"),
              },
            ],
            times: {
              createdAt: at("10:30:00"),
              firstReviewAt: at("11:00:00"),
              mergedAt: null,
              closedAt: null,
            },
          },
        });
        // Later the owner closed it; a forge that drops resolved threads reports a later review.
        yield* record.recordPullRequest({
          taskId: "task-1",
          step: "pr",
          number: 7,
          look: {
            state: "closed",
            comments: [],
            times: {
              createdAt: at("10:30:00"),
              firstReviewAt: at("12:00:00"),
              mergedAt: null,
              closedAt: at("12:30:00"),
            },
          },
        });
        assert.deepStrictEqual(
          yield* sql`SELECT cause, duration_ms FROM factory_view_waits WHERE kind = 'pull-request' ORDER BY cause`,
          [
            { cause: "close", duration_ms: 7_200_000 },
            { cause: "review", duration_ms: 1_800_000 },
          ],
        );
        assert.deepStrictEqual(
          yield* sql`SELECT source, file, line, actor, author FROM factory_findings`,
          [{ source: "pull-request", file: "src/a.ts", line: 4, actor: "owner", author: "owner" }],
        );
      }),
    ),
  );
});

describe("the Analyst's query tool", () => {
  it.effect("reads the record's views and refuses a write", () =>
    withRecord(({ repo }) =>
      Effect.gen(function* () {
        repository(repo);
        yield* seed(repo);
        yield* (yield* FactoryRunRecord).sweep("task-1", RUN);
        const path = yield* Path.Path;
        const database = readOnlyDatabase(path.join(path.dirname(repo), "state.sqlite"));

        const read = yield* queryReadOnly(
          "SELECT step_name, duration_ms FROM factory_view_steps WHERE kind <> 'fixer' ORDER BY started_at",
        ).pipe(Effect.provide(database));
        assert.deepStrictEqual(read, {
          rows: [
            { step_name: "stage:build:1", duration_ms: 5000 },
            { step_name: "checks:checks:1", duration_ms: 4000 },
          ],
          truncated: false,
        });

        // A write that starts like a read reaches SQLite, which refuses it on a read-only database.
        const write = yield* queryReadOnly(
          "WITH gone AS (SELECT 1) DELETE FROM factory_stage_runs",
        ).pipe(Effect.provide(database), Effect.flip);
        assert.match(write.message, /readonly/);
        const copy = path.join(path.dirname(repo), "copy.sqlite");
        const vacuum = yield* queryReadOnly(`VACUUM INTO '${copy}'`).pipe(
          Effect.provide(database),
          Effect.flip,
        );
        assert.match(vacuum.message, /only a statement that reads/);
        assert.isFalse(yield* (yield* FileSystem.FileSystem).exists(copy));
        const kept = yield* SqlClient.SqlClient.pipe(
          Effect.flatMap((sql) => sql`SELECT count(*) AS n FROM factory_stage_runs`),
        );
        assert.deepStrictEqual(kept, [{ n: 3 }]);
      }),
    ),
  );
});

describe("stepNameOf and findingOf", () => {
  it("reads the steps that did work and the findings stages return", () => {
    assert.deepStrictEqual(
      [
        "stage:build:2",
        "stage:build:1:m2",
        "coordinator:4",
        "fixer:checks:1",
        "checks:checks:3",
        "launch:build:1",
        "@pool:factory",
      ].map(stepNameOf),
      [
        { kind: "agent", stage: "build", iteration: 2, retry: 0 },
        { kind: "agent", stage: "build", iteration: 1, retry: 2 },
        { kind: "coordinator", stage: "@coordinator", iteration: 4, retry: 0 },
        { kind: "fixer", stage: "checks", iteration: 1, retry: 0 },
        { kind: "check", stage: "checks", iteration: 3, retry: 0 },
        null,
        null,
      ],
    );
    assert.deepStrictEqual(findingOf("No tests for the empty cart"), {
      text: "No tests for the empty cart",
      severity: null,
      category: null,
      file: null,
      line: null,
    });
    assert.deepStrictEqual(findingOf({ text: "x", severity: "urgent" })?.severity, null);
  });
});
