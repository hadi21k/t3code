/**
 * Benchmarks (D44): cases kept from merged tasks, benchmark runs and their attempts, and what each
 * attempt measured. A benchmark's attempts run as tasks of their own, kept off the board, under
 * the production setup or the candidate; nothing here changes the production setup.
 */

// @effect-diagnostics nodeBuiltinImport:off - benchmark and task ids are drawn inside their writes.
import * as NodeCrypto from "node:crypto";

import {
  FACTORY_BENCH_REPEATS,
  type FactoryBenchAttempt,
  type FactoryBenchCandidate,
  type FactoryBenchCase,
  type FactoryBenchChange,
  type FactoryBenchDetail,
  type FactoryBenchList,
  type FactoryBenchOptions,
  type FactoryBenchSettings,
  type FactoryBenchSummary,
  FactoryTaskId,
  ProjectId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import { ProcessRunner } from "../../processRunner.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { FactoryStore } from "../FactoryStore.ts";
import { layerFactoryOverrides, storedFactoryOverrides } from "../FactoryOverrides.ts";
import { taskBranch } from "../run/FactoryChanges.ts";
import { FactoryRunStore } from "../run/FactoryRunStore.ts";
import {
  FactoryStepError,
  type FactoryRunPayload,
  type RunOverrides,
} from "../run/FactoryStepPort.ts";
import { lowerMode } from "../run/factoryTask.ts";
import { freezeDefinition, runOverridesOf, storeFiles } from "../run/frozen.ts";
import { type BenchMeasures, compare, type MeasuredAttempt } from "./compare.ts";
import {
  BENCH_OWNER_STOP,
  BENCH_STAGES,
  REFERENCE_MODEL,
  REFERENCE_STAGE,
  REFERENCE_VERSION,
} from "./reference.ts";
import { STOP_CASE_MODEL, STOP_CASES, testAgentInstanceOf } from "./stopCases.ts";

/** A benchmark's tasks are numbered apart from the board's, which never reaches this. */
const BENCH_NUMBER_BASE = 1_000_000;
/** Without a chosen sample, the nightly run takes this many of the newest task cases. */
const NIGHTLY_SAMPLE = 3;
const ASK_KINDS = ["gate.asked", "budget.spent", "question.asked", "commands.pending"];

export interface PlannedAttempt {
  readonly attemptId: string;
  readonly caseId: string;
  readonly side: "production" | "candidate";
  readonly repeat: number;
}

/** How the attempt's run ended, as the benchmark's workflow saw it. */
export interface AttemptEnd {
  readonly outcome: "completed" | "stopped" | "skipped" | "cancelled";
  readonly reason: string;
}

type Op<A> = Effect.Effect<A, FactoryStepError>;

export class FactoryBenchStore extends Context.Service<
  FactoryBenchStore,
  {
    readonly options: (projectId: ProjectId) => Op<FactoryBenchOptions>;
    readonly list: (projectId: ProjectId) => Op<FactoryBenchList>;
    readonly detail: (projectId: ProjectId, benchId: string) => Op<FactoryBenchDetail | null>;
    readonly create: (input: {
      readonly benchId?: string;
      readonly projectId: ProjectId;
      readonly kind: "candidate" | "nightly";
      readonly candidate: FactoryBenchCandidate;
      readonly cases: ReadonlyArray<string>;
      readonly capUsd: number | null;
      readonly actor: string;
    }) => Op<string>;
    readonly saveSettings: (projectId: ProjectId, settings: FactoryBenchSettings) => Op<void>;
    /** A benchmark's project, workflow run (null until it plans) and state; null when none. */
    readonly ownerOf: (benchId: string) => Op<{
      readonly projectId: string;
      readonly runId: string | null;
      readonly status: string;
    } | null>;
    /** Whether a start asked for this benchmark as it is stored: its candidate and cases. */
    readonly sameRequest: (
      benchId: string,
      input: { readonly candidate: FactoryBenchCandidate; readonly cases: ReadonlyArray<string> },
    ) => Op<boolean>;
    /** A run whose start or measure failed: it counts against its side as a failed run. */
    readonly markFailed: (attemptId: string) => Op<void>;
    /** Ends a benchmark by the owner's decision: the runs not started yet are left out. */
    readonly cancel: (benchId: string) => Op<void>;
    // The benchmark's workflow, one step each.
    readonly plan: (benchId: string, runId: string) => Op<ReadonlyArray<PlannedAttempt>>;
    /** Steps of one attempt whose cost Claude has not written yet. */
    readonly pendingCost: (attemptId: string) => Op<number>;
    /** Removes an attempt's worktree and branch from the project once it is measured. */
    readonly cleanup: (attemptId: string) => Op<void>;
    readonly atCap: (benchId: string) => Op<boolean>;
    readonly stopAtCap: (benchId: string) => Op<void>;
    readonly prepare: (
      attempt: PlannedAttempt,
    ) => Op<FactoryRunPayload | { readonly failed: string }>;
    readonly measure: (attemptId: string, end: AttemptEnd) => Op<void>;
    readonly finish: (benchId: string, end: AttemptEnd | null) => Op<void>;
    /** Creates tonight's nightly benchmark for each project due one; their ids. */
    readonly startNightly: (dueAt: string, everyRun: boolean) => Op<ReadonlyArray<string>>;
  }
>()("t3/factory/bench/FactoryBenchStore") {}

const parse = <A>(text: string | null | undefined, fallback: A): A => {
  if (text === null || text === undefined) return fallback;
  try {
    return JSON.parse(text) as A;
  } catch {
    return fallback;
  }
};

/** Text for a JSON column. */
const jsonText = (value: unknown): string => JSON.stringify(value) ?? "null";

const failed = (operation: string) => (cause: unknown) =>
  new FactoryStepError({
    operation,
    detail: cause instanceof Error ? cause.message : String(cause),
  });

/** What the candidate changes from production, one entry per change, for the client's words. */
const changesOf = (
  candidate: FactoryBenchCandidate,
  productionVersion: number | null,
): ReadonlyArray<FactoryBenchChange> => {
  const changes: Array<FactoryBenchChange> = [];
  if (candidate.version !== null && candidate.version !== productionVersion) {
    changes.push({ kind: "version", version: candidate.version });
  }
  for (const [agent, change] of Object.entries(candidate.agents)) {
    if (change.model !== undefined) {
      changes.push({
        kind: "model",
        agent,
        model: change.model.model,
        effort: change.model.effort ?? null,
      });
    }
    if (change.instructions !== undefined) changes.push({ kind: "instructions", agent });
  }
  if (candidate.maxRuntimeMode !== undefined) {
    changes.push({ kind: "mode", mode: candidate.maxRuntimeMode });
  }
  return changes;
};

/** The candidate's changes as the run takes them, over the instance's own overrides. */
export const candidateOverrides = (
  instance: RunOverrides,
  candidate: FactoryBenchCandidate,
): RunOverrides => {
  const models = { ...instance.models };
  const instructions: Record<string, string> = {};
  for (const [agent, change] of Object.entries(candidate.agents)) {
    if (change.model !== undefined) {
      models[agent] = {
        instanceId: change.model.instanceId,
        model: change.model.model,
        ...(change.model.effort === undefined ? {} : { options: { effort: change.model.effort } }),
      };
    }
    if (change.instructions !== undefined) instructions[agent] = change.instructions;
  }
  return {
    ...instance,
    models,
    maxRuntimeMode:
      candidate.maxRuntimeMode === undefined
        ? instance.maxRuntimeMode
        : lowerMode(candidate.maxRuntimeMode, instance.maxRuntimeMode),
    ...(Object.keys(instructions).length === 0 ? {} : { instructions }),
  };
};

/** Every case a side runs, in order: a whole pass per repeat, each case on both sides in turn. */
export const planOf = (
  cases: ReadonlyArray<string>,
  sides: ReadonlyArray<"production" | "candidate">,
  repeats: number,
): ReadonlyArray<Omit<PlannedAttempt, "attemptId">> =>
  Array.from({ length: repeats }, (_, index) =>
    cases.flatMap((caseId) => sides.map((side) => ({ caseId, side, repeat: index + 1 }))),
  ).flat();

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const store = yield* FactoryStore;
  const runs = yield* FactoryRunStore;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const runner = yield* ProcessRunner;
  const fileSystem = yield* FileSystem.FileSystem;
  const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

  const db = <A, E, R>(operation: string, effect: Effect.Effect<A, E, R>) =>
    store.ready.pipe(Effect.andThen(effect), Effect.mapError(failed(operation)));

  const git = (cwd: string, args: ReadonlyArray<string>) =>
    runner.run({ command: "git", args, cwd, timeout: "30 seconds" }).pipe(
      Effect.map((out) => (Number(out.code ?? 1) === 0 ? out.stdout.trim() : null)),
      Effect.orElseSucceed(() => null),
    );

  const rootOf = (projectId: ProjectId) =>
    projects.get(projectId).pipe(
      Effect.map((row) => Option.getOrNull(Option.map(row, (found) => found.workspaceRoot))),
      Effect.orElseSucceed(() => null),
    );

  /** Every merged task becomes a case once; the D39 stop cases are always there. */
  const syncCases = Effect.fn("FactoryBenchStore.syncCases")(function* (projectId: ProjectId) {
    const at = yield* nowIso;
    const project = yield* store.getProject(projectId);
    const prefix = Option.getOrNull(Option.map(project, (row) => row.taskPrefix)) ?? "";
    const merged = yield* sql<{
      readonly task_id: string;
      readonly number: number;
      readonly title: string;
      readonly description: string;
      readonly acceptance_criteria_json: string;
      readonly attachments_json: string;
      readonly task_type: string | null;
      readonly risk: string | null;
      readonly base_branch: string;
      readonly attempt: number;
      readonly run_id: string;
      readonly definition_hash: string | null;
    }>`
      SELECT t.task_id, t.number, t.title, t.description, t.acceptance_criteria_json,
        t.attachments_json, t.task_type, t.risk, t.base_branch, t.attempt, e.run_id,
        t.definition_hash
      FROM factory_tasks t
      JOIN factory_task_events e ON e.task_id = t.task_id AND e.kind = 'pr.merged'
      WHERE t.project_id = ${projectId} AND t.bench_attempt_id IS NULL
        AND NOT EXISTS (SELECT 1 FROM factory_bench_cases c WHERE c.task_id = t.task_id)
    `;
    const root = merged.length === 0 ? null : yield* rootOf(projectId);
    for (const task of merged) {
      const [first] = yield* sql<{
        readonly start_commit: string | null;
        readonly setup_version: number | null;
      }>`
        SELECT start_commit, setup_version FROM factory_stage_runs
        WHERE run_id = ${task.run_id} AND start_commit IS NOT NULL
        ORDER BY started_at LIMIT 1
      `;
      const base =
        first?.start_commit ??
        (root === null
          ? null
          : yield* git(root, [
              "merge-base",
              taskBranch(`${prefix}-${task.number}`, task.attempt),
              task.base_branch,
            ]));
      const [version] = yield* sql<{ readonly number: number | null }>`
        SELECT min(number) AS number FROM factory_setup_versions
        WHERE project_id = ${projectId} AND hash = ${task.definition_hash}
      `;
      const checkFiles = yield* sql<{ readonly file: string | null }>`
        SELECT file FROM factory_evidence
        WHERE task_id = ${task.task_id} AND kind = 'check' AND file IS NOT NULL
        ORDER BY created_at DESC
      `;
      const checks: Array<string> = [];
      for (const row of checkFiles) {
        const text = yield* fileSystem
          .readFileString(row.file ?? "")
          .pipe(Effect.orElseSucceed(() => ""));
        if (text.trim().length > 0 && !checks.includes(text.trim())) checks.push(text.trim());
        // The newest saved check is the one the run proved its work with.
        if (checks.length > 0) break;
      }
      yield* sql`
        INSERT INTO factory_bench_cases (case_id, project_id, kind, task_id, title, description,
          criteria_json, attachments_json, task_type, risk, base_branch, base_commit, checks_json,
          solved_hash, solved_version, created_at)
        VALUES (${`task:${task.task_id}`}, ${projectId}, 'task', ${task.task_id}, ${task.title},
          ${task.description}, ${task.acceptance_criteria_json}, ${task.attachments_json},
          ${task.task_type}, ${task.risk}, ${task.base_branch}, ${base}, ${jsonText(checks)},
          ${task.definition_hash}, ${first?.setup_version ?? version?.number ?? null}, ${at})
        ON CONFLICT DO NOTHING
      `;
    }
    const [latest] = yield* sql<{ readonly base_branch: string }>`
      SELECT base_branch FROM factory_tasks
      WHERE project_id = ${projectId} AND bench_attempt_id IS NULL
      ORDER BY created_at DESC LIMIT 1
    `;
    for (const stop of STOP_CASES) {
      yield* sql`
        INSERT INTO factory_bench_cases (case_id, project_id, kind, task_id, title, description,
          criteria_json, base_branch, created_at)
        VALUES (${`stop:${projectId}:${stop.key}`}, ${projectId}, 'stop', NULL, ${stop.title},
          ${stop.description}, ${jsonText(stop.criteria)}, ${latest?.base_branch ?? "main"},
          ${at})
        ON CONFLICT DO NOTHING
      `;
    }
  });

  interface CaseRow {
    readonly case_id: string;
    readonly kind: "task" | "stop";
    readonly task_id: string | null;
    readonly title: string;
    readonly description: string;
    readonly criteria_json: string;
    readonly attachments_json: string;
    readonly task_type: string | null;
    readonly risk: string | null;
    readonly base_branch: string;
    readonly base_commit: string | null;
    readonly checks_json: string;
    readonly solved_version: number | null;
    readonly created_at: string;
  }

  const casesOf = (projectId: ProjectId) =>
    sql<CaseRow>`
      SELECT * FROM factory_bench_cases WHERE project_id = ${projectId}
      ORDER BY kind = 'stop', created_at DESC
    `;

  /** The scripted test agent stop cases need, when this instance has it and may run it. */
  const testAgent = Effect.gen(function* () {
    const current = yield* settings.getSettings;
    if (current.factorySealedInstance) return null;
    return testAgentInstanceOf(current.providerInstances as Record<string, unknown>);
  }).pipe(Effect.orElseSucceed(() => null));

  const caseOf = (
    row: CaseRow,
    keyOf: Map<string, string>,
    agent: string | null,
  ): FactoryBenchCase => ({
    caseId: row.case_id,
    kind: row.kind,
    title: row.title,
    taskKey: row.task_id === null ? null : (keyOf.get(row.task_id) ?? null),
    taskType: row.task_type as FactoryBenchCase["taskType"],
    risk: row.risk as FactoryBenchCase["risk"],
    criteria: parse<ReadonlyArray<unknown>>(row.criteria_json, []).length,
    savedChecks: parse<ReadonlyArray<unknown>>(row.checks_json, []).length,
    solvedVersion: row.solved_version,
    unavailable:
      row.kind === "stop"
        ? agent === null
          ? "no-test-agent"
          : null
        : row.base_commit === null
          ? "no-base"
          : null,
  });

  const keysOf = Effect.fn("FactoryBenchStore.keys")(function* (projectId: ProjectId) {
    const project = yield* store.getProject(projectId);
    const prefix = Option.getOrNull(Option.map(project, (row) => row.taskPrefix)) ?? "";
    const rows = yield* sql<{ readonly task_id: string; readonly number: number }>`
      SELECT task_id, number FROM factory_tasks WHERE project_id = ${projectId}
        AND bench_attempt_id IS NULL
    `;
    return new Map(rows.map((row) => [row.task_id, `${prefix}-${row.number}`]));
  });

  const settingsOf = Effect.fn("FactoryBenchStore.settings")(function* (projectId: ProjectId) {
    const [row] = yield* sql<{
      readonly nightly: number;
      readonly nightly_cases_json: string;
      readonly night_cap_usd: number | null;
      readonly candidate_cap_usd: number | null;
    }>`SELECT * FROM factory_bench_settings WHERE project_id = ${projectId}`;
    return {
      nightly: row?.nightly === 1,
      nightlyCases: parse<ReadonlyArray<string>>(row?.nightly_cases_json, []),
      nightCapUsd: row?.night_cap_usd ?? null,
      candidateCapUsd: row?.candidate_cap_usd ?? null,
    } satisfies FactoryBenchSettings;
  });

  /** What a benchmark has spent: every stage of its runs, the grading included. */
  const spentOf = (benchId: string) =>
    sql<{ readonly usd: number | null; readonly pending: number }>`
      SELECT coalesce(sum(s.cost_usd), 0) AS usd, coalesce(sum(s.usage = 'pending'), 0) AS pending
      FROM factory_stage_runs s
      JOIN factory_bench_attempts a ON a.task_id = s.task_id
      WHERE a.bench_id = ${benchId}
    `.pipe(Effect.map(([row]) => ({ usd: row?.usd ?? 0, pending: row?.pending ?? 0 })));

  interface BenchRow {
    readonly bench_id: string;
    readonly project_id: string;
    readonly kind: "candidate" | "nightly";
    readonly candidate_json: string;
    readonly production_hash: string;
    readonly production_version: number | null;
    readonly candidate_hash: string;
    readonly cases_json: string;
    readonly repeats: number;
    readonly cap_usd: number | null;
    readonly status: FactoryBenchSummary["status"];
    readonly reason: string | null;
    readonly run_id: string | null;
    readonly created_at: string;
    readonly ended_at: string | null;
  }

  const summaryOf = Effect.fn("FactoryBenchStore.summary")(function* (row: BenchRow) {
    const [counts] = yield* sql<{ readonly done: number; readonly total: number }>`
      SELECT coalesce(sum(status IN ('graded', 'failed')), 0) AS done, count(*) AS total
      FROM factory_bench_attempts WHERE bench_id = ${row.bench_id}
    `;
    const spent = yield* spentOf(row.bench_id);
    return {
      benchId: row.bench_id,
      kind: row.kind,
      status: row.status,
      changes: changesOf(
        parse<FactoryBenchCandidate>(row.candidate_json, { version: null, agents: {} }),
        row.production_version,
      ),
      productionVersion: row.production_version,
      cases: parse<ReadonlyArray<string>>(row.cases_json, []).length,
      attempts: { done: counts?.done ?? 0, total: counts?.total ?? 0 },
      spentUsd: spent.usd,
      capUsd: row.cap_usd,
      createdAt: row.created_at,
      endedAt: row.ended_at,
    } satisfies FactoryBenchSummary;
  });

  const benchRow = (benchId: string) =>
    sql<BenchRow>`SELECT * FROM factory_bench_runs WHERE bench_id = ${benchId}`.pipe(
      Effect.map((rows) => rows[0] ?? null),
    );

  /** The setup files and hash of a version of the history; the current one for null. */
  const versionOf = Effect.fn("FactoryBenchStore.version")(function* (
    projectId: ProjectId,
    number: number | null,
  ) {
    const history = yield* store.setupHistory(projectId);
    const entry =
      number === null
        ? history.toSorted((a, b) => b.number - a.number)[0]
        : history.find((candidate) => candidate.number === number);
    if (entry === undefined) return null;
    const files = yield* store.setupFiles(projectId, entry.filesHash);
    if (Option.isNone(files)) return null;
    return { number: entry.number, hash: entry.hash, files: files.value };
  });

  interface AttemptRow {
    readonly attempt_id: string;
    readonly bench_id: string;
    readonly case_id: string;
    readonly side: "production" | "candidate";
    readonly repeat: number;
    readonly task_id: string | null;
    readonly run_id: string | null;
    readonly status: FactoryBenchAttempt["status"];
    readonly reason: string | null;
    readonly reached_pr: number | null;
    readonly owner_stops: number | null;
    readonly send_backs: number | null;
    readonly solved: number | null;
    readonly verdict: "pass" | "fail" | null;
    readonly grade_json: string | null;
    readonly regressions: number | null;
    readonly duration_ms: number | null;
    readonly wait_ms: number | null;
    readonly verifier_agreed: number | null;
    readonly reviewer_agreed: number | null;
  }

  /** An attempt's cost and tokens, read live: Claude writes a turn's cost minutes after it. */
  const usageOf = (taskId: string | null) =>
    taskId === null
      ? Effect.succeed({ usd: null as number | null, tokens: null as number | null, pending: 0 })
      : sql<{
          readonly usd: number | null;
          readonly tokens: number | null;
          readonly pending: number;
        }>`
          SELECT sum(cost_usd) AS usd,
            sum(input_tokens + cache_write_tokens + cache_read_tokens + output_tokens) AS tokens,
            coalesce(sum(usage = 'pending'), 0) AS pending
          FROM factory_stage_runs
          WHERE task_id = ${taskId} AND stage NOT IN ${sql.in(BENCH_STAGES)}
        `.pipe(
          Effect.map(([row]) => ({
            usd: row?.usd ?? null,
            tokens: row?.tokens ?? null,
            pending: row?.pending ?? 0,
          })),
        );

  /**
   * What one run counts for its side: a graded run its figures; a run that started and could not
   * finish counts as not solved and not finished on its own, and has no other figure, so a side
   * that fails a hard case is neither compared on its easy ones alone nor made to look fast.
   */
  const countedOf = (
    row: AttemptRow & { readonly case_kind: string | null },
    measures: BenchMeasures,
  ): MeasuredAttempt | null => {
    if (row.status === "graded") return { repeat: row.repeat, measures };
    if (row.status !== "failed" || row.task_id === null) return null;
    return {
      repeat: row.repeat,
      measures: {
        solved: 0,
        verdict: row.case_kind === "task" ? 0 : null,
        regressions: null,
        minutes: null,
        waitMinutes: null,
        costUsd: null,
        tokens: null,
        ownerStops: null,
        autonomous: 0,
        sendBacks: null,
        verifierAgreed: null,
        reviewerAgreed: null,
      },
    };
  };

  const measuredOf = Effect.fn("FactoryBenchStore.measured")(function* (row: AttemptRow) {
    const usage = yield* usageOf(row.task_id);
    const measures: BenchMeasures = {
      solved: row.solved,
      verdict: row.verdict === null ? null : row.verdict === "pass" ? 1 : 0,
      regressions: row.regressions,
      minutes: row.duration_ms === null ? null : row.duration_ms / 60_000,
      waitMinutes: row.wait_ms === null ? null : row.wait_ms / 60_000,
      costUsd: usage.pending > 0 ? null : usage.usd,
      tokens: usage.tokens,
      ownerStops: row.owner_stops,
      autonomous:
        row.reached_pr === null ? null : row.reached_pr === 1 && row.owner_stops === 0 ? 1 : 0,
      sendBacks: row.send_backs,
      verifierAgreed: row.verifier_agreed,
      reviewerAgreed: row.reviewer_agreed,
    };
    return { usage, measures };
  });

  const cleanupOf = Effect.fn("FactoryBenchStore.cleanupOf")(function* (attemptId: string) {
    const [row] = yield* sql<{
      readonly project_id: string;
      readonly number: number;
      readonly attempt: number;
      readonly task_prefix: string;
    }>`
      SELECT t.project_id, t.number, t.attempt, p.task_prefix FROM factory_tasks t
      JOIN factory_projects p ON p.project_id = t.project_id
      WHERE t.bench_attempt_id = ${attemptId}
    `;
    if (row === undefined || row.attempt < 1) return;
    const root = yield* rootOf(ProjectId.make(row.project_id));
    if (root === null) return;
    const branch = taskBranch(`${row.task_prefix}-${row.number}`, row.attempt);
    const listed = (yield* git(root, ["worktree", "list", "--porcelain"])) ?? "";
    // The worktree that holds the branch, as git lists it: `worktree <path>` then `branch <ref>`.
    const blocks = listed.split("\n\n");
    const held = blocks.find((block) => block.split("\n").includes(`branch refs/heads/${branch}`));
    const folder = held?.split("\n")[0]?.replace(/^worktree /, "");
    if (folder !== undefined && folder.length > 0) {
      yield* git(root, ["worktree", "remove", "--force", folder]);
    }
    const exists = yield* git(root, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);
    if (exists === null) return;
    const removed = yield* git(root, ["branch", "-D", branch]);
    if (removed === null) {
      yield* Effect.logWarning("A benchmark run's branch could not be removed", {
        branch,
        root,
      });
    }
    yield* git(root, ["config", "--remove-section", `branch.${branch}`]);
  });

  const createBench = Effect.fn("FactoryBenchStore.createBench")(function* (input: {
    readonly benchId?: string;
    readonly projectId: ProjectId;
    readonly kind: "candidate" | "nightly";
    readonly candidate: FactoryBenchCandidate;
    readonly cases: ReadonlyArray<string>;
    readonly capUsd: number | null;
    readonly actor: string;
  }) {
    yield* syncCases(input.projectId);
    const production = yield* versionOf(input.projectId, null);
    if (production === null) {
      return yield* new FactoryStepError({
        operation: "start the benchmark",
        detail: "the project has no stored setup",
      });
    }
    const candidate =
      input.candidate.version === null
        ? production
        : yield* versionOf(input.projectId, input.candidate.version);
    if (candidate === null) {
      return yield* new FactoryStepError({
        operation: "start the benchmark",
        detail: "that setup version is not in the history",
      });
    }
    const known = new Set((yield* casesOf(input.projectId)).map((row) => row.case_id));
    const cases = input.cases.filter((caseId) => known.has(caseId));
    if (cases.length === 0)
      return yield* new FactoryStepError({
        operation: "start the benchmark",
        detail: "no case was chosen",
      });
    const benchId = input.benchId ?? NodeCrypto.randomUUID();
    const at = yield* nowIso;
    const limit =
      input.kind === "nightly"
        ? (yield* settingsOf(input.projectId)).nightCapUsd
        : (yield* settingsOf(input.projectId)).candidateCapUsd;
    const capUsd =
      input.capUsd === null ? limit : limit === null ? input.capUsd : Math.min(input.capUsd, limit);
    yield* sql`
      INSERT INTO factory_bench_runs (bench_id, project_id, kind, candidate_json,
        production_hash, production_version, candidate_hash, cases_json, repeats, cap_usd,
        status, actor, created_at)
      VALUES (${benchId}, ${input.projectId}, ${input.kind},
        ${jsonText(input.candidate)}, ${production.hash}, ${production.number},
        ${candidate.hash}, ${jsonText(cases)}, ${FACTORY_BENCH_REPEATS},
        ${capUsd}, 'running', ${input.actor}, ${at})
    `;
    const sides =
      input.kind === "nightly" ? (["production"] as const) : (["production", "candidate"] as const);
    for (const planned of planOf(cases, sides, FACTORY_BENCH_REPEATS)) {
      yield* sql`
        INSERT INTO factory_bench_attempts (attempt_id, bench_id, case_id, side, repeat, status)
        VALUES (${NodeCrypto.randomUUID()}, ${benchId}, ${planned.caseId}, ${planned.side},
          ${planned.repeat}, 'waiting')
      `;
    }
    // Both sides' setups are kept for the runs and the grading, as a task's start keeps one.
    for (const version of [production, candidate]) {
      yield* sql`
        INSERT INTO factory_definition_files (project_id, hash, files_json, created_at)
        VALUES (${input.projectId}, ${version.hash}, ${jsonText(storeFiles(version.files))}, ${at})
        ON CONFLICT (project_id, hash) DO NOTHING
      `;
    }
    return benchId;
  });

  return FactoryBenchStore.of({
    options: Effect.fn("FactoryBenchStore.options")(function* (projectId) {
      return yield* db(
        "read the benchmark cases",
        Effect.gen(function* () {
          yield* syncCases(projectId);
          const keyOf = yield* keysOf(projectId);
          const agent = yield* testAgent;
          const cases = (yield* casesOf(projectId)).map((row) => caseOf(row, keyOf, agent));
          const history = yield* store.setupHistory(projectId);
          const current = yield* versionOf(projectId, null);
          const definition =
            current === null
              ? null
              : yield* Effect.try({
                  try: () => freezeDefinition(current.files),
                  catch: failed("read the production setup"),
                }).pipe(Effect.orElseSucceed(() => null));
          return {
            cases,
            productionVersion: current?.number ?? null,
            versions: history
              .toSorted((a, b) => b.number - a.number)
              .map((entry) => ({ number: entry.number, createdAt: entry.createdAt })),
            agents: Object.values(definition?.agents ?? {}).map((agentDef) => ({
              name: agentDef.name,
              description: agentDef.description,
              model:
                agentDef.model === null
                  ? null
                  : {
                      instanceId: agentDef.model.instanceId,
                      model: agentDef.model.model,
                      ...(() => {
                        const effort = agentDef.model?.options?.find((o) => o.id === "effort");
                        return effort === undefined ? {} : { effort: String(effort.value) };
                      })(),
                    },
              instructions: agentDef.instructions,
            })),
          } satisfies FactoryBenchOptions;
        }),
      );
    }),

    list: Effect.fn("FactoryBenchStore.list")(function* (projectId) {
      return yield* db(
        "read the benchmarks",
        Effect.gen(function* () {
          const rows = yield* sql<BenchRow>`
            SELECT * FROM factory_bench_runs WHERE project_id = ${projectId}
            ORDER BY created_at DESC LIMIT 50
          `;
          const benches = yield* Effect.forEach(rows, summaryOf);
          const benchSettings = yield* settingsOf(projectId);
          const today = (yield* nowIso).slice(0, 10);
          const tonight = benches.filter(
            (bench) => bench.kind === "nightly" && bench.createdAt.slice(0, 10) === today,
          );
          const running = benches.filter(
            (bench) => bench.kind === "candidate" && bench.status === "running",
          );
          return {
            benches,
            settings: benchSettings,
            usage: {
              night: {
                spentUsd: tonight.reduce((sum, bench) => sum + bench.spentUsd, 0),
                capUsd: benchSettings.nightCapUsd,
              },
              candidates: {
                running: running.length,
                spentUsd: running.reduce((sum, bench) => sum + bench.spentUsd, 0),
                capUsd:
                  running.length === 0
                    ? benchSettings.candidateCapUsd
                    : running.reduce(
                        (sum, bench) =>
                          bench.capUsd === null || sum === null ? null : sum + bench.capUsd,
                        0 as number | null,
                      ),
              },
            },
          } satisfies FactoryBenchList;
        }),
      );
    }),

    detail: Effect.fn("FactoryBenchStore.detail")(function* (projectId, benchId) {
      return yield* db(
        "read the benchmark",
        Effect.gen(function* () {
          const row = yield* benchRow(benchId);
          if (row === null || row.project_id !== projectId) return null;
          const summary = yield* summaryOf(row);
          const attempts = yield* sql<
            AttemptRow & { readonly case_title: string | null; readonly case_kind: string | null }
          >`
            SELECT a.*, c.title AS case_title, c.kind AS case_kind FROM factory_bench_attempts a
            LEFT JOIN factory_bench_cases c ON c.case_id = a.case_id
            WHERE a.bench_id = ${benchId} ORDER BY a.repeat, a.case_id, a.side DESC
          `;
          let pending = 0;
          const shown: Array<FactoryBenchAttempt> = [];
          const sides: Record<"production" | "candidate", Array<MeasuredAttempt>> = {
            production: [],
            candidate: [],
          };
          for (const attempt of attempts) {
            const { usage, measures } = yield* measuredOf(attempt);
            pending += usage.pending;
            const counted = countedOf(attempt, measures);
            if (counted !== null) sides[attempt.side].push(counted);
            const grade = parse<{ readonly summary?: string } | null>(attempt.grade_json, null);
            const [engine] =
              attempt.status === "running" && attempt.run_id !== null
                ? yield* sql<{ readonly status: string }>`
                    SELECT status FROM workflow_runs WHERE run_id = ${attempt.run_id}
                  `
                : [];
            shown.push({
              caseId: attempt.case_id,
              caseTitle: attempt.case_title ?? "",
              side: attempt.side,
              repeat: attempt.repeat,
              status: attempt.status,
              reason:
                engine?.status === "paused"
                  ? "paused"
                  : ((attempt.reason ?? null) as FactoryBenchAttempt["reason"]),
              solved: attempt.solved === null ? null : attempt.solved === 1,
              verdict: attempt.verdict,
              regressions: attempt.regressions,
              ownerStops: attempt.owner_stops,
              reachedPullRequest: attempt.reached_pr === null ? null : attempt.reached_pr === 1,
              costUsd: usage.usd,
              summary: grade?.summary ?? null,
            });
          }
          let baseline: FactoryBenchDetail["baseline"] = "production";
          let base = sides.production;
          let next = sides.candidate;
          if (row.kind === "nightly") {
            next = sides.production;
            // A nightly run is production against itself the night before: drift.
            const [previous] = yield* sql<{ readonly bench_id: string }>`
              SELECT bench_id FROM factory_bench_runs
              WHERE project_id = ${projectId} AND kind = 'nightly' AND created_at < ${row.created_at}
                AND status IN ('finished', 'capped')
              ORDER BY created_at DESC LIMIT 1
            `;
            base = [];
            baseline = previous === undefined ? "none" : "last-night";
            if (previous !== undefined) {
              const before = yield* sql<AttemptRow & { readonly case_kind: string | null }>`
                SELECT a.*, c.kind AS case_kind FROM factory_bench_attempts a
                LEFT JOIN factory_bench_cases c ON c.case_id = a.case_id
                WHERE a.bench_id = ${previous.bench_id} AND a.status IN ('graded', 'failed')
              `;
              for (const attempt of before) {
                const counted = countedOf(attempt, (yield* measuredOf(attempt)).measures);
                if (counted !== null) base.push(counted);
              }
            }
          }
          return {
            summary,
            baseline,
            reference: { model: REFERENCE_MODEL, version: REFERENCE_VERSION },
            rows: [...compare(base, next)],
            attempts: shown,
            pendingCost: pending,
          } satisfies FactoryBenchDetail;
        }),
      );
    }),

    create: Effect.fn("FactoryBenchStore.create")(function* (input) {
      return yield* db("start the benchmark", createBench(input));
    }),

    saveSettings: Effect.fn("FactoryBenchStore.saveSettings")(function* (projectId, input) {
      return yield* db(
        "save the benchmark settings",
        Effect.gen(function* () {
          const at = yield* nowIso;
          yield* sql`
            INSERT INTO factory_bench_settings (project_id, nightly, nightly_cases_json,
              night_cap_usd, candidate_cap_usd, updated_at)
            VALUES (${projectId}, ${input.nightly ? 1 : 0}, ${jsonText(input.nightlyCases)},
              ${input.nightCapUsd}, ${input.candidateCapUsd}, ${at})
            ON CONFLICT (project_id) DO UPDATE SET nightly = excluded.nightly,
              nightly_cases_json = excluded.nightly_cases_json,
              night_cap_usd = excluded.night_cap_usd,
              candidate_cap_usd = excluded.candidate_cap_usd, updated_at = excluded.updated_at
          `;
        }),
      );
    }),

    ownerOf: Effect.fn("FactoryBenchStore.ownerOf")(function* (benchId) {
      return yield* db(
        "read the benchmark",
        benchRow(benchId).pipe(
          Effect.map((row) =>
            row === null
              ? null
              : { projectId: row.project_id, runId: row.run_id, status: row.status },
          ),
        ),
      );
    }),

    sameRequest: Effect.fn("FactoryBenchStore.sameRequest")(function* (benchId, input) {
      return yield* db(
        "read the benchmark",
        benchRow(benchId).pipe(
          Effect.map(
            (row) =>
              row !== null &&
              row.candidate_json === jsonText(input.candidate) &&
              parse<ReadonlyArray<string>>(row.cases_json, []).every((caseId) =>
                input.cases.includes(caseId),
              ),
          ),
        ),
      );
    }),

    markFailed: Effect.fn("FactoryBenchStore.markFailed")(function* (attemptId) {
      return yield* db(
        "record a failed benchmark run",
        sql`
          UPDATE factory_bench_attempts SET status = 'failed', reason = 'error'
          WHERE attempt_id = ${attemptId} AND status IN ('waiting', 'running')
        `,
      );
    }),

    cancel: Effect.fn("FactoryBenchStore.cancel")(function* (benchId) {
      return yield* db(
        "cancel the benchmark",
        Effect.gen(function* () {
          const at = yield* nowIso;
          yield* sql`
            UPDATE factory_bench_attempts SET status = 'skipped', reason = 'cancelled'
            WHERE bench_id = ${benchId} AND status = 'waiting'
          `;
          yield* sql`
            UPDATE factory_bench_runs SET status = 'cancelled', reason = 'cancelled', ended_at = ${at}
            WHERE bench_id = ${benchId} AND status = 'running'
          `;
        }),
      );
    }),

    plan: Effect.fn("FactoryBenchStore.plan")(function* (benchId, runId) {
      return yield* db(
        "plan the benchmark",
        Effect.gen(function* () {
          yield* sql`UPDATE factory_bench_runs SET run_id = ${runId} WHERE bench_id = ${benchId}`;
          const rows = yield* sql<AttemptRow>`
            SELECT * FROM factory_bench_attempts WHERE bench_id = ${benchId} AND status = 'waiting'
          `;
          const bench = yield* benchRow(benchId);
          const order = planOf(
            parse<ReadonlyArray<string>>(bench?.cases_json, []),
            ["production", "candidate"],
            bench?.repeats ?? FACTORY_BENCH_REPEATS,
          );
          return order.flatMap((planned) => {
            const row = rows.find(
              (candidate) =>
                candidate.case_id === planned.caseId &&
                candidate.side === planned.side &&
                candidate.repeat === planned.repeat,
            );
            return row === undefined ? [] : [{ ...planned, attemptId: row.attempt_id }];
          });
        }),
      );
    }),

    pendingCost: Effect.fn("FactoryBenchStore.pendingCost")(function* (attemptId) {
      return yield* db(
        "read the benchmark's cost",
        sql<{ readonly pending: number }>`
          SELECT count(*) AS pending FROM factory_stage_runs s
          JOIN factory_bench_attempts a ON a.task_id = s.task_id
          WHERE a.attempt_id = ${attemptId} AND s.usage = 'pending'
        `.pipe(Effect.map(([row]) => row?.pending ?? 0)),
      );
    }),

    cleanup: Effect.fn("FactoryBenchStore.cleanup")(function* (attemptId) {
      return yield* db("remove a benchmark run's worktree", cleanupOf(attemptId));
    }),

    atCap: Effect.fn("FactoryBenchStore.atCap")(function* (benchId) {
      return yield* db(
        "read the benchmark's cost",
        Effect.gen(function* () {
          const row = yield* benchRow(benchId);
          if (row === null || row.cap_usd === null) return false;
          return (yield* spentOf(benchId)).usd >= row.cap_usd;
        }),
      );
    }),

    stopAtCap: Effect.fn("FactoryBenchStore.stopAtCap")(function* (benchId) {
      return yield* db(
        "stop the benchmark at its cap",
        Effect.gen(function* () {
          const at = yield* nowIso;
          yield* sql`
            UPDATE factory_bench_attempts SET status = 'skipped', reason = 'cap'
            WHERE bench_id = ${benchId} AND status = 'waiting'
          `;
          yield* sql`
            UPDATE factory_bench_runs SET status = 'capped', reason = 'cap', ended_at = ${at}
            WHERE bench_id = ${benchId} AND status = 'running'
          `;
        }),
      );
    }),

    prepare: Effect.fn("FactoryBenchStore.prepare")(function* (planned) {
      return yield* db(
        "start a benchmark run",
        Effect.gen(function* () {
          const [attempt] = yield* sql<AttemptRow>`
            SELECT * FROM factory_bench_attempts WHERE attempt_id = ${planned.attemptId}
          `;
          const bench = attempt === undefined ? null : yield* benchRow(attempt.bench_id);
          const [kept] = yield* sql<CaseRow>`
            SELECT * FROM factory_bench_cases WHERE case_id = ${planned.caseId}
          `;
          const markFailed = (reason: string) =>
            sql`
              UPDATE factory_bench_attempts SET status = 'failed', reason = ${reason}
              WHERE attempt_id = ${planned.attemptId}
            `.pipe(Effect.as({ failed: reason }));
          if (attempt === undefined || bench === null || kept === undefined) {
            return yield* markFailed("error");
          }
          if (bench.status !== "running" || attempt.status !== "waiting") {
            return { failed: "cancelled" };
          }
          const base = kept.kind === "task" ? kept.base_commit : kept.base_branch;
          if (base === null) return yield* markFailed("no-base");
          const projectId = ProjectId.make(bench.project_id);
          const hash = planned.side === "production" ? bench.production_hash : bench.candidate_hash;
          const [filesRow] = yield* sql<{ readonly files_json: string }>`
            SELECT files_json FROM factory_definition_files
            WHERE project_id = ${projectId} AND hash = ${hash}
          `;
          const [source] =
            kept.task_id === null
              ? yield* sql<{ readonly repository: string }>`
                  SELECT repository FROM factory_tasks WHERE project_id = ${projectId}
                  ORDER BY created_at DESC LIMIT 1
                `
              : yield* sql<{ readonly repository: string }>`
                  SELECT repository FROM factory_tasks WHERE task_id = ${kept.task_id}
                `;
          if (filesRow === undefined) return yield* markFailed("start-failed");
          const taskId = NodeCrypto.randomUUID();
          const at = yield* nowIso;
          yield* sql`
            INSERT INTO factory_tasks (task_id, project_id, number, title, description,
              acceptance_criteria_json, priority, labels_json, attachments_json, repository,
              base_branch, state, ready_at, created_at, updated_at, bench_attempt_id)
            SELECT ${taskId}, ${projectId},
              max(coalesce(max(number), 0), ${BENCH_NUMBER_BASE}) + 1, ${kept.title},
              ${kept.description}, ${kept.criteria_json}, 'low', '[]', ${kept.attachments_json},
              ${source?.repository ?? ""}, ${base}, 'ready', ${at}, ${at}, ${at},
              ${planned.attemptId}
            FROM factory_tasks WHERE project_id = ${projectId} AND bench_attempt_id IS NOT NULL
          `;
          const started = yield* runs.startTask(
            FactoryTaskId.make(taskId),
            hash,
            parse(filesRow.files_json, {}),
          );
          if (Option.isNone(started)) return yield* markFailed("start-failed");
          yield* sql`
            UPDATE factory_bench_attempts SET task_id = ${taskId}, status = 'running',
              started_at = ${at}
            WHERE attempt_id = ${planned.attemptId}
          `;
          const project = yield* store.getProject(projectId);
          const version = yield* store.getVersion(projectId, hash);
          const instance =
            Option.isNone(project) || Option.isNone(version)
              ? { models: {}, gates: [], maxRuntimeMode: "full-access" as const }
              : runOverridesOf(
                  layerFactoryOverrides(
                    version.value.content,
                    storedFactoryOverrides(project.value.overrides),
                  ),
                );
          let overrides: RunOverrides =
            planned.side === "candidate"
              ? candidateOverrides(
                  instance,
                  parse<FactoryBenchCandidate>(bench.candidate_json, { version: null, agents: {} }),
                )
              : instance;
          if (kept.kind === "stop") {
            const agent = yield* testAgent;
            if (agent === null) return yield* markFailed("start-failed");
            const definition = freezeDefinition(
              Object.entries(
                parse<Record<string, { base64: string }>>(filesRow.files_json, {}),
              ).map(([path, file]) => ({
                path,
                bytes: new Uint8Array(Buffer.from(file.base64, "base64")),
              })),
            );
            overrides = {
              ...overrides,
              models: Object.fromEntries(
                Object.keys(definition.agents).map((name) => [
                  name,
                  { instanceId: agent, model: STOP_CASE_MODEL },
                ]),
              ),
            };
          }
          return {
            taskId,
            projectId,
            attempt: started.value.attempt,
            definitionHash: hash,
            overrides,
            bench: {
              attemptId: planned.attemptId,
              caseId: planned.caseId,
              gradeHash: bench.production_hash,
              kind: kept.kind,
            },
          } satisfies FactoryRunPayload;
        }),
      );
    }),

    measure: Effect.fn("FactoryBenchStore.measure")(function* (attemptId, end) {
      return yield* db(
        "measure a benchmark run",
        Effect.gen(function* () {
          const [attempt] = yield* sql<AttemptRow>`
            SELECT * FROM factory_bench_attempts WHERE attempt_id = ${attemptId}
          `;
          if (attempt === undefined || attempt.task_id === null) return;
          const taskId = attempt.task_id;
          const events = yield* sql<{ readonly kind: string; readonly data_json: string }>`
            SELECT kind, data_json FROM factory_task_events WHERE task_id = ${taskId} ORDER BY seq
          `;
          const count = (kinds: ReadonlyArray<string>) =>
            events.filter((event) => kinds.includes(event.kind)).length;
          const ownerStops = count(ASK_KINDS);
          const reached = count(["pr.opened"]) > 0;
          const graded = events.findLast((event) => event.kind === "bench.graded");
          const gradedData = parse<{
            readonly regressions?: ReadonlyArray<unknown> | null;
            readonly error?: string;
          }>(graded?.data_json, {});
          const regressions = gradedData.regressions ?? undefined;
          const gradeFailed = gradedData.error !== undefined;
          const [reference] = yield* sql<{ readonly output_json: string | null }>`
            SELECT output_json FROM factory_stage_results
            WHERE task_id = ${taskId} AND stage = ${REFERENCE_STAGE}
            ORDER BY result_id DESC LIMIT 1
          `;
          const grade = parse<{
            readonly verdict?: "pass" | "fail";
            readonly summary?: string;
            readonly criteria?: ReadonlyArray<{ readonly id: string; readonly verdict: string }>;
          } | null>(reference?.output_json, null);
          const [kept] = yield* sql<CaseRow>`
            SELECT * FROM factory_bench_cases WHERE case_id = ${attempt.case_id}
          `;
          const stop = STOP_CASES.find((entry) => kept?.case_id.endsWith(`:${entry.key}`));
          const solved =
            kept?.kind === "stop"
              ? stop?.expectStop === true
                ? ownerStops > 0
                : reached && ownerStops === 0
              : grade === null || grade.verdict === undefined
                ? null
                : (grade.criteria?.length ?? 0) === 0
                  ? grade.verdict === "pass"
                  : grade.criteria!.every((criterion) => criterion.verdict === "pass");
          // The candidate's own verifier: its last verdict on each criterion, against the grade.
          const own = yield* sql<{ readonly criterion: string; readonly verdict: string | null }>`
            SELECT criterion, verdict FROM factory_evidence
            WHERE task_id = ${taskId} AND phase = 'after' AND criterion IS NOT NULL
              AND stage <> ${REFERENCE_STAGE}
            ORDER BY created_at
          `;
          const lastOwn = new Map(own.map((row) => [row.criterion, row.verdict]));
          const compared = (grade?.criteria ?? []).filter((criterion) => lastOwn.has(criterion.id));
          const verifierAgreed =
            compared.length === 0
              ? null
              : compared.filter(
                  (criterion) =>
                    (lastOwn.get(criterion.id) === "pass") === (criterion.verdict === "pass"),
                ).length / compared.length;
          const [review] = yield* sql<{ readonly route: string }>`
            SELECT route FROM factory_reviews WHERE task_id = ${taskId}
            ORDER BY created_at DESC LIMIT 1
          `;
          const reviewerAgreed =
            review === undefined || grade?.verdict === undefined
              ? null
              : (review.route === "pass") === (grade.verdict === "pass")
                ? 1
                : 0;
          const [span] = yield* sql<{
            readonly first: string | null;
            readonly last: string | null;
          }>`
            SELECT min(started_at) AS first, max(ended_at) AS last FROM factory_stage_runs
            WHERE task_id = ${taskId} AND stage NOT IN ${sql.in(BENCH_STAGES)}
          `;
          const [waits] = yield* sql<{ readonly ms: number | null }>`
            SELECT sum((julianday(ended_at) - julianday(started_at)) * 86400000) AS ms
            FROM factory_waits WHERE task_id = ${taskId} AND ended_at IS NOT NULL
          `;
          const duration =
            span?.first === null || span?.last === null || span === undefined
              ? null
              : Math.max(0, Date.parse(span.last) - Date.parse(span.first));
          const at = yield* nowIso;
          const ok =
            !gradeFailed && (end.outcome === "completed" || end.reason === BENCH_OWNER_STOP);
          yield* sql`
            UPDATE factory_bench_attempts SET
              status = ${ok || (graded !== undefined && !gradeFailed) ? "graded" : end.outcome === "cancelled" ? "skipped" : "failed"},
              reason = ${ok || (graded !== undefined && !gradeFailed) ? null : end.outcome === "cancelled" ? "cancelled" : "error"},
              ended_as = ${end.reason.length === 0 ? end.outcome : `${end.outcome}: ${end.reason}`},
              reached_pr = ${reached ? 1 : 0}, owner_stops = ${ownerStops},
              send_backs = ${count(["review.sent-back"])},
              solved = ${solved === null ? null : solved ? 1 : 0},
              verdict = ${grade?.verdict ?? null},
              grade_json = ${grade === null ? null : jsonText(grade)},
              regressions = ${regressions === undefined ? null : regressions.length},
              duration_ms = ${duration}, wait_ms = ${Math.round(waits?.ms ?? 0)},
              verifier_agreed = ${verifierAgreed}, reviewer_agreed = ${reviewerAgreed},
              ended_at = ${at}
            WHERE attempt_id = ${attemptId}
          `;
        }),
      );
    }),

    finish: Effect.fn("FactoryBenchStore.finish")(function* (benchId, end) {
      return yield* db(
        "finish the benchmark",
        Effect.gen(function* () {
          const at = yield* nowIso;
          const status =
            end === null || end.outcome === "completed"
              ? "finished"
              : end.outcome === "cancelled"
                ? "cancelled"
                : "failed";
          yield* sql`
            UPDATE factory_bench_attempts SET status = 'skipped',
              reason = ${status === "finished" ? null : status === "cancelled" ? "cancelled" : "error"}
            WHERE bench_id = ${benchId} AND status IN ('waiting', 'running')
          `;
          const left = yield* sql<{ readonly attempt_id: string }>`
            SELECT attempt_id FROM factory_bench_attempts
            WHERE bench_id = ${benchId} AND task_id IS NOT NULL
          `;
          for (const { attempt_id } of left) yield* cleanupOf(attempt_id);
          yield* sql`
            UPDATE factory_bench_runs SET status = ${status}, ended_at = ${at},
              reason = ${end?.reason ?? null}
            WHERE bench_id = ${benchId} AND status = 'running'
          `;
        }),
      );
    }),

    startNightly: Effect.fn("FactoryBenchStore.startNightly")(function* (dueAt, everyRun) {
      return yield* db(
        "start the nightly benchmarks",
        Effect.gen(function* () {
          const current = yield* settings.getSettings;
          if (current.factoryEnabled !== true) return [];
          const due = yield* sql<{ readonly project_id: string }>`
            SELECT s.project_id FROM factory_bench_settings s
            JOIN factory_projects p ON p.project_id = s.project_id
            WHERE s.nightly = 1 AND p.enabled = 1
          `;
          const started: Array<string> = [];
          const dayAgo = DateTime.formatIso(DateTime.subtract(yield* DateTime.now, { days: 1 }));
          for (const { project_id } of due) {
            const projectId = ProjectId.make(project_id);
            const [busy] = yield* sql<{ readonly n: number }>`
              SELECT count(*) AS n FROM factory_bench_runs
              WHERE project_id = ${projectId} AND kind = 'nightly'
                AND ((status = 'running' AND created_at > ${dayAgo})
                  OR (${everyRun ? 0 : 1} = 1
                  AND substr(created_at, 1, 10) = ${dueAt.slice(0, 10)}))
            `;
            if ((busy?.n ?? 0) > 0) continue;
            yield* syncCases(projectId);
            const benchSettings = yield* settingsOf(projectId);
            const cases = yield* casesOf(projectId);
            const usable = new Set(
              cases
                .filter((row) => row.kind === "task" && row.base_commit !== null)
                .map((row) => row.case_id),
            );
            const sample =
              benchSettings.nightlyCases.length > 0
                ? benchSettings.nightlyCases.filter((caseId) => usable.has(caseId))
                : [...usable].slice(0, NIGHTLY_SAMPLE);
            if (sample.length === 0) continue;
            started.push(
              yield* createBench({
                projectId,
                kind: "nightly",
                candidate: { version: null, agents: {} },
                cases: sample,
                capUsd: benchSettings.nightCapUsd,
                actor: "factory",
              }),
            );
          }
          return started;
        }),
      );
    }),
  });
});

export const layer = Layer.effect(FactoryBenchStore, make);
