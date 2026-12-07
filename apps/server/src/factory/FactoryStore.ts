// @effect-diagnostics nodeBuiltinImport:off - task ids are drawn inside the write transaction.
import * as NodeCrypto from "node:crypto";

import {
  type ChatAttachment,
  type FactoryCardObjective,
  type FactoryCriterion,
  type FactoryDefinitionProblem,
  FactoryKnowledgeSource,
  type FactoryPriority,
  FactoryTaskId,
  type FactoryTaskType,
  MAX_FACTORY_KNOWLEDGE,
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

import type {
  FactoryDefinitionCheck,
  FactoryDefinitionContent,
  FactoryFile,
} from "./FactoryDefinition.ts";
import { filesOf, type StoredFiles, storeFiles } from "./run/frozen.ts";
import { ensureFactorySchema } from "./factorySchema.ts";
import { type KnowledgeEntry, topicKeyOf } from "./knowledge.ts";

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

/**
 * How a version became current: imported from the folder, kept from what tasks last ran with
 * when the folder could not be imported, a starter, a save, a return, an imported file.
 */
export type FactorySetupKind = "import" | "kept" | "starter" | "save" | "restore" | "file";

/** Who made a version current: the owner, or the factory itself (an import, or a kept version). */
export type FactorySetupActor = "owner" | "factory";

export interface FactorySetupAuthor {
  readonly actor: FactorySetupActor;
  /** The client session that saved it; null when the factory itself did. */
  readonly sessionId: string | null;
}

export interface FactorySetupEntry {
  readonly number: number;
  readonly hash: string;
  readonly ordinal: number;
  readonly versionCreatedAt: string;
  /** Where this entry's files are stored; counts README.md, which the version hash leaves out. */
  readonly filesHash: string;
  readonly kind: FactorySetupKind;
  readonly actor: FactorySetupActor;
  readonly restoredFrom: number | null;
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
  /** The objective the task belongs to (D47); null for a task of its own. */
  readonly objective: FactoryCardObjective | null;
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
> & {
  /** The owner's type for the task (D41); it replaces a stage's and none replaces it. */
  readonly taskType?: FactoryTaskType;
};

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
    /** Every time a version became current, newest first. Empty until the setup is stored. */
    readonly setupHistory: (
      projectId: ProjectId,
    ) => Effect.Effect<ReadonlyArray<FactorySetupEntry>, FactoryStoreError>;
    /** The starter the project is drafting or last failed to draft (D55); none once it is stored. */
    readonly starter: (projectId: ProjectId) => Effect.Effect<
      Option.Option<{
        readonly runId: string | null;
        readonly state: "drafting" | "approval" | "done" | "failed";
        readonly reason: string | null;
        readonly startedAt: string;
        readonly failed: ReadonlyArray<StarterFailure>;
        readonly commands: ReadonlyArray<StarterCommand>;
      }>,
      FactoryStoreError
    >;
    /**
     * Marks a draft started, only when none is drafting; false when one already is. A started
     * draft names its run once the engine gave it one.
     */
    readonly startStarter: (projectId: ProjectId) => Effect.Effect<boolean, FactoryStoreError>;
    /**
     * Records where run `runId`'s draft stands. Only the draft that run is drafting changes: a
     * run that ended after the owner started another leaves the new one alone. `run` names the
     * run of a draft that has none yet.
     */
    readonly setStarter: (
      projectId: ProjectId,
      runId: string,
      change:
        | { readonly kind: "run" }
        | { readonly kind: "approval"; readonly commands: ReadonlyArray<StarterCommand> }
        | { readonly kind: "resumed" }
        | {
            readonly kind: "tried";
            readonly failed: ReadonlyArray<StarterFailure>;
          }
        | {
            readonly kind: "ended";
            readonly state: "done" | "failed";
            readonly reason: string | null;
          },
    ) => Effect.Effect<void, FactoryStoreError>;
    /** The project's knowledge (D55), newest first. */
    readonly knowledge: (
      projectId: ProjectId,
    ) => Effect.Effect<ReadonlyArray<KnowledgeEntry>, FactoryStoreError>;
    /**
     * The project's knowledge for a stage that starts now, each entry counted as used once more.
     */
    readonly receiveKnowledge: (
      projectId: ProjectId,
    ) => Effect.Effect<ReadonlyArray<KnowledgeEntry>, FactoryStoreError>;
    /**
     * Saves entries, each replacing the entry on its topic; with `id`, that entry is the one
     * changed and any other entry on its new topic is folded into it. Past the project's limit the
     * entries confirmed longest ago go (never one just saved), and their topics come back in
     * `removed`.
     */
    readonly saveKnowledge: (input: {
      readonly projectId: ProjectId;
      readonly entries: ReadonlyArray<{
        readonly id?: string | null;
        readonly topic: string;
        readonly text: string;
      }>;
      readonly source: FactoryKnowledgeSource;
    }) => Effect.Effect<{ readonly removed: ReadonlyArray<string> }, FactoryStoreError>;
    readonly removeKnowledge: (
      projectId: ProjectId,
      id: string,
    ) => Effect.Effect<void, FactoryStoreError>;
    /** The newest history entry: the current version. */
    readonly currentSetup: (
      projectId: ProjectId,
    ) => Effect.Effect<Option.Option<FactorySetupEntry>, FactoryStoreError>;
    /** A history entry's files, by its files hash. */
    readonly setupFiles: (
      projectId: ProjectId,
      filesHash: string,
    ) => Effect.Effect<Option.Option<ReadonlyArray<FactoryFile>>, FactoryStoreError>;
    /** The files a task froze when it started under version `hash`, if one did. */
    readonly pinnedFiles: (
      projectId: ProjectId,
      hash: string,
    ) => Effect.Effect<Option.Option<ReadonlyArray<FactoryFile>>, FactoryStoreError>;
    /**
     * Makes a valid setup the current version: its content is stored once per version hash, its
     * files once per files hash, and a history entry says who made it current and how. Refused
     * (`none`) when the current entry's files are no longer `expectedFilesHash`, so two writers
     * never both win.
     */
    readonly recordSetup: (input: {
      readonly projectId: ProjectId;
      readonly check: FactoryDefinitionCheck;
      readonly files: ReadonlyArray<FactoryFile>;
      readonly filesHash: string;
      readonly kind: FactorySetupKind;
      readonly author: FactorySetupAuthor;
      readonly expectedFilesHash: string | null;
      readonly restoredFrom?: number;
    }) => Effect.Effect<Option.Option<FactorySetupEntry>, FactoryStoreError>;
    /**
     * Keeps why the project's setup does not work (a folder that can't import, a stored setup that
     * no longer checks), for the board's banner; empty clears it. The current version stays.
     */
    readonly recordProblems: (input: {
      readonly projectId: ProjectId;
      readonly problems: ReadonlyArray<FactoryDefinitionProblem>;
      /** The newest entry number the problems were found against; a later write wins. */
      readonly checkedEntry: number | null;
    }) => Effect.Effect<void, FactoryStoreError>;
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
  readonly objective_id: string | null;
  readonly objective_milestone: number | null;
  readonly blocked_by_json: string;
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
  objective:
    row.objective_id === null
      ? null
      : {
          objectiveId: row.objective_id as FactoryCardObjective["objectiveId"],
          milestone: row.objective_milestone ?? 0,
          blockedBy: parseJson(row.blocked_by_json, []),
        },
});

interface SetupEntryDbRow {
  readonly number: number;
  readonly hash: string;
  readonly ordinal: number;
  readonly version_created_at: string;
  readonly files_hash: string;
  readonly kind: FactorySetupKind;
  readonly actor: FactorySetupActor;
  readonly restored_from: number | null;
  readonly created_at: string;
}

const setupEntryOf = (row: SetupEntryDbRow): FactorySetupEntry => ({
  number: row.number,
  hash: row.hash,
  ordinal: row.ordinal,
  versionCreatedAt: row.version_created_at,
  filesHash: row.files_hash,
  kind: row.kind,
  actor: row.actor,
  restoredFrom: row.restored_from,
  createdAt: row.created_at,
});

/**
 * A setup's files share the table of the files a task froze at its start, which are keyed by the
 * version hash and may hold another README.md; a prefix keeps the two from meeting.
 */
const setupFilesKey = (filesHash: string) => `setup:${filesHash}`;

const nowIso = Effect.map(DateTime.now, DateTime.formatIso);
const jsonText = (value: unknown): string => JSON.stringify(value) ?? "null";
const decodeSource = Schema.decodeUnknownOption(Schema.fromJsonString(FactoryKnowledgeSource));
/** A check the project names that did not pass on its base branch; `ran` false: it could not run. */
export interface StarterFailure {
  readonly name: string;
  readonly source: string;
  readonly ran?: boolean | undefined;
  readonly tooLong?: boolean | undefined;
}
const decodeFailedList = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({
        name: Schema.String,
        source: Schema.String,
        ran: Schema.optional(Schema.Boolean),
        tooLong: Schema.optional(Schema.Boolean),
      }),
    ),
  ),
);
const decodeFailed = (text: string) => Option.getOrElse(decodeFailedList(text), () => []);

/** A check command a starter waits to try until the owner approves its text. */
export interface StarterCommand {
  readonly name: string;
  readonly run: string;
  /** What runs instead when `run` fails: the same command in the image CI pins. */
  readonly fallback?: string | undefined;
  readonly source: string;
}
const decodeCommandList = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({
        name: Schema.String,
        run: Schema.String,
        fallback: Schema.optional(Schema.String),
        source: Schema.String,
      }),
    ),
  ),
);
const decodeCommands = (text: string) => Option.getOrElse(decodeCommandList(text), () => []);
/** A source the store cannot read is shown as the owner's: the entry is kept either way. */
const decodeKnowledgeSource = (text: string): FactoryKnowledgeSource =>
  Option.getOrElse(decodeSource(text), () => ({ kind: "owner" as const }));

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

  const selectKnowledge = (projectId: ProjectId) =>
    sql<{
      readonly entry_id: string;
      readonly topic: string;
      readonly text: string;
      readonly source_json: string;
      readonly updated_at: string;
      readonly uses: number;
    }>`
      SELECT entry_id, topic, text, source_json, updated_at, uses FROM factory_knowledge
      WHERE project_id = ${projectId} ORDER BY updated_at DESC, topic_key
    `.pipe(
      Effect.map((rows) =>
        rows.map((row): KnowledgeEntry => ({
          id: row.entry_id,
          topic: row.topic,
          text: row.text,
          source: decodeKnowledgeSource(row.source_json),
          updatedAt: row.updated_at,
          uses: row.uses,
        })),
      ),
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

  const selectFiles = (projectId: ProjectId, key: string) =>
    sql<{ readonly files_json: string }>`
      SELECT files_json FROM factory_definition_files
      WHERE project_id = ${projectId} AND hash = ${key}
    `.pipe(
      Effect.map((rows) =>
        Option.map(Option.fromNullishOr(rows[0]), (row) =>
          filesOf(parseJson<StoredFiles>(row.files_json, {})).toSorted((a, b) =>
            a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
          ),
        ),
      ),
    );

  /** Newest first; with `number`, only that entry. */
  const selectSetupEntries = (projectId: ProjectId, number?: number, limit?: number) =>
    sql<SetupEntryDbRow>`
      SELECT s.number, s.hash, v.ordinal, v.created_at AS version_created_at, s.files_hash, s.kind,
        s.actor, s.restored_from, s.created_at
      FROM factory_setup_versions s
      JOIN factory_definition_versions v ON v.project_id = s.project_id AND v.hash = s.hash
      WHERE s.project_id = ${projectId}
        ${number === undefined ? sql`` : sql`AND s.number = ${number}`}
      ORDER BY s.number DESC
      ${limit === undefined ? sql`` : sql`LIMIT ${limit}`}
    `.pipe(Effect.map((rows) => rows.map(setupEntryOf)));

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
    setupHistory: Effect.fn("FactoryStore.setupHistory")(function* (projectId) {
      return yield* read("read the setup's history", selectSetupEntries(projectId));
    }),
    starter: Effect.fn("FactoryStore.starter")(function* (projectId) {
      return yield* read(
        "read the starter's draft",
        sql<{
          readonly run_id: string | null;
          readonly state: "drafting" | "approval" | "done" | "failed";
          readonly reason: string | null;
          readonly started_at: string;
          readonly failed_json: string;
          readonly commands_json: string;
        }>`SELECT run_id, state, reason, started_at, failed_json, commands_json FROM factory_starters WHERE project_id = ${projectId}`.pipe(
          Effect.map((rows) =>
            Option.map(Option.fromNullishOr(rows[0]), (row) => ({
              runId: row.run_id,
              state: row.state,
              reason: row.reason,
              startedAt: row.started_at,
              failed: decodeFailed(row.failed_json),
              commands: decodeCommands(row.commands_json),
            })),
          ),
        ),
      );
    }),
    startStarter: Effect.fn("FactoryStore.startStarter")(function* (projectId) {
      return yield* commit(
        "start the starter's draft",
        () => null,
        Effect.gen(function* () {
          const at = yield* nowIso;
          const rows = yield* sql<{ readonly project_id: string }>`
            INSERT INTO factory_starters (project_id, state, started_at)
            VALUES (${projectId}, 'drafting', ${at})
            ON CONFLICT (project_id) DO UPDATE SET run_id = NULL, state = 'drafting',
              reason = NULL, failed_json = '[]', commands_json = '[]', started_at = excluded.started_at, ended_at = NULL
            WHERE factory_starters.state NOT IN ('drafting', 'approval')
            RETURNING project_id
          `;
          return rows.length > 0;
        }),
      );
    }),
    setStarter: Effect.fn("FactoryStore.setStarter")(function* (projectId, runId, change) {
      yield* commit(
        "record the starter's draft",
        () => ({ projectId, taskId: null }),
        Effect.gen(function* () {
          const at = yield* nowIso;
          if (change.kind === "run")
            yield* sql`
              UPDATE factory_starters SET run_id = ${runId}
              WHERE project_id = ${projectId} AND (run_id IS NULL OR run_id = ${runId})
            `;
          else if (change.kind === "approval")
            yield* sql`
              UPDATE factory_starters SET state = 'approval', commands_json = ${jsonText(change.commands)}
              WHERE project_id = ${projectId} AND run_id = ${runId}
            `;
          else if (change.kind === "resumed")
            yield* sql`
              UPDATE factory_starters SET state = 'drafting', commands_json = '[]'
              WHERE project_id = ${projectId} AND run_id = ${runId} AND state = 'approval'
            `;
          else if (change.kind === "tried")
            yield* sql`
              UPDATE factory_starters SET failed_json = ${jsonText(change.failed)}
              WHERE project_id = ${projectId} AND run_id = ${runId}
            `;
          else
            yield* sql`
              UPDATE factory_starters
              SET state = CASE WHEN state = 'failed' THEN state ELSE ${change.state} END,
                reason = coalesce(reason, ${change.reason}), ended_at = ${at},
                run_id = coalesce(run_id, ${runId})
              WHERE project_id = ${projectId} AND (run_id = ${runId} OR run_id IS NULL)
            `;
        }),
      );
    }),
    knowledge: Effect.fn("FactoryStore.knowledge")(function* (projectId) {
      return yield* read("read the project's knowledge", selectKnowledge(projectId));
    }),
    receiveKnowledge: Effect.fn("FactoryStore.receiveKnowledge")(function* (projectId) {
      return yield* commit(
        "read the project's knowledge",
        () => null,
        Effect.gen(function* () {
          const entries = yield* selectKnowledge(projectId);
          yield* sql`UPDATE factory_knowledge SET uses = uses + 1 WHERE project_id = ${projectId}`;
          return entries;
        }),
      );
    }),
    saveKnowledge: Effect.fn("FactoryStore.saveKnowledge")(function* (input) {
      return yield* commit(
        "save the project's knowledge",
        () => null,
        Effect.gen(function* () {
          const at = yield* nowIso;
          const source = jsonText(input.source);
          for (const entry of input.entries) {
            const key = topicKeyOf(entry.topic);
            const exists =
              entry.id !== undefined &&
              entry.id !== null &&
              (yield* sql<{ readonly n: number }>`
                SELECT count(*) AS n FROM factory_knowledge
                WHERE project_id = ${input.projectId} AND entry_id = ${entry.id}
              `).map((row) => Number(row.n))[0] === 1;
            // An entry removed meanwhile is saved again as a new one, never lost with the other.
            if (exists && entry.id !== undefined && entry.id !== null) {
              yield* sql`
                DELETE FROM factory_knowledge
                WHERE project_id = ${input.projectId} AND topic_key = ${key}
                  AND entry_id <> ${entry.id}
              `;
              yield* sql`
                UPDATE factory_knowledge
                SET topic = ${entry.topic}, topic_key = ${key}, text = ${entry.text},
                  source_json = ${source}, updated_at = ${at}
                WHERE project_id = ${input.projectId} AND entry_id = ${entry.id}
              `;
              continue;
            }
            yield* sql`
              INSERT INTO factory_knowledge
                (entry_id, project_id, topic, topic_key, text, source_json, created_at, updated_at)
              VALUES (${NodeCrypto.randomUUID()}, ${input.projectId}, ${entry.topic}, ${key},
                ${entry.text}, ${source}, ${at}, ${at})
              ON CONFLICT (project_id, topic_key) DO UPDATE SET topic = excluded.topic,
                text = excluded.text, source_json = excluded.source_json,
                updated_at = excluded.updated_at
            `;
          }
          const saved = new Set(input.entries.map((entry) => topicKeyOf(entry.topic)));
          const all = yield* sql<{
            readonly entry_id: string;
            readonly topic: string;
            readonly topic_key: string;
          }>`
            SELECT entry_id, topic, topic_key FROM factory_knowledge
            WHERE project_id = ${input.projectId} ORDER BY updated_at DESC, uses DESC
          `;
          const over = [
            ...all.filter((row) => saved.has(row.topic_key)),
            ...all.filter((row) => !saved.has(row.topic_key)),
          ].slice(MAX_FACTORY_KNOWLEDGE);
          for (const row of over)
            yield* sql`DELETE FROM factory_knowledge WHERE entry_id = ${row.entry_id}`;
          return { removed: over.map((row) => row.topic) };
        }),
      );
    }),
    removeKnowledge: Effect.fn("FactoryStore.removeKnowledge")(function* (projectId, id) {
      yield* commit(
        "remove a knowledge entry",
        () => null,
        sql`DELETE FROM factory_knowledge WHERE project_id = ${projectId} AND entry_id = ${id}`,
      );
    }),
    currentSetup: Effect.fn("FactoryStore.currentSetup")(function* (projectId) {
      return yield* read(
        "read the current setup",
        selectSetupEntries(projectId, undefined, 1).pipe(
          Effect.map((rows) => Option.fromNullishOr(rows[0])),
        ),
      );
    }),
    setupFiles: Effect.fn("FactoryStore.setupFiles")(function* (projectId, filesHash) {
      return yield* read(
        "read a setup version's files",
        selectFiles(projectId, setupFilesKey(filesHash)),
      );
    }),
    pinnedFiles: Effect.fn("FactoryStore.pinnedFiles")(function* (projectId, hash) {
      return yield* read("read a started version's files", selectFiles(projectId, hash));
    }),
    recordSetup: Effect.fn("FactoryStore.recordSetup")(function* (input) {
      return yield* commit(
        "store the factory setup",
        (entry) => (Option.isSome(entry) ? { projectId: input.projectId, taskId: null } : null),
        Effect.gen(function* () {
          const content = input.check.content;
          if (!input.check.valid || content === null)
            return yield* new FactoryStoreError({
              operation: "store the factory setup",
              cause: "only a valid setup is stored",
            });
          const at = yield* nowIso;
          const [project] = yield* sql<{ readonly project_id: string }>`
            SELECT project_id FROM factory_projects WHERE project_id = ${input.projectId}
          `;
          if (project === undefined) return Option.none();
          const [latest] = yield* sql<{ readonly files_hash: string }>`
            SELECT files_hash FROM factory_setup_versions WHERE project_id = ${input.projectId}
            ORDER BY number DESC LIMIT 1
          `;
          if ((latest?.files_hash ?? null) !== input.expectedFilesHash) return Option.none();
          const [{ next } = { next: 1 }] = yield* sql<{ readonly next: number }>`
            SELECT coalesce(max(ordinal), 0) + 1 AS next FROM factory_definition_versions
            WHERE project_id = ${input.projectId}
          `;
          const warnings = input.check.problems.filter((p) => p.severity === "warning");
          yield* sql`
            INSERT INTO factory_definition_versions (project_id, hash, ordinal, format,
              commit_sha, dirty, content_json, commands_hash, warnings_json, created_at)
            VALUES (${input.projectId}, ${input.check.hash}, ${next}, ${content.format}, NULL, 0,
              ${jsonText(content)}, ${input.check.commandsHash}, ${jsonText(warnings)}, ${at})
            ON CONFLICT (project_id, hash) DO NOTHING
          `;
          // Stored by what they hold, so no entry's files, and no started task's, are ever replaced.
          yield* sql`
            INSERT INTO factory_definition_files (project_id, hash, files_json, created_at)
            VALUES (${input.projectId}, ${setupFilesKey(input.filesHash)},
              ${jsonText(storeFiles(input.files))}, ${at})
            ON CONFLICT (project_id, hash) DO NOTHING
          `;
          const [inserted] = yield* sql<{ readonly number: number }>`
            INSERT INTO factory_setup_versions (project_id, number, hash, files_hash, kind, actor,
              actor_session, restored_from, created_at)
            VALUES (${input.projectId},
              (SELECT coalesce(max(number), 0) + 1 FROM factory_setup_versions
               WHERE project_id = ${input.projectId}),
              ${input.check.hash}, ${input.filesHash}, ${input.kind}, ${input.author.actor},
              ${input.author.sessionId}, ${input.restoredFrom ?? null}, ${at})
            RETURNING number
          `;
          const [entry] = yield* selectSetupEntries(input.projectId, inserted?.number ?? 0);
          yield* sql`
            UPDATE factory_projects SET
              current_definition_hash = ${input.check.hash},
              definition_problem_json = NULL,
              definition_checked_at = ${at},
              revision = revision + 1,
              updated_at = ${at}
            WHERE project_id = ${input.projectId}
          `;
          return Option.fromNullishOr(entry);
        }),
      );
    }),
    recordProblems: Effect.fn("FactoryStore.recordProblems")(function* (input) {
      yield* commit(
        "record the factory setup's problems",
        (changed) => (changed ? { projectId: input.projectId, taskId: null } : null),
        Effect.gen(function* () {
          const at = yield* nowIso;
          const problemsJson = input.problems.length === 0 ? null : jsonText(input.problems);
          // Written only when they differ, and only while no newer entry has been stored since.
          const changed = yield* sql<{ readonly project_id: string }>`
            UPDATE factory_projects SET
              definition_problem_json = ${problemsJson},
              definition_checked_at = ${at},
              revision = revision + 1,
              updated_at = ${at}
            WHERE project_id = ${input.projectId}
              AND definition_problem_json IS NOT ${problemsJson}
              AND (SELECT max(number) FROM factory_setup_versions
                   WHERE project_id = ${input.projectId}) IS ${input.checkedEntry}
            RETURNING project_id
          `;
          return changed.length > 0;
        }),
      );
    }),
    listBoardTasks: Effect.fn("FactoryStore.listBoardTasks")(function* (projectId) {
      return yield* read(
        "read the board",
        sql<TaskDbRow>`
          SELECT * FROM factory_tasks WHERE project_id = ${projectId} AND state <> 'archived'
            AND bench_attempt_id IS NULL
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
              change.taskType === undefined ? null : set("task_type", change.taskType),
              change.taskType === undefined ? null : set("task_type_by", "owner"),
              change.taskType === undefined ? null : set("task_type_reason", ""),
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
              AND bench_attempt_id IS NULL
          `;
          const asks = yield* sql<{ readonly kind: string; readonly data_json: string }>`
            SELECT e.kind, e.data_json FROM factory_task_events e
            JOIN factory_tasks t ON t.task_id = e.task_id
            WHERE t.project_id = ${projectId} AND t.finished_at IS NOT NULL
              AND t.finished_at >= ${since} AND e.kind IN ${sql.in(askKinds)}
              AND t.bench_attempt_id IS NULL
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
