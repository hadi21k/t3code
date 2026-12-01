import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ChatAttachmentId, FactoryTaskId, ProjectId } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Latch from "effect/Latch";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import WorkflowsMigration from "../../persistence/Migrations/110_Workflows.ts";
import WorkflowSkippedRunsMigration from "../../persistence/Migrations/113_WorkflowSkippedRuns.ts";
import WorkflowRunTagsMigration from "../../persistence/Migrations/115_WorkflowRunTags.ts";
import WorkflowMailSenderMigration from "../../persistence/Migrations/117_WorkflowMailSender.ts";
import WorkflowPoolsMigration from "../../persistence/Migrations/118_WorkflowPools.ts";
import WorkflowRunSubjectMigration from "../../persistence/Migrations/119_WorkflowRunSubject.ts";
import { type AgentResult, WorkflowAgents } from "../../workflows/WorkflowAgents.ts";
import * as WorkflowEngine from "../../workflows/WorkflowEngine.ts";
import { unavailable, WorkflowForge } from "../../workflows/WorkflowForge.ts";
import * as Workflows from "../../workflows/Workflows.ts";
import * as FactoryStore from "../FactoryStore.ts";
import { coordinatorStageOf, fixerStageOf, stageLaunchOf } from "./agentProfile.ts";
import type { FixerResult } from "./brief.ts";
import type { CoordinatorMove } from "./coordinator.ts";
import * as FactoryRunStore from "./FactoryRunStore.ts";
import {
  FactoryStepPort,
  type PullRequestOpened,
  type ReviewComment,
  type StageLaunch,
} from "./FactoryStepPort.ts";
import { factoryTask } from "./factoryTask.ts";
import { applyRunOverrides, filesOf, freezeDefinition, storeFiles } from "./frozen.ts";
import type { RunOverrides } from "./FactoryStepPort.ts";
import { runOverlayOf } from "./runView.ts";
import { factoryDeniedToolNames } from "./t3ToolPolicy.ts";
import { factoryRunEntryOf } from "./timeline.ts";

const encoder = new TextEncoder();

const AGENT = (description: string, extra = "") =>
  `---\ndescription: ${description}\nmodel:\n  instanceId: claudeAgent\n  model: claude-sonnet-4-6\n${extra}---\n\n${description}\n`;

/** The default workflow of the plan: no gate before the pull request. */
const DEFAULT_SETUP: Record<string, string> = {
  "factory.yaml": "format: 1\nworkflow: default\ncoordinator:\n  agent: coordinator\n",
  "workflows/default.yaml": [
    "start: specification",
    "stages:",
    "  specification:\n    kind: agent\n    title: Specification\n    agent: specification\n    next: [build]",
    "  build:\n    kind: agent\n    title: Build\n    agent: builder\n    inputs: [specification, checks, review]\n    next: [checks]",
    "  checks:\n    kind: check\n    title: Checks\n    check: project\n    next: [review, build]\n    onFail: build",
    "  review:\n    kind: agent\n    title: Review\n    agent: reviewer\n    interactionMode: plan\n    criteria: required\n    next: [pr, build]\n    onFail: build",
    "  pr:\n    kind: pr\n    title: Pull request\n    next: [build]",
    "",
  ].join("\n"),
  "agents/specification.md": AGENT("Writes the specification.", "interactionMode: plan\n"),
  "agents/builder.md": AGENT("Builds the task.", "tools: [Read, Edit, Write, Bash]\n"),
  "agents/reviewer.md": AGENT("Reviews read-only.", "interactionMode: plan\ntools: [Read, Grep]\n"),
  "agents/coordinator.md": AGENT("Picks the next stage."),
  "checks/project.yaml": "commands:\n  - name: tests\n    run: npm test\n",
};

/** The default workflow with an added gate after the specification (factory-format 3.5). */
const GATED_SETUP: Record<string, string> = {
  ...DEFAULT_SETUP,
  "workflows/default.yaml": DEFAULT_SETUP["workflows/default.yaml"]!.replace(
    "agent: specification\n    next: [build]",
    "agent: specification\n    next: [approve]",
  ).concat(
    "  approve:\n    kind: gate\n    title: Approve the specification\n    onChanges: specification\n    next: [build]\n",
  ),
};

type Outcome = "pass" | "fail" | "blocked";

interface Script {
  /** Outcomes per stage, in order; past the end, `pass`. */
  readonly agents: Record<string, Array<Outcome>>;
  /** Check outcomes in order; past the end, `pass`. */
  readonly checks: Array<"pass" | "fail">;
  /** The coordinator's moves in order; past the end, the default next stage its brief names. */
  readonly coordinator?: Array<CoordinatorMove>;
  /** The workflow version the engine runs; the newest by default. */
  readonly version?: 1 | 2 | 3;
  /** A sealed instance (D37): its cap is full access. */
  readonly sealed?: boolean;
  /** The fixer's results in order; past the end, it could not fix it. */
  readonly fixer?: Array<FixerResult>;
  /** The task's files as each stage launch gets them. */
  readonly files?: Pick<StageLaunch, "attachments" | "files">;
}

/** A provider instance that does not apply agent profiles, for a launch that must be refused. */
const NO_PROFILES = "noProfiles";

/** Agents the test scripts: each turn answers at once with the next outcome for its stage. */
const scriptedAgents = (script: Script) => {
  const started: Array<Parameters<WorkflowAgents["Service"]["start"]>[0]> = [];
  let threads = 0;
  const hold = { stage: null as string | null };
  const moves = [...(script.coordinator ?? [])];
  const fixes = [...(script.fixer ?? [])];
  const threadOf = new Map<string, string>();
  const service = WorkflowAgents.of({
    start: (input) =>
      Effect.sync(() => {
        started.push(input);
        const threadId = input.thread ?? `thread-${++threads}`;
        threadOf.set(input.key, threadId);
        return { threadId, turnId: input.key };
      }),
    result: (turn) =>
      Effect.suspend(() => {
        const step = turn.turnId.split("/")[1] ?? "";
        if (step.startsWith("fixer:")) {
          const output: FixerResult = fixes.shift() ?? {
            outcome: "failed",
            cause: "Nothing found",
            summary: "",
            ownerReason: null,
            question: null,
          };
          return Effect.succeed<AgentResult>({
            ending: "completed",
            detail: "",
            reply: "",
            output,
          });
        }
        if (step.startsWith("coordinator:")) {
          const brief = started.find((start) => start.key === turn.turnId)?.prompt ?? "";
          const fallback = /Default next stage: `([^`]+)`/.exec(brief)?.[1] ?? null;
          const output: CoordinatorMove = moves.shift() ?? {
            kind: "run",
            stage: fallback,
            brief: "",
            reason: "The default next stage.",
          };
          return Effect.succeed<AgentResult>({
            ending: "completed",
            detail: "",
            reply: "",
            output: output as never,
          });
        }
        const stage = step.split(":")[1] ?? "";
        if (hold.stage === stage) return Effect.never;
        const queue = script.agents[stage] ?? [];
        const outcome = queue.shift() ?? "pass";
        const output = {
          outcome,
          summary: `${stage} ${outcome}`,
          criteria: [
            {
              id: "AC1",
              verdict: outcome === "pass" ? "pass" : "fail",
              evidence: `${stage} looked`,
            },
          ],
          findings: outcome === "fail" ? [`${stage} found a problem`] : [],
          question: outcome === "blocked" ? "Which currency?" : null,
        };
        return Effect.succeed<AgentResult>({ ending: "completed", detail: "", reply: "", output });
      }),
    interrupt: () => Effect.succeed("stopped" as const),
  });
  return { service, started, hold, threadOf };
};

/** The forge a test plays: pull requests it opens, comments and merges by hand. */
const testForge = () => {
  const pullRequests: Array<{
    number: number;
    url: string;
    state: "open" | "merged" | "closed";
    pushes: number;
    comments: Array<ReviewComment>;
    actions: Array<string>;
  }> = [];
  return { pullRequests };
};

const setup = Effect.fn("setup")(function* (files: Record<string, string>, script: Script) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-factory-run-" });
  const database = NodeSqliteClient.layer({ filename: path.join(home, "state.sqlite") });
  yield* Effect.provide(
    Effect.andThen(WorkflowsMigration, WorkflowSkippedRunsMigration).pipe(
      Effect.andThen(WorkflowRunTagsMigration),
      Effect.andThen(WorkflowMailSenderMigration),
      Effect.andThen(WorkflowPoolsMigration),
      Effect.andThen(WorkflowRunSubjectMigration),
    ),
    database,
  );
  const stores = FactoryRunStore.layer.pipe(
    Layer.provideMerge(FactoryStore.layer),
    Layer.provideMerge(database),
  );
  const factoryFiles = Object.entries(files).map(([filePath, text]) => ({
    path: filePath,
    bytes: encoder.encode(text),
  }));
  const definition = freezeDefinition(factoryFiles);
  const agents = scriptedAgents(script);
  const forge = testForge();
  const approvedCommands = { hash: null as string | null };
  const checks = [...script.checks];

  const port = Layer.effect(
    FactoryStepPort,
    Effect.gen(function* () {
      const runs = yield* FactoryRunStore.FactoryRunStore;
      return FactoryStepPort.of({
        definition: (p) =>
          runs.definitionFiles(ProjectId.make(p.projectId), p.definitionHash).pipe(
            Effect.map((stored) =>
              applyRunOverrides(freezeDefinition(filesOf(Option.getOrThrow(stored))), p.overrides),
            ),
            Effect.orDie,
          ),
        setup: (p) =>
          Effect.succeed({
            key: "SF-1",
            number: 1,
            title: "Export as CSV",
            description: "Add an export button.",
            criteria: [{ id: "AC1", text: "The button downloads a CSV." }],
            baseBranch: "main",
            branch: `factory/sf-1-a${p.attempt}`,
            cap: script.sealed === true ? "full-access" : "auto",
            poolSize: 1,
            enabledGates: [],
            commandsApproved: approvedCommands.hash === definition.commandsHash,
            sealed: script.sealed === true,
            context: [],
            lookEvery: "1 minute",
          }),
        event: (p, runId, step, write) =>
          runs
            .appendEvent(FactoryTaskId.make(p.taskId), runId, {
              ...write,
              dedupeKey: `run:${runId}:${step}`,
            })
            .pipe(Effect.asVoid, Effect.orDie),
        launch: (_p, frozen, stage, _setup, role = "stage") =>
          Effect.succeed({
            ...(role === "coordinator" ? {} : (script.files ?? {})),
            ...stageLaunchOf({
              definition: frozen,
              stage:
                role === "coordinator"
                  ? coordinatorStageOf(frozen)
                  : role === "fixer"
                    ? fixerStageOf(
                        frozen,
                        frozen.stages.find((entry) => entry.name === stage)!,
                      )
                    : frozen.stages.find((entry) => entry.name === stage)!,
              pluginDir: null,
              role,
              instance: {
                cap: script.sealed === true ? "full-access" : "auto",
                mcpServers: ["docs"],
                supportsProfiles: (instanceId) => instanceId !== NO_PROFILES,
                deniedTools: factoryDeniedToolNames(),
              },
            }),
          }),
        prepareWorktree: (_p, setup) => Effect.succeed(`/worktrees/${setup.branch}`),
        recordStage: (p, runId, step, record) =>
          runs
            .recordStage(
              FactoryTaskId.make(p.taskId),
              runId,
              step,
              record,
              "2026-01-01T00:00:00.000Z",
            )
            .pipe(Effect.orDie),
        runChecks: () =>
          Effect.sync(() => {
            const outcome = checks.shift() ?? "pass";
            return {
              outcome,
              commands: [
                {
                  name: "tests",
                  required: true,
                  exitCode: outcome === "pass" ? 0 : 1,
                  durationMs: 10,
                  logPath: "/logs/tests.log",
                  tail: outcome === "pass" ? "ok" : "2 failed",
                },
              ],
            };
          }),
        approval: (runId, question) =>
          runs.approval(runId, question).pipe(
            Effect.map((row) =>
              Option.match(row, {
                onNone: () => null,
                onSome: (found) => ({
                  decision: found.decision,
                  comment: found.comment,
                  by: found.label,
                }),
              }),
            ),
            Effect.orDie,
          ),
        openPullRequest: (_p, _runId, input) =>
          Effect.sync((): PullRequestOpened => {
            const open = forge.pullRequests.find((pr) => pr.state === "open");
            if (open !== undefined) {
              open.pushes += 1;
              return {
                number: open.number,
                url: open.url,
                commit: `c${open.pushes}`,
                pushed: true,
              };
            }
            const number = forge.pullRequests.length + 7;
            forge.pullRequests.push({
              number,
              url: `https://forge.invalid/pull/${number}`,
              state: "open",
              pushes: 1,
              comments: [],
              actions: [`open:${input.title}`],
            });
            return {
              number,
              url: `https://forge.invalid/pull/${number}`,
              commit: "c1",
              pushed: true,
            };
          }),
        lookPullRequest: (_p, pullRequest, seen) =>
          Effect.sync(() => {
            const found = forge.pullRequests.find((pr) => pr.url === pullRequest.url)!;
            return {
              state: found.state,
              comments: found.comments.filter((comment) => !seen.includes(comment.id)),
            };
          }),
        runEnded: () => Effect.void,
      });
    }),
  ).pipe(Layer.provide(stores));

  const clock = yield* Latch.make(true);
  const boot = <A, E>(
    use: Effect.Effect<
      A,
      E,
      | Workflows.Workflows
      | FactoryRunStore.FactoryRunStore
      | FactoryStore.FactoryStore
      | SqlClient.SqlClient
    >,
  ) =>
    Effect.gen(function* () {
      const built = yield* Layer.build(port);
      const engine = WorkflowEngine.layer([
        factoryTask(Context.get(built, FactoryStepPort), script.version ?? 3),
      ]).pipe(
        Layer.provide(Layer.succeed(WorkflowAgents, agents.service)),
        Layer.provide(Layer.succeed(WorkflowForge, unavailable)),
        Layer.provide(database),
        Layer.provide(NodeCrypto.layer),
      );
      return yield* Effect.raceFirst(
        Effect.scoped(Effect.provide(use, Layer.mergeAll(engine, stores))),
        Effect.forever(Effect.andThen(clock.await, TestClock.adjust("1 second"))),
      );
    }).pipe(Effect.scoped);

  /** The instance's overrides a start reads, as `FactoryRuns` takes them at that moment. */
  const startOverrides: { value: RunOverrides | undefined } = { value: undefined };
  /** A Ready task on a project with a factory, started under the setup's version. */
  const startTask = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const runs = yield* FactoryRunStore.FactoryRunStore;
    const store = yield* FactoryStore.FactoryStore;
    yield* store.ready;
    const at = "2026-01-01T00:00:00.000Z";
    yield* sql`INSERT OR IGNORE INTO factory_projects (project_id, task_prefix, created_at, updated_at) VALUES ('project-1', 'SF', ${at}, ${at})`;
    yield* sql`INSERT OR IGNORE INTO factory_definition_versions (project_id, hash, ordinal, format, dirty, content_json, commands_hash, created_at) VALUES ('project-1', ${definition.hash}, 1, 1, 0, '{}', ${definition.commandsHash}, ${at})`;
    yield* sql`INSERT INTO factory_tasks (task_id, project_id, number, title, description, priority, repository, base_branch, state, ready_at, created_at, updated_at) VALUES ('task-1', 'project-1', 1, 'Export as CSV', '', 'normal', 'shop', 'main', 'ready', ${at}, ${at}, ${at})`;
    const started = Option.getOrThrow(
      yield* runs.startTask(
        FactoryTaskId.make("task-1"),
        definition.hash,
        storeFiles(factoryFiles),
      ),
    );
    const workflows = yield* Workflows.Workflows;
    const { runId } = yield* workflows.start(
      "factory-task",
      {
        taskId: "task-1",
        projectId: "project-1",
        attempt: started.attempt,
        definitionHash: definition.hash,
        ...(startOverrides.value === undefined ? {} : { overrides: startOverrides.value }),
      },
      { idempotencyKey: `factory-task:task-1:${started.attempt}` },
    );
    yield* runs.setRunId(FactoryTaskId.make("task-1"), started.attempt, runId);
    return runId;
  });

  const eventKinds = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return (yield* sql<{
      readonly kind: string;
    }>`SELECT kind FROM factory_task_events WHERE task_id = 'task-1' ORDER BY seq`).map(
      (row) => row.kind,
    );
  });

  /** The owner's answer through the factory: its approval row, then the engine's question. */
  const ownerAnswers = (
    runId: string,
    question: string,
    decision: "approve" | "request-changes" | "reject" | "retry" | "answer",
    comment: string | null = null,
  ) =>
    Effect.gen(function* () {
      const runs = yield* FactoryRunStore.FactoryRunStore;
      const workflows = yield* Workflows.Workflows;
      yield* runs.insertApproval(
        {
          taskId: FactoryTaskId.make("task-1"),
          runId,
          question,
          kind: question.startsWith("gate")
            ? "gate"
            : question.startsWith("commands")
              ? "commands"
              : question.startsWith("question")
                ? "question"
                : "budget",
          stage: null,
          iteration: 1,
          decision,
          comment,
          sessionId: "session-1",
          label: "you",
          requestId: `answer:${question}`,
        },
        {
          kind: "approval.decided",
          actor: "owner",
          data: { question, decision, comment, by: "you" },
          dedupeKey: `cmd:answer:${question}`,
        },
        ProjectId.make("project-1"),
      );
      yield* workflows.answer(
        runId,
        question,
        { choice: decision, ...(comment === null ? {} : { reason: comment }) },
        { label: "you", sessionId: "session-1" },
      );
    });

  const waiting = (runId: string, detail: string) =>
    Effect.flatMap(Workflows.Workflows, (workflows) =>
      workflows.waitFor(runId, (run) => run.status === "waiting" && run.detail === detail),
    );

  return {
    boot,
    startTask,
    eventKinds,
    ownerAnswers,
    waiting,
    agents,
    forge,
    definition,
    approvedCommands,
    clock,
    startOverrides,
  };
});

const run = <A, E>(
  effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | import("effect/Scope").Scope>,
) => effect.pipe(Effect.provide(NodeServices.layer), Effect.scoped);

it.effect(
  "runs specification, build, checks, review and the pull request unattended, one result and one event per step",
  () =>
    run(
      Effect.gen(function* () {
        const harness = yield* setup(DEFAULT_SETUP, { agents: {}, checks: [] });
        harness.approvedCommands.hash = harness.definition.commandsHash;
        yield* harness.boot(
          Effect.gen(function* () {
            const runId = yield* harness.startTask;
            yield* harness.waiting(runId, "sleep pr:wait:1:1");
            const kinds = yield* harness.eventKinds;
            // A coordinator turn picks every next stage.
            assert.deepStrictEqual(kinds, [
              "run.requested",
              "run.started",
              "coordinator.decided",
              "stage.started",
              "stage.finished",
              "coordinator.decided",
              "stage.started",
              "stage.finished",
              "coordinator.decided",
              "stage.started",
              "stage.finished",
              "coordinator.decided",
              "stage.started",
              "stage.finished",
              "coordinator.decided",
              "pr.opened",
            ]);
            const runs = yield* FactoryRunStore.FactoryRunStore;
            const results = yield* runs.stageResults(FactoryTaskId.make("task-1"));
            assert.deepStrictEqual(
              results.map(
                (result) => `${result.stage}:${result.outcome}:${result.runtimeMode ?? "-"}`,
              ),
              ["specification:pass:auto", "build:pass:auto", "checks:pass:-", "review:pass:auto"],
            );
            // Every agent stage got its own profile and the factory's T3 tool policy, not the brief.
            const stageStarts = harness.agents.started.filter((start) =>
              start.key.includes("/stage:"),
            );
            const launches = stageStarts.map((start) => ({
              step: start.key.split("/")[1],
              launch: start.launch,
            }));
            assert.include(
              launches[1]!.launch?.agentProfile?.instructions ?? "",
              "Builds the task.",
            );
            assert.notInclude(stageStarts[1]!.prompt, "Builds the task.");
            assert.include(
              launches[2]!.launch?.agentProfile?.deniedTools ?? [],
              "mcp__t3-code__pull_request_merge",
            );
            assert.equal(launches[2]!.launch?.interactionMode, "plan");
            assert.deepEqual(launches[1]!.launch?.toolOverrides, { mcpServers: { docs: false } });
            // Every stage works in the task's one worktree, made before the first.
            for (const entry of launches) {
              assert.deepEqual(entry.launch?.workspace, {
                type: "existing_worktree",
                worktreePath: "/worktrees/factory/sf-1-a1",
                branch: "factory/sf-1-a1",
              });
            }
            // In review while the pull request is open and waited on.
            const overlay = runOverlayOf({
              events: kinds.map((kind) => ({
                kind,
                data:
                  kind === "pr.opened" ? { number: 7, url: "https://forge.invalid/pull/7" } : {},
              })),
              run: { status: "waiting", detail: "sleep pr:wait:1:1" },
              reconciled: false,
              question: null,
              limitedUntil: null,
              criteriaTotal: 1,
              criteriaPassed: 1,
            });
            assert.equal(overlay.column, "in-review");
            harness.forge.pullRequests[0]!.state = "merged";
            const workflows = yield* Workflows.Workflows;
            const done = yield* workflows.waitFor(runId, (r) => r.status === "completed");
            assert.deepStrictEqual(done.result, { outcome: "merged" });
            assert.equal((yield* harness.eventKinds).at(-1), "pr.merged");
            // The factory never merged or commented: the forge saw only the opening.
            assert.deepStrictEqual(harness.forge.pullRequests[0]!.actions, [
              "open:SF-1 Export as CSV",
            ]);
          }),
        );
      }),
    ),
);

it.effect(
  "a failing check goes back to build at most 3 times, then waits for the owner, and Resume goes on",
  () =>
    run(
      Effect.gen(function* () {
        const harness = yield* setup(DEFAULT_SETUP, {
          agents: {},
          checks: ["fail", "fail", "fail", "fail"],
        });
        harness.approvedCommands.hash = harness.definition.commandsHash;
        yield* harness.boot(
          Effect.gen(function* () {
            const runId = yield* harness.startTask;
            yield* harness.waiting(runId, "budget:checks:4");
            const runs = yield* FactoryRunStore.FactoryRunStore;
            const results = yield* runs.stageResults(FactoryTaskId.make("task-1"));
            assert.equal(results.filter((r) => r.stage === "build").length, 4);
            assert.equal(
              results.filter((r) => r.stage === "checks" && r.outcome === "fail").length,
              4,
            );
            // Build was sent back on its own thread with the failed checks in its brief.
            const builds = harness.agents.started.filter((start) =>
              start.key.includes("stage:build"),
            );
            assert.isTrue(
              builds
                .slice(1)
                .every((start) => start.thread === builds[0]!.thread || start.thread !== undefined),
            );
            assert.include(builds[1]!.prompt, "tests exited 1");
            yield* harness.ownerAnswers(runId, "budget:checks:4", "retry");
            yield* harness.waiting(runId, "sleep pr:wait:1:1");
          }),
        );
      }),
    ),
);

it.effect(
  "an added gate passes only on the owner's approval row; request changes and reject do what they say",
  () =>
    run(
      Effect.gen(function* () {
        const harness = yield* setup(GATED_SETUP, { agents: {}, checks: [] });
        harness.approvedCommands.hash = harness.definition.commandsHash;
        yield* harness.boot(
          Effect.gen(function* () {
            const runId = yield* harness.startTask;
            const workflows = yield* Workflows.Workflows;
            yield* harness.waiting(runId, "gate:approve:1");
            // An engine answer with no approval row (as `t3 workflow signal` sends) does not pass.
            yield* workflows.answer(
              runId,
              "gate:approve:1",
              { choice: "approve" },
              { label: "cli" },
            );
            yield* harness.waiting(runId, "gate:approve:1:r1");
            assert.include(yield* harness.eventKinds, "approval.ignored");
            // Request changes: back to the specification's own thread with the comment.
            yield* harness.ownerAnswers(
              runId,
              "gate:approve:1:r1",
              "request-changes",
              "Cover refunds too",
            );
            yield* harness.waiting(runId, "gate:approve:2");
            const specs = harness.agents.started.filter((start) =>
              start.key.includes("stage:specification"),
            );
            assert.equal(specs.length, 2);
            assert.equal(specs[1]!.thread, harness.agents.threadOf.get(specs[0]!.key));
            assert.include(specs[1]!.prompt, "Cover refunds too");
            // Reject ends the run, stopped with the reason.
            yield* harness.ownerAnswers(runId, "gate:approve:2", "reject", "Not this quarter");
            const ended = yield* workflows.waitFor(runId, (r) => r.status === "stopped");
            assert.equal(ended.detail, "rejected: Not this quarter");
            // One history line per answer: request changes, then reject.
            const decided = (yield* harness.eventKinds).filter(
              (kind) => kind === "approval.decided",
            );
            assert.equal(decided.length, 2);
          }),
        );
      }),
    ),
);

it.effect(
  "a changed command set asks the owner before any check runs; an approved set runs without asking",
  () =>
    run(
      Effect.gen(function* () {
        const harness = yield* setup(DEFAULT_SETUP, { agents: {}, checks: [] });
        yield* harness.boot(
          Effect.gen(function* () {
            const runId = yield* harness.startTask;
            const name = `commands:${harness.definition.commandsHash.slice(0, 8)}`;
            yield* harness.waiting(runId, name);
            const runs = yield* FactoryRunStore.FactoryRunStore;
            const before = yield* runs.stageResults(FactoryTaskId.make("task-1"));
            assert.isFalse(before.some((result) => result.stage === "checks"));
            const workflows = yield* Workflows.Workflows;
            const [question] = (yield* workflows.questions).filter((q) => q.runId === runId);
            assert.deepInclude(
              (question!.request as { data: { commands: Array<unknown> } }).data.commands,
              {
                check: "project",
                name: "tests",
                run: "npm test",
                cwd: null,
              },
            );
            yield* harness.ownerAnswers(runId, name, "approve");
            yield* harness.waiting(runId, "sleep pr:wait:1:1");
          }),
        );
      }),
    ),
);

it.effect(
  "a new review comment sends the work to build and the fix is pushed to the same pull request",
  () =>
    run(
      Effect.gen(function* () {
        const harness = yield* setup(DEFAULT_SETUP, { agents: {}, checks: [] });
        harness.approvedCommands.hash = harness.definition.commandsHash;
        yield* harness.boot(
          Effect.gen(function* () {
            const runId = yield* harness.startTask;
            yield* harness.waiting(runId, "sleep pr:wait:1:1");
            // A look that finds nothing new writes no event.
            yield* harness.waiting(runId, "sleep pr:wait:1:2");
            const quiet = yield* harness.eventKinds;
            assert.equal(quiet.at(-1), "pr.opened");
            harness.forge.pullRequests[0]!.comments.push({
              id: "c-1",
              author: "owner",
              body: "Name the file export.csv",
              path: "src/export.ts",
              line: 12,
              url: "https://forge.invalid/pull/7#c-1",
            });
            yield* harness.waiting(runId, "sleep pr:wait:2:1");
            const kinds = yield* harness.eventKinds;
            assert.includeMembers(kinds, ["pr.feedback", "pr.pushed"]);
            const builds = harness.agents.started.filter((start) =>
              start.key.includes("stage:build"),
            );
            assert.equal(builds.length, 2);
            assert.include(builds[1]!.prompt, "src/export.ts:12");
            assert.include(builds[1]!.prompt, "https://forge.invalid/pull/7#c-1");
            assert.equal(harness.forge.pullRequests.length, 1);
            assert.equal(harness.forge.pullRequests[0]!.pushes, 2);
            // The same comment is not taken again in a later round.
            yield* harness.waiting(runId, "sleep pr:wait:2:2");
            assert.equal(
              (yield* harness.eventKinds).filter((kind) => kind === "pr.feedback").length,
              1,
            );
          }),
        );
      }),
    ),
);

it.effect("a server stopped mid-build resumes the task with no duplicate history", () =>
  run(
    Effect.gen(function* () {
      const harness = yield* setup(DEFAULT_SETUP, { agents: {}, checks: [] });
      harness.approvedCommands.hash = harness.definition.commandsHash;
      harness.agents.hold.stage = "build";
      const runId = yield* harness.boot(
        Effect.gen(function* () {
          const id = yield* harness.startTask;
          const workflows = yield* Workflows.Workflows;
          yield* workflows.waitFor(
            id,
            (r) => r.status === "waiting" && (r.detail ?? "").startsWith("agent stage:build"),
          );
          return id;
        }),
      );
      harness.agents.hold.stage = null;
      yield* harness.boot(
        Effect.gen(function* () {
          yield* harness.waiting(runId, "sleep pr:wait:1:1");
          const kinds = yield* harness.eventKinds;
          assert.equal(kinds.filter((kind) => kind === "run.started").length, 1);
          assert.equal(kinds.filter((kind) => kind === "stage.started").length, 4);
          assert.equal(kinds.filter((kind) => kind === "stage.finished").length, 4);
        }),
      );
    }),
  ),
);

it.effect("a cancel returns the task to Backlog once, whoever reports it", () =>
  run(
    Effect.gen(function* () {
      const harness = yield* setup(DEFAULT_SETUP, { agents: {}, checks: [] });
      harness.agents.hold.stage = "specification";
      yield* harness.boot(
        Effect.gen(function* () {
          const runId = yield* harness.startTask;
          const runs = yield* FactoryRunStore.FactoryRunStore;
          const cancel = (key: string) =>
            runs.returnToBacklog(FactoryTaskId.make("task-1"), runId, {
              kind: "run.cancelled",
              actor: "owner",
              data: { runId },
              dedupeKey: key,
            });
          // The owner's cancel, then the run's own end reporting the same cancel.
          assert.isTrue(yield* cancel("cmd:cancel-1"));
          assert.isFalse(yield* cancel(`run:${runId}:cancelled`));
          const kinds = yield* harness.eventKinds;
          assert.equal(kinds.filter((kind) => kind === "run.cancelled").length, 1);
        }),
      );
    }),
  ),
);

it.effect("a run uses the instance's overrides of its start, and keeps them when they change", () =>
  run(
    Effect.gen(function* () {
      const harness = yield* setup(DEFAULT_SETUP, { agents: {}, checks: [] });
      harness.approvedCommands.hash = harness.definition.commandsHash;
      const override = (model: string): RunOverrides => ({
        models: { builder: { instanceId: "claudeAgent", model } },
        gates: [],
        maxRuntimeMode: "auto",
      });
      harness.startOverrides.value = override("claude-opus-override");
      harness.agents.hold.stage = "build";
      const runId = yield* harness.boot(
        Effect.gen(function* () {
          const id = yield* harness.startTask;
          const workflows = yield* Workflows.Workflows;
          yield* workflows.waitFor(
            id,
            (r) => r.status === "waiting" && (r.detail ?? "").startsWith("agent stage:build"),
          );
          return id;
        }),
      );
      // The owner saves another override while the task runs; the server restarts.
      harness.startOverrides.value = override("claude-haiku-later");
      harness.agents.hold.stage = null;
      yield* harness.boot(harness.waiting(runId, "sleep pr:wait:1:1"));
      const builds = harness.agents.started.filter((start) => start.key.includes("stage:build"));
      assert.isAbove(builds.length, 0);
      for (const build of builds) assert.equal(build.model?.model, "claude-opus-override");
      // Agents the override does not name keep their own model.
      const spec = harness.agents.started.find((start) =>
        start.key.includes("stage:specification"),
      );
      assert.equal(spec?.model?.model, "claude-sonnet-4-6");
    }),
  ),
);

it.effect(
  "a running task keeps the skill and agent text it started with when the setup changes",
  () =>
    run(
      Effect.gen(function* () {
        const withSkill = (notes: string, builder: string): Record<string, string> => ({
          ...DEFAULT_SETUP,
          "agents/builder.md": AGENT(builder, "skills: [notes]\n"),
          "skills/notes/SKILL.md": `---\ndescription: Notes.\n---\n\n${notes}\n`,
        });
        const harness = yield* setup(withSkill("Original notes.", "Builds the task."), {
          agents: {},
          checks: [],
        });
        harness.approvedCommands.hash = harness.definition.commandsHash;
        harness.agents.hold.stage = "build";
        const runId = yield* harness.boot(
          Effect.gen(function* () {
            const id = yield* harness.startTask;
            const workflows = yield* Workflows.Workflows;
            yield* workflows.waitFor(
              id,
              (r) => r.status === "waiting" && (r.detail ?? "").startsWith("agent stage:build"),
            );
            // The owner edits the skill and the agent, and the next task starts under that version.
            const edited = Object.entries(withSkill("Edited notes.", "Builds it differently.")).map(
              ([filePath, text]) => ({ path: filePath, bytes: encoder.encode(text) }),
            );
            const next = freezeDefinition(edited);
            assert.notEqual(next.hash, harness.definition.hash);
            const sql = yield* SqlClient.SqlClient;
            const runs = yield* FactoryRunStore.FactoryRunStore;
            const at = "2026-01-01T00:00:00.000Z";
            yield* sql`INSERT INTO factory_definition_versions (project_id, hash, ordinal, format, dirty, content_json, commands_hash, created_at) VALUES ('project-1', ${next.hash}, 2, 1, 0, '{}', ${next.commandsHash}, ${at})`;
            yield* sql`INSERT INTO factory_tasks (task_id, project_id, number, title, description, priority, repository, base_branch, state, ready_at, created_at, updated_at) VALUES ('task-2', 'project-1', 2, 'Later', '', 'normal', 'shop', 'main', 'ready', ${at}, ${at}, ${at})`;
            yield* runs.startTask(FactoryTaskId.make("task-2"), next.hash, storeFiles(edited));
            const pinned = Option.getOrThrow(
              yield* runs.definitionFiles(ProjectId.make("project-1"), harness.definition.hash),
            );
            const skill = filesOf(pinned).find((file) => file.path === "skills/notes/SKILL.md")!;
            assert.include(new TextDecoder().decode(skill.bytes), "Original notes.");
            return id;
          }),
        );
        harness.agents.hold.stage = null;
        yield* harness.boot(harness.waiting(runId, "sleep pr:wait:1:1"));
        // Every build launch of the run reads the agent as pinned, not as edited since.
        const builds = harness.agents.started.filter((start) => start.key.includes("stage:build"));
        assert.isAbove(builds.length, 0);
        for (const build of builds) {
          assert.include(build.launch?.agentProfile?.instructions ?? "", "Builds the task.");
        }
      }),
    ),
);

it.effect(
  "an agent naming an MCP server the instance lacks stops the run in Needs you, naming it",
  () =>
    run(
      Effect.gen(function* () {
        const harness = yield* setup(
          {
            ...DEFAULT_SETUP,
            "agents/builder.md": AGENT("Builds the task.", "mcpServers: [wiki]\n"),
          },
          { agents: {}, checks: [] },
        );
        harness.approvedCommands.hash = harness.definition.commandsHash;
        yield* harness.boot(
          Effect.gen(function* () {
            const runId = yield* harness.startTask;
            yield* harness.waiting(runId, "question:build:1:blocked");
            const workflows = yield* Workflows.Workflows;
            const [question] = (yield* workflows.questions).filter((q) => q.runId === runId);
            assert.include(
              (question!.request as { title: string }).title,
              "needs the MCP server wiki, which this instance does not define",
            );
            // The stage never started: no agent turn, no result for build.
            assert.isFalse(
              harness.agents.started.some((start) => start.key.includes("stage:build")),
            );
            const runs = yield* FactoryRunStore.FactoryRunStore;
            const results = yield* runs.stageResults(FactoryTaskId.make("task-1"));
            assert.isFalse(results.some((result) => result.stage === "build"));
          }),
        );
      }),
    ),
);

it.effect("a stage held below what it asked for records both modes and says so", () =>
  run(
    Effect.gen(function* () {
      const harness = yield* setup(
        {
          ...DEFAULT_SETUP,
          "factory.yaml": `${DEFAULT_SETUP["factory.yaml"]}permissions:\n  maxRuntimeMode: full-access\n`,
          "agents/builder.md": AGENT(
            "Builds the task.",
            "runtimeMode: full-access\ntools: [Read, Edit, Write, Bash]\n",
          ),
        },
        { agents: {}, checks: [] },
      );
      harness.approvedCommands.hash = harness.definition.commandsHash;
      yield* harness.boot(
        Effect.gen(function* () {
          const runId = yield* harness.startTask;
          yield* harness.waiting(runId, "sleep pr:wait:1:1");
          const runs = yield* FactoryRunStore.FactoryRunStore;
          const results = yield* runs.stageResults(FactoryTaskId.make("task-1"));
          const build = results.find((result) => result.stage === "build")!;
          // The instance's cap is auto, below the full access the agent asked for.
          assert.equal(build.requestedRuntimeMode, "full-access");
          assert.equal(build.runtimeMode, "auto");
          assert.include(yield* harness.eventKinds, "stage.capped");
        }),
      );
    }),
  ),
);

it.effect("after the review-round limit, a further new comment stops the task in Needs you", () =>
  run(
    Effect.gen(function* () {
      const harness = yield* setup(DEFAULT_SETUP, { agents: {}, checks: [] });
      harness.approvedCommands.hash = harness.definition.commandsHash;
      yield* harness.boot(
        Effect.gen(function* () {
          const runId = yield* harness.startTask;
          const comment = (id: string) =>
            harness.forge.pullRequests[0]!.comments.push({
              id,
              author: "owner",
              body: `Change ${id}`,
              path: "src/export.ts",
              line: 12,
              url: `https://forge.invalid/pull/7#${id}`,
            });
          yield* harness.waiting(runId, "sleep pr:wait:1:1");
          // Three rounds fit the default limit: each goes back to build and returns to the pull request.
          for (const round of [1, 2, 3]) {
            comment(`c-${round}`);
            yield* harness.waiting(runId, `sleep pr:wait:${round + 1}:1`);
          }
          assert.equal(
            (yield* harness.eventKinds).filter((kind) => kind === "pr.feedback").length,
            3,
          );
          // The fourth is not taken: the task waits for the owner, who is asked.
          comment("c-4");
          yield* harness.waiting(runId, "budget:pr:4");
          assert.equal(
            (yield* harness.eventKinds).filter((kind) => kind === "pr.feedback").length,
            3,
          );
          const workflows = yield* Workflows.Workflows;
          const [question] = (yield* workflows.questions).filter((q) => q.runId === runId);
          assert.equal(question!.kind, "budget");
          assert.equal(
            harness.agents.started.filter((start) => start.key.includes("stage:build")).length,
            4,
          );
        }),
      );
    }),
  ),
);

/** The default workflow with the specification optional, as the plan's example setup has it. */
const OPTIONAL_SPEC_SETUP: Record<string, string> = {
  ...DEFAULT_SETUP,
  "workflows/default.yaml": DEFAULT_SETUP["workflows/default.yaml"]!.replace(
    "agent: specification\n    next: [build]",
    "agent: specification\n    optional: true\n    guidance: Skip it for a small, clearly described change.\n    next: [build]",
  ),
};

const runMove = (stage: string, reason: string, brief = ""): CoordinatorMove => ({
  kind: "run",
  stage,
  brief,
  reason,
});

const eventsOf = (kind: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{
      readonly actor: string;
      readonly data_json: string;
    }>`SELECT actor, data_json FROM factory_task_events WHERE task_id = 'task-1' AND kind = ${kind} ORDER BY seq`;
    return rows.map((row) => ({
      actor: row.actor,
      data: JSON.parse(row.data_json) as Record<string, unknown>,
    }));
  });

const historyLine = (kind: string, data: Record<string, unknown>) =>
  factoryRunEntryOf(
    { id: "1", at: "2026-01-01T00:00:00.000Z", actor: "coordinator", link: null } as never,
    kind,
    data,
  )?.text;

it.effect(
  "a small task skips the optional specification and the history records the coordinator's reason",
  () =>
    run(
      Effect.gen(function* () {
        const harness = yield* setup(OPTIONAL_SPEC_SETUP, {
          agents: {},
          checks: [],
          coordinator: [runMove("build", "A one-word copy fix needs no written plan.")],
        });
        harness.approvedCommands.hash = harness.definition.commandsHash;
        yield* harness.boot(
          Effect.gen(function* () {
            const runId = yield* harness.startTask;
            yield* harness.waiting(runId, "sleep pr:wait:1:1");
            assert.isFalse(
              harness.agents.started.some((start) => start.key.includes("stage:specification")),
            );
            const [first] = yield* eventsOf("coordinator.decided");
            assert.equal(first!.actor, "coordinator");
            assert.deepInclude(first!.data, {
              stage: "build",
              skipped: ["specification"],
              skippedTitles: ["Specification"],
              reason: "A one-word copy fix needs no written plan.",
            });
            assert.equal(
              historyLine("coordinator.decided", first!.data),
              "Coordinator skipped Specification and chose Build: A one-word copy fix needs no written plan.",
            );
            // The first coordinator brief offered the skip in words, with the stage's guidance.
            const brief = harness.agents.started.find((start) =>
              start.key.includes("/coordinator:1"),
            )!.prompt;
            assert.include(brief, "`build` (Build), which skips Specification");
            assert.include(brief, "Skip it for a small, clearly described change.");
          }),
        );
      }),
    ),
);

it.effect(
  "a move that skips a gate or names a stage not next is refused and recorded; after 3 the default is taken",
  () =>
    run(
      Effect.gen(function* () {
        const harness = yield* setup(GATED_SETUP, {
          agents: {},
          checks: [],
          coordinator: [
            runMove("specification", "Start with the plan."),
            runMove("build", "The plan is clear."),
            runMove("review", "Review it."),
            runMove("deploy", "Ship it."),
          ],
        });
        harness.approvedCommands.hash = harness.definition.commandsHash;
        yield* harness.boot(
          Effect.gen(function* () {
            const runId = yield* harness.startTask;
            yield* harness.waiting(runId, "gate:approve:1");
            const refused = yield* eventsOf("coordinator.refused");
            assert.deepStrictEqual(
              refused.map((event) => [event.data.rule, event.data.inARow]),
              [
                ["gate-skipped", 1],
                ["not-allowed", 2],
                ["unknown-stage", 3],
              ],
            );
            assert.equal(
              historyLine("coordinator.refused", refused[0]!.data),
              "Coordinator's choice of build was refused: Approve the specification is a gate and cannot be skipped",
            );
            const [defaulted] = yield* eventsOf("coordinator.defaulted");
            assert.deepInclude(defaulted!.data, { stage: "approve" });
            assert.equal(
              historyLine("coordinator.defaulted", defaulted!.data),
              "Three choices refused; taking the default next stage, Approve the specification",
            );
            // Each refused turn's successor was told why.
            const last = harness.agents.started.find((start) =>
              start.key.includes("/coordinator:4"),
            )!.prompt;
            assert.include(last, "Your choice of build was refused");
            assert.include(last, "Your choice of review was refused");
            // Nothing ran past the gate.
            assert.isFalse(
              harness.agents.started.some((start) => start.key.includes("stage:build")),
            );
          }),
        );
      }),
    ),
);

it.effect("a run that reaches its turn limit stops in Needs you, and Resume goes on", () =>
  run(
    Effect.gen(function* () {
      const harness = yield* setup(
        {
          ...DEFAULT_SETUP,
          "workflows/default.yaml": DEFAULT_SETUP["workflows/default.yaml"]!.replace(
            "start: specification\n",
            "start: specification\nlimits:\n  maxIterations: 2\n",
          ),
        },
        { agents: {}, checks: [] },
      );
      harness.approvedCommands.hash = harness.definition.commandsHash;
      yield* harness.boot(
        Effect.gen(function* () {
          const runId = yield* harness.startTask;
          yield* harness.waiting(runId, "budget:run:3");
          const workflows = yield* Workflows.Workflows;
          const [question] = (yield* workflows.questions).filter((q) => q.runId === runId);
          assert.equal(question!.kind, "budget");
          const kinds = yield* harness.eventKinds;
          assert.equal(kinds.filter((kind) => kind === "coordinator.decided").length, 2);
          const spent = yield* eventsOf("budget.spent");
          const overlay = runOverlayOf({
            events: spent.map((event) => ({ kind: "budget.spent", data: event.data })),
            run: { status: "waiting", detail: "budget:run:3" },
            reconciled: false,
            question: null,
            limitedUntil: null,
            criteriaTotal: 1,
            criteriaPassed: 0,
          });
          assert.equal(overlay.column, "needs-you");
          yield* harness.ownerAnswers(runId, "budget:run:3", "retry");
          yield* harness.waiting(runId, "budget:run:5");
        }),
      );
    }),
  ),
);

it.effect(
  "a question move puts the task in Needs you with the question, and the owner's answer continues the run",
  () =>
    run(
      Effect.gen(function* () {
        const harness = yield* setup(DEFAULT_SETUP, {
          agents: {},
          checks: [],
          coordinator: [
            {
              kind: "ask",
              stage: null,
              brief: "Which currency should the export use?",
              reason: "The task, the README and the export code name no currency.",
              ownerReason: "business-rule",
            },
          ],
        });
        harness.approvedCommands.hash = harness.definition.commandsHash;
        yield* harness.boot(
          Effect.gen(function* () {
            const runId = yield* harness.startTask;
            yield* harness.waiting(runId, "question:1");
            const workflows = yield* Workflows.Workflows;
            const [question] = (yield* workflows.questions).filter((q) => q.runId === runId);
            assert.equal(question!.kind, "question");
            assert.equal(
              (question!.request as { title: string }).title,
              "Which currency should the export use?",
            );
            const [asked] = yield* eventsOf("question.asked");
            assert.equal(asked!.actor, "coordinator");
            assert.isFalse(harness.agents.started.some((start) => start.key.includes("/stage:")));
            yield* harness.ownerAnswers(runId, "question:1", "answer", "Euros");
            yield* harness.waiting(runId, "sleep pr:wait:1:1");
            // The next turn read the answer, and the stage it chose got it in its brief.
            const next = harness.agents.started.find((start) =>
              start.key.includes("/coordinator:2"),
            )!.prompt;
            assert.include(next, "Answer: Euros");
            const spec = harness.agents.started.find((start) =>
              start.key.includes("stage:specification"),
            )!.prompt;
            assert.include(spec, "The owner answered: Euros");
          }),
        );
      }),
    ),
);

it.effect(
  "the coordinator's thread is read-only, in the main checkout, with no servers, helpers or workflow tool",
  () =>
    run(
      Effect.gen(function* () {
        const harness = yield* setup(
          {
            ...DEFAULT_SETUP,
            // What its file asks for does not matter: a coordinator turn is always read-only.
            "agents/coordinator.md": AGENT(
              "Picks the next stage.",
              "interactionMode: default\nmcpServers: [docs]\ncanLaunch: [builder]\n",
            ),
          },
          { agents: {}, checks: [] },
        );
        harness.approvedCommands.hash = harness.definition.commandsHash;
        yield* harness.boot(
          Effect.gen(function* () {
            const runId = yield* harness.startTask;
            yield* harness.waiting(runId, "sleep pr:wait:1:1");
            const turns = harness.agents.started.filter((start) =>
              start.key.includes("/coordinator:"),
            );
            assert.equal(turns.length, 5);
            for (const turn of turns) {
              // Read-only through its tools, not plan mode, whose rules wait for approval (#46).
              assert.equal(turn.launch?.interactionMode, "default");
              assert.includeMembers(
                [...(turn.launch?.agentProfile?.deniedTools ?? [])],
                ["Edit", "Write", "Bash", "ExitPlanMode"],
              );
              assert.include(turn.prompt, "it needs nobody's approval");
              assert.deepEqual(turn.launch?.workspace, { type: "root" });
              assert.deepEqual(turn.launch?.toolOverrides, { mcpServers: { docs: false } });
              assert.isUndefined(turn.launch?.agentProfile?.helpers);
              assert.include(
                turn.launch?.agentProfile?.deniedTools ?? [],
                "mcp__t3-code__t3_workflow",
              );
              // A new thread every turn: the coordinator holds no memory (D3).
              assert.isUndefined(turn.thread);
            }
          }),
        );
      }),
    ),
);

it.effect("a coordinator that cannot start counts as refused, and the run takes the default", () =>
  run(
    Effect.gen(function* () {
      const harness = yield* setup(
        {
          ...DEFAULT_SETUP,
          "agents/coordinator.md": `---\ndescription: Picks.\nmodel:\n  instanceId: ${NO_PROFILES}\n  model: any\n---\n\nPick.\n`,
        },
        { agents: {}, checks: [] },
      );
      harness.approvedCommands.hash = harness.definition.commandsHash;
      yield* harness.boot(
        Effect.gen(function* () {
          const runId = yield* harness.startTask;
          yield* harness.waiting(runId, "sleep pr:wait:1:1");
          const refused = yield* eventsOf("coordinator.refused");
          assert.isTrue(refused.every((event) => event.data.rule === "coordinator-failed"));
          assert.include(String(refused[0]!.data.detail), "supports agent profiles");
          // Every decision fell back to its default at once; no coordinator thread was started.
          assert.equal(refused.length, 5);
          const defaulted = yield* eventsOf("coordinator.defaulted");
          assert.equal(defaulted.length, 5);
          assert.include(
            historyLine("coordinator.defaulted", defaulted[0]!.data) ?? "",
            "The coordinator could not start",
          );
          assert.isFalse(
            harness.agents.started.some((start) => start.key.includes("/coordinator:")),
          );
        }),
      );
    }),
  ),
);

it.effect("a failed stage with no retries runs again after Resume instead of asking forever", () =>
  run(
    Effect.gen(function* () {
      const harness = yield* setup(
        {
          ...DEFAULT_SETUP,
          "workflows/default.yaml": DEFAULT_SETUP["workflows/default.yaml"]!.replace(
            "check: project\n    next: [review, build]",
            "check: project\n    retries: 0\n    next: [review, build]",
          ),
        },
        { agents: {}, checks: ["fail"] },
      );
      harness.approvedCommands.hash = harness.definition.commandsHash;
      yield* harness.boot(
        Effect.gen(function* () {
          const runId = yield* harness.startTask;
          yield* harness.waiting(runId, "budget:checks:1");
          yield* harness.ownerAnswers(runId, "budget:checks:1", "retry");
          yield* harness.waiting(runId, "sleep pr:wait:1:1");
          assert.deepEqual(yield* eventsOf("coordinator.refused"), []);
        }),
      );
    }),
  ),
);

it.effect("a stage named coordinator runs beside the coordinator's own steps", () =>
  run(
    Effect.gen(function* () {
      const harness = yield* setup(
        {
          ...DEFAULT_SETUP,
          "workflows/default.yaml": [
            "start: coordinator",
            "stages:",
            "  coordinator:\n    kind: agent\n    title: Coordinate\n    agent: builder\n    next: [pr]",
            "  pr:\n    kind: pr\n    title: Pull request\n    next: [coordinator]",
            "",
          ].join("\n"),
        },
        { agents: {}, checks: [] },
      );
      yield* harness.boot(
        Effect.gen(function* () {
          const runId = yield* harness.startTask;
          yield* harness.waiting(runId, "sleep pr:wait:1:1");
          assert.include(yield* harness.eventKinds, "pr.opened");
        }),
      );
    }),
  ),
);

const approvalRows = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<{ readonly kind: string }>`SELECT kind FROM factory_approvals`;
});

it.effect(
  "on a sealed instance new check commands run unapproved, write no approval row, and say why",
  () =>
    run(
      Effect.gen(function* () {
        const harness = yield* setup(DEFAULT_SETUP, { agents: {}, checks: [], sealed: true });
        yield* harness.boot(
          Effect.gen(function* () {
            const runId = yield* harness.startTask;
            yield* harness.waiting(runId, "sleep pr:wait:1:1");
            const kinds = yield* harness.eventKinds;
            assert.include(kinds, "commands.unapproved");
            assert.notInclude(kinds, "commands.pending");
            assert.deepStrictEqual(yield* approvalRows, []);
            const workflows = yield* Workflows.Workflows;
            assert.deepStrictEqual(
              (yield* workflows.questions).filter((q) => q.runId === runId),
              [],
            );
          }),
        );
      }),
    ),
);

it.effect("a version 2 run keeps asking for command approval, sealed or not", () =>
  run(
    Effect.gen(function* () {
      const harness = yield* setup(DEFAULT_SETUP, {
        agents: {},
        checks: [],
        sealed: true,
        version: 2,
      });
      yield* harness.boot(
        Effect.gen(function* () {
          const runId = yield* harness.startTask;
          yield* harness.waiting(runId, `commands:${harness.definition.commandsHash.slice(0, 8)}`);
          assert.notInclude(yield* harness.eventKinds, "commands.unapproved");
        }),
      );
    }),
  ),
);

it.effect(
  "a setup that asks for no mode runs full access on a sealed instance and auto, uncapped, elsewhere",
  () =>
    run(
      Effect.gen(function* () {
        for (const sealed of [true, false]) {
          const harness = yield* setup(DEFAULT_SETUP, { agents: {}, checks: [], sealed });
          harness.approvedCommands.hash = harness.definition.commandsHash;
          yield* harness.boot(
            Effect.gen(function* () {
              const runId = yield* harness.startTask;
              yield* harness.waiting(runId, "sleep pr:wait:1:1");
              const build = harness.agents.started.find((start) =>
                start.key.includes("stage:build"),
              );
              assert.equal(build?.launch?.runtimeMode, sealed ? "full-access" : "auto");
              assert.equal(build?.launch?.agentProfile?.refuseMerges, true);
              assert.notInclude(yield* harness.eventKinds, "stage.capped");
            }),
          );
        }
      }),
    ),
);

it.effect(
  "on a sealed instance a spent check budget goes to the fixer, and a fix runs the checks again to the pull request",
  () =>
    run(
      Effect.gen(function* () {
        const harness = yield* setup(DEFAULT_SETUP, {
          agents: {},
          checks: ["fail", "fail", "fail", "fail"],
          sealed: true,
          fixer: [
            {
              outcome: "fixed",
              cause: "The tests need Postgres; started it in Docker",
              summary: "docker run postgres",
              ownerReason: null,
              question: null,
            },
          ],
        });
        harness.approvedCommands.hash = harness.definition.commandsHash;
        yield* harness.boot(
          Effect.gen(function* () {
            const runId = yield* harness.startTask;
            yield* harness.waiting(runId, "sleep pr:wait:1:1");
            const kinds = yield* harness.eventKinds;
            assert.includeMembers(kinds, ["fixer.started", "fixer.finished", "pr.opened"]);
            assert.notInclude(kinds, "budget.spent");
            assert.deepStrictEqual(yield* approvalRows, []);
            const fixer = harness.agents.started.find((start) => start.key.includes("fixer:"));
            assert.include(fixer!.prompt, "tests exited 1");
            assert.equal(fixer!.launch?.runtimeMode, "full-access");
            // The fixer works in the task's worktree, as the builder does.
            assert.deepEqual(fixer!.launch?.workspace, {
              type: "existing_worktree",
              worktreePath: "/worktrees/factory/sf-1-a1",
              branch: "factory/sf-1-a1",
            });
            const runs = yield* FactoryRunStore.FactoryRunStore;
            const checks = (yield* runs.stageResults(FactoryTaskId.make("task-1"))).filter(
              (r) => r.stage === "checks",
            );
            assert.equal(checks.at(-1)?.outcome, "pass");
          }),
        );
      }),
    ),
);

it.effect(
  "a fixer that finds an owner-only cause stops the task with that reason; one that cannot fix it leaves the budget stop",
  () =>
    run(
      Effect.gen(function* () {
        const harness = yield* setup(DEFAULT_SETUP, {
          agents: {},
          checks: ["fail", "fail", "fail", "fail"],
          sealed: true,
          fixer: [
            {
              outcome: "owner",
              cause: "The tests call the payment sandbox, which needs an API key",
              summary: "",
              ownerReason: "sign-in",
              question: "Add the payment sandbox key to this instance's secrets?",
            },
          ],
        });
        harness.approvedCommands.hash = harness.definition.commandsHash;
        yield* harness.boot(
          Effect.gen(function* () {
            const runId = yield* harness.startTask;
            yield* harness.waiting(runId, "question:fixer:checks:1");
            const workflows = yield* Workflows.Workflows;
            const [question] = (yield* workflows.questions).filter((q) => q.runId === runId);
            assert.equal(
              (question!.request as { data: { ownerReason: string } }).data.ownerReason,
              "sign-in",
            );
            yield* harness.ownerAnswers(runId, "question:fixer:checks:1", "answer", "Added it");
            // The checks fail again (scripted past the end: pass); a second fixer round is not
            // needed, so the run goes on to the pull request.
            yield* harness.waiting(runId, "sleep pr:wait:1:1");
          }),
        );
      }),
    ),
);

it.effect("on an unsealed instance a spent budget stops for the owner with no fixer", () =>
  run(
    Effect.gen(function* () {
      const harness = yield* setup(DEFAULT_SETUP, {
        agents: {},
        checks: ["fail", "fail", "fail", "fail"],
        fixer: [{ outcome: "fixed", cause: "", summary: "", ownerReason: null, question: null }],
      });
      harness.approvedCommands.hash = harness.definition.commandsHash;
      yield* harness.boot(
        Effect.gen(function* () {
          const runId = yield* harness.startTask;
          yield* harness.waiting(runId, "budget:checks:4");
          assert.notInclude(yield* harness.eventKinds, "fixer.started");
        }),
      );
    }),
  ),
);

it.effect(
  "each stage's first message carries the task's images, and its brief lists every file",
  () =>
    run(
      Effect.gen(function* () {
        const image = {
          type: "image" as const,
          id: ChatAttachmentId.make("pending-11111111-1111-4111-8111-111111111111-png"),
          name: "mockup.png",
          mimeType: "image/png",
          sizeBytes: 11,
        };
        const harness = yield* setup(DEFAULT_SETUP, {
          agents: {},
          checks: [],
          files: {
            attachments: [image],
            files: [
              { name: "mockup.png", mimeType: "image/png", path: "/state/attachments/a.png" },
              { name: "spec.pdf", mimeType: "application/pdf", path: "/state/attachments/b.pdf" },
            ],
          },
        });
        harness.approvedCommands.hash = harness.definition.commandsHash;
        yield* harness.boot(
          Effect.gen(function* () {
            const runId = yield* harness.startTask;
            yield* harness.waiting(runId, "sleep pr:wait:1:1");
            const stages = harness.agents.started.filter((start) => start.key.includes("/stage:"));
            for (const start of stages) {
              assert.deepEqual(start.launch?.attachments, [image]);
              assert.include(start.prompt, "spec.pdf (application/pdf): /state/attachments/b.pdf");
            }
            const coordinator = harness.agents.started.find((start) =>
              start.key.includes("/coordinator:"),
            );
            assert.isUndefined(coordinator?.launch?.attachments);
          }),
        );
      }),
    ),
);

it.effect(
  "a coordinator asking to run the next stage is refused, and the run goes on with no question to the owner",
  () =>
    run(
      Effect.gen(function* () {
        const harness = yield* setup(DEFAULT_SETUP, {
          agents: {},
          checks: [],
          coordinator: [
            { kind: "run", stage: "specification", brief: "", reason: "Start." },
            { kind: "run", stage: "build", brief: "", reason: "Build next." },
            {
              kind: "ask",
              stage: null,
              brief:
                "Plan mode is on for this turn, so do you approve running the Checks stage next?",
              reason: "Build passed.",
            },
          ],
        });
        harness.approvedCommands.hash = harness.definition.commandsHash;
        yield* harness.boot(
          Effect.gen(function* () {
            const runId = yield* harness.startTask;
            yield* harness.waiting(runId, "sleep pr:wait:1:1");
            const kinds = yield* harness.eventKinds;
            assert.include(kinds, "coordinator.refused");
            assert.notInclude(kinds, "question.asked");
            const workflows = yield* Workflows.Workflows;
            assert.deepStrictEqual(
              (yield* workflows.questions).filter((q) => q.runId === runId),
              [],
            );
          }),
        );
      }),
    ),
);

it.effect("version 1 runs started before the coordinator keep the fixed path", () =>
  run(
    Effect.gen(function* () {
      const harness = yield* setup(OPTIONAL_SPEC_SETUP, { agents: {}, checks: [], version: 1 });
      harness.approvedCommands.hash = harness.definition.commandsHash;
      yield* harness.boot(
        Effect.gen(function* () {
          const runId = yield* harness.startTask;
          yield* harness.waiting(runId, "sleep pr:wait:1:1");
          const kinds = yield* harness.eventKinds;
          assert.isFalse(kinds.some((kind) => kind.startsWith("coordinator.")));
          assert.deepStrictEqual(
            harness.agents.started.map((start) => start.key.split("/")[1]),
            ["stage:specification:1", "stage:build:1", "stage:review:1"],
          );
        }),
      );
    }),
  ),
);
