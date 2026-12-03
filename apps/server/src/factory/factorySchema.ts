import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// The factory's tables are created from its own ledger, not T3 Code's numbered migration list:
// T3 Code's migrator runs only ids above the highest it has recorded, so a fork-held number would
// make a database refuse to start after the first upstream merge that reuses it.

const step001Factory = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // One row per project with a factory on this instance, with its settings and current setup
  // version (the setup's versions have tables of their own). No reference
  // to projection_projects: projects are soft-deleted and their bindings outlive them.
  yield* sql`
    CREATE TABLE factory_projects (
      project_id TEXT PRIMARY KEY,
      enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
      folder TEXT NOT NULL DEFAULT '.factory',
      task_prefix TEXT NOT NULL CHECK (length(task_prefix) BETWEEN 1 AND 8),
      next_task_number INTEGER NOT NULL DEFAULT 1 CHECK (next_task_number >= 1),
      current_definition_hash TEXT,
      definition_problem_json TEXT CHECK (
        definition_problem_json IS NULL OR json_valid(definition_problem_json)
      ),
      definition_checked_at TEXT,
      overrides_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(overrides_json)),
      permission_raise TEXT CHECK (permission_raise IS NULL OR permission_raise = 'full-access'),
      approved_commands_hash TEXT,
      approved_commands_at TEXT,
      revision INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    ) WITHOUT ROWID
  `;

  // Every valid version of a project's definition, so a task reproduces what it ran under.
  yield* sql`
    CREATE TABLE factory_definition_versions (
      project_id TEXT NOT NULL REFERENCES factory_projects(project_id) ON DELETE CASCADE,
      hash TEXT NOT NULL,
      ordinal INTEGER NOT NULL CHECK (ordinal >= 1),
      format INTEGER NOT NULL,
      commit_sha TEXT,
      dirty INTEGER NOT NULL CHECK (dirty IN (0, 1)),
      content_json TEXT NOT NULL CHECK (json_valid(content_json)),
      commands_hash TEXT NOT NULL,
      warnings_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(warnings_json)),
      created_at TEXT NOT NULL,
      PRIMARY KEY (project_id, hash),
      UNIQUE (project_id, ordinal)
    ) WITHOUT ROWID
  `;

  // Columns after Ready are derived from the task's run, so `state` stops at `started`.
  yield* sql`
    CREATE TABLE factory_tasks (
      task_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES factory_projects(project_id) ON DELETE CASCADE,
      number INTEGER NOT NULL CHECK (number >= 1),
      title TEXT NOT NULL CHECK (length(trim(title)) BETWEEN 1 AND 200),
      description TEXT NOT NULL DEFAULT '',
      acceptance_criteria_json TEXT NOT NULL DEFAULT '[]' CHECK (
        json_valid(acceptance_criteria_json) AND json_type(acceptance_criteria_json) = 'array'
      ),
      priority TEXT NOT NULL DEFAULT 'normal' CHECK (
        priority IN ('urgent', 'high', 'normal', 'low')
      ),
      labels_json TEXT NOT NULL DEFAULT '[]' CHECK (
        json_valid(labels_json) AND json_type(labels_json) = 'array'
      ),
      repository TEXT NOT NULL,
      base_branch TEXT NOT NULL,
      extra_gates_json TEXT NOT NULL DEFAULT '[]' CHECK (
        json_valid(extra_gates_json) AND json_type(extra_gates_json) = 'array'
      ),
      source_kind TEXT NOT NULL DEFAULT 'manual' CHECK (source_kind IN ('manual', 'external')),
      source_key TEXT,
      source_url TEXT,
      state TEXT NOT NULL DEFAULT 'backlog' CHECK (
        state IN ('backlog', 'ready', 'started', 'archived')
      ),
      definition_hash TEXT,
      overrides_hash TEXT,
      run_id TEXT,
      attempt INTEGER NOT NULL DEFAULT 0 CHECK (attempt >= 0),
      ready_at TEXT,
      revision INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      started_at TEXT,
      finished_at TEXT,
      archived_at TEXT,
      UNIQUE (project_id, number),
      FOREIGN KEY (project_id, definition_hash)
        REFERENCES factory_definition_versions(project_id, hash),
      CHECK (state <> 'started' OR (definition_hash IS NOT NULL AND started_at IS NOT NULL)),
      CHECK (state <> 'ready' OR ready_at IS NOT NULL)
    )
  `;
  yield* sql`
    CREATE INDEX factory_tasks_board ON factory_tasks (project_id, state, updated_at)
    WHERE state <> 'archived'
  `;
  yield* sql`
    CREATE INDEX factory_tasks_ready ON factory_tasks (priority, ready_at)
    WHERE state = 'ready'
  `;
  yield* sql`
    CREATE UNIQUE INDEX factory_tasks_run ON factory_tasks (run_id) WHERE run_id IS NOT NULL
  `;
  yield* sql`
    CREATE INDEX factory_tasks_source ON factory_tasks (project_id, source_kind, source_key)
    WHERE source_key IS NOT NULL
  `;

  // Each finished stage of a run, in full; the engine keeps only a cut copy for clients.
  yield* sql`
    CREATE TABLE factory_stage_results (
      result_id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id TEXT NOT NULL REFERENCES factory_tasks(task_id) ON DELETE CASCADE,
      run_id TEXT NOT NULL,
      step_name TEXT NOT NULL,
      stage TEXT NOT NULL,
      stage_kind TEXT NOT NULL CHECK (stage_kind IN ('agent', 'check', 'pr')),
      iteration INTEGER NOT NULL CHECK (iteration >= 1),
      outcome TEXT NOT NULL CHECK (outcome IN ('pass', 'fail', 'blocked', 'error')),
      summary TEXT NOT NULL DEFAULT '',
      output_json TEXT NOT NULL CHECK (json_valid(output_json)),
      criteria_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(criteria_json)),
      thread_id TEXT,
      requested_runtime_mode TEXT,
      runtime_mode TEXT,
      started_at TEXT NOT NULL,
      ended_at TEXT NOT NULL,
      UNIQUE (run_id, step_name)
    )
  `;
  yield* sql`
    CREATE INDEX factory_stage_results_task ON factory_stage_results (task_id, run_id, stage, iteration)
  `;

  // The owner's decisions, one row per question answered; a gate passes on nothing else.
  yield* sql`
    CREATE TABLE factory_approvals (
      approval_id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL REFERENCES factory_tasks(task_id) ON DELETE CASCADE,
      run_id TEXT NOT NULL,
      question TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('gate', 'budget', 'question', 'commands')),
      stage TEXT,
      iteration INTEGER NOT NULL CHECK (iteration >= 1),
      decision TEXT NOT NULL CHECK (decision IN (
        'approve', 'request-changes', 'reject', 'retry', 'answer', 'withdrawn'
      )),
      comment TEXT,
      answered_by_session TEXT NOT NULL,
      answered_by_label TEXT NOT NULL,
      answered_at TEXT NOT NULL,
      request_id TEXT NOT NULL,
      UNIQUE (run_id, question),
      CHECK (decision NOT IN ('request-changes', 'reject', 'answer')
        OR length(trim(coalesce(comment, ''))) > 0)
    ) WITHOUT ROWID
  `;
  yield* sql`
    CREATE INDEX factory_approvals_task ON factory_approvals (task_id, answered_at)
  `;

  // Append-only timeline per task, and the log live updates replay from. `seq` is the cursor
  // clients resume after; `dedupe_key` makes a replayed step or a retried command write once.
  yield* sql`
    CREATE TABLE factory_task_events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id TEXT NOT NULL,
      task_id TEXT NOT NULL REFERENCES factory_tasks(task_id) ON DELETE CASCADE,
      run_id TEXT,
      dedupe_key TEXT NOT NULL,
      kind TEXT NOT NULL,
      actor TEXT NOT NULL CHECK (actor IN ('owner', 'factory', 'coordinator', 'agent', 'engine')),
      data_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(data_json)),
      at TEXT NOT NULL,
      UNIQUE (task_id, dedupe_key)
    )
  `;
  yield* sql`CREATE INDEX factory_task_events_project ON factory_task_events (project_id, seq)`;
  yield* sql`CREATE INDEX factory_task_events_task ON factory_task_events (task_id, seq)`;

  // Answers to client commands by request id, so a retry after a lost reply changes nothing twice.
  yield* sql`
    CREATE TABLE factory_command_receipts (
      request_id TEXT PRIMARY KEY,
      method TEXT NOT NULL,
      project_id TEXT NOT NULL,
      task_id TEXT,
      session_id TEXT NOT NULL,
      response_json TEXT NOT NULL CHECK (json_valid(response_json)),
      created_at TEXT NOT NULL
    ) WITHOUT ROWID
  `;
  yield* sql`CREATE INDEX factory_command_receipts_age ON factory_command_receipts (created_at)`;
});

const step002FactoryRuns = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // The files of each version a task started under, so its run reads the agents' instructions
  // and skills it started with whatever the folder holds later. Written at task start only.
  yield* sql`
    CREATE TABLE factory_definition_files (
      project_id TEXT NOT NULL,
      hash TEXT NOT NULL,
      files_json TEXT NOT NULL CHECK (json_valid(files_json)),
      created_at TEXT NOT NULL,
      PRIMARY KEY (project_id, hash)
    ) WITHOUT ROWID
  `;
});

const step003FactoryTaskAttachments = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // The task's files as chat attachments (`ChatAttachment`), stored where chat keeps its own.
  yield* sql`
    ALTER TABLE factory_tasks ADD COLUMN attachments_json TEXT NOT NULL DEFAULT '[]'
      CHECK (json_valid(attachments_json))
  `;
});

const step004FactoryStoredSetup = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // The setup is the application's own (D50): each time a version becomes current, who made it so
  // and how. The newest row is the current version. `hash` is the version a task pins; its files
  // are in factory_definition_files under `files_hash`, which also counts README.md.
  yield* sql`
    CREATE TABLE factory_setup_versions (
      project_id TEXT NOT NULL REFERENCES factory_projects(project_id) ON DELETE CASCADE,
      number INTEGER NOT NULL CHECK (number >= 1),
      hash TEXT NOT NULL,
      files_hash TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('import', 'kept', 'starter', 'save', 'restore', 'file')),
      actor TEXT NOT NULL CHECK (actor IN ('owner', 'factory')),
      actor_session TEXT,
      restored_from INTEGER,
      created_at TEXT NOT NULL,
      PRIMARY KEY (project_id, number),
      FOREIGN KEY (project_id, hash) REFERENCES factory_definition_versions(project_id, hash)
    ) WITHOUT ROWID
  `;
});

const step006FactoryOutbound = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Every address a task's agents and checks reached through its outbound proxy (D49), per run
  // and stage, so it joins the run record. `blocked` counts attempts the allow-list refused.
  yield* sql`
    CREATE TABLE factory_outbound (
      task_id TEXT NOT NULL REFERENCES factory_tasks(task_id) ON DELETE CASCADE,
      run_id TEXT NOT NULL,
      stage TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('agent', 'coordinator', 'fixer', 'check', 'baseline')),
      host TEXT NOT NULL,
      port INTEGER NOT NULL CHECK (port BETWEEN 1 AND 65535),
      first_at TEXT NOT NULL,
      last_at TEXT NOT NULL,
      count INTEGER NOT NULL CHECK (count >= 1),
      blocked INTEGER NOT NULL DEFAULT 0 CHECK (blocked >= 0),
      PRIMARY KEY (task_id, run_id, stage, kind, host, port)
    ) WITHOUT ROWID
  `;
});

/** Applied in order, each in its own transaction; a name is never reused or renamed. */
const factorySchemaSteps = [
  ["001_Factory", step001Factory],
  ["002_FactoryRuns", step002FactoryRuns],
  ["003_FactoryTaskAttachments", step003FactoryTaskAttachments],
  ["004_FactoryStoredSetup", step004FactoryStoredSetup],
  ["006_FactoryOutbound", step006FactoryOutbound],
] as const;

/** Creates and fills the factory's ledger, applying the steps a database has not recorded. */
export const ensureFactorySchema = Effect.fn("Factory.ensureSchema")(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS factory_schema_migrations (
      name TEXT PRIMARY KEY,
      applied_at TEXT NOT NULL
    ) WITHOUT ROWID
  `;
  const applied = new Set(
    (yield* sql<{ readonly name: string }>`SELECT name FROM factory_schema_migrations`).map(
      (row) => row.name,
    ),
  );
  const pending: Array<string> = [];
  for (const [name, step] of factorySchemaSteps) {
    if (applied.has(name)) continue;
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* step;
        const appliedAt = DateTime.formatIso(yield* DateTime.now);
        yield* sql`
          INSERT INTO factory_schema_migrations (name, applied_at) VALUES (${name}, ${appliedAt})
        `;
      }),
    );
    pending.push(name);
  }
  return pending;
});
