import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { type FactoryRequestError, FactoryRequestId, ProjectId } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as FactoryDefinitions from "./FactoryDefinitions.ts";
import * as FactoryStore from "./FactoryStore.ts";
import * as FactoryTasks from "./FactoryTasks.ts";

const VALID = {
  "factory.yaml": "format: 1\nworkflow: default\ncoordinator:\n  agent: coordinator\n",
  "workflows/default.yaml":
    "start: build\nstages:\n  build:\n    kind: agent\n    agent: builder\n    next: [pr]\n  pr:\n    kind: pr\n    next: []\n",
  "agents/builder.md": "---\ndescription: Builds the task.\n---\n\nBuild it.\n",
  "agents/coordinator.md": "---\ndescription: Picks the next stage.\n---\n\nPick one.\n",
};

const session = { sessionId: "session-1" };
let requests = 0;
const requestId = () => FactoryRequestId.make(`request-${++requests}`);

const run = (cwd: string, ...args: Array<string>) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const exitCode = yield* spawner.exitCode(ChildProcess.make("git", args, { cwd }));
    assert.strictEqual(exitCode, 0, `git ${args.join(" ")}`);
  }).pipe(Effect.scoped);

/** A database, and per project a Git checkout whose `.factory/` holds `files` when given. */
const setup = Effect.fn("setup")(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-factory-tasks-" });
  const database = NodeSqliteClient.layer({ filename: path.join(home, "state.sqlite") });
  const services = FactoryTasks.layer.pipe(
    Layer.provideMerge(FactoryDefinitions.layer),
    Layer.provideMerge(FactoryStore.layer),
    Layer.provideMerge(database),
    Layer.provide(VcsProcess.layer),
  );
  const checkout = Effect.fn("checkout")(function* (
    name: string,
    files?: Readonly<Record<string, string>>,
  ) {
    const root = path.join(home, name);
    yield* fileSystem.makeDirectory(root, { recursive: true });
    yield* run(root, "init", "-q", "-b", "main");
    yield* fileSystem.writeFileString(path.join(root, "README.md"), name);
    if (files !== undefined) yield* writeFactory(root, files);
    yield* run(root, "add", ".");
    yield* run(root, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init");
    return {
      projectId: ProjectId.make(`project-${name}`),
      title: name,
      workspaceRoot: root,
    };
  });
  const writeFactory = Effect.fn("writeFactory")(function* (
    root: string,
    files: Readonly<Record<string, string>>,
  ) {
    for (const [file, content] of Object.entries(files)) {
      const at = path.join(root, ".factory", file);
      yield* fileSystem.makeDirectory(path.dirname(at), { recursive: true });
      yield* fileSystem.writeFileString(at, content);
    }
  });
  return { services, checkout, writeFactory };
});

const enable = (
  tasks: FactoryTasks.FactoryTasks["Service"],
  project: {
    readonly projectId: ProjectId;
    readonly title: string;
    readonly workspaceRoot: string;
  },
) =>
  tasks.enableProject(project, { requestId: requestId(), projectId: project.projectId }, session);

const create = (
  tasks: FactoryTasks.FactoryTasks["Service"],
  project: {
    readonly projectId: ProjectId;
    readonly title: string;
    readonly workspaceRoot: string;
  },
  title: string,
) =>
  tasks.create(project, { requestId: requestId(), projectId: project.projectId, title }, session);

it.live("creates the task and its first event together, and a failed write leaves neither", () =>
  Effect.gen(function* () {
    const { services, checkout } = yield* setup();
    yield* Effect.gen(function* () {
      const tasks = yield* FactoryTasks.FactoryTasks;
      const store = yield* FactoryStore.FactoryStore;
      const sql = yield* SqlClient.SqlClient;
      const project = yield* checkout("shop", VALID);
      yield* enable(tasks, project);

      const created = yield* tasks.create(
        project,
        {
          requestId: requestId(),
          projectId: project.projectId,
          title: "Export orders",
          acceptanceCriteria: ["The table has an Export button", "The file opens in Excel"],
        },
        session,
      );
      assert.deepStrictEqual([created.key, created.column, created.number], ["SH-1", "backlog", 1]);
      const rows = yield* sql<{ readonly tasks: number; readonly events: number }>`
        SELECT (SELECT count(*) FROM factory_tasks) AS tasks,
               (SELECT count(*) FROM factory_task_events WHERE kind = 'task.created') AS events
      `;
      assert.deepStrictEqual(rows[0], { tasks: 1, events: 1 });
      const stored = Option.getOrThrow(yield* store.getTask(created.taskId));
      assert.deepStrictEqual(stored.criteria, [
        { id: "AC1", text: "The table has an Export button" },
        { id: "AC2", text: "The file opens in Excel" },
      ]);

      // The receipt is the last write of the transaction; a taken request id fails it.
      const taken = requestId();
      yield* sql`
        INSERT INTO factory_command_receipts
          (request_id, method, project_id, session_id, response_json, created_at)
        VALUES (${taken}, 'x', ${project.projectId}, 's', '{}', '2026-01-01T00:00:00Z')
      `;
      const failed = yield* store
        .createTask(
          {
            projectId: project.projectId,
            title: "Never stored",
            description: "",
            criteria: [],
            attachments: [],
            priority: "normal",
            labels: [],
            repository: "shop",
            baseBranch: "main",
            state: "backlog",
          },
          () => ({ kind: "task.created", actor: "owner", data: {}, dedupeKey: "cmd:x" }),
          { requestId: taken, method: "factory.task.create", sessionId: "s", payload: {} },
          () => ({}),
        )
        .pipe(Effect.flip);
      assert.strictEqual(failed._tag, "FactoryStoreError");
      const after = yield* sql<{ readonly tasks: number; readonly events: number }>`
        SELECT (SELECT count(*) FROM factory_tasks) AS tasks,
               (SELECT count(*) FROM factory_task_events) AS events
      `;
      assert.deepStrictEqual(after[0], { tasks: 1, events: 1 });
    }).pipe(Effect.provide(services));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("numbers each project's tasks from 1 and keeps them apart", () =>
  Effect.gen(function* () {
    const { services, checkout } = yield* setup();
    yield* Effect.gen(function* () {
      const tasks = yield* FactoryTasks.FactoryTasks;
      const store = yield* FactoryStore.FactoryStore;
      const a = yield* checkout("alpha", VALID);
      const b = yield* checkout("beta", VALID);
      yield* enable(tasks, a);
      yield* enable(tasks, b);
      const numbers = [
        (yield* create(tasks, a, "A one")).number,
        (yield* create(tasks, b, "B one")).number,
        (yield* create(tasks, a, "A two")).number,
      ];
      assert.deepStrictEqual(numbers, [1, 1, 2]);
      const titles = (yield* store.listBoardTasks(b.projectId)).map((task) => task.title);
      assert.deepStrictEqual(titles, ["B one"]);
    }).pipe(Effect.provide(services));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live(
  "refuses Ready with a reason where the setup is missing, and moves it where it is valid",
  () =>
    Effect.gen(function* () {
      const { services, checkout } = yield* setup();
      yield* Effect.gen(function* () {
        const tasks = yield* FactoryTasks.FactoryTasks;
        const bare = yield* checkout("bare");
        const valid = yield* checkout("valid", VALID);
        const projectOf = (projectId: ProjectId) =>
          Effect.succeed(projectId === bare.projectId ? bare : valid);
        const results: Array<string> = [];
        for (const project of [bare, valid]) {
          yield* enable(tasks, project);
          const task = yield* create(tasks, project, "Start me");
          const moved = yield* tasks
            .move(
              projectOf,
              { requestId: requestId(), taskId: task.taskId, expectedRevision: 0, to: "ready" },
              session,
            )
            .pipe(
              Effect.map((result) => result.column),
              Effect.catchTags({
                FactoryRequestError: (error) => Effect.succeed(`${error.reason}: ${error.message}`),
              }),
            );
          results.push(moved);
        }
        assert.deepStrictEqual(results, [
          "setup-problem: Tasks can't start until the factory setup is fixed. The problem is shown above the board.",
          "ready",
        ]);
      }).pipe(Effect.provide(services));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("sends new tasks straight to Ready only while the project's setup asks", () =>
  Effect.gen(function* () {
    const { services, checkout } = yield* setup();
    yield* Effect.gen(function* () {
      const tasks = yield* FactoryTasks.FactoryTasks;
      const definitions = yield* FactoryDefinitions.FactoryDefinitions;
      const project = yield* checkout("auto", {
        ...VALID,
        "factory.yaml": `${VALID["factory.yaml"]}runs:\n  backlogToReady: true\n`,
      });
      yield* enable(tasks, project);
      const first = (yield* create(tasks, project, "Straight on")).column;
      const location = { ...project, folder: ".factory" };
      yield* definitions.save(
        location,
        {
          baseSetupHash: (yield* definitions.read(location)).setupHash,
          changes: [{ path: "factory.yaml", content: VALID["factory.yaml"]! }],
        },
        { actor: "owner", sessionId: session.sessionId },
      );
      const second = (yield* create(tasks, project, "Waits")).column;
      assert.deepStrictEqual([first, second], ["ready", "backlog"]);
    }).pipe(Effect.provide(services));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("keeps criterion ids the task's own, never reused, and archives only a task at rest", () =>
  Effect.gen(function* () {
    const { services, checkout } = yield* setup();
    yield* Effect.gen(function* () {
      const tasks = yield* FactoryTasks.FactoryTasks;
      const store = yield* FactoryStore.FactoryStore;
      const project = yield* checkout("shop", VALID);
      yield* enable(tasks, project);
      const created = yield* tasks.create(
        project,
        {
          requestId: requestId(),
          projectId: project.projectId,
          title: "Export",
          acceptanceCriteria: ["one", "two"],
        },
        session,
      );
      const update = (revision: number, criteria: ReadonlyArray<{ id?: string; text: string }>) =>
        tasks
          .update(
            {
              requestId: requestId(),
              taskId: created.taskId,
              expectedRevision: revision,
              patch: { acceptanceCriteria: criteria as never },
            },
            session,
          )
          .pipe(
            Effect.as("ok"),
            Effect.catchTags({ FactoryRequestError: (error) => Effect.succeed(error.reason) }),
          );
      const refused = [
        yield* update(0, [{ id: "AC3", text: "an id the task never had" }]),
        yield* update(0, [
          { id: "AC1", text: "a" },
          { id: "AC1", text: "b" },
        ]),
      ];
      // AC2 dropped in one edit and a criterion added in the next: the new one is AC3, never AC2.
      yield* update(0, [{ id: "AC1", text: "one" }]);
      yield* update(1, [{ id: "AC1", text: "one" }, { text: "three" }]);
      const ids = Option.getOrThrow(yield* store.getTask(created.taskId)).criteria.map(
        (criterion) => criterion.id,
      );
      assert.deepStrictEqual(
        [refused, ids],
        [
          ["invalid-input", "invalid-input"],
          ["AC1", "AC3"],
        ],
      );

      yield* tasks.move(
        () => Effect.succeed(project),
        { requestId: requestId(), taskId: created.taskId, expectedRevision: 2, to: "ready" },
        session,
      );
      const archiveReady = yield* tasks
        .archive({ requestId: requestId(), taskId: created.taskId }, session)
        .pipe(Effect.catchTags({ FactoryRequestError: (error) => Effect.succeed(error.reason) }));
      const backlog = yield* create(tasks, project, "Not needed");
      yield* tasks.archive({ requestId: requestId(), taskId: backlog.taskId }, session);
      const board = (yield* store.listBoardTasks(project.projectId)).map((task) => task.title);
      const archived = Option.getOrThrow(yield* store.getTask(backlog.taskId));
      yield* tasks.move(
        () => Effect.succeed(project),
        {
          requestId: requestId(),
          taskId: backlog.taskId,
          expectedRevision: archived.revision,
          to: "backlog",
        },
        session,
      );
      const restored = (yield* store.listBoardTasks(project.projectId)).map(
        (task) => `${task.title}:${task.state}`,
      );
      assert.deepStrictEqual(
        [archiveReady, board, restored],
        ["move-refused", ["Export"], ["Not needed:backlog", "Export:ready"]],
      );
    }).pipe(Effect.provide(services));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live(
  "the owner changes a running task's type, which no stage replaces, while its brief stays fixed",
  () =>
    Effect.gen(function* () {
      const { services, checkout } = yield* setup();
      yield* Effect.gen(function* () {
        const tasks = yield* FactoryTasks.FactoryTasks;
        const sql = yield* SqlClient.SqlClient;
        const project = yield* checkout("shop", VALID);
        yield* enable(tasks, project);
        const task = yield* create(tasks, project, "Export");
        // A stage classified it as the run began (D41).
        yield* sql`
        UPDATE factory_tasks SET state = 'started', attempt = 1,
          definition_hash = (SELECT hash FROM factory_definition_versions LIMIT 1),
          run_id = 'run-1', started_at = '2026-01-01T00:00:00Z',
          task_type = 'feature', task_type_by = 'agent', task_type_reason = 'New behaviour.',
          risk = 'low'
        WHERE task_id = ${task.taskId}
      `;
        const update = (revision: number, patch: Record<string, unknown>) =>
          tasks
            .update(
              { requestId: requestId(), taskId: task.taskId, expectedRevision: revision, patch },
              session,
            )
            .pipe(
              Effect.as("ok"),
              Effect.catchTags({ FactoryRequestError: (error) => Effect.succeed(error.reason) }),
            );
        const typed = yield* update(0, { taskType: "bug" });
        const described = yield* update(1, { description: "changed" });
        const [row] = yield* sql<{ readonly task_type: string; readonly task_type_by: string }>`
        SELECT task_type, task_type_by FROM factory_tasks WHERE task_id = ${task.taskId}
      `;
        assert.deepStrictEqual(
          { typed, described, row },
          {
            typed: "ok",
            described: "move-refused",
            row: { task_type: "bug", task_type_by: "owner" },
          },
        );
      }).pipe(Effect.provide(services));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("archives a task whose run ended, and restores each task where it was archived from", () =>
  Effect.gen(function* () {
    const { services, checkout } = yield* setup();
    yield* Effect.gen(function* () {
      const tasks = yield* FactoryTasks.FactoryTasks;
      const store = yield* FactoryStore.FactoryStore;
      const sql = yield* SqlClient.SqlClient;
      const project = yield* checkout("shop", VALID);
      yield* enable(tasks, project);
      const merged = yield* create(tasks, project, "Merged");
      const cancelled = yield* create(tasks, project, "Cancelled");
      // What a run leaves: a merged task stays started with its run ended; a cancel goes to Backlog.
      yield* sql`
        UPDATE factory_tasks SET state = 'started', attempt = 1,
          definition_hash = (SELECT hash FROM factory_definition_versions LIMIT 1),
          run_id = 'run-1', started_at = '2026-01-01T00:00:00Z', finished_at = '2026-01-01T01:00:00Z'
        WHERE task_id = ${merged.taskId}
      `;
      yield* sql`
        UPDATE factory_tasks SET attempt = 1, run_id = 'run-2',
          started_at = '2026-01-01T00:00:00Z', finished_at = '2026-01-01T01:00:00Z'
        WHERE task_id = ${cancelled.taskId}
      `;
      const restore = Effect.fn("restore")(function* (taskId: typeof merged.taskId) {
        yield* tasks.archive({ requestId: requestId(), taskId }, session);
        // A run's late events (its end, a permission answered) still land after the archive.
        yield* sql`
          INSERT INTO factory_task_events (project_id, task_id, dedupe_key, kind, actor, data_json, at)
          VALUES (${project.projectId}, ${taskId}, ${`late:${taskId}`}, 'run.ended', 'engine', '{}', '2026-01-01T02:00:00Z')
        `;
        const archived = Option.getOrThrow(yield* store.getTask(taskId));
        const moved = yield* tasks.move(
          () => Effect.succeed(project),
          { requestId: requestId(), taskId, expectedRevision: archived.revision, to: "backlog" },
          session,
        );
        return `${moved.column}:${Option.getOrThrow(yield* store.getTask(taskId)).state}`;
      });
      assert.deepStrictEqual(
        [yield* restore(merged.taskId), yield* restore(cancelled.taskId)],
        ["done:started", "backlog:backlog"],
      );
      // An archive written before it noted where from: a task that has run stays archived.
      const older = yield* create(tasks, project, "Older");
      yield* tasks.archive({ requestId: requestId(), taskId: older.taskId }, session);
      yield* sql`UPDATE factory_tasks SET run_id = 'run-3' WHERE task_id = ${older.taskId}`;
      yield* sql`UPDATE factory_task_events SET data_json = '{}' WHERE task_id = ${older.taskId} AND kind = 'task.archived'`;
      const stored = Option.getOrThrow(yield* store.getTask(older.taskId));
      const refused = yield* tasks
        .move(
          () => Effect.succeed(project),
          {
            requestId: requestId(),
            taskId: older.taskId,
            expectedRevision: stored.revision,
            to: "backlog",
          },
          session,
        )
        .pipe(
          Effect.as("restored"),
          Effect.catchTags({ FactoryRequestError: (error) => Effect.succeed(error.reason) }),
        );
      assert.equal(refused, "move-refused");
    }).pipe(Effect.provide(services));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live(
  "turns a project's factory off and on at its revision, and refuses task changes while off",
  () =>
    Effect.gen(function* () {
      const { services, checkout } = yield* setup();
      yield* Effect.gen(function* () {
        const tasks = yield* FactoryTasks.FactoryTasks;
        const store = yield* FactoryStore.FactoryStore;
        const project = yield* checkout("shop", VALID);
        yield* enable(tasks, project);
        const task = yield* create(tasks, project, "Kept while off");
        const revision = () =>
          store
            .getProject(project.projectId)
            .pipe(Effect.map((row) => Option.getOrThrow(row).revision));
        const reasonOf = <A>(
          effect: Effect.Effect<A, FactoryStore.FactoryStoreError | FactoryRequestError>,
        ) =>
          effect.pipe(
            Effect.as("ok"),
            Effect.catchTags({ FactoryRequestError: (error) => Effect.succeed(error.reason) }),
          );
        const turn = (enabled: boolean, expectedRevision: number) =>
          reasonOf(
            tasks.updateProject(
              project,
              {
                requestId: requestId(),
                projectId: project.projectId,
                expectedRevision,
                patch: { enabled },
              },
              session,
              "auto",
            ),
          );

        const start = yield* revision();
        const alreadyOn = yield* turn(true, start);
        const unchanged = (yield* revision()) === start;
        const staleOff = yield* turn(false, start - 1);
        const off = yield* turn(false, start);
        const whileOff = [
          yield* reasonOf(create(tasks, project, "Not while off")),
          yield* reasonOf(
            tasks.update(
              {
                requestId: requestId(),
                taskId: task.taskId,
                expectedRevision: 0,
                patch: { title: "x" },
              },
              session,
            ),
          ),
          yield* reasonOf(tasks.archive({ requestId: requestId(), taskId: task.taskId }, session)),
        ];
        const backOn = yield* turn(true, yield* revision());
        const titles = (yield* store.listBoardTasks(project.projectId)).map((row) => row.title);
        assert.deepStrictEqual(
          { alreadyOn, unchanged, staleOff, off, whileOff, backOn, titles },
          {
            alreadyOn: "ok",
            unchanged: true,
            staleOff: "stale",
            off: "ok",
            whileOff: ["project-off", "project-off", "project-off"],
            backOn: "ok",
            titles: ["Kept while off"],
          },
        );
      }).pipe(Effect.provide(services));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
