// @effect-diagnostics nodeBuiltinImport:off - task ids are drawn inside the write transaction.
import * as NodeCrypto from "node:crypto";

import {
  type ChatAttachment,
  type FactoryCriterion,
  type FactoryDefinitionProblem,
  type FactoryPriority,
  FactoryTaskId,
  type ProjectId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import type { FactoryDefinitionCheck, FactoryDefinitionContent } from "./FactoryDefinition.ts";
import { ensureFactorySchema } from "./factorySchema.ts";

export class FactoryStoreError extends Schema.TaggedError<FactoryStoreError>()(
  "FactoryStoreError",
  { operation: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `The factory could not ${this.operation}.`;
  }
}

const isFactoryStoreError = Schema.is(FactoryStoreError);

export type FactoryTaskState = "backlog" | "ready" | "started" | "archived";

export interface FactoryProjectRow {
  readonly projectId: ProjectId;
  readonly enabled: boolean;
  readonly folder: string;
  readonly taskPrefix: string;
  readonly currentDefinitionHash: string | null;
  readonly problems: ReadonlyArray<FactoryDefinitionProblem>;
  readonly checkedAt: string | null;
  /** Personal overrides as stored; `FactoryOverrides.storedFactoryOverrides` reads them. */
  readonly overrides: unknown;
  readonly revision: number;
}

export interface FactoryVersionRow {
  readonly hash: string;
  readonly ordinal: number;
  readonly commitSha: string | null;
  readonly dirty: boolean;
  readonly content: FactoryDefinitionContent;
  readonly createdAt: string;
}

export interface FactoryTaskRow {
  readonly taskId: FactoryTaskId;
  readonly projectId: ProjectId;
  readonly number: number;
  readonly title: string;
  readonly description: string;
  readonly criteria: ReadonlyArray<FactoryCriterion>;
  readonly priority: FactoryPriority;
  readonly labels: ReadonlyArray<string>;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly repository: string;
  readonly baseBranch: string;
  readonly extraGates: ReadonlyArray<string>;
  readonly state: FactoryTaskState;
  readonly definitionHash: string | null;
  readonly runId: string | null;
  readonly attempt: number;
  readonly readyAt: string | null;
  readonly revision: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly startedAt: string | null;
  readonly finishedAt: string | null;
}

export type FactoryEventActor = "owner" | "factory" | "coordinator" | "agent" | "engine";

export interface FactoryEventRow {
  readonly seq: number;
  readonly projectId: ProjectId;
  readonly taskId: FactoryTaskId;
  readonly kind: string;
  readonly actor: FactoryEventActor;
  readonly data: unknown;
  readonly at: string;
}

/** Published after a commit: which project and task changed. Readers take the rows themselves. */
export interface FactoryWakeUp {
  readonly projectId: ProjectId;
  readonly taskId: FactoryTaskId | null;
}

/** The command that wrote a change, so a retried request answers the same and writes nothing. */
export interface FactoryReceipt {
  readonly requestId: string;
  readonly method: string;
  readonly sessionId: string;
  /** The payload as sent, to refuse the same id with a different payload. */
  readonly payload: unknown;
}

export interface FactoryEventInput {
  readonly kind: string;
  readonly actor: FactoryEventActor;
  readonly data: unknown;
  readonly dedupeKey: string;
}

/** What a stored receipt answers: the first response, and the payload it was for. */
export interface FactoryStoredReceipt {
  readonly payload: unknown;
  readonly response: unknown;
}

export interface FactoryTaskInsert {
  readonly projectId: ProjectId;
  readonly title: string;
  readonly description: string;
  readonly criteria: ReadonlyArray<FactoryCriterion>;
  readonly priority: FactoryPriority;
  readonly labels: ReadonlyArray<string>;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly repository: string;
  readonly baseBranch: string;
  readonly state: "backlog" | "ready";
}

export type FactoryTaskChange = Partial<
  Pick<
    FactoryTaskRow,
    | "title"
    | "description"
    | "criteria"
    | "priority"
    | "labels"
    | "attachments"
    | "baseBranch"
    | "state"
  >
>;

type Write<A> = Effect.Effect<A, FactoryStoreError | SqlError.SqlError, SqlClient.SqlClient>;

export class FactoryStore extends Context.Service<
  FactoryStore,
  {
    /** Creates the factory's tables on first use; later calls are free. */
    readonly ready: Effect.Effect<void, FactoryStoreError>;
    readonly wakeUps: PubSub.PubSub<FactoryWakeUp>;
    readonly getProject: (
      projectId: ProjectId,
    ) => Effect.Effect<Option.Option<FactoryProjectRow>, FactoryStoreError>;
    readonly getVersion: (
      projectId: ProjectId,
      hash: string,
    ) => Effect.Effect<Option.Option<FactoryVersionRow>, FactoryStoreError>;
    readonly enableProject: (input: {
      readonly projectId: ProjectId;
      readonly taskPrefix: string;
      readonly receipt: FactoryReceipt;
    }) => Effect.Effect<{ readonly created: boolean }, FactoryStoreError>;
    /**
     * Turns a project's factory off (its board hidden, its tasks and history kept) or back on,
     * only at `expectedRevision`.
     */
    readonly setProjectEnabled: (input: {
      readonly projectId: ProjectId;
      readonly enabled: boolean;
      readonly expectedRevision: number;
      readonly receipt: FactoryReceipt;
    }) => Effect.Effect<
      { readonly applied: boolean; readonly changed: boolean },
      FactoryStoreError
    >;
    /** Keeps a command's answer for a command that writes files rather than rows. */
    readonly recordReceipt: (input: {
      readonly projectId: ProjectId;
      readonly receipt: FactoryReceipt;
      readonly response: unknown;
    }) => Effect.Effect<void, FactoryStoreError>;
    /** Replaces the project's personal overrides, only at `expectedRevision`. */
    readonly setProjectOverrides: (input: {
      readonly projectId: ProjectId;
      readonly overrides: unknown;
      readonly expectedRevision: number;
      readonly receipt: FactoryReceipt;
    }) => Effect.Effect<{ readonly applied: boolean }, FactoryStoreError>;
    /** The highest acceptance criterion number ever given to the task. */
    readonly criteriaIssued: (taskId: FactoryTaskId) => Effect.Effect<number, FactoryStoreError>;
    /**
     * Records a check of the folder: a valid one becomes the current version (stored once per
     * hash); an invalid one keeps the current version and stores its problems.
     */
    readonly recordDefinition: (input: {
      readonly projectId: ProjectId;
      readonly check: FactoryDefinitionCheck;
      readonly commitSha: string | null;
      readonly dirty: boolean;
    }) => Effect.Effect<{ readonly changed: boolean }, FactoryStoreError>;
    readonly listBoardTasks: (
      projectId: ProjectId,
    ) => Effect.Effect<ReadonlyArray<FactoryTaskRow>, FactoryStoreError>;
    readonly getTask: (
      taskId: FactoryTaskId,
    ) => Effect.Effect<Option.Option<FactoryTaskRow>, FactoryStoreError>;
    readonly getTaskByNumber: (
      projectId: ProjectId,
      number: number,
    ) => Effect.Effect<Option.Option<FactoryTaskRow>, FactoryStoreError>;
    readonly createTask: (
      task: FactoryTaskInsert,
      event: (number: number) => FactoryEventInput,
      receipt: FactoryReceipt,
      response: (task: FactoryTaskRow, sequence: number) => unknown,
    ) => Effect.Effect<
      { readonly task: FactoryTaskRow; readonly sequence: number },
      FactoryStoreError
    >;
    /** Applies a change only at `expectedRevision`; `none` when the task moved on meanwhile. */
    readonly changeTask: (
      taskId: FactoryTaskId,
      expectedRevision: number,
      change: FactoryTaskChange,
      event: FactoryEventInput,
      receipt: FactoryReceipt,
      response: (task: FactoryTaskRow, sequence: number) => unknown,
    ) => Effect.Effect<
      Option.Option<{ readonly task: FactoryTaskRow; readonly sequence: number }>,
      FactoryStoreError
    >;
    readonly getReceipt: (
      requestId: string,
    ) => Effect.Effect<Option.Option<FactoryStoredReceipt>, FactoryStoreError>;
    readonly highWater: (
      scope: { readonly projectId: ProjectId } | { readonly taskId: FactoryTaskId },
    ) => Effect.Effect<number, FactoryStoreError>;
    readonly eventsAfter: (
      scope: { readonly projectId: ProjectId } | { readonly taskId: FactoryTaskId },
      afterSequence: number,
      limit: number,
    ) => Effect.Effect<ReadonlyArray<FactoryEventRow>, FactoryStoreError>;
    /** The task's newest event of a kind, or the one a command wrote under its dedupe key. */
    readonly lastTaskEvent: (
      taskId: FactoryTaskId,
      match: { readonly kind: string } | { readonly dedupeKey: string },
    ) => Effect.Effect<Option.Option<FactoryEventRow>, FactoryStoreError>;
    /**
     * Tasks of the project that finished since `since`, and every question their runs put to the
     * owner (D39), for the board's count of owner stops.
     */
    readonly ownerStops: (
      projectId: ProjectId,
      since: string,
      askKinds: ReadonlyArray<string>,
    ) => Effect.Effect<
      {
        readonly finishedTasks: number;
        readonly asks: ReadonlyArray<{ readonly kind: string; readonly data: unknown }>;
      },
      FactoryStoreError
    >;
  }
>()("t3/factory/FactoryStore") {}

const parseJson = <A>(text: string | null, fallback: A): A => {
  if (text === null) return fallback;
  try {
    return JSON.parse(text) as A;
  } catch {
    return fallback;
  }
};

interface EventDbRow {
  readonly seq: number;
  readonly project_id: string;
  readonly task_id: string;
  readonly kind: string;
  readonly actor: FactoryEventActor;
  readonly data_json: string;
  readonly at: string;
}

const eventOf = (row: EventDbRow): FactoryEventRow => ({
  seq: row.seq,
  projectId: row.project_id as ProjectId,
  taskId: FactoryTaskId.make(row.task_id),
  kind: row.kind,
  actor: row.actor,
  data: parseJson<unknown>(row.data_json, {}),
  at: row.at,
});

interface TaskDbRow {
  readonly task_id: string;
  readonly project_id: string;
  readonly number: number;
  readonly title: string;
  readonly description: string;
  readonly acceptance_criteria_json: string;
  readonly priority: FactoryPriority;
  readonly labels_json: string;
  readonly attachments_json: string;
  readonly repository: string;
  readonly base_branch: string;
  readonly extra_gates_json: string;
  readonly state: FactoryTaskState;
  readonly definition_hash: string | null;
  readonly run_id: string | null;
  readonly attempt: number;
  readonly ready_at: string | null;
  readonly revision: number;
  readonly created_at: string;
  readonly updated_at: string;
  readonly started_at: string | null;
  readonly finished_at: string | null;
}

const toTask = (row: TaskDbRow): FactoryTaskRow => ({
  taskId: FactoryTaskId.make(row.task_id),
  projectId: row.project_id as ProjectId,
  number: row.number,
  title: row.title,
  description: row.description,
  criteria: parseJson(row.acceptance_criteria_json, []),
  priority: row.priority,
  labels: parseJson(row.labels_json, []),
  attachments: parseJson(row.attachments_json, []),
  repository: row.repository,
  baseBranch: row.base_branch,
  extraGates: parseJson(row.extra_gates_json, []),
  state: row.state,
  definitionHash: row.definition_hash,
  runId: row.run_id,
  attempt: row.attempt,
  readyAt: row.ready_at,
  revision: row.revision,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  startedAt: row.started_at,
  finishedAt: row.finished_at,
});

const nowIso = Effect.map(DateTime.now, DateTime.formatIso);
const jsonText = (value: unknown): string => JSON.stringify(value) ?? "null";

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const wakeUps = yield* PubSub.unbounded<FactoryWakeUp>();
  const failed =
    (operation: string) =>
    (cause: unknown): FactoryStoreError =>
      isFactoryStoreError(cause) ? cause : new FactoryStoreError({ operation, cause });

  // Remembers only success: a busy or full disk on the first try is tried again on the next call.
  const schemaReady = yield* Ref.make(false);
  const schemaLock = yield* Semaphore.make(1);
  const ready = Effect.gen(function* () {
    if (yield* Ref.get(schemaReady)) return;
    yield* schemaLock.withPermits(1)(
      Effect.gen(function* () {
        if (yield* Ref.get(schemaReady)) return;
        yield* ensureFactorySchema();
        yield* Ref.set(schemaReady, true);
      }),
    );
  }).pipe(
    Effect.mapError(failed("create its tables")),
    Effect.provideService(SqlClient.SqlClient, sql),
  );
  const read = <A, E>(operation: string, effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
    ready.pipe(
      Effect.andThen(effect),
      Effect.mapError(failed(operation)),
      Effect.provideService(SqlClient.SqlClient, sql),
    );
  /** One transaction; the wake-up goes out only once it has committed. */
  const commit = <A>(
    operation: string,
    wakeUp: (result: A) => FactoryWakeUp | null,
    effect: Write<A>,
  ) =>
    ready.pipe(
      Effect.andThen(sql.withTransaction(effect)),
      Effect.tap((result) => {
        const target = wakeUp(result);
        return target === null ? Effect.void : PubSub.publish(wakeUps, target);
      }),
      Effect.mapError(failed(operation)),
      Effect.provideService(SqlClient.SqlClient, sql),
    );

  const selectTask = (taskId: string) =>
    sql<TaskDbRow>`SELECT * FROM factory_tasks WHERE task_id = ${taskId}`.pipe(
      Effect.map((rows) => Option.map(Option.fromNullishOr(rows[0]), toTask)),
    );

  const insertEvent = (
    projectId: ProjectId,
    taskId: string,
    event: FactoryEventInput,
    at: string,
  ) =>
    sql<{ readonly seq: number }>`
      INSERT INTO factory_task_events (project_id, task_id, dedupe_key, kind, actor, data_json, at)
      VALUES (${projectId}, ${taskId}, ${event.dedupeKey}, ${event.kind}, ${event.actor},
              ${jsonText(event.data)}, ${at})
      RETURNING seq
    `.pipe(Effect.map((rows) => rows[0]?.seq ?? 0));

  const insertReceipt = (
    receipt: FactoryReceipt,
    projectId: ProjectId,
    taskId: string | null,
    response: unknown,
    at: string,
  ) => sql`
    INSERT INTO factory_command_receipts
      (request_id, method, project_id, task_id, session_id, response_json, created_at)
    VALUES (${receipt.requestId}, ${receipt.method}, ${projectId}, ${taskId}, ${receipt.sessionId},
            ${jsonText({ payload: receipt.payload, response })}, ${at})
  `;

  const eventScope = (
    scope: { readonly projectId: ProjectId } | { readonly taskId: FactoryTaskId },
  ) =>
    "projectId" in scope ? sql`project_id = ${scope.projectId}` : sql`task_id = ${scope.taskId}`;

  return FactoryStore.of({
    ready,
    wakeUps,
    getProject: Effect.fn("FactoryStore.getProject")(function* (projectId) {
      return yield* read(
        "read a project",
        sql<{
          readonly project_id: string;
          readonly enabled: number;
          readonly folder: string;
          readonly task_prefix: string;
          readonly current_definition_hash: string | null;
          readonly definition_problem_json: string | null;
          readonly definition_checked_at: string | null;
          readonly overrides_json: string;
          readonly revision: number;
        }>`SELECT * FROM factory_projects WHERE project_id = ${projectId}`.pipe(
          Effect.map((rows) =>
            Option.map(Option.fromNullishOr(rows[0]), (row) => ({
              projectId: row.project_id as ProjectId,
              enabled: row.enabled === 1,
              folder: row.folder,
              taskPrefix: row.task_prefix,
              currentDefinitionHash: row.current_definition_hash,
              problems: parseJson<ReadonlyArray<FactoryDefinitionProblem>>(
                row.definition_problem_json,
                [],
              ),
              checkedAt: row.definition_checked_at,
              overrides: parseJson<unknown>(row.overrides_json, {}),
              revision: row.revision,
            })),
          ),
        ),
      );
    }),
    getVersion: Effect.fn("FactoryStore.getVersion")(function* (projectId, hash) {
      return yield* read(
        "read a definition version",
        sql<{
          readonly hash: string;
          readonly ordinal: number;
          readonly commit_sha: string | null;
          readonly dirty: number;
          readonly content_json: string;
          readonly created_at: string;
        }>`
          SELECT hash, ordinal, commit_sha, dirty, content_json, created_at
          FROM factory_definition_versions WHERE project_id = ${projectId} AND hash = ${hash}
        `.pipe(
          Effect.map((rows) =>
            Option.map(Option.fromNullishOr(rows[0]), (row) => ({
              hash: row.hash,
              ordinal: row.ordinal,
              commitSha: row.commit_sha,
              dirty: row.dirty === 1,
              content: parseJson(row.content_json, null) as unknown as FactoryDefinitionContent,
              createdAt: row.created_at,
            })),
          ),
        ),
      );
    }),
    enableProject: Effect.fn("FactoryStore.enableProject")(function* (input) {
      return yield* commit(
        "turn the factory on for a project",
        ({ created }) => (created ? { projectId: input.projectId, taskId: null } : null),
        Effect.gen(function* () {
          const at = yield* nowIso;
          const inserted = yield* sql<{ readonly project_id: string }>`
            INSERT INTO factory_projects (project_id, task_prefix, created_at, updated_at)
            VALUES (${input.projectId}, ${input.taskPrefix}, ${at}, ${at})
            ON CONFLICT (project_id) DO UPDATE SET enabled = 1, updated_at = excluded.updated_at,
              revision = revision + 1
            WHERE enabled = 0
            RETURNING project_id
          `;
          yield* insertReceipt(input.receipt, input.projectId, null, { sequence: 0 }, at);
          return { created: inserted.length > 0 };
        }),
      );
    }),
    setProjectEnabled: Effect.fn("FactoryStore.setProjectEnabled")(function* (input) {
      return yield* commit(
        "turn the factory on or off for a project",
        ({ changed }) => (changed ? { projectId: input.projectId, taskId: null } : null),
        Effect.gen(function* () {
          const at = yield* nowIso;
          const target = input.enabled ? 1 : 0;
          // Asking for the state it already has is answered, and changes nothing.
          const updated = yield* sql<{ readonly changed: number }>`
            UPDATE factory_projects
            SET revision = revision + (enabled <> ${target}),
                updated_at = CASE WHEN enabled <> ${target} THEN ${at} ELSE updated_at END,
                enabled = ${target}
            WHERE project_id = ${input.projectId} AND revision = ${input.expectedRevision}
            RETURNING revision <> ${input.expectedRevision} AS changed
          `;
          const [row] = updated;
          if (row === undefined) return { applied: false, changed: false };
          yield* insertReceipt(input.receipt, input.projectId, null, { sequence: 0 }, at);
          return { applied: true, changed: row.changed === 1 };
        }),
      );
    }),
    recordReceipt: Effect.fn("FactoryStore.recordReceipt")(function* (input) {
      return yield* commit(
        "keep a command's answer",
        () => null,
        Effect.gen(function* () {
          const at = yield* nowIso;
          yield* insertReceipt(input.receipt, input.projectId, null, input.response, at);
        }),
      );
    }),
    setProjectOverrides: Effect.fn("FactoryStore.setProjectOverrides")(function* (input) {
      return yield* commit(
        "save this instance's overrides for a project",
        ({ applied }) => (applied ? { projectId: input.projectId, taskId: null } : null),
        Effect.gen(function* () {
          const at = yield* nowIso;
          const updated = yield* sql<{ readonly revision: number }>`
            UPDATE factory_projects
            SET overrides_json = ${jsonText(input.overrides)}, revision = revision + 1,
                updated_at = ${at}
            WHERE project_id = ${input.projectId} AND revision = ${input.expectedRevision}
            RETURNING revision
          `;
          if (updated.length === 0) return { applied: false };
          yield* insertReceipt(input.receipt, input.projectId, null, { sequence: 0 }, at);
          return { applied: true };
        }),
      );
    }),
    criteriaIssued: Effect.fn("FactoryStore.criteriaIssued")(function* (taskId) {
      return yield* read(
        "read a task's history",
        sql<{ readonly issued: number | null }>`
          SELECT max(json_extract(data_json, '$.criteriaIssued')) AS issued
          FROM factory_task_events WHERE task_id = ${taskId}
        `.pipe(Effect.map((rows) => rows[0]?.issued ?? 0)),
      );
    }),
    recordDefinition: Effect.fn("FactoryStore.recordDefinition")(function* (input) {
      return yield* commit(
        "record the factory setup",
        ({ changed }) => (changed ? { projectId: input.projectId, taskId: null } : null),
        Effect.gen(function* () {
          const at = yield* nowIso;
          const [project] = yield* sql<{
            readonly current_definition_hash: string | null;
            readonly definition_problem_json: string | null;
          }>`
            SELECT current_definition_hash, definition_problem_json FROM factory_projects
            WHERE project_id = ${input.projectId}
          `;
          if (project === undefined) return { changed: false };
          const problemsJson = input.check.valid ? null : jsonText(input.check.problems);
          if (input.check.valid && input.check.content !== null) {
            const [{ next } = { next: 1 }] = yield* sql<{ readonly next: number }>`
              SELECT coalesce(max(ordinal), 0) + 1 AS next FROM factory_definition_versions
              WHERE project_id = ${input.projectId}
            `;
            const warnings = input.check.problems.filter((p) => p.severity === "warning");
            yield* sql`
              INSERT INTO factory_definition_versions (project_id, hash, ordinal, format,
                commit_sha, dirty, content_json, commands_hash, warnings_json, created_at)
              VALUES (${input.projectId}, ${input.check.hash}, ${next},
                ${input.check.content.format}, ${input.commitSha}, ${input.dirty ? 1 : 0},
                ${jsonText(input.check.content)}, ${input.check.commandsHash},
                ${jsonText(warnings)}, ${at})
              ON CONFLICT (project_id, hash) DO UPDATE SET
                commit_sha = excluded.commit_sha, dirty = excluded.dirty
              WHERE factory_definition_versions.dirty = 1 AND excluded.dirty = 0
            `;
          }
          const currentHash = input.check.valid
            ? input.check.hash
            : project.current_definition_hash;
          const changed =
            currentHash !== project.current_definition_hash ||
            problemsJson !== project.definition_problem_json;
          yield* sql`
            UPDATE factory_projects SET
              current_definition_hash = ${currentHash},
              definition_problem_json = ${problemsJson},
              definition_checked_at = ${at},
              revision = revision + ${changed ? 1 : 0},
              updated_at = ${changed ? at : sql`updated_at`}
            WHERE project_id = ${input.projectId}
          `;
          return { changed };
        }),
      );
    }),
    listBoardTasks: Effect.fn("FactoryStore.listBoardTasks")(function* (projectId) {
      return yield* read(
        "read the board",
        sql<TaskDbRow>`
          SELECT * FROM factory_tasks WHERE project_id = ${projectId} AND state <> 'archived'
          ORDER BY number DESC
        `.pipe(Effect.map((rows) => rows.map(toTask))),
      );
    }),
    getTask: Effect.fn("FactoryStore.getTask")(function* (taskId) {
      return yield* read("read a task", selectTask(taskId));
    }),
    getTaskByNumber: Effect.fn("FactoryStore.getTaskByNumber")(function* (projectId, number) {
      return yield* read(
        "read a task",
        sql<TaskDbRow>`
          SELECT * FROM factory_tasks WHERE project_id = ${projectId} AND number = ${number}
        `.pipe(Effect.map((rows) => Option.map(Option.fromNullishOr(rows[0]), toTask))),
      );
    }),
    createTask: Effect.fn("FactoryStore.createTask")(function* (task, event, receipt, response) {
      return yield* commit(
        "create a task",
        ({ task: created }) => ({ projectId: created.projectId, taskId: created.taskId }),
        Effect.gen(function* () {
          const at = yield* nowIso;
          const [project] = yield* sql<{ readonly number: number }>`
            UPDATE factory_projects SET next_task_number = next_task_number + 1
            WHERE project_id = ${task.projectId}
            RETURNING next_task_number - 1 AS number
          `;
          if (project === undefined)
            return yield* new FactoryStoreError({
              operation: "create a task",
              cause: "the project has no factory",
            });
          const taskId = NodeCrypto.randomUUID();
          yield* sql`
            INSERT INTO factory_tasks (task_id, project_id, number, title, description,
              acceptance_criteria_json, priority, labels_json, attachments_json, repository,
              base_branch, state, ready_at, created_at, updated_at)
            VALUES (${taskId}, ${task.projectId}, ${project.number}, ${task.title},
              ${task.description}, ${jsonText(task.criteria)}, ${task.priority},
              ${jsonText(task.labels)}, ${jsonText(task.attachments)}, ${task.repository},
              ${task.baseBranch}, ${task.state},
              ${task.state === "ready" ? at : null}, ${at}, ${at})
          `;
          const sequence = yield* insertEvent(task.projectId, taskId, event(project.number), at);
          const created = Option.getOrThrow(yield* selectTask(taskId));
          yield* insertReceipt(receipt, task.projectId, taskId, response(created, sequence), at);
          return { task: created, sequence };
        }),
      );
    }),
    changeTask: Effect.fn("FactoryStore.changeTask")(
      function* (taskId, expectedRevision, change, event, receipt, response) {
        return yield* commit(
          "change a task",
          (result) =>
            Option.match(result, {
              onNone: () => null,
              onSome: ({ task }) => ({ projectId: task.projectId, taskId: task.taskId }),
            }),
          Effect.gen(function* () {
            const at = yield* nowIso;
            const set = (column: string, value: unknown) =>
              sql`${sql(column)} = ${value as string}`;
            const assignments = [
              change.title === undefined ? null : set("title", change.title),
              change.description === undefined ? null : set("description", change.description),
              change.criteria === undefined
                ? null
                : set("acceptance_criteria_json", jsonText(change.criteria)),
              change.priority === undefined ? null : set("priority", change.priority),
              change.labels === undefined ? null : set("labels_json", jsonText(change.labels)),
              change.attachments === undefined
                ? null
                : set("attachments_json", jsonText(change.attachments)),
              change.baseBranch === undefined ? null : set("base_branch", change.baseBranch),
              change.state === undefined ? null : set("state", change.state),
              change.state === undefined
                ? null
                : set("ready_at", change.state === "ready" ? at : null),
              change.state === undefined
                ? null
                : set("archived_at", change.state === "archived" ? at : null),
            ].filter((assignment) => assignment !== null);
            const updated = yield* sql<{ readonly project_id: string }>`
            UPDATE factory_tasks SET ${sql.csv([...assignments, sql`revision = revision + 1`, sql`updated_at = ${at}`])}
            WHERE task_id = ${taskId} AND revision = ${expectedRevision}
            RETURNING project_id
          `;
            const [row] = updated;
            if (row === undefined) return Option.none();
            const projectId = row.project_id as ProjectId;
            const sequence = yield* insertEvent(projectId, taskId, event, at);
            const task = Option.getOrThrow(yield* selectTask(taskId));
            yield* insertReceipt(receipt, projectId, taskId, response(task, sequence), at);
            return Option.some({ task, sequence });
          }),
        );
      },
    ),
    getReceipt: Effect.fn("FactoryStore.getReceipt")(function* (requestId) {
      return yield* read(
        "read a command receipt",
        sql<{ readonly response_json: string }>`
          SELECT response_json FROM factory_command_receipts WHERE request_id = ${requestId}
        `.pipe(
          Effect.map((rows) =>
            Option.map(Option.fromNullishOr(rows[0]), (row) =>
              parseJson<FactoryStoredReceipt>(row.response_json, { payload: null, response: null }),
            ),
          ),
        ),
      );
    }),
    highWater: Effect.fn("FactoryStore.highWater")(function* (scope) {
      return yield* read(
        "read the event log",
        sql<{ readonly high: number | null }>`
          SELECT max(seq) AS high FROM factory_task_events WHERE ${eventScope(scope)}
        `.pipe(Effect.map((rows) => rows[0]?.high ?? 0)),
      );
    }),
    eventsAfter: Effect.fn("FactoryStore.eventsAfter")(function* (scope, afterSequence, limit) {
      return yield* read(
        "read the event log",
        sql<EventDbRow>`
          SELECT seq, project_id, task_id, kind, actor, data_json, at FROM factory_task_events
          WHERE ${eventScope(scope)} AND seq > ${afterSequence}
          ORDER BY seq LIMIT ${limit}
        `.pipe(Effect.map((rows) => rows.map(eventOf))),
      );
    }),
    lastTaskEvent: Effect.fn("FactoryStore.lastTaskEvent")(function* (taskId, match) {
      return yield* read(
        "read the event log",
        sql<EventDbRow>`
          SELECT seq, project_id, task_id, kind, actor, data_json, at FROM factory_task_events
          WHERE task_id = ${taskId} AND ${
            "kind" in match ? sql`kind = ${match.kind}` : sql`dedupe_key = ${match.dedupeKey}`
          }
          ORDER BY seq DESC LIMIT 1
        `.pipe(Effect.map((rows) => Option.map(Option.fromNullishOr(rows[0]), eventOf))),
      );
    }),
    ownerStops: Effect.fn("FactoryStore.ownerStops")(function* (projectId, since, askKinds) {
      return yield* read(
        "count the owner stops",
        Effect.gen(function* () {
          const [finished] = yield* sql<{ readonly n: number }>`
            SELECT COUNT(*) AS n FROM factory_tasks
            WHERE project_id = ${projectId} AND finished_at IS NOT NULL AND finished_at >= ${since}
          `;
          const asks = yield* sql<{ readonly kind: string; readonly data_json: string }>`
            SELECT e.kind, e.data_json FROM factory_task_events e
            JOIN factory_tasks t ON t.task_id = e.task_id
            WHERE t.project_id = ${projectId} AND t.finished_at IS NOT NULL
              AND t.finished_at >= ${since} AND e.kind IN ${sql.in(askKinds)}
            ORDER BY e.seq
          `;
          return {
            finishedTasks: Number(finished?.n ?? 0),
            asks: asks.map((row) => ({ kind: row.kind, data: parseJson(row.data_json, {}) })),
          };
        }),
      );
    }),
  });
});

export const layer = Layer.effect(FactoryStore, make);
