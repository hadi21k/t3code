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

const step005FactoryRunRecord = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // How the work happened (D40), kept forever beside the events. One row per step of a run that
  // did work: an agent turn (stage, coordinator or fixer) or a check. Tokens and cost come from
  // the turn's Claude session file; `usage` is 'pending' until Claude has written its cost.
  yield* sql`
    CREATE TABLE factory_stage_runs (
      run_id TEXT NOT NULL,
      step_name TEXT NOT NULL,
      task_id TEXT NOT NULL REFERENCES factory_tasks(task_id) ON DELETE CASCADE,
      project_id TEXT NOT NULL,
      stage TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('agent', 'coordinator', 'fixer', 'check')),
      agent TEXT,
      model TEXT,
      definition_hash TEXT NOT NULL,
      setup_version INTEGER,
      attempt INTEGER NOT NULL CHECK (attempt >= 1),
      iteration INTEGER NOT NULL CHECK (iteration >= 1),
      retry INTEGER NOT NULL DEFAULT 0 CHECK (retry >= 0),
      start_commit TEXT,
      end_commit TEXT,
      started_at TEXT NOT NULL,
      ended_at TEXT NOT NULL,
      queue_wait_ms INTEGER NOT NULL DEFAULT 0 CHECK (queue_wait_ms >= 0),
      input_tokens INTEGER NOT NULL DEFAULT 0,
      cache_write_tokens INTEGER NOT NULL DEFAULT 0,
      cache_read_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      thinking_tokens INTEGER NOT NULL DEFAULT 0,
      cost_usd REAL,
      usage TEXT NOT NULL CHECK (usage IN ('loaded', 'pending', 'missing', 'none')),
      thread_id TEXT,
      claude_session_id TEXT,
      session_archive TEXT,
      outcome TEXT NOT NULL,
      actor TEXT NOT NULL CHECK (actor IN ('owner', 'factory', 'coordinator', 'agent', 'engine')),
      recorded_at TEXT NOT NULL,
      CHECK (started_at <= ended_at),
      PRIMARY KEY (run_id, step_name)
    ) WITHOUT ROWID
  `;
  yield* sql`CREATE INDEX factory_stage_runs_task ON factory_stage_runs (task_id, started_at)`;
  yield* sql`
    CREATE INDEX factory_stage_runs_pending ON factory_stage_runs (usage) WHERE usage = 'pending'
  `;

  // Every tool call of an agent turn, from its Claude session file.
  yield* sql`
    CREATE TABLE factory_tool_calls (
      run_id TEXT NOT NULL,
      step_name TEXT NOT NULL,
      tool_use_id TEXT NOT NULL,
      task_id TEXT NOT NULL REFERENCES factory_tasks(task_id) ON DELETE CASCADE,
      tool TEXT NOT NULL,
      -- 'main', or the helper agent that made the call.
      agent TEXT NOT NULL,
      started_at TEXT NOT NULL,
      duration_ms INTEGER,
      failed INTEGER CHECK (failed IS NULL OR failed IN (0, 1)),
      PRIMARY KEY (run_id, step_name, tool_use_id)
    ) WITHOUT ROWID
  `;

  // Time a task spent waiting, by what it waited on. `ended_at` is null while it still waits.
  yield* sql`
    CREATE TABLE factory_waits (
      wait_key TEXT PRIMARY KEY,
      task_id TEXT NOT NULL REFERENCES factory_tasks(task_id) ON DELETE CASCADE,
      run_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('owner', 'queue', 'pull-request', 'machine')),
      cause TEXT NOT NULL,
      step_name TEXT,
      detail TEXT,
      started_at TEXT NOT NULL,
      ended_at TEXT,
      actor TEXT NOT NULL CHECK (actor IN ('owner', 'factory', 'coordinator', 'agent', 'engine')),
      CHECK (ended_at IS NULL OR started_at <= ended_at)
    ) WITHOUT ROWID
  `;
  yield* sql`CREATE INDEX factory_waits_task ON factory_waits (task_id, started_at)`;
  // The views find a run's stops and outcome by run; events are kept forever.
  yield* sql`CREATE INDEX factory_task_events_run ON factory_task_events (run_id, kind)`;

  // What a stage or a pull request review found. Severity and category are null where the source
  // gave none; file and line where it named them.
  yield* sql`
    CREATE TABLE factory_findings (
      finding_key TEXT PRIMARY KEY,
      task_id TEXT NOT NULL REFERENCES factory_tasks(task_id) ON DELETE CASCADE,
      run_id TEXT NOT NULL,
      step_name TEXT NOT NULL,
      source TEXT NOT NULL CHECK (source IN ('stage', 'pull-request')),
      severity TEXT CHECK (severity IS NULL OR severity IN ('high', 'medium', 'low')),
      category TEXT,
      file TEXT,
      line INTEGER,
      text TEXT NOT NULL,
      actor TEXT NOT NULL CHECK (actor IN ('owner', 'factory', 'coordinator', 'agent', 'engine')),
      author TEXT,
      at TEXT NOT NULL
    ) WITHOUT ROWID
  `;

  // Each check command as it ran, on the commit it ran against.
  yield* sql`
    CREATE TABLE factory_check_runs (
      run_id TEXT NOT NULL,
      step_name TEXT NOT NULL,
      name TEXT NOT NULL,
      task_id TEXT NOT NULL REFERENCES factory_tasks(task_id) ON DELETE CASCADE,
      commit_sha TEXT,
      on_base INTEGER NOT NULL CHECK (on_base IN (0, 1)),
      required INTEGER NOT NULL CHECK (required IN (0, 1)),
      exit_code INTEGER,
      duration_ms INTEGER NOT NULL,
      log_path TEXT NOT NULL,
      ran_at TEXT NOT NULL,
      actor TEXT NOT NULL CHECK (actor IN ('owner', 'factory', 'coordinator', 'agent', 'engine')),
      PRIMARY KEY (run_id, step_name, name)
    ) WITHOUT ROWID
  `;

  // Read-only views for the Factory Analyst and the board (D40).
  yield* sql`
    CREATE VIEW factory_view_steps AS
    SELECT s.*, t.number AS task_number, t.title AS task_title,
      CAST(round((julianday(s.ended_at) - julianday(s.started_at)) * 86400000) AS INTEGER)
        AS duration_ms
    FROM factory_stage_runs s JOIN factory_tasks t ON t.task_id = s.task_id
  `;
  yield* sql`
    CREATE VIEW factory_view_tool_calls AS
    SELECT c.*, s.stage, s.kind AS step_kind, s.model
    FROM factory_tool_calls c
    LEFT JOIN factory_stage_runs s ON s.run_id = c.run_id AND s.step_name = c.step_name
  `;
  yield* sql`
    CREATE VIEW factory_view_waits AS
    SELECT w.*, CASE WHEN w.ended_at IS NULL THEN NULL ELSE
      CAST(round((julianday(w.ended_at) - julianday(w.started_at)) * 86400000) AS INTEGER) END
        AS duration_ms
    FROM factory_waits w
  `;
  yield* sql`
    CREATE VIEW factory_view_stops AS
    SELECT e.task_id, e.run_id, e.seq, e.kind, e.actor, e.at,
      json_extract(e.data_json, '$.question') AS question,
      coalesce(json_extract(e.data_json, '$.reason'), 'business-rule') AS reason,
      json_extract(e.data_json, '$.text') AS text,
      a.decision, a.answered_at
    FROM factory_task_events e
    LEFT JOIN factory_approvals a
      ON a.run_id = e.run_id AND a.question = json_extract(e.data_json, '$.question')
    WHERE e.kind IN ('gate.asked', 'budget.spent', 'question.asked', 'commands.pending')
  `;
  yield* sql`
    CREATE VIEW factory_view_evidence AS
    SELECT r.task_id, r.run_id, r.step_name, r.stage, r.iteration, r.ended_at,
      json_extract(c.value, '$.id') AS criterion,
      json_extract(c.value, '$.verdict') AS verdict,
      json_extract(c.value, '$.evidence') AS evidence
    FROM factory_stage_results r, json_each(r.criteria_json) c
  `;
  yield* sql`
    CREATE VIEW factory_view_outcomes AS
    SELECT t.task_id, t.project_id, t.number, t.title, e.run_id, e.at AS ended_at,
      json_extract(e.data_json, '$.outcome') AS outcome,
      json_extract(e.data_json, '$.reason') AS reason,
      (SELECT max(kind) FROM factory_task_events p
        WHERE p.task_id = t.task_id AND p.run_id = e.run_id
          AND p.kind IN ('pr.merged', 'pr.closed')) AS pull_request
    FROM factory_task_events e JOIN factory_tasks t ON t.task_id = e.task_id
    WHERE e.kind = 'run.ended'
  `;
  yield* sql`
    CREATE VIEW factory_view_runs AS
    SELECT o.*,
      (SELECT min(started_at) FROM factory_stage_runs s WHERE s.run_id = o.run_id) AS started_at,
      (SELECT coalesce(sum(cost_usd), 0) FROM factory_stage_runs s WHERE s.run_id = o.run_id)
        AS cost_usd,
      (SELECT coalesce(sum(input_tokens + cache_write_tokens + cache_read_tokens + output_tokens), 0)
        FROM factory_stage_runs s WHERE s.run_id = o.run_id) AS tokens,
      (SELECT count(*) FROM factory_stage_runs s WHERE s.run_id = o.run_id AND s.usage = 'pending')
        AS pending_usage,
      o.outcome = 'completed'
      AND NOT EXISTS (SELECT 1 FROM factory_stage_runs s
        WHERE s.run_id = o.run_id AND s.kind IN ('agent', 'check') AND s.iteration > 1)
      AND NOT EXISTS (SELECT 1 FROM factory_view_stops p WHERE p.run_id = o.run_id)
        AS first_pass
    FROM factory_view_outcomes o
  `;
});

const step007FactoryAnyProject = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // What a project's agents keep for the agents after them (D55): kept beside the setup, not in
  // its versions, so a save never makes a new version. One entry per topic: `topic_key` is the
  // topic without case, spacing or punctuation, so a later save on it replaces the entry.
  yield* sql`
    CREATE TABLE factory_knowledge (
      entry_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES factory_projects(project_id) ON DELETE CASCADE,
      topic TEXT NOT NULL CHECK (length(topic) BETWEEN 1 AND 80),
      topic_key TEXT NOT NULL,
      text TEXT NOT NULL CHECK (length(text) BETWEEN 1 AND 600),
      source_json TEXT NOT NULL CHECK (json_valid(source_json)),
      uses INTEGER NOT NULL DEFAULT 0 CHECK (uses >= 0),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (project_id, topic_key)
    ) WITHOUT ROWID
  `;
  // The starter a project is drafting from its own files (D55), one at a time: the run that
  // drafts it, and how it ended when it ended without a setup.
  yield* sql`
    CREATE TABLE factory_starters (
      project_id TEXT PRIMARY KEY REFERENCES factory_projects(project_id) ON DELETE CASCADE,
      run_id TEXT,
      state TEXT NOT NULL CHECK (state IN ('drafting', 'approval', 'done', 'failed')),
      reason TEXT,
      -- The checks the project named that failed on its base branch, by name and source.
      failed_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(failed_json)),
      -- The commands waiting for the owner's approval before they are tried.
      commands_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(commands_json)),
      started_at TEXT NOT NULL,
      ended_at TEXT
    ) WITHOUT ROWID
  `;
});

const step008FactoryEvidence = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // The task's type and initial risk (D41): set by the first agent stage with its reason, or by
  // the owner, whose choice a later stage never replaces.
  yield* sql`
    ALTER TABLE factory_tasks ADD COLUMN task_type TEXT CHECK (
      task_type IS NULL OR task_type IN ('bug', 'feature', 'refactor', 'docs', 'config')
    )
  `;
  yield* sql`ALTER TABLE factory_tasks ADD COLUMN task_type_reason TEXT`;
  yield* sql`
    ALTER TABLE factory_tasks ADD COLUMN task_type_by TEXT CHECK (
      task_type_by IS NULL OR task_type_by IN ('agent', 'owner')
    )
  `;
  yield* sql`
    ALTER TABLE factory_tasks ADD COLUMN risk TEXT CHECK (
      risk IS NULL OR risk IN ('low', 'medium', 'high')
    )
  `;
  // One row per piece of evidence (D41), valid for its commit only: a later commit marks it
  // stale. `file` is where it is kept on the data volume; null for a verdict that has none.
  yield* sql`
    CREATE TABLE factory_evidence (
      evidence_id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL REFERENCES factory_tasks(task_id) ON DELETE CASCADE,
      run_id TEXT NOT NULL,
      step_name TEXT NOT NULL,
      stage TEXT NOT NULL,
      agent TEXT,
      phase TEXT NOT NULL CHECK (phase IN ('before', 'after')),
      commit_sha TEXT,
      kind TEXT NOT NULL CHECK (kind IN (
        'recording', 'screenshot', 'trace', 'log', 'request', 'query', 'test-report',
        'command-output', 'proof', 'check'
      )),
      file TEXT,
      name TEXT,
      criterion TEXT,
      verdict TEXT CHECK (verdict IS NULL OR verdict IN ('pass', 'fail', 'not-verified')),
      method TEXT,
      note TEXT,
      -- The verifier's thread, which a client asks a file link under.
      thread_id TEXT,
      stale_at TEXT,
      actor TEXT NOT NULL CHECK (actor IN ('owner', 'factory', 'coordinator', 'agent', 'engine')),
      created_at TEXT NOT NULL
    ) WITHOUT ROWID
  `;
  yield* sql`CREATE INDEX factory_evidence_task ON factory_evidence (task_id, created_at)`;
  yield* sql`
    CREATE VIEW factory_view_evidence_records AS
    SELECT e.*, t.number AS task_number, t.title AS task_title, t.task_type, t.risk,
      e.stale_at IS NOT NULL AS stale
    FROM factory_evidence e JOIN factory_tasks t ON t.task_id = e.task_id
  `;
});

const step009FactoryReviews = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // One review of the whole run per reviewer step (D42), valid for its commit only: a later
  // commit marks it stale. `risk` is the reviewer's rating; `task_risk` the one the task had.
  yield* sql`
    CREATE TABLE factory_reviews (
      review_key TEXT PRIMARY KEY,
      task_id TEXT NOT NULL REFERENCES factory_tasks(task_id) ON DELETE CASCADE,
      run_id TEXT NOT NULL,
      step_name TEXT NOT NULL,
      stage TEXT NOT NULL,
      commit_sha TEXT,
      route TEXT NOT NULL CHECK (route IN ('pass', 'builder', 'verifier', 'not-verified')),
      outcome TEXT NOT NULL,
      summary TEXT NOT NULL,
      risk TEXT NOT NULL CHECK (risk IN ('low', 'medium', 'high')),
      reasons_json TEXT NOT NULL CHECK (json_valid(reasons_json)),
      task_risk TEXT CHECK (task_risk IS NULL OR task_risk IN ('low', 'medium', 'high')),
      model TEXT,
      effort TEXT,
      criteria_json TEXT NOT NULL CHECK (json_valid(criteria_json)),
      findings_json TEXT NOT NULL CHECK (json_valid(findings_json)),
      process_json TEXT NOT NULL CHECK (json_valid(process_json)),
      missing_json TEXT NOT NULL CHECK (json_valid(missing_json)),
      thread_id TEXT,
      stale_at TEXT,
      actor TEXT NOT NULL CHECK (actor IN ('owner', 'factory', 'coordinator', 'agent', 'engine')),
      created_at TEXT NOT NULL
    ) WITHOUT ROWID
  `;
  yield* sql`CREATE INDEX factory_reviews_task ON factory_reviews (task_id, created_at)`;
  yield* sql`
    CREATE VIEW factory_view_reviews AS
    SELECT r.*, t.number AS task_number, t.title AS task_title, t.task_type,
      r.stale_at IS NOT NULL AS stale
    FROM factory_reviews r JOIN factory_tasks t ON t.task_id = r.task_id
  `;
});

const step011FactoryBenchmarks = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // A case is a finished task kept to run again (D44): its text, its base commit and the
  // verifier's saved check, the hidden answer key no candidate sees. A stop case is a D39
  // situation; it has no saved check and is graded on the stops it makes.
  yield* sql`
    CREATE TABLE factory_bench_cases (
      case_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES factory_projects(project_id) ON DELETE CASCADE,
      kind TEXT NOT NULL CHECK (kind IN ('task', 'stop')),
      task_id TEXT,
      title TEXT NOT NULL,
      description TEXT NOT NULL,
      criteria_json TEXT NOT NULL CHECK (json_valid(criteria_json)),
      attachments_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(attachments_json)),
      task_type TEXT,
      risk TEXT,
      base_branch TEXT NOT NULL,
      base_commit TEXT,
      checks_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(checks_json)),
      solved_hash TEXT,
      solved_version INTEGER,
      created_at TEXT NOT NULL,
      UNIQUE (project_id, task_id)
    ) WITHOUT ROWID
  `;
  yield* sql`
    CREATE TABLE factory_bench_runs (
      bench_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES factory_projects(project_id) ON DELETE CASCADE,
      kind TEXT NOT NULL CHECK (kind IN ('candidate', 'nightly')),
      candidate_json TEXT NOT NULL CHECK (json_valid(candidate_json)),
      production_hash TEXT NOT NULL,
      production_version INTEGER,
      candidate_hash TEXT NOT NULL,
      cases_json TEXT NOT NULL CHECK (json_valid(cases_json)),
      repeats INTEGER NOT NULL CHECK (repeats BETWEEN 1 AND 5),
      cap_usd REAL CHECK (cap_usd IS NULL OR cap_usd > 0),
      status TEXT NOT NULL CHECK (
        status IN ('running', 'finished', 'capped', 'cancelled', 'failed')
      ),
      reason TEXT,
      run_id TEXT,
      actor TEXT NOT NULL,
      created_at TEXT NOT NULL,
      ended_at TEXT
    ) WITHOUT ROWID
  `;
  yield* sql`CREATE INDEX factory_bench_runs_project ON factory_bench_runs (project_id, created_at)`;
  // One run of one case under one side. Its measures are filled when it is graded.
  yield* sql`
    CREATE TABLE factory_bench_attempts (
      attempt_id TEXT PRIMARY KEY,
      bench_id TEXT NOT NULL REFERENCES factory_bench_runs(bench_id) ON DELETE CASCADE,
      case_id TEXT NOT NULL,
      side TEXT NOT NULL CHECK (side IN ('production', 'candidate')),
      repeat INTEGER NOT NULL,
      task_id TEXT,
      run_id TEXT,
      status TEXT NOT NULL CHECK (
        status IN ('waiting', 'running', 'graded', 'failed', 'skipped')
      ),
      reason TEXT,
      ended_as TEXT,
      reached_pr INTEGER,
      owner_stops INTEGER,
      send_backs INTEGER,
      solved INTEGER,
      verdict TEXT CHECK (verdict IS NULL OR verdict IN ('pass', 'fail')),
      grade_json TEXT CHECK (grade_json IS NULL OR json_valid(grade_json)),
      regressions INTEGER,
      duration_ms INTEGER,
      wait_ms INTEGER,
      tokens INTEGER,
      cost_usd REAL,
      grade_cost_usd REAL,
      usage_pending INTEGER,
      verifier_agreed REAL,
      reviewer_agreed INTEGER,
      started_at TEXT,
      ended_at TEXT,
      UNIQUE (bench_id, case_id, side, repeat)
    ) WITHOUT ROWID
  `;
  // A benchmark's runs are tasks of their own, kept off the board and out of its reports.
  yield* sql`ALTER TABLE factory_tasks ADD COLUMN bench_attempt_id TEXT`;
  yield* sql`
    CREATE VIEW factory_view_bench_cases AS
    SELECT c.case_id, c.project_id, c.kind, c.task_id, c.title, c.task_type, c.risk,
      c.base_branch, c.base_commit, json_array_length(c.criteria_json) AS criteria,
      json_array_length(c.checks_json) AS saved_checks, c.solved_version, c.created_at
    FROM factory_bench_cases c
  `;
  yield* sql`
    CREATE VIEW factory_view_bench_attempts AS
    SELECT a.*, r.project_id, r.kind AS bench_kind, c.title AS case_title
    FROM factory_bench_attempts a
    JOIN factory_bench_runs r ON r.bench_id = a.bench_id
    LEFT JOIN factory_bench_cases c ON c.case_id = a.case_id
  `;
});

const step010FactoryObjectives = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // An objective above tasks (D47). It is the memory its tasks' Foremen do not keep (D3):
  // `reviewed_through` is the last milestone the owner reviewed (-1 before the first), and
  // `breakdown_json` the draft waiting for approval, emptied once its tasks exist.
  yield* sql`
    CREATE TABLE factory_objectives (
      objective_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES factory_projects(project_id) ON DELETE CASCADE,
      number INTEGER NOT NULL CHECK (number >= 1),
      title TEXT NOT NULL CHECK (length(trim(title)) BETWEEN 1 AND 200),
      goal TEXT NOT NULL,
      criteria_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(criteria_json)),
      milestones_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(milestones_json)),
      breakdown_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(breakdown_json)),
      state TEXT NOT NULL CHECK (
        state IN ('planning', 'breakdown', 'running', 'milestone-review', 'done', 'stopped')
      ),
      base_branch TEXT NOT NULL,
      note TEXT,
      plan_run_id TEXT,
      plan_attempt INTEGER NOT NULL DEFAULT 0,
      plan_failure TEXT,
      reviewed_through INTEGER NOT NULL DEFAULT -1,
      revision INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      finished_at TEXT,
      UNIQUE (project_id, number)
    )
  `;
  // Who did what to an objective and when (D40): its creation, plans, approvals, reviews, stops.
  yield* sql`
    CREATE TABLE factory_objective_events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      objective_id TEXT NOT NULL REFERENCES factory_objectives(objective_id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      actor TEXT NOT NULL CHECK (actor IN ('owner', 'factory', 'agent', 'engine')),
      session_id TEXT,
      dedupe_key TEXT,
      data_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(data_json)),
      at TEXT NOT NULL,
      UNIQUE (objective_id, dedupe_key)
    )
  `;
  yield* sql`ALTER TABLE factory_tasks ADD COLUMN objective_id TEXT`;
  yield* sql`ALTER TABLE factory_tasks ADD COLUMN objective_milestone INTEGER`;
  yield* sql`
    ALTER TABLE factory_tasks ADD COLUMN blocked_by_json TEXT NOT NULL DEFAULT '[]' CHECK (
      json_valid(blocked_by_json) AND json_type(blocked_by_json) = 'array'
    )
  `;
  // Written once by the engine when the task's pull request merged, for its siblings' briefs.
  yield* sql`ALTER TABLE factory_tasks ADD COLUMN objective_summary TEXT`;
  yield* sql`
    CREATE INDEX factory_tasks_objective ON factory_tasks (objective_id)
    WHERE objective_id IS NOT NULL
  `;
  yield* sql`
    CREATE VIEW factory_view_objectives AS
    SELECT o.objective_id, o.project_id, o.number, o.title, o.state, o.reviewed_through,
      o.created_at, o.finished_at,
      (SELECT count(*) FROM factory_tasks t
        WHERE t.objective_id = o.objective_id AND t.state <> 'archived') AS tasks,
      (SELECT count(*) FROM factory_tasks t
        WHERE t.objective_id = o.objective_id AND t.state <> 'archived' AND EXISTS (
          SELECT 1 FROM factory_task_events e WHERE e.task_id = t.task_id AND e.kind = 'pr.merged'
        )) AS merged
    FROM factory_objectives o
  `;
});

/** A merge the factory reverted no longer counts as merged for an objective (D48). */
const step012FactoryMergeLevels = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`DROP VIEW factory_view_objectives`;
  yield* sql`
    CREATE VIEW factory_view_objectives AS
    SELECT o.objective_id, o.project_id, o.number, o.title, o.state, o.reviewed_through,
      o.created_at, o.finished_at,
      (SELECT count(*) FROM factory_tasks t
        WHERE t.objective_id = o.objective_id AND t.state <> 'archived') AS tasks,
      (SELECT count(*) FROM factory_tasks t
        WHERE t.objective_id = o.objective_id AND t.state <> 'archived' AND EXISTS (
          SELECT 1 FROM factory_task_events e WHERE e.task_id = t.task_id AND e.kind = 'pr.merged'
            AND NOT EXISTS (SELECT 1 FROM factory_task_events r
              WHERE r.task_id = t.task_id AND r.kind = 'merge.reverted' AND r.seq > e.seq
                AND json_extract(r.data_json, '$.merged') = 1)
        )) AS merged
    FROM factory_objectives o
  `;
});

/** Applied in order, each in its own transaction; a name is never reused or renamed. */
const factorySchemaSteps = [
  ["001_Factory", step001Factory],
  ["002_FactoryRuns", step002FactoryRuns],
  ["003_FactoryTaskAttachments", step003FactoryTaskAttachments],
  ["004_FactoryStoredSetup", step004FactoryStoredSetup],
  ["005_FactoryRunRecord", step005FactoryRunRecord],
  ["006_FactoryOutbound", step006FactoryOutbound],
  ["007_FactoryAnyProject", step007FactoryAnyProject],
  ["008_FactoryEvidence", step008FactoryEvidence],
  ["009_FactoryReviews", step009FactoryReviews],
  ["010_FactoryObjectives", step010FactoryObjectives],
  ["011_FactoryBenchmarks", step011FactoryBenchmarks],
  ["012_FactoryMergeLevels", step012FactoryMergeLevels],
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
