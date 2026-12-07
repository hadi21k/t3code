import {
  type FactoryEvidence,
  type FactoryReview,
  type FactoryRisk,
  type FactoryTaskClass,
  FactoryTaskId,
  type FactoryTaskType,
  type ProjectId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import {
  type FactoryEventInput,
  FactoryStore,
  FactoryStoreError,
  type FactoryWakeUp,
} from "../FactoryStore.ts";
import type { StoredFiles } from "./frozen.ts";
import type { ReviewRecordInput, RunRecordSnapshot, StageRecord } from "./FactoryStepPort.ts";

export interface ReadyCandidate {
  readonly taskId: FactoryTaskId;
  readonly projectId: ProjectId;
  readonly number: number;
  readonly priority: string;
  readonly readyAt: string;
}

export interface StartedTask {
  readonly taskId: FactoryTaskId;
  readonly projectId: ProjectId;
  readonly runId: string | null;
  readonly attempt: number;
  readonly definitionHash: string;
}

export interface StageResultRow {
  readonly resultId: number;
  readonly runId: string;
  readonly stepName: string;
  readonly stage: string;
  readonly kind: "agent" | "check" | "pr";
  readonly iteration: number;
  readonly outcome: string;
  readonly summary: string;
  readonly output: unknown;
  readonly criteria: ReadonlyArray<{
    readonly id: string;
    readonly verdict: string;
    readonly evidence: string;
  }>;
  readonly threadId: string | null;
  readonly requestedRuntimeMode: string | null;
  readonly runtimeMode: string | null;
  readonly endedAt: string;
}

export interface ApprovalInsert {
  readonly taskId: FactoryTaskId;
  readonly runId: string;
  readonly question: string;
  readonly kind: "gate" | "budget" | "question" | "commands";
  readonly stage: string | null;
  readonly iteration: number;
  readonly decision: "approve" | "request-changes" | "reject" | "retry" | "answer" | "withdrawn";
  readonly comment: string | null;
  readonly sessionId: string;
  readonly label: string;
  readonly requestId: string;
}

export interface ApprovalRow {
  readonly question: string;
  readonly kind: string;
  readonly decision: ApprovalInsert["decision"];
  readonly comment: string | null;
  readonly label: string;
  readonly sessionId: string;
  readonly answeredAt: string;
  readonly requestId: string;
}

/** One piece of evidence as written (D41). */
export interface EvidenceRow {
  readonly id: string;
  readonly stepName: string;
  readonly stage: string;
  readonly agent: string | null;
  readonly phase: "before" | "after";
  readonly commit: string;
  readonly kind: FactoryEvidence["kind"];
  readonly file: string | null;
  readonly name: string | null;
  readonly criterion: string | null;
  readonly verdict: "pass" | "fail" | "not-verified" | null;
  readonly method: string | null;
  readonly note: string | null;
  readonly threadId: string | null;
}

/** A review as written: one per reviewer step of a run (D42). */
export type ReviewRow = ReviewRecordInput & { readonly step: string };

const STAGE_ROWS_LIMIT = 200;
const EVIDENCE_ROWS_LIMIT = 300;
const CHECK_ROWS_LIMIT = 300;
const WAIT_ROWS_LIMIT = 200;

const isFactoryStoreError = Schema.is(FactoryStoreError);

const PRIORITY_ORDER = `CASE priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END`;

const jsonText = (value: unknown): string => JSON.stringify(value) ?? "null";
const parseJson = <A>(text: string | null, fallback: A): A => {
  if (text === null) return fallback;
  try {
    return JSON.parse(text) as A;
  } catch {
    return fallback;
  }
};

/**
 * The run side of the factory's tables. Each change commits with its event, and a replayed
 * step writes nothing twice (dedupe keys and `UNIQUE (run_id, step_name)`).
 */
export class FactoryRunStore extends Context.Service<
  FactoryRunStore,
  {
    /** Appends an event once per dedupe key; true when it was new. */
    readonly appendEvent: (
      taskId: FactoryTaskId,
      runId: string | null,
      event: FactoryEventInput,
    ) => Effect.Effect<boolean, FactoryStoreError>;
    /** Ready to started, pinning the version; `none` when another start won. */
    readonly startTask: (
      taskId: FactoryTaskId,
      definitionHash: string,
      files: StoredFiles,
    ) => Effect.Effect<Option.Option<StartedTask>, FactoryStoreError>;
    readonly setRunId: (
      taskId: FactoryTaskId,
      attempt: number,
      runId: string,
    ) => Effect.Effect<void, FactoryStoreError>;
    /**
     * Back to Backlog after a cancel, or to Ready for a new attempt after a lost run, keeping the
     * history and the last attempt's run id.
     */
    readonly returnToBacklog: (
      taskId: FactoryTaskId,
      runId: string | null,
      event: FactoryEventInput,
      to?: "backlog" | "ready",
    ) => Effect.Effect<boolean, FactoryStoreError>;
    readonly finishTask: (
      taskId: FactoryTaskId,
      runId: string,
      event: FactoryEventInput,
    ) => Effect.Effect<void, FactoryStoreError>;
    readonly readyCandidates: Effect.Effect<ReadonlyArray<ReadyCandidate>, FactoryStoreError>;
    /** Started tasks whose run has not ended; a finished one stays started until it is moved. */
    readonly startedTasks: Effect.Effect<ReadonlyArray<StartedTask>, FactoryStoreError>;
    /** Runs the owner cancelled whose end was never recorded, so the engine may still run them. */
    readonly cancelledOpenRuns: Effect.Effect<
      ReadonlyArray<{ readonly taskId: FactoryTaskId; readonly runId: string }>,
      FactoryStoreError
    >;
    readonly taskOfRun: (
      runId: string,
    ) => Effect.Effect<Option.Option<StartedTask>, FactoryStoreError>;
    readonly definitionFiles: (
      projectId: ProjectId,
      hash: string,
    ) => Effect.Effect<Option.Option<StoredFiles>, FactoryStoreError>;
    readonly recordStage: (
      taskId: FactoryTaskId,
      runId: string,
      stepName: string,
      record: StageRecord,
      startedAt: string,
    ) => Effect.Effect<void, FactoryStoreError>;
    readonly stageResults: (
      taskId: FactoryTaskId,
    ) => Effect.Effect<ReadonlyArray<StageResultRow>, FactoryStoreError>;
    readonly threadsOfRun: (
      runId: string,
    ) => Effect.Effect<ReadonlyArray<string>, FactoryStoreError>;
    /** Writes the owner's answer once per asking; the first answer stands. */
    readonly insertApproval: (
      approval: ApprovalInsert,
      event: FactoryEventInput,
      projectId: ProjectId,
    ) => Effect.Effect<{ readonly inserted: boolean }, FactoryStoreError>;
    readonly approval: (
      runId: string,
      question: string,
    ) => Effect.Effect<Option.Option<ApprovalRow>, FactoryStoreError>;
    readonly approvals: (
      taskId: FactoryTaskId,
    ) => Effect.Effect<ReadonlyArray<ApprovalRow>, FactoryStoreError>;
    readonly approvedCommands: (
      projectId: ProjectId,
    ) => Effect.Effect<string | null, FactoryStoreError>;
    readonly approveCommands: (
      projectId: ProjectId,
      commandsHash: string,
    ) => Effect.Effect<void, FactoryStoreError>;
    /** The task's events since its latest start, oldest first; the newest 2000 of a long run. */
    readonly runEvents: (
      taskId: FactoryTaskId,
    ) => Effect.Effect<
      ReadonlyArray<{ readonly kind: string; readonly data: unknown }>,
      FactoryStoreError
    >;
    /** The task's type and risk as they stand, or null before anyone classified it (D41). */
    readonly taskClass: (
      taskId: FactoryTaskId,
    ) => Effect.Effect<FactoryTaskClass | null, FactoryStoreError>;
    /** A stage's classification, kept only while the task has none; the class that stands. */
    readonly classify: (
      taskId: FactoryTaskId,
      runId: string,
      given: {
        readonly stage: string;
        readonly type: FactoryTaskType;
        readonly risk: FactoryRisk;
        readonly reason: string;
      },
      dedupeKey: string,
    ) => Effect.Effect<FactoryTaskClass, FactoryStoreError>;
    /** Writes a verifier run's evidence once, with its event. */
    readonly insertEvidence: (
      taskId: FactoryTaskId,
      runId: string,
      rows: ReadonlyArray<EvidenceRow>,
      event: FactoryEventInput,
    ) => Effect.Effect<void, FactoryStoreError>;
    /** Marks the task's evidence of every other commit stale; how many records it marked. */
    readonly markStale: (
      taskId: FactoryTaskId,
      runId: string,
      commit: string,
    ) => Effect.Effect<number, FactoryStoreError>;
    /** Every piece of the task's evidence, oldest first. */
    readonly evidence: (
      taskId: FactoryTaskId,
    ) => Effect.Effect<ReadonlyArray<FactoryEvidence>, FactoryStoreError>;
    /** Writes one review of the run once, with its event. */
    readonly insertReview: (
      taskId: FactoryTaskId,
      runId: string,
      row: ReviewRow,
      event: FactoryEventInput,
    ) => Effect.Effect<void, FactoryStoreError>;
    /** The task's latest review, if it has one. */
    readonly review: (
      taskId: FactoryTaskId,
    ) => Effect.Effect<Option.Option<FactoryReview>, FactoryStoreError>;
    /** What the run record holds for the task so far, bounded for a brief (D40). */
    readonly runRecordOf: (
      taskId: FactoryTaskId,
      runId: string,
    ) => Effect.Effect<RunRecordSnapshot, FactoryStoreError>;
    readonly benchAttached: (
      taskId: FactoryTaskId,
      attempt: number,
      attemptId: string,
      runId: string,
    ) => Effect.Effect<void, FactoryStoreError>;
    /** A benchmark case's saved checks, the answer key only the reference reviewer reads (D44). */
    readonly benchKey: (caseId: string) => Effect.Effect<ReadonlyArray<string>, FactoryStoreError>;
    /** The task's last event of these kinds since its latest start. */
    readonly lastRunEvent: (
      taskId: FactoryTaskId,
      kinds: ReadonlyArray<string>,
      /** Look back past the latest start, across every attempt of the task. */
      everyAttempt?: boolean,
    ) => Effect.Effect<
      Option.Option<{ readonly kind: string; readonly data: unknown }>,
      FactoryStoreError
    >;
  }
>()("t3/factory/run/FactoryRunStore") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const store = yield* FactoryStore;
  const failed =
    (operation: string) =>
    (cause: unknown): FactoryStoreError =>
      isFactoryStoreError(cause) ? cause : new FactoryStoreError({ operation, cause });
  const nowIso = Effect.map(DateTime.now, DateTime.formatIso);
  const read = <A, E>(operation: string, effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
    store.ready.pipe(
      Effect.andThen(effect),
      Effect.mapError(failed(operation)),
      Effect.provideService(SqlClient.SqlClient, sql),
    );
  const commit = <A, E>(
    operation: string,
    wake: (result: A) => FactoryWakeUp | null,
    effect: Effect.Effect<A, E, SqlClient.SqlClient>,
  ) =>
    store.ready.pipe(
      Effect.andThen(sql.withTransaction(effect)),
      Effect.tap((result) => {
        const target = wake(result);
        return target === null ? Effect.void : PubSub.publish(store.wakeUps, target);
      }),
      Effect.mapError(failed(operation)),
      Effect.provideService(SqlClient.SqlClient, sql),
    );

  const projectOf = (taskId: string) =>
    sql<{ readonly project_id: string }>`
      SELECT project_id FROM factory_tasks WHERE task_id = ${taskId}
    `.pipe(Effect.map((rows) => rows[0]?.project_id as ProjectId | undefined));

  const insertEvent = (
    projectId: ProjectId,
    taskId: string,
    runId: string | null,
    event: FactoryEventInput,
    at: string,
  ) =>
    sql<{ readonly seq: number }>`
      INSERT INTO factory_task_events
        (project_id, task_id, run_id, dedupe_key, kind, actor, data_json, at)
      VALUES (${projectId}, ${taskId}, ${runId}, ${event.dedupeKey}, ${event.kind},
              ${event.actor}, ${jsonText(event.data)}, ${at})
      ON CONFLICT (task_id, dedupe_key) DO NOTHING
      RETURNING seq
    `.pipe(Effect.map((rows) => rows.length > 0));

  const classOf = (taskId: string) =>
    sql<{
      readonly task_type: FactoryTaskType | null;
      readonly task_type_reason: string | null;
      readonly task_type_by: "agent" | "owner" | null;
      readonly risk: FactoryRisk | null;
    }>`
      SELECT task_type, task_type_reason, task_type_by, risk FROM factory_tasks
      WHERE task_id = ${taskId}
    `.pipe(
      Effect.map((rows): FactoryTaskClass | null => {
        const row = rows[0];
        return row === undefined || row.task_type === null
          ? null
          : {
              type: row.task_type,
              risk: row.risk,
              reason: row.task_type_reason ?? "",
              by: row.task_type_by ?? "agent",
            };
      }),
    );

  const startedOf = (row: {
    readonly task_id: string;
    readonly project_id: string;
    readonly run_id: string | null;
    readonly attempt: number;
    readonly definition_hash: string | null;
  }): StartedTask => ({
    taskId: FactoryTaskId.make(row.task_id),
    projectId: row.project_id as ProjectId,
    runId: row.run_id,
    attempt: row.attempt,
    definitionHash: row.definition_hash ?? "",
  });

  return FactoryRunStore.of({
    appendEvent: Effect.fn("FactoryRunStore.appendEvent")(function* (taskId, runId, event) {
      const result = yield* commit(
        "record a task event",
        (result: { projectId: ProjectId | undefined; inserted: boolean }) =>
          result.inserted && result.projectId !== undefined
            ? { projectId: result.projectId, taskId }
            : null,
        Effect.gen(function* () {
          const projectId = yield* projectOf(taskId);
          if (projectId === undefined) return { projectId, inserted: false };
          const inserted = yield* insertEvent(projectId, taskId, runId, event, yield* nowIso);
          if (inserted) {
            yield* sql`UPDATE factory_tasks SET updated_at = ${yield* nowIso} WHERE task_id = ${taskId}`;
          }
          return { projectId, inserted };
        }),
      );
      return result.inserted;
    }),
    startTask: Effect.fn("FactoryRunStore.startTask")(function* (taskId, definitionHash, files) {
      return yield* commit(
        "start a task",
        (started: Option.Option<StartedTask>) =>
          Option.match(started, {
            onNone: () => null,
            onSome: (task) => ({ projectId: task.projectId, taskId }),
          }),
        Effect.gen(function* () {
          const at = yield* nowIso;
          const rows = yield* sql<{
            readonly task_id: string;
            readonly project_id: string;
            readonly run_id: string | null;
            readonly attempt: number;
            readonly definition_hash: string | null;
          }>`
            UPDATE factory_tasks SET state = 'started', attempt = attempt + 1,
              definition_hash = ${definitionHash}, run_id = NULL, started_at = ${at},
              finished_at = NULL, revision = revision + 1, updated_at = ${at}
            WHERE task_id = ${taskId} AND state = 'ready'
            RETURNING task_id, project_id, run_id, attempt, definition_hash
          `;
          const [row] = rows;
          if (row === undefined) return Option.none();
          yield* sql`
            INSERT INTO factory_definition_files (project_id, hash, files_json, created_at)
            VALUES (${row.project_id}, ${definitionHash}, ${jsonText(files)}, ${at})
            ON CONFLICT (project_id, hash) DO NOTHING
          `;
          yield* insertEvent(
            row.project_id as ProjectId,
            taskId,
            null,
            {
              kind: "run.requested",
              actor: "factory",
              data: { attempt: row.attempt },
              dedupeKey: `start:${taskId}:${row.attempt}`,
            },
            at,
          );
          return Option.some(startedOf(row));
        }),
      );
    }),
    setRunId: Effect.fn("FactoryRunStore.setRunId")(function* (taskId, attempt, runId) {
      yield* commit(
        "link a task to its run",
        () => null,
        sql`
          UPDATE factory_tasks SET run_id = ${runId}
          WHERE task_id = ${taskId} AND attempt = ${attempt} AND state = 'started'
        `,
      );
    }),
    returnToBacklog: Effect.fn("FactoryRunStore.returnToBacklog")(function* (
      taskId,
      runId,
      event,
      to = "backlog",
    ) {
      const result = yield* commit(
        "return a task to the backlog",
        (result: { projectId: ProjectId | undefined; moved: boolean }) =>
          result.projectId === undefined ? null : { projectId: result.projectId, taskId },
        Effect.gen(function* () {
          const at = yield* nowIso;
          const projectId = yield* projectOf(taskId);
          if (projectId === undefined) return { projectId, moved: false };
          const moved = yield* sql`
            UPDATE factory_tasks SET state = ${to}, ready_at = ${to === "ready" ? at : null},
              finished_at = ${at}, revision = revision + 1, updated_at = ${at}
            WHERE task_id = ${taskId} AND state = 'started' AND run_id IS ${runId}
            RETURNING task_id
          `;
          // A cancel the owner already applied is not written again by the run's end.
          if (moved.length > 0) yield* insertEvent(projectId, taskId, runId, event, at);
          return { projectId, moved: moved.length > 0 };
        }),
      );
      return result.moved;
    }),
    finishTask: Effect.fn("FactoryRunStore.finishTask")(function* (taskId, runId, event) {
      yield* commit(
        "record a run's end",
        (result: { projectId: ProjectId | undefined }) =>
          result.projectId === undefined ? null : { projectId: result.projectId, taskId },
        Effect.gen(function* () {
          const at = yield* nowIso;
          const projectId = yield* projectOf(taskId);
          if (projectId === undefined) return { projectId };
          yield* sql`
            UPDATE factory_tasks SET finished_at = coalesce(finished_at, ${at}), updated_at = ${at}
            WHERE task_id = ${taskId} AND run_id = ${runId}
          `;
          yield* insertEvent(projectId, taskId, runId, event, at);
          return { projectId };
        }),
      );
    }),
    readyCandidates: read(
      "list ready tasks",
      sql<{
        readonly task_id: string;
        readonly project_id: string;
        readonly number: number;
        readonly priority: string;
        readonly ready_at: string;
      }>`
        SELECT t.task_id, t.project_id, t.number, t.priority, t.ready_at FROM factory_tasks t
        JOIN factory_projects p ON p.project_id = t.project_id
        WHERE t.state = 'ready' AND p.enabled = 1 AND p.current_definition_hash IS NOT NULL
          AND t.bench_attempt_id IS NULL
        ORDER BY ${sql.literal(PRIORITY_ORDER)}, t.ready_at, t.project_id, t.number
      `.pipe(
        Effect.map((rows) =>
          rows.map((row) => ({
            taskId: FactoryTaskId.make(row.task_id),
            projectId: row.project_id as ProjectId,
            number: row.number,
            priority: row.priority,
            readyAt: row.ready_at,
          })),
        ),
      ),
    ),
    startedTasks: read(
      "list started tasks",
      sql<{
        readonly task_id: string;
        readonly project_id: string;
        readonly run_id: string | null;
        readonly attempt: number;
        readonly definition_hash: string | null;
      }>`
        SELECT task_id, project_id, run_id, attempt, definition_hash FROM factory_tasks
        WHERE state = 'started' AND finished_at IS NULL AND bench_attempt_id IS NULL
      `.pipe(Effect.map((rows) => rows.map(startedOf))),
    ),
    cancelledOpenRuns: read(
      "list cancelled runs",
      sql<{ readonly task_id: string; readonly run_id: string }>`
        SELECT DISTINCT c.task_id, c.run_id FROM factory_task_events c
        WHERE c.kind = 'run.cancelled' AND c.run_id IS NOT NULL AND NOT EXISTS (
          SELECT 1 FROM factory_task_events e
          WHERE e.task_id = c.task_id AND e.run_id = c.run_id AND e.kind = 'run.ended'
        )
      `.pipe(
        Effect.map((rows) =>
          rows.map((row) => ({ taskId: FactoryTaskId.make(row.task_id), runId: row.run_id })),
        ),
      ),
    ),
    taskOfRun: Effect.fn("FactoryRunStore.taskOfRun")(function* (runId) {
      return yield* read(
        "find a run's task",
        sql<{
          readonly task_id: string;
          readonly project_id: string;
          readonly run_id: string | null;
          readonly attempt: number;
          readonly definition_hash: string | null;
        }>`
          SELECT task_id, project_id, run_id, attempt, definition_hash FROM factory_tasks
          WHERE run_id = ${runId}
        `.pipe(Effect.map((rows) => Option.map(Option.fromNullishOr(rows[0]), startedOf))),
      );
    }),
    definitionFiles: Effect.fn("FactoryRunStore.definitionFiles")(function* (projectId, hash) {
      return yield* read(
        "read a pinned setup",
        sql<{ readonly files_json: string }>`
          SELECT files_json FROM factory_definition_files
          WHERE project_id = ${projectId} AND hash = ${hash}
        `.pipe(
          Effect.map((rows) =>
            Option.map(Option.fromNullishOr(rows[0]), (row) =>
              parseJson<StoredFiles>(row.files_json, {}),
            ),
          ),
        ),
      );
    }),
    recordStage: Effect.fn("FactoryRunStore.recordStage")(
      function* (taskId, runId, stepName, record, startedAt) {
        yield* commit(
          "record a stage result",
          () => null,
          Effect.gen(function* () {
            yield* sql`
            INSERT INTO factory_stage_results (task_id, run_id, step_name, stage, stage_kind,
              iteration, outcome, summary, output_json, criteria_json, thread_id,
              requested_runtime_mode, runtime_mode, started_at, ended_at)
            VALUES (${taskId}, ${runId}, ${stepName}, ${record.stage}, ${record.kind},
              ${record.iteration}, ${record.outcome}, ${record.summary}, ${jsonText(record.output)},
              ${jsonText(record.criteria)}, ${record.threadId}, ${record.requestedRuntimeMode},
              ${record.runtimeMode}, ${startedAt}, ${yield* nowIso})
            ON CONFLICT (run_id, step_name) DO NOTHING
          `;
          }),
        );
      },
    ),
    stageResults: Effect.fn("FactoryRunStore.stageResults")(function* (taskId) {
      return yield* read(
        "read stage results",
        sql<{
          readonly result_id: number;
          readonly run_id: string;
          readonly step_name: string;
          readonly stage: string;
          readonly stage_kind: "agent" | "check" | "pr";
          readonly iteration: number;
          readonly outcome: string;
          readonly summary: string;
          readonly output_json: string;
          readonly criteria_json: string;
          readonly thread_id: string | null;
          readonly requested_runtime_mode: string | null;
          readonly runtime_mode: string | null;
          readonly ended_at: string;
        }>`
          SELECT * FROM factory_stage_results WHERE task_id = ${taskId} ORDER BY result_id
        `.pipe(
          Effect.map((rows) =>
            rows.map((row) => ({
              resultId: row.result_id,
              runId: row.run_id,
              stepName: row.step_name,
              stage: row.stage,
              kind: row.stage_kind,
              iteration: row.iteration,
              outcome: row.outcome,
              summary: row.summary,
              output: parseJson<unknown>(row.output_json, null),
              criteria: parseJson(row.criteria_json, []),
              threadId: row.thread_id,
              requestedRuntimeMode: row.requested_runtime_mode,
              runtimeMode: row.runtime_mode,
              endedAt: row.ended_at,
            })),
          ),
        ),
      );
    }),
    threadsOfRun: Effect.fn("FactoryRunStore.threadsOfRun")(function* (runId) {
      return yield* read(
        "read a run's threads",
        sql<{ readonly thread_id: string }>`
          SELECT DISTINCT thread_id FROM factory_stage_results
          WHERE run_id = ${runId} AND thread_id IS NOT NULL
        `.pipe(Effect.map((rows) => rows.map((row) => row.thread_id))),
      );
    }),
    insertApproval: Effect.fn("FactoryRunStore.insertApproval")(
      function* (approval, event, projectId) {
        return yield* commit(
          "record an answer",
          (result: { inserted: boolean }) =>
            result.inserted ? { projectId, taskId: approval.taskId } : null,
          Effect.gen(function* () {
            const at = yield* nowIso;
            const inserted = yield* sql`
            INSERT INTO factory_approvals (approval_id, task_id, run_id, question, kind, stage,
              iteration, decision, comment, answered_by_session, answered_by_label, answered_at,
              request_id)
            VALUES (${`${approval.runId}:${approval.question}`}, ${approval.taskId},
              ${approval.runId}, ${approval.question}, ${approval.kind}, ${approval.stage},
              ${approval.iteration}, ${approval.decision}, ${approval.comment},
              ${approval.sessionId}, ${approval.label}, ${at}, ${approval.requestId})
            ON CONFLICT (run_id, question) DO NOTHING
            RETURNING approval_id
          `;
            if (inserted.length === 0) return { inserted: false };
            yield* insertEvent(projectId, approval.taskId, approval.runId, event, at);
            return { inserted: true };
          }),
        );
      },
    ),
    approval: Effect.fn("FactoryRunStore.approval")(function* (runId, question) {
      return yield* read(
        "read an answer",
        sql<{
          readonly question: string;
          readonly kind: string;
          readonly decision: ApprovalInsert["decision"];
          readonly comment: string | null;
          readonly answered_by_label: string;
          readonly answered_by_session: string;
          readonly answered_at: string;
          readonly request_id: string;
        }>`
          SELECT question, kind, decision, comment, answered_by_label, answered_by_session,
            answered_at, request_id
          FROM factory_approvals WHERE run_id = ${runId} AND question = ${question}
        `.pipe(
          Effect.map((rows) =>
            Option.map(Option.fromNullishOr(rows[0]), (row) => ({
              question: row.question,
              kind: row.kind,
              decision: row.decision,
              comment: row.comment,
              label: row.answered_by_label,
              sessionId: row.answered_by_session,
              answeredAt: row.answered_at,
              requestId: row.request_id,
            })),
          ),
        ),
      );
    }),
    approvals: Effect.fn("FactoryRunStore.approvals")(function* (taskId) {
      return yield* read(
        "read a task's answers",
        sql<{
          readonly question: string;
          readonly kind: string;
          readonly decision: ApprovalInsert["decision"];
          readonly comment: string | null;
          readonly answered_by_label: string;
          readonly answered_by_session: string;
          readonly answered_at: string;
          readonly request_id: string;
        }>`
          SELECT question, kind, decision, comment, answered_by_label, answered_by_session,
            answered_at, request_id
          FROM factory_approvals WHERE task_id = ${taskId} ORDER BY answered_at
        `.pipe(
          Effect.map((rows) =>
            rows.map((row) => ({
              question: row.question,
              kind: row.kind,
              decision: row.decision,
              comment: row.comment,
              label: row.answered_by_label,
              sessionId: row.answered_by_session,
              answeredAt: row.answered_at,
              requestId: row.request_id,
            })),
          ),
        ),
      );
    }),
    approvedCommands: Effect.fn("FactoryRunStore.approvedCommands")(function* (projectId) {
      return yield* read(
        "read approved commands",
        sql<{ readonly approved_commands_hash: string | null }>`
          SELECT approved_commands_hash FROM factory_projects WHERE project_id = ${projectId}
        `.pipe(Effect.map((rows) => rows[0]?.approved_commands_hash ?? null)),
      );
    }),
    approveCommands: Effect.fn("FactoryRunStore.approveCommands")(
      function* (projectId, commandsHash) {
        yield* commit(
          "approve commands",
          () => ({ projectId, taskId: null }),
          Effect.gen(function* () {
            const at = yield* nowIso;
            yield* sql`
            UPDATE factory_projects SET approved_commands_hash = ${commandsHash},
              approved_commands_at = ${at}, updated_at = ${at}
            WHERE project_id = ${projectId}
          `;
          }),
        );
      },
    ),
    runEvents: Effect.fn("FactoryRunStore.runEvents")(function* (taskId) {
      return yield* read(
        "read a task's run events",
        sql<{ readonly kind: string; readonly data_json: string }>`
          SELECT kind, data_json FROM factory_task_events
          WHERE task_id = ${taskId} AND seq >= coalesce((
            SELECT max(seq) FROM factory_task_events
            WHERE task_id = ${taskId} AND kind = 'run.requested'
          ), 0)
          ORDER BY seq DESC LIMIT 2000
        `.pipe(
          Effect.map((rows) =>
            rows
              .map((row) => ({ kind: row.kind, data: parseJson<unknown>(row.data_json, {}) }))
              .reverse(),
          ),
        ),
      );
    }),
    taskClass: Effect.fn("FactoryRunStore.taskClass")(function* (taskId) {
      return yield* read("read a task's type", classOf(taskId));
    }),
    classify: Effect.fn("FactoryRunStore.classify")(function* (taskId, runId, given, dedupeKey) {
      return yield* commit(
        "classify a task",
        () => null,
        Effect.gen(function* () {
          const at = yield* nowIso;
          const changed = yield* sql<{ readonly project_id: string }>`
            UPDATE factory_tasks SET task_type = ${given.type}, task_type_reason = ${given.reason},
              task_type_by = 'agent', risk = ${given.risk}, updated_at = ${at}
            WHERE task_id = ${taskId} AND task_type IS NULL
            RETURNING project_id
          `;
          const projectId = changed[0]?.project_id as ProjectId | undefined;
          if (projectId !== undefined) {
            yield* insertEvent(
              projectId,
              taskId,
              runId,
              { kind: "task.classified", actor: "agent", data: given, dedupeKey },
              at,
            );
          }
          const standing = yield* classOf(taskId);
          const kept: FactoryTaskClass = standing ?? {
            type: given.type,
            risk: given.risk,
            reason: given.reason,
            by: "agent",
          };
          return kept;
        }),
      );
    }),
    insertEvidence: Effect.fn("FactoryRunStore.insertEvidence")(
      function* (taskId, runId, rows, event) {
        yield* commit(
          "keep evidence",
          (projectId: ProjectId | undefined) =>
            projectId === undefined ? null : { projectId, taskId },
          Effect.gen(function* () {
            const at = yield* nowIso;
            const projectId = yield* projectOf(taskId);
            for (const row of rows) {
              yield* sql`
                INSERT INTO factory_evidence (evidence_id, task_id, run_id, step_name, stage, agent,
                  phase, commit_sha, kind, file, name, criterion, verdict, method, note, thread_id,
                  actor, created_at)
                VALUES (${row.id}, ${taskId}, ${runId}, ${row.stepName}, ${row.stage}, ${row.agent},
                  ${row.phase}, ${row.commit}, ${row.kind}, ${row.file}, ${row.name},
                  ${row.criterion}, ${row.verdict}, ${row.method}, ${row.note}, ${row.threadId},
                  'agent', ${at})
                ON CONFLICT (evidence_id) DO NOTHING
              `;
            }
            if (projectId !== undefined) yield* insertEvent(projectId, taskId, runId, event, at);
            return projectId;
          }),
        );
      },
    ),
    markStale: Effect.fn("FactoryRunStore.markStale")(function* (taskId, runId, commitSha) {
      return yield* commit(
        "mark evidence stale",
        (marked: {
          readonly projectId: ProjectId | undefined;
          readonly count: number;
          readonly marked: number;
        }) =>
          marked.projectId === undefined || marked.marked === 0
            ? null
            : { projectId: marked.projectId, taskId },
        Effect.gen(function* () {
          const at = yield* nowIso;
          const rows = yield* sql<{ readonly evidence_id: string }>`
            UPDATE factory_evidence SET stale_at = ${at}
            WHERE task_id = ${taskId} AND stale_at IS NULL
              AND (commit_sha IS NULL OR commit_sha <> ${commitSha})
            RETURNING evidence_id
          `;
          const reviews = yield* sql<{ readonly review_key: string }>`
            UPDATE factory_reviews SET stale_at = ${at}
            WHERE task_id = ${taskId} AND stale_at IS NULL
              AND (commit_sha IS NULL OR commit_sha <> ${commitSha})
            RETURNING review_key
          `;
          return {
            projectId: yield* projectOf(taskId),
            count: rows.length,
            marked: rows.length + reviews.length,
            runId,
          };
        }),
      ).pipe(Effect.map((marked) => marked.count));
    }),
    evidence: Effect.fn("FactoryRunStore.evidence")(function* (taskId) {
      return yield* read(
        "read a task's evidence",
        sql<{
          readonly evidence_id: string;
          readonly stage: string;
          readonly phase: "before" | "after";
          readonly commit_sha: string | null;
          readonly kind: FactoryEvidence["kind"];
          readonly file: string | null;
          readonly name: string | null;
          readonly criterion: string | null;
          readonly verdict: FactoryEvidence["verdict"];
          readonly method: string | null;
          readonly note: string | null;
          readonly stale_at: string | null;
          readonly thread_id: string | null;
          readonly created_at: string;
        }>`
          SELECT * FROM factory_evidence WHERE task_id = ${taskId}
          ORDER BY created_at, evidence_id
        `.pipe(
          Effect.map((rows) =>
            rows.map((row): FactoryEvidence => ({
              id: row.evidence_id,
              stage: row.stage,
              phase: row.phase,
              commit: row.commit_sha,
              kind: row.kind,
              path: row.file,
              name: row.name,
              criterion: row.criterion,
              verdict: row.verdict,
              method: row.method,
              note: row.note,
              stale: row.stale_at !== null,
              threadId: row.thread_id,
              at: row.created_at,
            })),
          ),
        ),
      );
    }),
    insertReview: Effect.fn("FactoryRunStore.insertReview")(function* (taskId, runId, row, event) {
      yield* commit(
        "keep a review",
        (projectId: ProjectId | undefined) =>
          projectId === undefined ? null : { projectId, taskId },
        Effect.gen(function* () {
          const at = yield* nowIso;
          const projectId = yield* projectOf(taskId);
          yield* sql`
            INSERT INTO factory_reviews (review_key, task_id, run_id, step_name, stage, commit_sha,
              route, outcome, summary, risk, reasons_json, task_risk, model, effort, criteria_json,
              findings_json, process_json, missing_json, thread_id, actor, created_at)
            VALUES (${`${runId}:${row.step}`}, ${taskId}, ${runId}, ${row.step}, ${row.stage},
              ${row.commit}, ${row.route}, ${row.outcome}, ${row.summary}, ${row.risk},
              ${jsonText(row.reasons)}, ${row.taskRisk}, ${row.model}, ${row.effort},
              ${jsonText(row.criteria)}, ${jsonText(row.findings)}, ${jsonText(row.process)},
              ${jsonText(row.missing)}, ${row.threadId}, 'agent', ${at})
            ON CONFLICT (review_key) DO NOTHING
          `;
          if (projectId !== undefined) yield* insertEvent(projectId, taskId, runId, event, at);
          return projectId;
        }),
      );
    }),
    review: Effect.fn("FactoryRunStore.review")(function* (taskId) {
      return yield* read(
        "read a task's review",
        sql<{
          readonly commit_sha: string | null;
          readonly route: FactoryReview["route"];
          readonly summary: string;
          readonly risk: FactoryRisk;
          readonly reasons_json: string;
          readonly task_risk: FactoryRisk | null;
          readonly model: string | null;
          readonly effort: string | null;
          readonly criteria_json: string;
          readonly findings_json: string;
          readonly process_json: string;
          readonly missing_json: string;
          readonly thread_id: string | null;
          readonly stale_at: string | null;
          readonly created_at: string;
        }>`
          SELECT * FROM factory_reviews WHERE task_id = ${taskId}
          ORDER BY created_at DESC, review_key DESC LIMIT 1
        `.pipe(
          Effect.map((rows) =>
            Option.map(Option.fromNullishOr(rows[0]), (row): FactoryReview => ({
              commit: row.commit_sha,
              route: row.route,
              summary: row.summary,
              risk: row.risk,
              reasons: parseJson<FactoryReview["reasons"]>(row.reasons_json, []),
              taskRisk: row.task_risk,
              model: row.model,
              effort: row.effort,
              criteria: parseJson<FactoryReview["criteria"]>(row.criteria_json, []),
              findings: parseJson<FactoryReview["findings"]>(row.findings_json, []),
              process: parseJson<FactoryReview["process"]>(row.process_json, []),
              missing: parseJson<FactoryReview["missing"]>(row.missing_json, []),
              stale: row.stale_at !== null,
              threadId: row.thread_id,
              at: row.created_at,
            })),
          ),
        ),
      );
    }),
    benchAttached: Effect.fn("FactoryRunStore.benchAttached")(
      function* (taskId, attempt, attemptId, runId) {
        yield* read(
          "start the benchmark run",
          sql`
            UPDATE factory_tasks SET run_id = ${runId}
            WHERE task_id = ${taskId} AND attempt = ${attempt} AND run_id IS NULL
          `.pipe(
            Effect.andThen(
              sql`UPDATE factory_bench_attempts SET run_id = ${runId} WHERE attempt_id = ${attemptId}`,
            ),
          ),
        );
      },
    ),
    benchKey: Effect.fn("FactoryRunStore.benchKey")(function* (caseId) {
      return yield* read(
        "read the benchmark case",
        sql<{ readonly checks_json: string }>`
          SELECT checks_json FROM factory_bench_cases WHERE case_id = ${caseId}
        `.pipe(
          Effect.map((rows) => {
            const parsed: unknown = JSON.parse(rows[0]?.checks_json ?? "[]");
            return Array.isArray(parsed)
              ? parsed.filter((check): check is string => typeof check === "string")
              : [];
          }),
        ),
      );
    }),
    runRecordOf: Effect.fn("FactoryRunStore.runRecordOf")(function* (taskId, runId) {
      return yield* read(
        "read the run record",
        Effect.gen(function* () {
          const stages = yield* sql<{
            readonly step_name: string;
            readonly stage: string;
            readonly kind: string;
            readonly iteration: number;
            readonly model: string | null;
            readonly start_commit: string | null;
            readonly end_commit: string | null;
            readonly duration_ms: number | null;
            readonly outcome: string | null;
          }>`
            SELECT step_name, stage, kind, iteration, model, start_commit, end_commit, outcome,
              CAST(round((julianday(ended_at) - julianday(started_at)) * 86400000) AS INTEGER)
                AS duration_ms
            FROM (
              SELECT * FROM factory_stage_runs WHERE task_id = ${taskId} AND run_id = ${runId}
              ORDER BY started_at DESC, step_name DESC LIMIT ${STAGE_ROWS_LIMIT}
            ) ORDER BY started_at, step_name
          `;
          const tools = yield* sql<{
            readonly step_name: string;
            readonly tool: string;
            readonly calls: number;
            readonly failed: number;
          }>`
            SELECT step_name, tool, count(*) AS calls, coalesce(sum(failed), 0) AS failed
            FROM factory_tool_calls WHERE task_id = ${taskId} AND run_id = ${runId}
            GROUP BY step_name, tool ORDER BY step_name, tool
          `;
          const checks = yield* sql<{
            readonly step_name: string;
            readonly name: string;
            readonly commit_sha: string | null;
            readonly exit_code: number | null;
            readonly on_base: number;
            readonly log_path: string | null;
          }>`
            SELECT step_name, name, commit_sha, exit_code, on_base, log_path FROM (
              SELECT * FROM factory_check_runs WHERE task_id = ${taskId} AND run_id = ${runId}
              ORDER BY ran_at DESC, step_name DESC, name DESC LIMIT ${CHECK_ROWS_LIMIT}
            ) ORDER BY ran_at, step_name, name
          `;
          const evidence = yield* sql<{
            readonly stage: string;
            readonly phase: "before" | "after";
            readonly commit_sha: string | null;
            readonly kind: string;
            readonly criterion: string | null;
            readonly verdict: string | null;
            readonly note: string | null;
            readonly file: string | null;
            readonly stale_at: string | null;
          }>`
            SELECT * FROM (
              SELECT stage, phase, commit_sha, kind, criterion, verdict, note, file, stale_at,
                created_at, evidence_id
              FROM factory_evidence WHERE task_id = ${taskId}
              ORDER BY created_at DESC, evidence_id DESC LIMIT ${EVIDENCE_ROWS_LIMIT}
            ) ORDER BY created_at, evidence_id
          `;
          const waits = yield* sql<{
            readonly kind: string;
            readonly cause: string | null;
            readonly step_name: string | null;
            readonly ms: number | null;
          }>`
            SELECT kind, cause, step_name, ms FROM (
              SELECT kind, cause, step_name, started_at,
                CASE WHEN ended_at IS NULL THEN NULL ELSE
                  CAST(round((julianday(ended_at) - julianday(started_at)) * 86400000) AS INTEGER)
                END AS ms
              FROM factory_waits WHERE task_id = ${taskId} AND run_id = ${runId}
              ORDER BY started_at DESC LIMIT ${WAIT_ROWS_LIMIT}
            ) ORDER BY started_at
          `;
          const snapshot: RunRecordSnapshot = {
            stages: stages.map((row) => ({
              step: row.step_name,
              stage: row.stage,
              kind: row.kind,
              iteration: row.iteration,
              model: row.model,
              startCommit: row.start_commit,
              endCommit: row.end_commit,
              durationMs: row.duration_ms,
              outcome: row.outcome,
              tools: tools
                .filter((tool) => tool.step_name === row.step_name)
                .map((tool) => ({ tool: tool.tool, calls: tool.calls, failed: tool.failed })),
            })),
            checks: checks.map((row) => ({
              step: row.step_name,
              name: row.name,
              commit: row.commit_sha,
              exitCode: row.exit_code,
              onBase: row.on_base === 1,
              logPath: row.log_path,
            })),
            evidence: evidence.map((row) => ({
              stage: row.stage,
              phase: row.phase,
              commit: row.commit_sha,
              kind: row.kind,
              criterion: row.criterion,
              verdict: row.verdict,
              note: row.note,
              path: row.file,
              stale: row.stale_at !== null,
            })),
            waits: waits.map((row) => ({
              kind: row.kind,
              cause: row.cause,
              step: row.step_name,
              ms: row.ms,
            })),
          };
          return snapshot;
        }),
      );
    }),
    lastRunEvent: Effect.fn("FactoryRunStore.lastRunEvent")(function* (
      taskId,
      kinds,
      everyAttempt = false,
    ) {
      return yield* read(
        "read a task's last run event",
        sql<{ readonly kind: string; readonly data_json: string }>`
          SELECT kind, data_json FROM factory_task_events
          WHERE task_id = ${taskId} AND kind IN ${sql.in(kinds)} AND seq >= ${
            everyAttempt
              ? sql`0`
              : sql`coalesce((
            SELECT max(seq) FROM factory_task_events
            WHERE task_id = ${taskId} AND kind = 'run.requested'
          ), 0)`
          }
          ORDER BY seq DESC LIMIT 1
        `.pipe(
          Effect.map((rows) =>
            Option.map(Option.fromNullishOr(rows[0]), (row) => ({
              kind: row.kind,
              data: parseJson<unknown>(row.data_json, {}),
            })),
          ),
        ),
      );
    }),
  });
});

export const layer = Layer.effect(FactoryRunStore, make);
