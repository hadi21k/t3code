import {
  FACTORY_COORDINATOR_STAGE,
  FACTORY_FAILURE_REASONS,
  FACTORY_RETRY_CAUSES,
  FACTORY_STOP_REASONS,
  FACTORY_WAIT_KINDS,
  type FactoryFailureReason,
  type FactoryReports,
  type FactoryRetryCause,
  type FactoryWaitKind,
  ProviderInstanceId,
} from "@t3tools/contracts";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Effect has no free-space query.
import * as NodeFSP from "node:fs/promises";

import { resolveClaudeHomePath } from "../../provider/Drivers/ClaudeHome.ts";
import { ProcessRunner } from "../../processRunner.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { FactoryStore } from "../FactoryStore.ts";
import { coordinatorStageOf, fixerStageOf } from "../run/agentProfile.ts";
import type { CheckCommandResult, PullRequestLook } from "../run/FactoryStepPort.ts";
import { MERGE_RECORD_EVENTS, mergeRecordOf } from "../run/mergePolicy.ts";
import {
  filesOf,
  freezeDefinition,
  type FrozenDefinition,
  stageOf,
  type StoredFiles,
} from "../run/frozen.ts";
import { OWNER_ASK_EVENTS } from "../run/runView.ts";
import { type SessionFile, sessionUsageOf } from "./claudeSession.ts";
import { FactoryFileStore } from "./FactoryFileStore.ts";

export class FactoryRecordError extends Schema.TaggedError<FactoryRecordError>()(
  "FactoryRecordError",
  { operation: Schema.String, detail: Schema.String },
) {
  override get message(): string {
    return `The factory could not ${this.operation}: ${this.detail}`;
  }
}

type Actor = "owner" | "factory" | "coordinator" | "agent" | "engine";

/** A workflow step that did work, by its name in the run (`factoryTask.ts`). */
export interface StepName {
  readonly kind: "agent" | "coordinator" | "fixer" | "check";
  readonly stage: string;
  readonly iteration: number;
  readonly retry: number;
}

export const stepNameOf = (name: string): StepName | null => {
  const stage = /^stage:([^:]+):(\d+)(?::m(\d+))?$/.exec(name);
  if (stage !== null) {
    return {
      kind: "agent",
      stage: stage[1] ?? "",
      iteration: Number(stage[2]),
      retry: Number(stage[3] ?? 0),
    };
  }
  const coordinator = /^coordinator:(\d+)$/.exec(name);
  if (coordinator !== null) {
    return {
      kind: "coordinator",
      stage: FACTORY_COORDINATOR_STAGE,
      iteration: Number(coordinator[1]),
      retry: 0,
    };
  }
  const fixer = /^fixer:([^:]+):(\d+)$/.exec(name);
  if (fixer !== null) {
    return { kind: "fixer", stage: fixer[1] ?? "", iteration: Number(fixer[2]), retry: 0 };
  }
  const check = /^checks:([^:]+):(\d+)$/.exec(name);
  if (check !== null) {
    return { kind: "check", stage: check[1] ?? "", iteration: Number(check[2]), retry: 0 };
  }
  return null;
};

/** A finding's file and line when its text names them, as `src/a.ts:12`. */
const fileLineOf = (text: string) => {
  const match = /(?:^|[\s(`'"])((?:[\w.@-]+\/)*[\w.@-]+\.[A-Za-z0-9]+):(\d+)\b/.exec(text);
  return match === null ? null : { file: match[1] ?? "", line: Number(match[2]) };
};

const SEVERITIES = ["high", "medium", "low"] as const;

/** How long after a turn its cost is looked for; Claude writes it minutes after the turn. */
const SETTLE_WINDOW_HOURS = 24;

/** A pool place and the step it was taken for start within moments of each other. */
const PLACE_TO_STEP_MS = 1_000;

const isProviderInstanceId = Schema.is(ProviderInstanceId);

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

/** A JSON column read as an object, or null when it holds anything else. */
const objectOf = (text: unknown): Record<string, unknown> | null => {
  const value = typeof text === "string" ? Option.getOrNull(decodeJson(text)) : text;
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
};

/** A finding as a stage returned it: prose today; a typed one is kept as given (D42). */
export const findingOf = (value: unknown) => {
  if (typeof value === "string") {
    const at = fileLineOf(value);
    return {
      text: value,
      severity: null,
      category: null,
      file: at?.file ?? null,
      line: at?.line ?? null,
    };
  }
  if (typeof value !== "object" || value === null) return null;
  const typed = value as Record<string, unknown>;
  const text = typeof typed["text"] === "string" ? typed["text"] : null;
  if (text === null) return null;
  const severity = SEVERITIES.find((entry) => entry === typed["severity"]) ?? null;
  return {
    text,
    severity,
    category: typeof typed["category"] === "string" ? typed["category"] : null,
    file: typeof typed["file"] === "string" ? typed["file"] : null,
    line: typeof typed["line"] === "number" ? typed["line"] : null,
  };
};

const retryCauseOf = (value: unknown): FactoryRetryCause =>
  FACTORY_RETRY_CAUSES.find((cause) => cause === value) ?? "died";

const msBetween = (start: string, end: string) => Math.max(0, Date.parse(end) - Date.parse(start));

const failureOf = (outcome: string | null, reason: string | null): FactoryFailureReason | null => {
  if (outcome === "cancelled") return "cancelled";
  if (outcome !== "stopped") return null;
  if (reason?.startsWith("rejected") === true) return "rejected";
  return FACTORY_FAILURE_REASONS.find((known) => known === reason) ?? "other";
};

interface TaskFacts {
  readonly projectId: string;
  readonly attempt: number;
  readonly definitionHash: string;
  readonly branch: string;
  readonly readyAt: string | null;
  readonly startedAt: string | null;
  readonly root: string | null;
}

interface WorkflowStep {
  readonly name: string;
  readonly kind: string;
  readonly status: string;
  readonly thread_id: string | null;
  readonly started_at: string;
  readonly ended_at: string | null;
}

/**
 * The factory's record of how work happened (D40), written beside its events and never pruned.
 * It reads what the run already keeps (workflow steps, stage results, events, approvals), the
 * branch's history, and each agent turn's Claude session file, so a run is recorded without
 * changing what its agents receive or how its stages run.
 */
export class FactoryRunRecord extends Context.Service<
  FactoryRunRecord,
  {
    /** Records every finished step of the run not yet recorded, and the run's waits so far. */
    readonly sweep: (taskId: string, runId: string) => Effect.Effect<void, FactoryRecordError>;
    /**
     * When a stage really started: its first agent turn or its checks, not when its result was
     * written. Null when the run kept no such step.
     */
    readonly stageStart: (
      runId: string,
      stage: string,
      iteration: number,
    ) => Effect.Effect<string | null, FactoryRecordError>;
    /** Loads the cost Claude has since written for turns recorded before it. */
    readonly settle: Effect.Effect<number, FactoryRecordError>;
    readonly recordChecks: (input: {
      readonly taskId: string;
      readonly runId: string;
      readonly step: string;
      readonly commit: string | null;
      readonly onBase: boolean;
      readonly commands: ReadonlyArray<CheckCommandResult>;
    }) => Effect.Effect<void, FactoryRecordError>;
    /** The pull request's waits from the forge's own times, and its review comments. */
    readonly recordPullRequest: (input: {
      readonly taskId: string;
      readonly step: string;
      readonly number: number;
      readonly look: PullRequestLook;
    }) => Effect.Effect<void, FactoryRecordError>;
    readonly reports: (
      projectId: string,
      days: number,
    ) => Effect.Effect<FactoryReports, FactoryRecordError>;
  }
>()("t3/factory/record/FactoryRunRecord") {}

export const layer = Layer.effect(
  FactoryRunRecord,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const runner = yield* ProcessRunner;
    const settings = yield* ServerSettings.ServerSettingsService;
    const files = yield* FactoryFileStore;
    const nowIso = Effect.map(DateTime.now, DateTime.formatIso);
    const failed = (operation: string) => (cause: unknown) =>
      new FactoryRecordError({
        operation,
        detail:
          cause !== null && typeof cause === "object" && "message" in cause
            ? String(cause.message)
            : String(cause),
      });

    const taskFacts = Effect.fn("FactoryRunRecord.taskFacts")(function* (taskId: string) {
      const rows = yield* sql<{
        readonly project_id: string;
        readonly attempt: number;
        readonly definition_hash: string | null;
        readonly number: number;
        readonly task_prefix: string;
        readonly ready_at: string | null;
        readonly started_at: string | null;
        readonly root: string | null;
      }>`
        SELECT t.project_id, t.attempt, t.definition_hash, t.number, p.task_prefix, t.ready_at,
          t.started_at,
          (SELECT workspace_root FROM projection_projects WHERE project_id = t.project_id) AS root
        FROM factory_tasks t JOIN factory_projects p ON p.project_id = t.project_id
        WHERE t.task_id = ${taskId}
      `.pipe(Effect.mapError(failed("read the task")));
      const row = rows[0];
      if (row === undefined || row.definition_hash === null) return null;
      const facts: TaskFacts = {
        projectId: row.project_id,
        attempt: Math.max(1, row.attempt),
        definitionHash: row.definition_hash,
        branch: `factory/${row.task_prefix.toLowerCase()}-${row.number}-a${Math.max(1, row.attempt)}`,
        readyAt: row.ready_at,
        startedAt: row.started_at,
        root: row.root,
      };
      return facts;
    });

    const definitionOf = Effect.fn("FactoryRunRecord.definition")(function* (
      projectId: string,
      hash: string,
    ) {
      const rows = yield* sql<{ readonly files_json: string }>`
        SELECT files_json FROM factory_definition_files
        WHERE project_id = ${projectId} AND hash = ${hash}
      `.pipe(Effect.mapError(failed("read the pinned setup")));
      const stored = rows[0];
      if (stored === undefined) return null;
      const files = objectOf(stored.files_json);
      if (files === null) return null;
      return yield* Effect.try({
        // The table holds what `storeFiles` wrote; the setup's own loader checks each file.
        try: (): FrozenDefinition => freezeDefinition(filesOf(files as StoredFiles)),
        catch: failed("read the pinned setup"),
      }).pipe(Effect.orElseSucceed(() => null));
    });

    const agentOf = (definition: FrozenDefinition | null, step: StepName) => {
      if (definition === null || step.kind === "check") return null;
      if (step.kind === "coordinator") return coordinatorStageOf(definition).agent;
      const stage = stageOf(definition, step.stage);
      if (stage === undefined) return null;
      return step.kind === "fixer" ? fixerStageOf(definition, stage).agent : stage.agent;
    };

    /** What the branch pointed at, at `at`, from its reflog. */
    const commitAt = Effect.fn("FactoryRunRecord.commitAt")(function* (
      facts: TaskFacts,
      at: string,
    ) {
      if (facts.root === null) return null;
      const out = yield* runner
        .run({
          command: "git",
          args: ["rev-parse", "--verify", "--quiet", `refs/heads/${facts.branch}@{${at}}`],
          cwd: facts.root,
        })
        .pipe(Effect.option);
      if (out._tag === "None" || Number(out.value.code ?? 1) !== 0) return null;
      const sha = out.value.stdout.trim();
      return /^[0-9a-f]{40}$/.test(sha) ? sha : null;
    });

    const claudeHome = Effect.fn("FactoryRunRecord.claudeHome")(function* (instanceId: string) {
      const current = yield* settings.getSettings.pipe(Effect.orElseSucceed(() => null));
      const instance = isProviderInstanceId(instanceId)
        ? current?.providerInstances[instanceId]
        : undefined;
      const config: unknown = instance?.config;
      const homePath =
        typeof config === "object" &&
        config !== null &&
        "homePath" in config &&
        typeof config.homePath === "string"
          ? config.homePath
          : "";
      // Where the driver runs Claude: the instance's own environment can name CLAUDE_CONFIG_DIR.
      const environment = yield* mergeProviderInstanceEnvironment(
        instance?.environment,
        process.env,
      );
      return yield* resolveClaudeHomePath({ homePath }, environment).pipe(
        Effect.provideService(Path.Path, path),
      );
    });

    /** The Claude sessions behind a T3 thread: each provider thread's native id (D40). */
    const sessionsOfThread = Effect.fn("FactoryRunRecord.sessionsOfThread")(function* (
      threadId: string,
    ) {
      const rows = yield* sql<{ readonly payload_json: string }>`
        SELECT payload_json FROM orchestration_v2_projection_provider_threads
        WHERE thread_id = ${threadId} ORDER BY first_run_ordinal, updated_at
      `.pipe(Effect.mapError(failed("read the stage's provider threads")));
      return rows.flatMap((row) => {
        const payload = objectOf(row.payload_json);
        const id = objectOf(payload?.["nativeThreadRef"])?.["nativeId"];
        return payload?.["driver"] === "claudeAgent" &&
          typeof id === "string" &&
          /^[0-9a-f-]{36}$/.test(id)
          ? [
              {
                sessionId: id,
                instanceId:
                  typeof payload["providerInstanceId"] === "string"
                    ? payload["providerInstanceId"]
                    : "claudeAgent",
              },
            ]
          : [];
      });
    });

    /** A session's file and its helper agents' files, wherever Claude keeps the project. */
    const sessionFiles = Effect.fn("FactoryRunRecord.sessionFiles")(function* (
      home: string,
      sessionId: string,
    ) {
      const projects = path.join(home, "projects");
      const folders = yield* fileSystem
        .readDirectory(projects)
        .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
      for (const folder of folders) {
        const main = path.join(projects, folder, `${sessionId}.jsonl`);
        if (!(yield* fileSystem.exists(main).pipe(Effect.orElseSucceed(() => false)))) continue;
        const found: Array<SessionFile & { readonly path: string }> = [
          { agent: "main", path: main, text: yield* fileSystem.readFileString(main) },
        ];
        const helpers = path.join(projects, folder, sessionId, "subagents");
        const names = yield* fileSystem
          .readDirectory(helpers)
          .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
        for (const name of names.toSorted()) {
          if (!name.endsWith(".jsonl")) continue;
          const file = path.join(helpers, name);
          found.push({
            agent: name.replace(/^agent-/, "").replace(/\.jsonl$/, ""),
            path: file,
            text: yield* fileSystem.readFileString(file),
          });
        }
        return found;
      }
      return [];
    });

    /** Loads a turn's tokens, cost and tool calls from its Claude sessions, and archives them. */
    const usageOf = Effect.fn("FactoryRunRecord.usageOf")(function* (
      taskId: string,
      threadId: string,
      startedAt: string,
      endedAt: string,
      /** When the turn is first recorded; later reads archive only once its cost has come. */
      firstRead = false,
    ) {
      const sessions = yield* sessionsOfThread(threadId);
      if (sessions.length === 0) return { status: "none" as const };
      const all: Array<SessionFile & { readonly path: string; readonly sessionId: string }> = [];
      for (const session of sessions) {
        const home = yield* claudeHome(session.instanceId);
        for (const file of yield* sessionFiles(home, session.sessionId)) {
          all.push({ ...file, sessionId: session.sessionId });
        }
      }
      const window = { startMs: Date.parse(startedAt), endMs: Date.parse(endedAt) };
      const usages = sessions.map((session) =>
        sessionUsageOf(
          all
            .filter((file) => file.sessionId === session.sessionId)
            .map((file) => ({ agent: file.agent, text: file.text })),
          window,
        ),
      );
      const used = usages.filter((usage) => usage.model !== null);
      const primary = used.at(-1) ?? usages.at(-1);
      if (primary === undefined || all.length === 0) {
        return { status: "missing" as const, sessionId: sessions.at(-1)?.sessionId ?? null };
      }
      // Archived when first seen and again once Claude has written the cost, not on every look.
      const settled = usages.every((usage) => usage.model === null || usage.costUsd !== null);
      let archive: string | null = null;
      for (const file of firstRead || settled ? all : []) {
        const relative =
          file.agent === "main"
            ? `${file.sessionId}.jsonl`
            : `${file.sessionId}/subagents/${path.basename(file.path)}`;
        const kept = yield* files
          .put(`tasks/${taskId}/sessions/${relative}`, new TextEncoder().encode(file.text))
          .pipe(Effect.mapError(failed("archive the session")));
        if (file.agent === "main") archive = path.dirname(kept);
      }
      const sum = (pick: (usage: (typeof usages)[number]) => number) =>
        used.reduce((total, usage) => total + pick(usage), 0);
      const costs = used.map((usage) => usage.costUsd);
      return {
        status: costs.some((cost) => cost === null) ? ("pending" as const) : ("loaded" as const),
        sessionId: sessions.at(-1)?.sessionId ?? null,
        archive,
        model: primary.model,
        tokens: {
          input: sum((usage) => usage.tokens.input),
          cacheWrite: sum((usage) => usage.tokens.cacheWrite),
          cacheRead: sum((usage) => usage.tokens.cacheRead),
          output: sum((usage) => usage.tokens.output),
          thinking: sum((usage) => usage.tokens.thinking),
        },
        costUsd: costs.some((cost) => cost === null)
          ? null
          : costs.reduce<number>((total, cost) => total + (cost ?? 0), 0),
        toolCalls: usages.flatMap((usage) => usage.toolCalls),
      };
    });

    const writeUsage = Effect.fn("FactoryRunRecord.writeUsage")(function* (
      taskId: string,
      runId: string,
      stepName: string,
      usage: Effect.Success<ReturnType<typeof usageOf>>,
    ) {
      if (usage.status === "none" || usage.status === "missing") {
        yield* sql`
          UPDATE factory_stage_runs SET usage = ${usage.status},
            claude_session_id = ${usage.status === "missing" ? usage.sessionId : null}
          WHERE run_id = ${runId} AND step_name = ${stepName}
        `;
        return;
      }
      yield* sql`
        UPDATE factory_stage_runs SET usage = ${usage.status}, model = ${usage.model},
          input_tokens = ${usage.tokens.input}, cache_write_tokens = ${usage.tokens.cacheWrite},
          cache_read_tokens = ${usage.tokens.cacheRead}, output_tokens = ${usage.tokens.output},
          thinking_tokens = ${usage.tokens.thinking}, cost_usd = ${usage.costUsd},
          claude_session_id = ${usage.sessionId}, session_archive = coalesce(${usage.archive}, session_archive)
        WHERE run_id = ${runId} AND step_name = ${stepName}
      `;
      for (const call of usage.toolCalls) {
        yield* sql`
          INSERT INTO factory_tool_calls (run_id, step_name, tool_use_id, task_id, tool, agent,
            started_at, duration_ms, failed)
          VALUES (${runId}, ${stepName}, ${call.id}, ${taskId}, ${call.tool}, ${call.agent},
            ${call.startedAt}, ${call.durationMs},
            ${call.failed === null ? null : call.failed ? 1 : 0})
          ON CONFLICT (run_id, step_name, tool_use_id) DO UPDATE SET
            duration_ms = excluded.duration_ms, failed = excluded.failed
        `;
      }
    });

    const upsertWait = (wait: {
      readonly key: string;
      readonly taskId: string;
      readonly runId: string;
      readonly kind: FactoryWaitKind;
      readonly cause: string;
      readonly step: string | null;
      readonly detail: string | null;
      readonly startedAt: string;
      readonly endedAt: string | null;
      readonly actor: Actor;
      /** The earliest end seen stands, as for a first review a later look may no longer list. */
      readonly firstEnd?: boolean;
    }) => sql`
      INSERT INTO factory_waits (wait_key, task_id, run_id, kind, cause, step_name, detail,
        started_at, ended_at, actor)
      VALUES (${wait.key}, ${wait.taskId}, ${wait.runId}, ${wait.kind}, ${wait.cause}, ${wait.step},
        ${wait.detail}, ${wait.startedAt},
        ${wait.endedAt !== null && wait.endedAt < wait.startedAt ? wait.startedAt : wait.endedAt},
        ${wait.actor})
      ON CONFLICT (wait_key) DO UPDATE SET cause = excluded.cause, detail = excluded.detail,
        ended_at = CASE WHEN ${wait.firstEnd === true ? 1 : 0} = 1
          THEN coalesce(min(factory_waits.ended_at, excluded.ended_at), factory_waits.ended_at,
            excluded.ended_at)
          ELSE excluded.ended_at END
    `;

    /** Owner, queue and machine waits of the run, rebuilt from what the run kept. */
    const syncWaits = Effect.fn("FactoryRunRecord.syncWaits")(function* (
      taskId: string,
      runId: string,
      facts: TaskFacts,
      steps: ReadonlyArray<WorkflowStep>,
    ) {
      const runStart = steps.reduce<string | null>(
        (first, step) => (first === null || step.started_at < first ? step.started_at : first),
        null,
      );
      if (facts.readyAt !== null && runStart !== null && facts.readyAt <= runStart) {
        yield* upsertWait({
          key: `${runId}:queue:ready`,
          taskId,
          runId,
          kind: "queue",
          cause: "ready",
          step: null,
          detail: null,
          startedAt: facts.readyAt,
          endedAt: runStart,
          actor: "engine",
        });
      }
      for (const step of steps) {
        if (step.kind !== "queue" || step.ended_at === null) continue;
        yield* upsertWait({
          key: `${runId}:queue:${step.name}`,
          taskId,
          runId,
          kind: "queue",
          cause: "run-slot",
          step: step.name,
          detail: null,
          startedAt: step.started_at,
          endedAt: step.ended_at,
          actor: "engine",
        });
      }

      const asked = yield* sql<{
        readonly kind: string;
        readonly at: string;
        readonly question: string | null;
        readonly reason: string | null;
        readonly stage: string | null;
        readonly answered_at: string | null;
        readonly decision: string | null;
      }>`
        SELECT e.kind, e.at, json_extract(e.data_json, '$.question') AS question,
          json_extract(e.data_json, '$.reason') AS reason,
          json_extract(e.data_json, '$.stage') AS stage, a.answered_at, a.decision
        FROM factory_task_events e
        LEFT JOIN factory_approvals a
          ON a.run_id = e.run_id AND a.question = json_extract(e.data_json, '$.question')
        WHERE e.task_id = ${taskId} AND e.run_id = ${runId} AND e.kind IN ${sql.in(OWNER_ASK_EVENTS)}
      `;
      for (const ask of asked) {
        if (ask.question === null) continue;
        yield* upsertWait({
          key: `${runId}:owner:${ask.question}`,
          taskId,
          runId,
          kind: "owner",
          cause: FACTORY_STOP_REASONS.find((reason) => reason === ask.reason) ?? "business-rule",
          step: ask.stage,
          detail: ask.decision,
          startedAt: ask.at,
          endedAt: ask.answered_at,
          actor: "owner",
        });
      }

      const retried = yield* sql<{
        readonly seq: number;
        readonly at: string;
        readonly data_json: string;
      }>`
        SELECT seq, at, data_json FROM factory_task_events
        WHERE task_id = ${taskId} AND run_id = ${runId} AND kind = 'stage.retried'
        ORDER BY seq
      `;
      for (const event of retried) {
        const fields = objectOf(event.data_json) ?? {};
        const text = (key: string) => (typeof fields[key] === "string" ? fields[key] : undefined);
        const data = {
          stage: text("stage"),
          iteration: typeof fields["iteration"] === "number" ? fields["iteration"] : undefined,
          cause: text("cause"),
          causeKind: text("causeKind"),
          wait: fields["wait"] === null ? null : text("wait"),
        };
        // The sleep that followed this retry: its step is numbered by the run's own loop, which
        // keeps counting where the retry count starts again, so it is found by time.
        const sleep = steps
          .filter(
            (step) =>
              step.name.startsWith(`machine-wait:${data.stage}:${data.iteration}:`) &&
              step.started_at >= event.at,
          )
          .toSorted((a, b) => a.started_at.localeCompare(b.started_at))[0];
        yield* upsertWait({
          key: `${runId}:machine:${event.seq}`,
          taskId,
          runId,
          kind: "machine",
          cause: retryCauseOf(data.causeKind),
          step: data.stage ?? null,
          detail: data.cause ?? null,
          startedAt: event.at,
          endedAt: data.wait === null ? event.at : (sleep?.ended_at ?? null),
          actor: "engine",
        });
      }
    });

    const recordFindings = Effect.fn("FactoryRunRecord.recordFindings")(function* (
      taskId: string,
      runId: string,
    ) {
      const results = yield* sql<{
        readonly step_name: string;
        readonly stage_kind: string;
        readonly output_json: string;
        readonly ended_at: string;
      }>`
        SELECT step_name, stage_kind, output_json, ended_at FROM factory_stage_results
        WHERE task_id = ${taskId} AND run_id = ${runId} AND stage_kind = 'agent'
      `;
      for (const result of results) {
        const found = objectOf(result.output_json)?.["findings"];
        const findings: ReadonlyArray<unknown> = Array.isArray(found) ? found : [];
        for (const [index, value] of findings.entries()) {
          const finding = findingOf(value);
          if (finding === null) continue;
          yield* sql`
            INSERT INTO factory_findings (finding_key, task_id, run_id, step_name, source,
              severity, category, file, line, text, actor, author, at)
            VALUES (${`${runId}:${result.step_name}:${index}`}, ${taskId}, ${runId},
              ${result.step_name}, 'stage', ${finding.severity}, ${finding.category},
              ${finding.file}, ${finding.line}, ${finding.text}, 'agent', NULL, ${result.ended_at})
            ON CONFLICT (finding_key) DO NOTHING
          `;
        }
      }
    });

    const recordStep = Effect.fn("FactoryRunRecord.recordStep")(function* (
      taskId: string,
      runId: string,
      facts: TaskFacts,
      definition: FrozenDefinition | null,
      setupVersion: number | null,
      step: WorkflowStep,
      parsed: StepName,
      steps: ReadonlyArray<WorkflowStep>,
    ) {
      if (step.ended_at === null) return;
      const result = yield* sql<{ readonly outcome: string }>`
        SELECT outcome FROM factory_stage_results
        WHERE run_id = ${runId} AND step_name = ${`result:${parsed.stage}:${parsed.iteration}`}
      `;
      const later = steps.some(
        (other) =>
          other.name.startsWith(`stage:${parsed.stage}:${parsed.iteration}:m`) &&
          other.started_at > step.started_at,
      );
      // A fixer turn returns whatever it found; its own finished event says whether it fixed it.
      const fixed =
        parsed.kind === "fixer"
          ? yield* sql<{ readonly outcome: string | null }>`
              SELECT json_extract(data_json, '$.outcome') AS outcome FROM factory_task_events
              WHERE task_id = ${taskId} AND run_id = ${runId} AND kind = 'fixer.finished'
                AND json_extract(data_json, '$.stage') = ${parsed.stage}
                AND json_extract(data_json, '$.round') = ${parsed.iteration}
            `
          : [];
      const outcome =
        // A stage result belongs to the stage's own turns; a fixer's round number is not its iteration.
        (parsed.kind === "agent" || parsed.kind === "check") && !later && result[0] !== undefined
          ? result[0].outcome
          : (fixed[0]?.outcome ?? step.status);
      // The run slot this turn waited for: a place in the pool taken just before it started.
      const place = steps
        .filter(
          (other) =>
            other.kind === "queue" &&
            other.ended_at !== null &&
            other.ended_at <= step.started_at &&
            msBetween(other.ended_at, step.started_at) < PLACE_TO_STEP_MS,
        )
        .at(-1);
      const queueWait =
        place?.ended_at === undefined || place.ended_at === null
          ? 0
          : msBetween(place.started_at, place.ended_at);
      const actor: Actor =
        parsed.kind === "check"
          ? "engine"
          : parsed.kind === "coordinator"
            ? "coordinator"
            : "agent";
      yield* sql`
        INSERT INTO factory_stage_runs (run_id, step_name, task_id, project_id, stage, kind, agent,
          definition_hash, setup_version, attempt, iteration, retry, start_commit, end_commit,
          started_at, ended_at, queue_wait_ms, usage, thread_id, outcome, actor, recorded_at)
        VALUES (${runId}, ${step.name}, ${taskId}, ${facts.projectId}, ${parsed.stage},
          ${parsed.kind}, ${agentOf(definition, parsed)}, ${facts.definitionHash}, ${setupVersion},
          ${facts.attempt}, ${parsed.iteration}, ${parsed.retry},
          ${yield* commitAt(facts, step.started_at)}, ${yield* commitAt(facts, step.ended_at)},
          ${step.started_at}, ${step.ended_at}, ${queueWait},
          ${step.thread_id === null ? "none" : "pending"}, ${step.thread_id}, ${outcome}, ${actor},
          ${yield* nowIso})
        ON CONFLICT (run_id, step_name) DO NOTHING
      `;
      if (step.thread_id !== null) {
        // A turn whose files cannot be read stays pending; the rest of the run is still recorded.
        yield* usageOf(taskId, step.thread_id, step.started_at, step.ended_at, true).pipe(
          Effect.flatMap((usage) => writeUsage(taskId, runId, step.name, usage)),
          Effect.catchCause((cause) =>
            Effect.logWarning("The factory could not load a turn's usage", {
              step: step.name,
              cause,
            }),
          ),
        );
      }
    });

    const sweep = Effect.fn("FactoryRunRecord.sweep")(
      function* (taskId: string, runId: string) {
        const facts = yield* taskFacts(taskId);
        if (facts === null) return;
        const steps = yield* sql<WorkflowStep>`
        SELECT name, kind, status, thread_id, started_at, ended_at FROM workflow_steps
        WHERE run_id = ${runId} ORDER BY started_at, rowid
      `;
        const recorded = new Set(
          (yield* sql<{ readonly step_name: string }>`
          SELECT step_name FROM factory_stage_runs WHERE run_id = ${runId}
        `).map((row) => row.step_name),
        );
        const definition = yield* definitionOf(facts.projectId, facts.definitionHash);
        const version = yield* sql<{ readonly number: number | null }>`
        SELECT max(number) AS number FROM factory_setup_versions
        WHERE project_id = ${facts.projectId} AND hash = ${facts.definitionHash}
      `;
        for (const step of steps) {
          if (step.ended_at === null || recorded.has(step.name)) continue;
          const parsed = stepNameOf(step.name);
          if (parsed === null) continue;
          yield* recordStep(
            taskId,
            runId,
            facts,
            definition,
            version[0]?.number ?? null,
            step,
            parsed,
            steps,
          );
        }
        yield* syncWaits(taskId, runId, facts, steps);
        yield* recordFindings(taskId, runId);
      },
      Effect.mapError(failed("record the run")),
    );

    const settle = Effect.gen(function* () {
      // A process that never ended cleanly never writes its cost; its turn keeps its tokens and
      // stays pending rather than being read again forever.
      const since = DateTime.formatIso(
        DateTime.subtract(yield* DateTime.now, { hours: SETTLE_WINDOW_HOURS }),
      );
      const pending = yield* sql<{
        readonly task_id: string;
        readonly run_id: string;
        readonly step_name: string;
        readonly thread_id: string;
        readonly started_at: string;
        readonly ended_at: string;
      }>`
        SELECT task_id, run_id, step_name, thread_id, started_at, ended_at FROM factory_stage_runs
        WHERE usage = 'pending' AND thread_id IS NOT NULL AND ended_at >= ${since}
      `;
      for (const row of pending) {
        // One turn whose files cannot be read must not keep the others from their cost.
        yield* usageOf(row.task_id, row.thread_id, row.started_at, row.ended_at).pipe(
          Effect.flatMap((usage) => writeUsage(row.task_id, row.run_id, row.step_name, usage)),
          Effect.catchCause((cause) =>
            Effect.logWarning("The factory could not load a turn's cost", {
              step: row.step_name,
              cause,
            }),
          ),
        );
      }
      return pending.length;
    }).pipe(Effect.mapError(failed("load the cost Claude wrote")));

    return FactoryRunRecord.of({
      sweep,
      settle,
      stageStart: Effect.fn("FactoryRunRecord.stageStart")(
        function* (runId, stage, iteration) {
          const rows = yield* sql<{ readonly at: string | null }>`
          SELECT min(started_at) AS at FROM workflow_steps
          WHERE run_id = ${runId} AND (name = ${`stage:${stage}:${iteration}`}
            OR name LIKE ${`stage:${stage}:${iteration}:m%`}
            OR name = ${`checks:${stage}:${iteration}`})
        `;
          return rows[0]?.at ?? null;
        },
        Effect.mapError(failed("read when the stage started")),
      ),
      recordChecks: Effect.fn("FactoryRunRecord.recordChecks")(
        function* (input) {
          const at = yield* nowIso;
          for (const command of input.commands) {
            yield* sql`
            INSERT INTO factory_check_runs (run_id, step_name, name, task_id, commit_sha, on_base,
              required, exit_code, duration_ms, log_path, ran_at, actor)
            VALUES (${input.runId}, ${input.step}, ${command.name}, ${input.taskId},
              ${input.commit}, ${input.onBase ? 1 : 0}, ${command.required ? 1 : 0},
              ${command.exitCode}, ${command.durationMs}, ${command.logPath}, ${at}, 'engine')
            ON CONFLICT (run_id, step_name, name) DO NOTHING
          `;
          }
        },
        Effect.mapError(failed("record the check runs")),
      ),
      recordPullRequest: Effect.fn("FactoryRunRecord.recordPullRequest")(
        function* (pr) {
          const run = yield* sql<{ readonly run_id: string | null }>`
          SELECT run_id FROM factory_tasks WHERE task_id = ${pr.taskId}
        `;
          const runId = run[0]?.run_id ?? null;
          if (runId === null) return;
          const input = { ...pr, runId };
          const times = input.look.times;
          if (times !== undefined) {
            const firstReview = times.firstReviewAt ?? null;
            if (firstReview !== null) {
              yield* upsertWait({
                key: `${input.runId}:pull-request:${input.number}:review`,
                taskId: input.taskId,
                runId: input.runId,
                kind: "pull-request",
                cause: "review",
                step: input.step,
                detail: null,
                startedAt: times.createdAt,
                endedAt: firstReview,
                actor: "owner",
                firstEnd: true,
              });
            }
            yield* upsertWait({
              key: `${input.runId}:pull-request:${input.number}:merge`,
              taskId: input.taskId,
              runId: input.runId,
              kind: "pull-request",
              cause: input.look.state === "closed" ? "close" : "merge",
              step: input.step,
              detail: input.look.state,
              startedAt: times.createdAt,
              endedAt: times.mergedAt ?? times.closedAt ?? null,
              actor: "owner",
            });
          }
          for (const comment of input.look.comments) {
            yield* sql`
            INSERT INTO factory_findings (finding_key, task_id, run_id, step_name, source,
              severity, category, file, line, text, actor, author, at)
            VALUES (${`${input.runId}:pr:${comment.id}`}, ${input.taskId}, ${input.runId},
              ${input.step}, 'pull-request', NULL, NULL, ${comment.path}, ${comment.line},
              ${comment.body}, 'owner', ${comment.author}, ${comment.createdAt ?? (yield* nowIso)})
            ON CONFLICT (finding_key) DO NOTHING
          `;
          }
        },
        Effect.mapError(failed("record the pull request")),
      ),
      reports: Effect.fn("FactoryRunRecord.reports")(
        function* (projectId, days) {
          const since = DateTime.formatIso(DateTime.subtract(yield* DateTime.now, { days }));
          const runs = yield* sql<{
            readonly run_id: string;
            readonly outcome: string | null;
            readonly reason: string | null;
            readonly first_pass: number;
          }>`
          SELECT run_id, outcome, reason, first_pass FROM factory_view_runs
          WHERE project_id = ${projectId} AND ended_at >= ${since}
            AND task_id NOT IN (
              SELECT task_id FROM factory_tasks WHERE bench_attempt_id IS NOT NULL
            )
        `;
          const ids = runs.map((run) => run.run_id);
          const inRuns = ids.length === 0 ? sql`(NULL)` : sql.in(ids);
          const stages = yield* sql<{
            readonly stage: string;
            readonly ms: number;
            readonly n: number;
          }>`
          SELECT stage, coalesce(sum(duration_ms), 0) AS ms, count(*) AS n FROM factory_view_steps
          WHERE run_id IN ${inRuns} GROUP BY stage ORDER BY ms DESC
        `;
          const waits = yield* sql<{
            readonly kind: string;
            readonly ms: number;
            readonly n: number;
          }>`
          SELECT kind, coalesce(sum(duration_ms), 0) AS ms, count(*) AS n FROM factory_view_waits
          WHERE run_id IN ${inRuns} AND duration_ms IS NOT NULL GROUP BY kind
        `;
          const costs = yield* sql<{
            readonly stage: string;
            readonly usd: number;
            readonly tokens: number;
            readonly pending: number;
          }>`
          SELECT stage, coalesce(sum(cost_usd), 0) AS usd,
            coalesce(sum(input_tokens + cache_write_tokens + cache_read_tokens + output_tokens), 0)
              AS tokens,
            sum(usage = 'pending') AS pending
          FROM factory_stage_runs WHERE run_id IN ${inRuns} GROUP BY stage ORDER BY usd DESC
        `;
          const models = yield* sql<{ readonly model: string; readonly usd: number }>`
          SELECT model, coalesce(sum(cost_usd), 0) AS usd FROM factory_stage_runs
          WHERE run_id IN ${inRuns} AND model IS NOT NULL GROUP BY model ORDER BY usd DESC
        `;
          const stops = yield* sql<{ readonly reason: string; readonly n: number }>`
          SELECT reason, count(*) AS n FROM factory_view_stops
          WHERE run_id IN ${inRuns} GROUP BY reason
        `;
          const failures = new Map<FactoryFailureReason, number>();
          for (const stop of stops) {
            const reason = FACTORY_FAILURE_REASONS.find((known) => known === stop.reason);
            if (reason !== undefined) failures.set(reason, (failures.get(reason) ?? 0) + stop.n);
          }
          for (const run of runs) {
            const reason = failureOf(run.outcome, run.reason);
            if (reason !== null) failures.set(reason, (failures.get(reason) ?? 0) + 1);
          }
          // Each stage by the title its owner gave it. Versions are read in the order they became
          // current (a restored version keeps its first ordinal), so the current one's title wins.
          const named = yield* sql<{ readonly name: string | null; readonly title: string | null }>`
          SELECT json_extract(stage.value, '$.name') AS name,
            json_extract(stage.value, '$.title') AS title
          FROM factory_definition_versions v
          LEFT JOIN (
            SELECT hash, max(number) AS number FROM factory_setup_versions
            WHERE project_id = ${projectId} GROUP BY hash
          ) s ON s.hash = v.hash,
          json_each(v.content_json, '$.stages') stage
          WHERE v.project_id = ${projectId}
          ORDER BY s.number IS NOT NULL, s.number, v.ordinal, stage.key
        `;
          const titles = new Map<string, string>();
          for (const stage of named) {
            if (stage.name !== null && stage.title !== null) titles.set(stage.name, stage.title);
          }
          const titleOf = (stage: string) => titles.get(stage) ?? stage;
          const disk = yield* Effect.tryPromise({
            try: () => NodeFSP.statfs(files.volume),
            catch: failed("read the data volume's free space"),
          }).pipe(
            Effect.map((stats) => ({
              freeBytes: stats.bavail * stats.bsize,
              totalBytes: stats.blocks * stats.bsize,
            })),
            Effect.orElseSucceed(() => null),
          );
          const mergeEvents = yield* sql<{
            readonly task_id: string;
            readonly kind: string;
            readonly data_json: string;
          }>`
          SELECT task_id, kind, data_json FROM factory_task_events
          WHERE project_id = ${projectId} AND at >= ${since}
            AND kind IN ${sql.in(MERGE_RECORD_EVENTS)}
          ORDER BY seq
        `;
          const merges = mergeRecordOf(
            mergeEvents.map((row) => ({
              taskId: row.task_id,
              kind: row.kind,
              data: Option.getOrElse(decodeJson(row.data_json), () => ({})),
            })),
          );
          return {
            days,
            runs: runs.length,
            merges,
            time: {
              stages: stages.map((row) => ({
                stage: row.stage,
                title: titleOf(row.stage),
                ms: Math.round(row.ms),
                count: row.n,
              })),
              waits: FACTORY_WAIT_KINDS.flatMap((kind) => {
                const row = waits.find((wait) => wait.kind === kind);
                return row === undefined ? [] : [{ kind, ms: Math.round(row.ms), count: row.n }];
              }),
            },
            cost: {
              usd: costs.reduce((total, row) => total + row.usd, 0),
              pending: costs.reduce((total, row) => total + Number(row.pending ?? 0), 0),
              tokens: costs.reduce((total, row) => total + row.tokens, 0),
              stages: costs.map((row) => ({
                stage: row.stage,
                title: titleOf(row.stage),
                usd: row.usd,
                tokens: row.tokens,
              })),
              models: models.map((row) => ({ model: row.model, usd: row.usd })),
            },
            failures: FACTORY_FAILURE_REASONS.flatMap((reason) => {
              const n = failures.get(reason);
              return n === undefined ? [] : [{ reason, count: n }];
            }),
            firstPass: runs.filter((run) => Number(run.first_pass) === 1).length,
            disk,
          };
        },
        Effect.mapError(failed("read the reports")),
      ),
    });
  }),
);

/**
 * Claude writes a session's cost when its process ends, a few minutes after the turn; this loads
 * it into the turns recorded before it was there. Idle while the factory is off.
 */
export const layerSettle = Layer.effectDiscard(
  Effect.gen(function* () {
    const record = yield* FactoryRunRecord;
    const store = yield* FactoryStore;
    const settings = yield* ServerSettings.ServerSettingsService;
    yield* settings.getSettings.pipe(
      Effect.flatMap((current) =>
        // The factory's tables exist once its store is ready.
        current.factoryEnabled ? Effect.andThen(store.ready, record.settle) : Effect.succeed(0),
      ),
      Effect.catchCause((cause) =>
        Effect.logWarning("The factory could not load the cost Claude wrote", { cause }),
      ),
      Effect.repeat(Schedule.spaced(Duration.minutes(2))),
      Effect.forkScoped,
    );
  }),
);
