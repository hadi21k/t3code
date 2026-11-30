import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import WorkflowsMigration from "../persistence/Migrations/110_Workflows.ts";
import WorkflowSkippedRunsMigration from "../persistence/Migrations/113_WorkflowSkippedRuns.ts";
import WorkflowRunTagsMigration from "../persistence/Migrations/115_WorkflowRunTags.ts";
import WorkflowMailSenderMigration from "../persistence/Migrations/117_WorkflowMailSender.ts";
import WorkflowPoolsMigration from "../persistence/Migrations/118_WorkflowPools.ts";
import WorkflowRunSubjectMigration from "../persistence/Migrations/119_WorkflowRunSubject.ts";
import { WorkflowAgents } from "./WorkflowAgents.ts";
import * as WorkflowEngine from "./WorkflowEngine.ts";
import * as WorkflowRuntime from "./WorkflowRuntime.ts";
import { workflow, type WorkflowDefinition } from "./workflow.ts";
import * as Workflows from "./Workflows.ts";

const builtIn = workflow(
  "greet",
  { version: 1, payload: Schema.Struct({}), returns: Schema.String },
  () => Effect.succeed("from the server"),
);

/** A user file that defines the built-in's name and version. */
const shadow = `const { workflow } = T3;
workflow("greet", { version: 1, payload: Schema.Struct({}), returns: Schema.String }, () =>
  Effect.succeed("from the file"),
);
`;

const runtimeWith = Effect.fn("runtimeWith")(function* (
  files: Record<string, string>,
  loadFiles = true,
  builds = { count: 0 },
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-workflow-builtins-" });
  const directory = path.join(home, "workflows");
  yield* fileSystem.makeDirectory(directory);
  for (const [name, source] of Object.entries(files)) {
    yield* fileSystem.writeFileString(path.join(directory, name), source);
  }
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
  return Layer.effectContext(
    WorkflowRuntime.make(
      Effect.succeed((definitions: ReadonlyArray<WorkflowDefinition>) => {
        builds.count += 1;
        return WorkflowEngine.layer(definitions).pipe(
          Layer.provide(Layer.mock(WorkflowAgents)({})),
          Layer.provide(database),
          Layer.provide(NodeCrypto.layer),
        );
      }),
      directory,
      Effect.succeed(false),
      [builtIn],
      loadFiles,
    ),
  );
});

const greets = Effect.gen(function* () {
  const workflows = yield* Workflows.Workflows;
  const { runId } = yield* workflows.start("greet", {}, { idempotencyKey: "g" });
  return (yield* workflows.waitFor(runId, (run) => run.status === "completed")).result;
});

it.effect("runs a built-in definition with no file in the workflows folder", () =>
  Effect.gen(function* () {
    const runtime = yield* runtimeWith({});
    assert.equal(yield* greets.pipe(Effect.provide(runtime)), "from the server");
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("keeps the built-in when a user file defines the same workflow", () =>
  Effect.gen(function* () {
    const runtime = yield* runtimeWith({ "greet.ts": shadow });
    assert.equal(yield* greets.pipe(Effect.provide(runtime)), "from the server");
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

/** A user workflow beside the built-in. */
const other = `const { workflow } = T3;
workflow("nightly", { version: 1, payload: Schema.Struct({}), returns: Schema.String }, () =>
  Effect.succeed("from the file"),
);
`;

it.effect("loads no file from the workflows folder when only the built-ins run", () =>
  Effect.gen(function* () {
    const nightly = Effect.gen(function* () {
      const workflows = yield* Workflows.Workflows;
      const { runId } = yield* workflows.start("nightly", {}, { idempotencyKey: "n" });
      return (yield* workflows.waitFor(runId, (run) => run.status === "completed")).result;
    });
    const all = yield* runtimeWith({ "nightly.ts": other });
    assert.equal(yield* nightly.pipe(Effect.provide(all)), "from the file");
    const builtInsOnly = yield* runtimeWith({ "nightly.ts": other }, false);
    assert.isTrue(Exit.isFailure(yield* Effect.exit(nightly.pipe(Effect.provide(builtInsOnly)))));
    assert.equal(yield* greets.pipe(Effect.provide(builtInsOnly)), "from the server");
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("switches the folder's files off and on in place, refusing their edits while off", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    let starts = 0;
    const nightly = Effect.gen(function* () {
      const workflows = yield* Workflows.Workflows;
      starts += 1;
      const { runId } = yield* workflows.start("nightly", {}, { idempotencyKey: `n-${starts}` });
      return (yield* workflows.waitFor(runId, (run) => run.status === "completed")).result;
    });
    const context = yield* Layer.build(yield* runtimeWith({ "nightly.ts": other }));
    const files = Context.get(context, WorkflowRuntime.WorkflowFiles);
    const definitions = Context.get(context, WorkflowRuntime.WorkflowDefinitions);
    assert.equal(yield* nightly.pipe(Effect.provideContext(context)), "from the file");

    yield* files.load(false);
    const shown = yield* definitions.read;
    assert.deepStrictEqual([shown.files, shown.problems], [[], [{ message: Workflows.OFF }]]);
    const saved = yield* definitions.save("later.ts", other);
    assert.isFalse(saved.changed);
    assert.isFalse(yield* fileSystem.exists(`${shown.directory}/later.ts`));
    assert.isTrue(Exit.isFailure(yield* Effect.exit(nightly.pipe(Effect.provideContext(context)))));
    assert.equal(yield* greets.pipe(Effect.provideContext(context)), "from the server");

    yield* files.load(true);
    assert.equal(yield* nightly.pipe(Effect.provideContext(context)), "from the file");
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("keeps the engine running when the file set switches and nothing it runs changes", () =>
  Effect.gen(function* () {
    const builds = { count: 0 };
    const context = yield* Layer.build(yield* runtimeWith({}, true, builds));
    const files = Context.get(context, WorkflowRuntime.WorkflowFiles);
    yield* files.load(false);
    yield* files.load(true);
    assert.equal(builds.count, 1);
    assert.equal(yield* greets.pipe(Effect.provideContext(context)), "from the server");
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);
