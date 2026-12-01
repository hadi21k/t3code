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
import { factoryFolderHash } from "./FactoryDefinition.ts";
import * as FactoryDefinitions from "./FactoryDefinitions.ts";
import * as FactoryStore from "./FactoryStore.ts";
import * as FactoryTasks from "./FactoryTasks.ts";

const VALID: Readonly<Record<string, string>> = {
  "factory.yaml": "format: 1\nworkflow: default\ncoordinator:\n  agent: coordinator\n",
  "workflows/default.yaml": [
    "start: review",
    "stages:",
    "  review:",
    "    kind: gate",
    "    title: Owner review",
    "    choices: [approve, reject]",
    "    requireReason: [reject]",
    "    next: [build]",
    "  build:",
    "    kind: agent",
    "    agent: builder",
    "    next: [pr]",
    "  pr:",
    "    kind: pr",
    "    next: []",
    "",
  ].join("\n"),
  "agents/builder.md": "---\ndescription: Builds the task.\n---\n\nBuild it.\n",
  "agents/coordinator.md": "---\ndescription: Picks the next stage.\n---\n\nPick one.\n",
};

const session = { sessionId: "session-1" };
let requests = 0;
const requestId = () => FactoryRequestId.make(`request-${++requests}`);

const git = (cwd: string, ...args: Array<string>) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    return yield* spawner.string(ChildProcess.make("git", args, { cwd }));
  }).pipe(Effect.scoped);

/** A database and a committed Git checkout whose `.factory/` holds VALID. */
const setup = Effect.fn("setup")(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-factory-save-" });
  const services = FactoryTasks.layer.pipe(
    Layer.provideMerge(FactoryDefinitions.layer),
    Layer.provideMerge(FactoryStore.layer),
    Layer.provideMerge(NodeSqliteClient.layer({ filename: path.join(home, "state.sqlite") })),
    Layer.provide(VcsProcess.layer),
  );
  const root = path.join(home, "shop");
  for (const [file, content] of Object.entries(VALID)) {
    const at = path.join(root, ".factory", file);
    yield* fileSystem.makeDirectory(path.dirname(at), { recursive: true });
    yield* fileSystem.writeFileString(at, content);
  }
  yield* git(root, "init", "-q", "-b", "main");
  yield* git(root, "add", ".");
  yield* git(root, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init");
  const project = { projectId: ProjectId.make("project-shop"), title: "Shop", workspaceRoot: root };
  const location = { projectId: project.projectId, workspaceRoot: root, folder: ".factory" };
  return { services, project, location, root, fileSystem, path };
});

const reasonOf = <A>(
  effect: Effect.Effect<A, FactoryStore.FactoryStoreError | FactoryRequestError>,
) =>
  effect.pipe(
    Effect.as("written"),
    Effect.catchTags({ FactoryRequestError: (error) => Effect.succeed(error.reason) }),
  );

it.live("a save writes the agent file, records a new version, and leaves it uncommitted", () =>
  Effect.gen(function* () {
    const { services, project, location, root, fileSystem, path } = yield* setup();
    yield* Effect.gen(function* () {
      const tasks = yield* FactoryTasks.FactoryTasks;
      const definitions = yield* FactoryDefinitions.FactoryDefinitions;
      const sql = yield* SqlClient.SqlClient;
      yield* tasks.enableProject(
        project,
        { requestId: requestId(), projectId: project.projectId },
        session,
      );
      const first = yield* definitions.read(location);
      const headBefore = yield* git(root, "rev-parse", "HEAD");

      const instructions =
        "---\ndescription: Builds the task.\n---\n\nBuild it, then run the tests.\n";
      const helper =
        "---\ndescription: Looks things up.\ntools: [Read, Grep]\nskills: []\nmcpServers: [docs]\n---\n\nFind the answer.\n";
      const saved = yield* definitions.save(location, {
        baseDiskHash: first.diskHash,
        changes: [
          {
            path: "agents/builder.md",
            content: instructions.replace(
              "---\n\n",
              "mcpServers: [docs]\ncanLaunch: [researcher]\n---\n\n",
            ),
          },
          { path: "agents/researcher.md", content: helper },
        ],
      });

      const onDisk = yield* fileSystem.readFileString(
        path.join(root, ".factory", "agents", "builder.md"),
      );
      const versions = yield* sql<{ readonly ordinal: number; readonly dirty: number }>`
          SELECT ordinal, dirty FROM factory_definition_versions ORDER BY ordinal
        `;
      const status = yield* git(root, "status", "--porcelain", "--untracked-files=all");
      assert.deepStrictEqual(
        {
          written: saved.written,
          errors: saved.problems.filter((p) => p.severity === "error").map((p) => p.message),
          onDisk: onDisk.includes("Build it, then run the tests."),
          ordinals: versions.map((row) => [row.ordinal, row.dirty]),
          current: saved.current?.ordinal,
          uncommitted: saved.uncommitted,
          status: status.trimEnd().split("\n"),
          sameHead: (yield* git(root, "rev-parse", "HEAD")) === headBefore,
        },
        {
          written: true,
          errors: [],
          onDisk: true,
          ordinals: [
            [1, 0],
            [2, 1],
          ],
          current: 2,
          uncommitted: [".factory/agents/builder.md", ".factory/agents/researcher.md"],
          status: [" M .factory/agents/builder.md", "?? .factory/agents/researcher.md"],
          sameHead: true,
        },
      );
    }).pipe(Effect.provide(services));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("an invalid save, a stale base and a path out of the folder write nothing", () =>
  Effect.gen(function* () {
    const { services, project, location, root, fileSystem, path } = yield* setup();
    yield* Effect.gen(function* () {
      const tasks = yield* FactoryTasks.FactoryTasks;
      const definitions = yield* FactoryDefinitions.FactoryDefinitions;
      yield* tasks.enableProject(
        project,
        { requestId: requestId(), projectId: project.projectId },
        session,
      );
      const { diskHash } = yield* definitions.read(location);

      const removedInUse = yield* definitions.save(location, {
        baseDiskHash: diskHash,
        changes: [{ path: "agents/builder.md", content: null }],
      });
      const emptyRole = yield* definitions.save(location, {
        baseDiskHash: diskHash,
        changes: [
          { path: "agents/builder.md", content: "---\ndescription: ''\n---\n\nBuild it.\n" },
        ],
      });
      const stale = yield* reasonOf(
        definitions.save(location, {
          baseDiskHash: "not-the-disk",
          changes: [{ path: "agents/builder.md", content: VALID["agents/builder.md"]! }],
        }),
      );
      const outside = yield* reasonOf(
        definitions.save(location, {
          baseDiskHash: diskHash,
          changes: [{ path: "../README.md", content: "x" }],
        }),
      );
      yield* fileSystem.symlink(path.join(root, "..", ".."), path.join(root, ".factory", "out"));
      const throughLink = yield* reasonOf(
        definitions.save(location, {
          baseDiskHash: (yield* definitions.read(location)).diskHash,
          changes: [{ path: "out/escaped.md", content: "x" }],
        }),
      );
      yield* fileSystem.remove(path.join(root, ".factory", "out"));

      // A README edited on disk after the page read the folder is someone else's change too.
      const beforeReadme = (yield* definitions.read(location)).diskHash;
      yield* fileSystem.writeFileString(path.join(root, ".factory", "README.md"), "Theirs.\n");
      const readmeChanged = yield* reasonOf(
        definitions.save(location, {
          baseDiskHash: beforeReadme,
          changes: [{ path: "README.md", content: "Mine.\n" }],
        }),
      );
      yield* fileSystem.remove(path.join(root, ".factory", "README.md"));

      // The second write fails (its parent is a file), so the first one is put back, and the
      // never-created second file counts as restored.
      const failedWrite = yield* definitions
        .save(location, {
          baseDiskHash: (yield* definitions.read(location)).diskHash,
          changes: [
            { path: "agents/builder.md", content: "---\ndescription: Changed.\n---\n\nNew.\n" },
            { path: "agents/builder.md/oops.md", content: "x" },
          ],
        })
        .pipe(
          Effect.as("written"),
          Effect.catchTags({
            FactoryRequestError: (error) =>
              Effect.succeed(
                `${error.reason}: ${error.message.includes("so nothing was saved") ? "restored" : error.message}`,
              ),
          }),
        );
      // Deleting a file that is already gone is what the deletion wanted.
      const alreadyGone = yield* reasonOf(
        definitions.save(location, {
          baseDiskHash: (yield* definitions.read(location)).diskHash,
          changes: [{ path: "agents/never-there.md", content: null }],
        }),
      );
      const builderAfter = yield* fileSystem.readFileString(
        path.join(root, ".factory", "agents", "builder.md"),
      );

      const status = yield* git(root, "status", "--porcelain", "--", ".factory");
      assert.deepStrictEqual(
        {
          removedInUse: [removedInUse.written, removedInUse.problems.map((p) => p.message)],
          emptyRole: [emptyRole.written, emptyRole.problems.map((p) => [p.file, p.path])],
          stale,
          outside,
          throughLink,
          readmeChanged,
          failedWrite,
          alreadyGone,
          builderRestored: builderAfter === VALID["agents/builder.md"],
          status,
        },
        {
          removedInUse: [
            false,
            [
              'The build stage is run by the agent "builder", but agents/builder.md does not exist.',
            ],
          ],
          emptyRole: [false, [["agents/builder.md", "description"]]],
          stale: "save-conflict",
          outside: "invalid-input",
          throughLink: "invalid-input",
          readmeChanged: "save-conflict",
          failedWrite: "setup-problem: restored",
          alreadyGone: "written",
          builderRestored: true,
          status: "",
        },
      );
    }).pipe(Effect.provide(services));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live(
  "a personal override is stored on the instance, leaves .factory/ alone, and can never remove a gate",
  () =>
    Effect.gen(function* () {
      const { services, project, location, root } = yield* setup();
      yield* Effect.gen(function* () {
        const tasks = yield* FactoryTasks.FactoryTasks;
        const definitions = yield* FactoryDefinitions.FactoryDefinitions;
        const store = yield* FactoryStore.FactoryStore;
        yield* tasks.enableProject(
          project,
          { requestId: requestId(), projectId: project.projectId },
          session,
        );
        const revision = () =>
          store
            .getProject(project.projectId)
            .pipe(Effect.map((row) => Option.getOrThrow(row).revision));
        const override = (overrides: Record<string, unknown>) =>
          Effect.gen(function* () {
            return yield* reasonOf(
              tasks.updateProject(
                project,
                {
                  requestId: requestId(),
                  projectId: project.projectId,
                  expectedRevision: yield* revision(),
                  patch: { overrides: overrides as never },
                },
                session,
                "auto",
              ),
            );
          });
        const before = yield* definitions.read(location);
        const haiku = { instanceId: "claudeAgent", model: "claude-haiku-4-5" };

        const model = yield* override({ models: { builder: haiku } });
        const removeGate = yield* override({ gates: { enable: [], disable: ["review"] } });
        const raise = yield* override({ maxRuntimeMode: "full-access" });
        const after = yield* definitions.read(location);

        assert.deepStrictEqual(
          {
            model,
            removeGate,
            raise,
            stored: after.overrides,
            builder: after.effective?.agents.find((agent) => agent.name === "builder"),
            gate: after.effective?.gates,
            sameFolder: after.diskHash === before.diskHash,
            status: yield* git(root, "status", "--porcelain"),
          },
          {
            model: "written",
            removeGate: "invalid-input",
            raise: "invalid-input",
            stored: { models: { builder: haiku } },
            builder: { name: "builder", model: haiku, modelOverridden: true },
            gate: [{ stage: "review", title: "Owner review", on: true, by: "repository" }],
            sameFolder: true,
            status: "",
          },
        );
      }).pipe(Effect.provide(services));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("a starter goes into a project with no folder, uncommitted, and never over one", () =>
  Effect.gen(function* () {
    const { services, root: shop, fileSystem, path } = yield* setup();
    const root = path.join(shop, "..", "bare");
    yield* fileSystem.makeDirectory(root, { recursive: true });
    yield* fileSystem.writeFileString(
      path.join(root, "package.json"),
      JSON.stringify({ packageManager: "pnpm@10.0.0", scripts: { test: "vitest run" } }),
    );
    yield* fileSystem.writeFileString(path.join(root, "pnpm-lock.yaml"), "lockfileVersion: 9\n");
    yield* git(root, "init", "-q", "-b", "main");
    yield* git(root, "add", ".");
    yield* git(root, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init");
    const project = {
      projectId: ProjectId.make("project-bare"),
      title: "Bare",
      workspaceRoot: root,
    };
    const location = { projectId: project.projectId, workspaceRoot: root, folder: ".factory" };
    yield* Effect.gen(function* () {
      const tasks = yield* FactoryTasks.FactoryTasks;
      const definitions = yield* FactoryDefinitions.FactoryDefinitions;
      yield* tasks.enableProject(
        project,
        { requestId: requestId(), projectId: project.projectId },
        session,
      );
      const headBefore = yield* git(root, "rev-parse", "HEAD");

      const created = yield* definitions.createStarter(location);
      const read = yield* definitions.read(location);
      const status = yield* git(root, "status", "--porcelain", "--untracked-files=all");
      const checks = yield* fileSystem.readFileString(
        path.join(root, ".factory", "checks", "project.yaml"),
      );
      const again = yield* reasonOf(definitions.createStarter(location));
      const afterAgain = yield* definitions.read(location);

      assert.deepStrictEqual(
        {
          written: created.written,
          problems: created.problems,
          current: created.current?.ordinal,
          readCurrent: read.current?.ordinal,
          statusOnlyNewFactoryFiles: status
            .trimEnd()
            .split("\n")
            .every((line) => line.startsWith("?? .factory/")),
          uncommitted: created.uncommitted.length,
          sameHead: (yield* git(root, "rev-parse", "HEAD")) === headBefore,
          fitted: checks.includes("run: pnpm run test"),
          again,
          untouched: afterAgain.diskHash === read.diskHash,
        },
        {
          written: true,
          problems: [],
          current: 1,
          readCurrent: 1,
          statusOnlyNewFactoryFiles: true,
          uncommitted: 11,
          sameHead: true,
          fitted: true,
          again: "save-conflict",
          untouched: true,
        },
      );

      // Anything already by the folder's name is left alone, even a file or an empty folder.
      const fileRoot = path.join(root, "..", "file");
      const emptyRoot = path.join(root, "..", "empty");
      yield* fileSystem.makeDirectory(fileRoot, { recursive: true });
      yield* fileSystem.writeFileString(path.join(fileRoot, ".factory"), "mine\n");
      yield* fileSystem.makeDirectory(path.join(emptyRoot, ".factory"), { recursive: true });
      const linkRoot = path.join(root, "..", "link");
      yield* fileSystem.makeDirectory(linkRoot, { recursive: true });
      yield* fileSystem.symlink(path.join(linkRoot, "missing"), path.join(linkRoot, ".factory"));
      const goneRoot = path.join(root, "..", "gone");
      const refusals = yield* Effect.forEach(
        [fileRoot, emptyRoot, linkRoot, goneRoot],
        (workspaceRoot) => reasonOf(definitions.createStarter({ ...location, workspaceRoot })),
      );
      const problemsOf = (workspaceRoot: string) =>
        definitions
          .read({ ...location, workspaceRoot })
          .pipe(Effect.map((read) => read.problems.map((problem) => problem.code)));
      const goneSave = yield* reasonOf(
        // A complete, valid write that would otherwise recreate the vanished checkout.
        definitions.save(
          { ...location, workspaceRoot: goneRoot },
          {
            baseDiskHash: factoryFolderHash([]),
            changes: Object.entries(VALID).map(([filePath, content]) => ({
              path: filePath,
              content,
            })),
          },
        ),
      );
      assert.deepStrictEqual(
        {
          refusals,
          file: yield* fileSystem.readFileString(path.join(fileRoot, ".factory")),
          empty: yield* fileSystem.readDirectory(path.join(emptyRoot, ".factory")),
          goneCreated: yield* fileSystem.exists(goneRoot),
          // Shown instead of "no folder", so no client offers a starter that would be refused.
          problems: [
            yield* problemsOf(fileRoot),
            yield* problemsOf(linkRoot),
            yield* problemsOf(goneRoot),
          ],
          goneSave,
        },
        {
          refusals: ["save-conflict", "save-conflict", "save-conflict", "setup-problem"],
          file: "mine\n",
          empty: [],
          goneCreated: false,
          problems: [["not-a-folder"], ["not-a-folder"], ["checkout-unreadable"]],
          goneSave: "setup-problem",
        },
      );

      // A project in a subfolder of its repository lists its uncommitted files from its own folder.
      const repo = path.join(root, "..", "mono");
      const app = path.join(repo, "apps", "web");
      yield* fileSystem.makeDirectory(app, { recursive: true });
      yield* fileSystem.writeFileString(path.join(app, "README.md"), "# Web\n");
      yield* git(repo, "init", "-q", "-b", "main");
      yield* git(repo, "add", ".");
      yield* git(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init");
      const nested = yield* definitions.createStarter({ ...location, workspaceRoot: app });
      assert.isTrue(nested.uncommitted.includes(".factory/checks/project.yaml"));
    }).pipe(Effect.provide(services));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
