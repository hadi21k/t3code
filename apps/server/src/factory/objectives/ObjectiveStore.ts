// @effect-diagnostics nodeBuiltinImport:off - ids are drawn inside the write transaction.
import * as NodeCrypto from "node:crypto";

import {
  type FactoryBreakdownTask,
  FactoryObjectiveId,
  type FactoryObjectiveState,
  FactoryTaskId,
  type FactoryVerdict,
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
import type * as SqlError from "effect/sql/SqlError";

import { FactoryStore, FactoryStoreError, type FactoryWakeUp } from "../FactoryStore.ts";

const isStoreError = Schema.is(FactoryStoreError);

/** An objective as stored (D47). */
export interface ObjectiveRow {
  readonly objectiveId: FactoryObjectiveId;
  readonly projectId: ProjectId;
  readonly number: number;
  readonly title: string;
  readonly goal: string;
  readonly criteria: ReadonlyArray<string>;
  readonly milestones: ReadonlyArray<string>;
  readonly breakdown: ReadonlyArray<FactoryBreakdownTask>;
  readonly state: FactoryObjectiveState;
  readonly baseBranch: string;
  readonly note: string | null;
  readonly planRunId: string | null;
  readonly planAttempt: number;
  readonly planFailure: string | null;
  readonly reviewedThrough: number;
  readonly revision: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** One task of an objective, with what its rules and its screen need. */
export interface ObjectiveTaskRow {
  readonly taskId: FactoryTaskId;
  readonly number: number;
  readonly title: string;
  readonly description: string;
  readonly criteria: ReadonlyArray<{ readonly id: string; readonly text: string }>;
  readonly state: "backlog" | "ready" | "started" | "archived";
  readonly everStarted: boolean;
  readonly milestone: number;
  readonly blockedBy: ReadonlyArray<FactoryTaskId>;
  readonly merged: boolean;
  readonly summary: string | null;
  readonly pullRequest: { readonly number: number; readonly url: string } | null;
}

export type ObjectiveActor = "owner" | "factory" | "agent" | "engine";

export interface ObjectiveEvent {
  readonly kind: string;
  readonly actor: ObjectiveActor;
  readonly data: unknown;
  readonly sessionId?: string | null;
  /** A retry of the same command or engine step writes nothing twice. */
  readonly dedupeKey: string;
}

export type ObjectivePatch = Partial<
  Pick<
    ObjectiveRow,
    | "milestones"
    | "breakdown"
    | "state"
    | "note"
    | "planRunId"
    | "planAttempt"
    | "planFailure"
    | "reviewedThrough"
  >
>;

/** A breakdown task as it is created on the board. */
export interface NewObjectiveTask {
  readonly ref: string;
  readonly title: string;
  readonly description: string;
  readonly criteria: ReadonlyArray<string>;
  readonly blockedBy: ReadonlyArray<string>;
  readonly milestone: number;
}

type StoreError = FactoryStoreError;
type Write<A> = Effect.Effect<A, StoreError | SqlError.SqlError, SqlClient.SqlClient>;

export class ObjectiveStore extends Context.Service<
  ObjectiveStore,
  {
    readonly create: (input: {
      readonly projectId: ProjectId;
      readonly title: string;
      readonly goal: string;
      readonly criteria: ReadonlyArray<string>;
      readonly baseBranch: string;
      readonly event: ObjectiveEvent;
    }) => Effect.Effect<ObjectiveRow, StoreError>;
    readonly get: (
      objectiveId: FactoryObjectiveId,
    ) => Effect.Effect<Option.Option<ObjectiveRow>, StoreError>;
    readonly byRequest: (
      projectId: ProjectId,
      dedupeKey: string,
    ) => Effect.Effect<Option.Option<ObjectiveRow>, StoreError>;
    /** Newest first. */
    readonly list: (projectId: ProjectId) => Effect.Effect<ReadonlyArray<ObjectiveRow>, StoreError>;
    /** Every objective the engine still moves on, in every project. */
    readonly active: Effect.Effect<ReadonlyArray<ObjectiveRow>, StoreError>;
    /** Changes it only at `expectedRevision` when one is given; none when it moved on. */
    readonly change: (
      objectiveId: FactoryObjectiveId,
      expectedRevision: number | null,
      patch: ObjectivePatch,
      event: ObjectiveEvent | null,
    ) => Effect.Effect<Option.Option<ObjectiveRow>, StoreError>;
    readonly tasks: (
      objectiveId: FactoryObjectiveId,
    ) => Effect.Effect<ReadonlyArray<ObjectiveTaskRow>, StoreError>;
    /**
     * Puts an approved breakdown on the board in one transaction: the objective's tasks that
     * never started are archived, the new ones created in Backlog with their waits, and the
     * objective set running. False when the objective moved on meanwhile.
     */
    readonly approve: (input: {
      readonly objective: ObjectiveRow;
      readonly expectedRevision: number;
      readonly repository: string;
      readonly milestones: ReadonlyArray<string>;
      readonly tasks: ReadonlyArray<NewObjectiveTask>;
      /** The breakdown's first milestone; the ones before it were reviewed. */
      readonly offset: number;
      readonly event: ObjectiveEvent;
    }) => Effect.Effect<boolean, StoreError>;
    /** Moves a task that never ran from Backlog to Ready, once. */
    readonly markReady: (
      projectId: ProjectId,
      taskId: FactoryTaskId,
      reason: string,
    ) => Effect.Effect<void, StoreError>;
    /**
     * Stops the objective and archives its tasks that never started, in one transaction, so no
     * stopped objective leaves a task to start; none when it moved on meanwhile.
     */
    readonly stop: (
      objectiveId: FactoryObjectiveId,
      expectedRevision: number,
      event: ObjectiveEvent,
    ) => Effect.Effect<Option.Option<ObjectiveRow>, StoreError>;
    /** Whether a command or engine step already wrote its event for the objective. */
    readonly hasEvent: (
      objectiveId: FactoryObjectiveId,
      dedupeKey: string,
    ) => Effect.Effect<boolean, StoreError>;
    /** The kind of the event a command or engine step wrote, if it did. */
    readonly eventKind: (
      objectiveId: FactoryObjectiveId,
      dedupeKey: string,
    ) => Effect.Effect<string | null, StoreError>;
    /** Keeps the summary the engine wrote for a merged task, once. */
    readonly setSummary: (
      taskId: FactoryTaskId,
      summary: string,
    ) => Effect.Effect<void, StoreError>;
    /** The last words of the stage that did the work, for a merged task's summary. */
    readonly workSummary: (taskId: FactoryTaskId) => Effect.Effect<string | null, StoreError>;
    /** Decisions the objective's tasks recorded (D39), oldest first. */
    readonly decisions: (objectiveId: FactoryObjectiveId) => Effect.Effect<
      ReadonlyArray<{
        readonly taskNumber: number;
        readonly stage: string;
        readonly text: string;
      }>,
      StoreError
    >;
    /** The verifier's current evidence for a task: per criterion its verdict, and its kinds. */
    readonly evidence: (taskId: FactoryTaskId) => Effect.Effect<
      ReadonlyArray<{
        readonly kind: string;
        readonly criterion: string | null;
        readonly verdict: FactoryVerdict | null;
      }>,
      StoreError
    >;
    /** The objective a task belongs to; none for a task of its own. */
    readonly objectiveOfTask: (
      taskId: FactoryTaskId,
    ) => Effect.Effect<Option.Option<FactoryObjectiveId>, StoreError>;
  }
>()("t3/factory/objectives/ObjectiveStore") {}

interface ObjectiveDbRow {
  readonly objective_id: string;
  readonly project_id: string;
  readonly number: number;
  readonly title: string;
  readonly goal: string;
  readonly criteria_json: string;
  readonly milestones_json: string;
  readonly breakdown_json: string;
  readonly state: FactoryObjectiveState;
  readonly base_branch: string;
  readonly note: string | null;
  readonly plan_run_id: string | null;
  readonly plan_attempt: number;
  readonly plan_failure: string | null;
  readonly reviewed_through: number;
  readonly revision: number;
  readonly created_at: string;
  readonly updated_at: string;
}

const parseJson = <A>(text: string | null, fallback: A): A => {
  if (text === null) return fallback;
  try {
    return JSON.parse(text) as A;
  } catch {
    return fallback;
  }
};
const jsonText = (value: unknown): string => JSON.stringify(value) ?? "null";
const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

const toObjective = (row: ObjectiveDbRow): ObjectiveRow => ({
  objectiveId: FactoryObjectiveId.make(row.objective_id),
  projectId: row.project_id as ProjectId,
  number: row.number,
  title: row.title,
  goal: row.goal,
  criteria: parseJson(row.criteria_json, []),
  milestones: parseJson(row.milestones_json, []),
  breakdown: parseJson(row.breakdown_json, []),
  state: row.state,
  baseBranch: row.base_branch,
  note: row.note,
  planRunId: row.plan_run_id,
  planAttempt: row.plan_attempt,
  planFailure: row.plan_failure,
  reviewedThrough: row.reviewed_through,
  revision: row.revision,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

const ACTIVE_STATES = ["planning", "breakdown", "running", "milestone-review"] as const;

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const store = yield* FactoryStore;
  const failed = (operation: string) => (cause: unknown) =>
    isStoreError(cause) ? cause : new FactoryStoreError({ operation, cause });

  const read = <A, E>(operation: string, effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
    store.ready.pipe(
      Effect.andThen(effect),
      Effect.mapError(failed(operation)),
      Effect.provideService(SqlClient.SqlClient, sql),
    );
  /** One transaction; the wake-ups go out only once it has committed. */
  const commit = <A>(
    operation: string,
    wakeUps: (result: A) => ReadonlyArray<FactoryWakeUp>,
    effect: Write<A>,
  ) =>
    store.ready.pipe(
      Effect.andThen(sql.withTransaction(effect)),
      Effect.tap((result) =>
        Effect.forEach(wakeUps(result), (wakeUp) => PubSub.publish(store.wakeUps, wakeUp), {
          discard: true,
        }),
      ),
      Effect.mapError(failed(operation)),
      Effect.provideService(SqlClient.SqlClient, sql),
    );

  const selectObjective = (objectiveId: string) =>
    sql<ObjectiveDbRow>`SELECT * FROM factory_objectives WHERE objective_id = ${objectiveId}`.pipe(
      Effect.map((rows) => Option.map(Option.fromNullishOr(rows[0]), toObjective)),
    );

  const insertEvent = (objectiveId: string, event: ObjectiveEvent, at: string) =>
    sql`
      INSERT INTO factory_objective_events
        (objective_id, kind, actor, session_id, dedupe_key, data_json, at)
      VALUES (${objectiveId}, ${event.kind}, ${event.actor}, ${event.sessionId ?? null},
              ${event.dedupeKey}, ${jsonText(event.data)}, ${at})
      ON CONFLICT (objective_id, dedupe_key) DO NOTHING
    `;

  const insertTaskEvent = (
    projectId: string,
    taskId: string,
    kind: string,
    data: unknown,
    dedupeKey: string,
    at: string,
  ) => sql`
    INSERT INTO factory_task_events (project_id, task_id, dedupe_key, kind, actor, data_json, at)
    VALUES (${projectId}, ${taskId}, ${dedupeKey}, ${kind}, 'engine', ${jsonText(data)}, ${at})
  `;

  const unstartedOf = (objectiveId: string) =>
    sql<{ readonly task_id: string; readonly state: string }>`
      SELECT task_id, state FROM factory_tasks
      WHERE objective_id = ${objectiveId} AND state IN ('backlog', 'ready') AND started_at IS NULL
    `;

  const archive = Effect.fn("ObjectiveStore.archive")(function* (
    projectId: string,
    objectiveId: string,
    at: string,
    reason: string,
  ) {
    const tasks = yield* unstartedOf(objectiveId);
    for (const task of tasks) {
      yield* sql`
          UPDATE factory_tasks SET state = 'archived', archived_at = ${at}, ready_at = NULL,
            revision = revision + 1, updated_at = ${at}
          WHERE task_id = ${task.task_id}
        `;
      yield* insertTaskEvent(
        projectId,
        task.task_id,
        "task.archived",
        { from: task.state, by: "objective", reason },
        `objective:archived:${task.task_id}`,
        at,
      );
    }
    return tasks.map((task) => FactoryTaskId.make(task.task_id));
  });

  return ObjectiveStore.of({
    create: Effect.fn("ObjectiveStore.create")(function* (input) {
      return yield* commit(
        "create an objective",
        (row) => [{ projectId: row.projectId, taskId: null }],
        Effect.gen(function* () {
          const at = yield* nowIso;
          const objectiveId = NodeCrypto.randomUUID();
          const [next] = yield* sql<{ readonly number: number }>`
            SELECT COALESCE(MAX(number), 0) + 1 AS number FROM factory_objectives
            WHERE project_id = ${input.projectId}
          `;
          yield* sql`
            INSERT INTO factory_objectives (objective_id, project_id, number, title, goal,
              criteria_json, state, base_branch, created_at, updated_at)
            VALUES (${objectiveId}, ${input.projectId}, ${next?.number ?? 1}, ${input.title},
              ${input.goal}, ${jsonText(input.criteria)}, 'planning', ${input.baseBranch},
              ${at}, ${at})
          `;
          yield* insertEvent(objectiveId, input.event, at);
          return Option.getOrThrow(yield* selectObjective(objectiveId));
        }),
      );
    }),
    get: Effect.fn("ObjectiveStore.get")(function* (objectiveId) {
      return yield* read("read an objective", selectObjective(objectiveId));
    }),
    byRequest: Effect.fn("ObjectiveStore.byRequest")(function* (projectId, dedupeKey) {
      return yield* read(
        "read an objective",
        sql<ObjectiveDbRow>`
          SELECT o.* FROM factory_objectives o
          JOIN factory_objective_events e ON e.objective_id = o.objective_id
          WHERE o.project_id = ${projectId} AND e.dedupe_key = ${dedupeKey}
          LIMIT 1
        `.pipe(Effect.map((rows) => Option.map(Option.fromNullishOr(rows[0]), toObjective))),
      );
    }),
    list: Effect.fn("ObjectiveStore.list")(function* (projectId) {
      return yield* read(
        "list objectives",
        sql<ObjectiveDbRow>`
          SELECT * FROM factory_objectives WHERE project_id = ${projectId} ORDER BY number DESC
        `.pipe(Effect.map((rows) => rows.map(toObjective))),
      );
    }),
    active: read(
      "list active objectives",
      sql<ObjectiveDbRow>`
        SELECT o.* FROM factory_objectives o
        JOIN factory_projects p ON p.project_id = o.project_id
        WHERE p.enabled = 1 AND o.state IN ${sql.in(ACTIVE_STATES)}
        ORDER BY o.created_at
      `.pipe(Effect.map((rows) => rows.map(toObjective))),
    ),
    change: Effect.fn("ObjectiveStore.change")(
      function* (objectiveId, expectedRevision, patch, event) {
        return yield* commit(
          "change an objective",
          (row) =>
            Option.match(row, {
              onNone: () => [],
              onSome: (changed) => [{ projectId: changed.projectId, taskId: null }],
            }),
          Effect.gen(function* () {
            const at = yield* nowIso;
            const set = (column: string, value: unknown) =>
              sql`${sql(column)} = ${value as string}`;
            const assignments = [
              patch.milestones === undefined
                ? null
                : set("milestones_json", jsonText(patch.milestones)),
              patch.breakdown === undefined
                ? null
                : set("breakdown_json", jsonText(patch.breakdown)),
              patch.state === undefined ? null : set("state", patch.state),
              patch.state === "done" || patch.state === "stopped" ? set("finished_at", at) : null,
              patch.note === undefined ? null : set("note", patch.note),
              patch.planRunId === undefined ? null : set("plan_run_id", patch.planRunId),
              patch.planAttempt === undefined ? null : set("plan_attempt", patch.planAttempt),
              patch.planFailure === undefined ? null : set("plan_failure", patch.planFailure),
              patch.reviewedThrough === undefined
                ? null
                : set("reviewed_through", patch.reviewedThrough),
            ].filter((assignment) => assignment !== null);
            const updated = yield* sql<{ readonly objective_id: string }>`
              UPDATE factory_objectives
              SET ${sql.csv([...assignments, sql`revision = revision + 1`, sql`updated_at = ${at}`])}
              WHERE objective_id = ${objectiveId}
                ${expectedRevision === null ? sql`` : sql`AND revision = ${expectedRevision}`}
              RETURNING objective_id
            `;
            if (updated.length === 0) return Option.none();
            if (event !== null) yield* insertEvent(objectiveId, event, at);
            return yield* selectObjective(objectiveId);
          }),
        );
      },
    ),
    tasks: Effect.fn("ObjectiveStore.tasks")(function* (objectiveId) {
      return yield* read(
        "list an objective's tasks",
        sql<{
          readonly task_id: string;
          readonly number: number;
          readonly title: string;
          readonly description: string;
          readonly acceptance_criteria_json: string;
          readonly state: ObjectiveTaskRow["state"];
          readonly started_at: string | null;
          readonly objective_milestone: number | null;
          readonly blocked_by_json: string;
          readonly objective_summary: string | null;
          readonly merged: number;
          readonly pr_json: string | null;
        }>`
          SELECT t.task_id, t.number, t.title, t.description, t.acceptance_criteria_json, t.state,
            t.started_at, t.objective_milestone, t.blocked_by_json, t.objective_summary,
            EXISTS (SELECT 1 FROM factory_task_events e
              WHERE e.task_id = t.task_id AND e.kind = 'pr.merged'
                -- A merge the factory reverted is off the base branch again (D48).
                AND NOT EXISTS (SELECT 1 FROM factory_task_events r
                  WHERE r.task_id = t.task_id AND r.kind = 'merge.reverted' AND r.seq > e.seq
                    AND json_extract(r.data_json, '$.merged') = 1)) AS merged,
            (SELECT e.data_json FROM factory_task_events e
              WHERE e.task_id = t.task_id AND e.kind = 'pr.opened'
              ORDER BY e.seq DESC LIMIT 1) AS pr_json
          FROM factory_tasks t
          WHERE t.objective_id = ${objectiveId}
          ORDER BY t.objective_milestone, t.number
        `.pipe(
          Effect.map((rows) =>
            rows.map((row): ObjectiveTaskRow => {
              const pr = parseJson<{ readonly number?: number; readonly url?: string } | null>(
                row.pr_json,
                null,
              );
              return {
                taskId: FactoryTaskId.make(row.task_id),
                number: row.number,
                title: row.title,
                description: row.description,
                criteria: parseJson(row.acceptance_criteria_json, []),
                state: row.state,
                everStarted: row.started_at !== null,
                milestone: row.objective_milestone ?? 0,
                blockedBy: parseJson(row.blocked_by_json, []),
                merged: row.merged === 1,
                summary: row.objective_summary,
                pullRequest:
                  pr !== null && typeof pr.number === "number" && typeof pr.url === "string"
                    ? { number: pr.number, url: pr.url }
                    : null,
              };
            }),
          ),
        ),
      );
    }),
    approve: Effect.fn("ObjectiveStore.approve")(function* (input) {
      return yield* commit(
        "approve a breakdown",
        (result) =>
          result.applied
            ? [
                { projectId: input.objective.projectId, taskId: null },
                ...result.touched.map((taskId) => ({
                  projectId: input.objective.projectId,
                  taskId,
                })),
              ]
            : [],
        Effect.gen(function* () {
          const at = yield* nowIso;
          const { objective } = input;
          const claimed = yield* sql<{ readonly objective_id: string }>`
            UPDATE factory_objectives
            SET state = 'running', breakdown_json = '[]', plan_failure = NULL,
              milestones_json = ${jsonText(input.milestones)},
              reviewed_through = ${input.offset - 1},
              revision = revision + 1, updated_at = ${at}
            WHERE objective_id = ${objective.objectiveId} AND revision = ${input.expectedRevision}
            RETURNING objective_id
          `;
          if (claimed.length === 0) return { applied: false, touched: [] as Array<FactoryTaskId> };
          const archived = yield* archive(
            objective.projectId,
            objective.objectiveId,
            at,
            "replaced by a new breakdown",
          );
          const idOf = new Map(
            input.tasks.map((task) => [task.ref, NodeCrypto.randomUUID()] as const),
          );
          const created: Array<FactoryTaskId> = [];
          for (const task of input.tasks) {
            const [project] = yield* sql<{ readonly number: number }>`
              UPDATE factory_projects SET next_task_number = next_task_number + 1
              WHERE project_id = ${objective.projectId}
              RETURNING next_task_number - 1 AS number
            `;
            if (project === undefined)
              return yield* new FactoryStoreError({
                operation: "approve a breakdown",
                cause: "the project has no factory",
              });
            const taskId = idOf.get(task.ref)!;
            const criteria = task.criteria.map((text, index) => ({ id: `AC${index + 1}`, text }));
            const blockedBy = task.blockedBy.flatMap((ref) => {
              const id = idOf.get(ref);
              return id === undefined ? [] : [id];
            });
            yield* sql`
              INSERT INTO factory_tasks (task_id, project_id, number, title, description,
                acceptance_criteria_json, priority, labels_json, attachments_json, repository,
                base_branch, state, created_at, updated_at, objective_id, objective_milestone,
                blocked_by_json)
              VALUES (${taskId}, ${objective.projectId}, ${project.number}, ${task.title},
                ${task.description}, ${jsonText(criteria)}, 'normal', '[]', '[]',
                ${input.repository}, ${objective.baseBranch}, 'backlog', ${at}, ${at},
                ${objective.objectiveId}, ${task.milestone}, ${jsonText(blockedBy)})
            `;
            yield* sql`
              INSERT INTO factory_task_events
                (project_id, task_id, dedupe_key, kind, actor, data_json, at)
              VALUES (${objective.projectId}, ${taskId}, ${`objective:created:${taskId}`},
                'task.created', 'factory',
                ${jsonText({
                  title: task.title,
                  criteriaIssued: criteria.length,
                  objective: objective.number,
                })}, ${at})
            `;
            created.push(FactoryTaskId.make(taskId));
          }
          yield* insertEvent(objective.objectiveId, input.event, at);
          return { applied: true, touched: [...archived, ...created] };
        }),
      ).pipe(Effect.map((result) => result.applied));
    }),
    markReady: Effect.fn("ObjectiveStore.markReady")(function* (projectId, taskId, reason) {
      yield* commit(
        "move a task to Ready",
        (moved) => (moved ? [{ projectId, taskId }] : []),
        Effect.gen(function* () {
          const at = yield* nowIso;
          const updated = yield* sql<{ readonly task_id: string }>`
            UPDATE factory_tasks SET state = 'ready', ready_at = ${at}, revision = revision + 1,
              updated_at = ${at}
            WHERE task_id = ${taskId} AND state = 'backlog' AND started_at IS NULL
            RETURNING task_id
          `;
          if (updated.length === 0) return false;
          yield* insertTaskEvent(
            projectId,
            taskId,
            "task.ready",
            { reason },
            `objective:ready:${taskId}:${at}`,
            at,
          );
          return true;
        }),
      );
    }),
    stop: Effect.fn("ObjectiveStore.stop")(function* (objectiveId, expectedRevision, event) {
      return yield* commit(
        "stop an objective",
        (result) =>
          Option.match(result, {
            onNone: () => [],
            onSome: ({ row, touched }) => [
              { projectId: row.projectId, taskId: null },
              ...touched.map((taskId) => ({ projectId: row.projectId, taskId })),
            ],
          }),
        Effect.gen(function* () {
          const at = yield* nowIso;
          const updated = yield* sql<{ readonly project_id: string }>`
            UPDATE factory_objectives
            SET state = 'stopped', finished_at = ${at}, revision = revision + 1, updated_at = ${at}
            WHERE objective_id = ${objectiveId} AND revision = ${expectedRevision}
            RETURNING project_id
          `;
          const [row] = updated;
          if (row === undefined) return Option.none();
          const touched = yield* archive(row.project_id, objectiveId, at, "the objective stopped");
          yield* insertEvent(objectiveId, event, at);
          const stopped = Option.getOrThrow(yield* selectObjective(objectiveId));
          return Option.some({ row: stopped, touched });
        }),
      ).pipe(Effect.map(Option.map(({ row }) => row)));
    }),
    eventKind: Effect.fn("ObjectiveStore.eventKind")(function* (objectiveId, dedupeKey) {
      return yield* read(
        "read an objective's history",
        sql<{ readonly kind: string }>`
          SELECT kind FROM factory_objective_events
          WHERE objective_id = ${objectiveId} AND dedupe_key = ${dedupeKey}
        `.pipe(Effect.map((rows) => rows[0]?.kind ?? null)),
      );
    }),
    hasEvent: Effect.fn("ObjectiveStore.hasEvent")(function* (objectiveId, dedupeKey) {
      return yield* read(
        "read an objective's history",
        sql<{ readonly n: number }>`
          SELECT count(*) AS n FROM factory_objective_events
          WHERE objective_id = ${objectiveId} AND dedupe_key = ${dedupeKey}
        `.pipe(Effect.map((rows) => (rows[0]?.n ?? 0) > 0)),
      );
    }),
    setSummary: Effect.fn("ObjectiveStore.setSummary")(function* (taskId, summary) {
      return yield* read(
        "keep a task's summary",
        sql`
          UPDATE factory_tasks SET objective_summary = ${summary}
          WHERE task_id = ${taskId} AND objective_summary IS NULL
        `,
      ).pipe(Effect.asVoid);
    }),
    workSummary: Effect.fn("ObjectiveStore.workSummary")(function* (taskId) {
      return yield* read(
        "read a task's last work",
        // The newest passing agent turn that neither verified nor reviewed: the work itself.
        sql<{ readonly summary: string }>`
          SELECT r.summary FROM factory_stage_results r
          WHERE r.task_id = ${taskId} AND r.stage_kind = 'agent' AND r.outcome = 'pass'
            AND r.summary <> '' AND r.stage NOT LIKE '@%'
            AND r.stage NOT IN (SELECT stage FROM factory_evidence WHERE task_id = ${taskId})
            AND r.stage NOT IN (SELECT stage FROM factory_reviews WHERE task_id = ${taskId})
          ORDER BY r.ended_at DESC, r.result_id DESC LIMIT 1
        `.pipe(Effect.map((rows) => rows[0]?.summary ?? null)),
      );
    }),
    decisions: Effect.fn("ObjectiveStore.decisions")(function* (objectiveId) {
      return yield* read(
        "read an objective's decisions",
        sql<{ readonly number: number; readonly data_json: string }>`
          SELECT t.number, e.data_json FROM factory_task_events e
          JOIN factory_tasks t ON t.task_id = e.task_id
          WHERE t.objective_id = ${objectiveId} AND e.kind = 'decision.recorded'
          ORDER BY e.seq
        `.pipe(
          Effect.map((rows) =>
            rows.flatMap((row) => {
              const data = parseJson<{ readonly title?: string; readonly text?: string }>(
                row.data_json,
                {},
              );
              return typeof data.text === "string" && data.text.trim().length > 0
                ? [{ taskNumber: row.number, stage: data.title ?? "", text: data.text.trim() }]
                : [];
            }),
          ),
        ),
      );
    }),
    evidence: Effect.fn("ObjectiveStore.evidence")(function* (taskId) {
      return yield* read(
        "read a task's evidence",
        sql<{
          readonly kind: string;
          readonly criterion: string | null;
          readonly verdict: FactoryVerdict | null;
        }>`
          SELECT kind, criterion, verdict FROM factory_evidence
          WHERE task_id = ${taskId} AND phase = 'after' AND stale_at IS NULL
          ORDER BY created_at
        `,
      );
    }),
    objectiveOfTask: Effect.fn("ObjectiveStore.objectiveOfTask")(function* (taskId) {
      return yield* read(
        "read a task's objective",
        sql<{ readonly objective_id: string | null }>`
          SELECT objective_id FROM factory_tasks WHERE task_id = ${taskId}
        `.pipe(
          Effect.map((rows) =>
            Option.map(Option.fromNullishOr(rows[0]?.objective_id), (id) =>
              FactoryObjectiveId.make(id),
            ),
          ),
        ),
      );
    }),
  });
});

export const layer = Layer.effect(ObjectiveStore, make);
