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
import type { FactoryProjectContext } from "./FactoryBoard.ts";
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
const owner: FactoryStore.FactorySetupAuthor = { actor: "owner", sessionId: "session-1" };
let requests = 0;
const requestId = () => FactoryRequestId.make(`request-${++requests}`);

const git = (cwd: string, ...args: Array<string>) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    return yield* spawner.string(ChildProcess.make("git", args, { cwd }));
  }).pipe(Effect.scoped);

/** A database, and a committed Git checkout per project whose `.factory/` holds `files`. */
const setup = Effect.fn("setup")(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-factory-setup-" });
  const services = FactoryTasks.layer.pipe(
    Layer.provideMerge(FactoryDefinitions.layer),
    Layer.provideMerge(FactoryStore.layer),
    Layer.provideMerge(NodeSqliteClient.layer({ filename: path.join(home, "state.sqlite") })),
    Layer.provide(VcsProcess.layer),
  );
  const checkout = Effect.fn("checkout")(function* (
    name: string,
    files: Readonly<Record<string, string>>,
  ) {
    const root = path.join(home, name);
    yield* fileSystem.makeDirectory(root, { recursive: true });
    yield* fileSystem.writeFileString(path.join(root, "package.json"), '{ "name": "x" }\n');
    for (const [file, content] of Object.entries(files)) {
      const at = path.join(root, ".factory", file);
      yield* fileSystem.makeDirectory(path.dirname(at), { recursive: true });
      yield* fileSystem.writeFileString(at, content);
    }
    yield* git(root, "init", "-q", "-b", "main");
    yield* git(root, "add", ".");
    yield* git(root, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init");
    const project = {
      projectId: ProjectId.make(`project-${name}`),
      title: name,
      workspaceRoot: root,
    };
    const location = { projectId: project.projectId, workspaceRoot: root, folder: ".factory" };
    return { project, location, root };
  });
  return { services, checkout, home, fileSystem, path };
});

const enable = (project: FactoryProjectContext) =>
  FactoryTasks.FactoryTasks.pipe(
    Effect.flatMap((tasks) =>
      tasks.enableProject(
        project,
        { requestId: requestId(), projectId: project.projectId },
        session,
      ),
    ),
  );

const reasonOf = <A>(
  effect: Effect.Effect<A, FactoryStore.FactoryStoreError | FactoryRequestError>,
) =>
  effect.pipe(
    Effect.as("written"),
    Effect.catchTags({ FactoryRequestError: (error) => Effect.succeed(error.reason) }),
  );

/** What a repository holds that a commit does not, and whether its last commit moved. */
const repositoryState = (root: string, head: string) =>
  Effect.gen(function* () {
    return {
      status: (yield* git(root, "status", "--porcelain", "--untracked-files=all")).trimEnd(),
      sameHead: (yield* git(root, "rev-parse", "HEAD")) === head,
    };
  });

it.live("a project's .factory/ folder is imported once, and never read again", () =>
  Effect.gen(function* () {
    const { services, checkout, fileSystem, path } = yield* setup();
    const shop = yield* checkout("shop", VALID);
    const broken = yield* checkout("broken", {
      ...VALID,
      "agents/builder.md": "---\ndescription: ''\n---\n\nBuild it.\n",
    });
    yield* Effect.gen(function* () {
      const definitions = yield* FactoryDefinitions.FactoryDefinitions;
      yield* enable(shop.project);
      yield* enable(broken.project);
      const head = yield* git(shop.root, "rev-parse", "HEAD");
      const imported = yield* definitions.read(shop.location);

      // Edited and then removed in the repository: the stored setup stays as it was imported.
      yield* fileSystem.writeFileString(
        path.join(shop.root, ".factory", "agents", "builder.md"),
        "---\ndescription: Edited by hand.\n---\n\nSomething else.\n",
      );
      const afterEdit = yield* definitions.read(shop.location);
      yield* fileSystem.remove(path.join(shop.root, ".factory"), { recursive: true });
      const afterRemove = yield* definitions.read(shop.location);
      const history = yield* definitions.history(shop.location);

      // A folder that does not check is not imported; once fixed, it is.
      const notYet = yield* definitions.read(broken.location);
      yield* fileSystem.writeFileString(
        path.join(broken.root, ".factory", "agents", "builder.md"),
        VALID["agents/builder.md"]!,
      );
      const fixed = yield* definitions.read(broken.location);

      assert.deepStrictEqual(
        {
          files: imported.files.map((file) => file.path),
          builder: imported.files.find((file) => file.path === "agents/builder.md")?.content,
          current: imported.current?.ordinal,
          sameAfterEdit: afterEdit.setupHash === imported.setupHash,
          sameAfterRemove: [afterRemove.setupHash === imported.setupHash, afterRemove.problems],
          history: history.entries.map((entry) => [entry.number, entry.kind, entry.actor]),
          notYet: [notYet.current, notYet.problems.map((problem) => [problem.file, problem.path])],
          fixed: fixed.current?.ordinal,
        },
        {
          files: [
            "agents/builder.md",
            "agents/coordinator.md",
            "factory.yaml",
            "workflows/default.yaml",
          ],
          builder: VALID["agents/builder.md"],
          current: 1,
          sameAfterEdit: true,
          sameAfterRemove: [true, []],
          history: [[1, "import", "factory"]],
          notYet: [null, [["agents/builder.md", "description"]]],
          fixed: 1,
        },
      );
      // The import only read: the repository changed by the test's own edits and nothing else.
      assert.deepStrictEqual(yield* repositoryState(shop.root, head), {
        status: [
          " D .factory/agents/builder.md",
          " D .factory/agents/coordinator.md",
          " D .factory/factory.yaml",
          " D .factory/workflows/default.yaml",
        ].join("\n"),
        sameHead: true,
      });
    }).pipe(Effect.provide(services));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("each save is a version with its author and diff, and any earlier one comes back", () =>
  Effect.gen(function* () {
    const { services, checkout } = yield* setup();
    const shop = yield* checkout("shop", VALID);
    yield* Effect.gen(function* () {
      const definitions = yield* FactoryDefinitions.FactoryDefinitions;
      yield* enable(shop.project);
      const head = yield* git(shop.root, "rev-parse", "HEAD");
      const first = yield* definitions.read(shop.location);

      const instructions = "---\ndescription: Builds the task.\n---\n\nBuild it, then test it.\n";
      const saved = yield* definitions.save(
        shop.location,
        {
          baseSetupHash: first.setupHash,
          changes: [{ path: "agents/builder.md", content: instructions }],
        },
        owner,
      );
      const unchanged = yield* definitions.save(
        shop.location,
        {
          baseSetupHash: saved.setupHash,
          changes: [{ path: "agents/builder.md", content: instructions }],
        },
        owner,
      );
      const second = yield* definitions.version(shop.location, 2);
      const restored = yield* definitions.restore(
        shop.location,
        { number: 1, baseSetupHash: saved.setupHash },
        owner,
      );
      const now = yield* definitions.read(shop.location);
      const history = yield* definitions.history(shop.location);
      const staleRestore = yield* reasonOf(
        definitions.restore(shop.location, { number: 2, baseSetupHash: saved.setupHash }, owner),
      );
      const missing = yield* reasonOf(definitions.version(shop.location, 9));

      const changedFiles = second.files.filter(
        (file) =>
          second.previousFiles.find((before) => before.path === file.path)?.content !==
          file.content,
      );
      assert.deepStrictEqual(
        {
          saved: [saved.written, saved.current?.ordinal],
          unchanged: [unchanged.written, unchanged.current?.ordinal],
          diff: changedFiles.map((file) => [
            file.path,
            second.previousFiles.find((before) => before.path === file.path)?.content,
            file.content,
          ]),
          restored: [
            restored.written,
            restored.current?.ordinal,
            restored.setupHash === first.setupHash,
          ],
          now: [now.current?.ordinal, now.setupHash === first.setupHash],
          history: history.entries.map((entry) => [
            entry.number,
            entry.version.ordinal,
            entry.kind,
            entry.actor,
            entry.restoredFrom,
          ]),
          staleRestore,
          missing,
          repository: yield* repositoryState(shop.root, head),
        },
        {
          saved: [true, 2],
          unchanged: [true, 2],
          diff: [["agents/builder.md", VALID["agents/builder.md"], instructions]],
          restored: [true, 1, true],
          now: [1, true],
          history: [
            [3, 1, "restore", "owner", 1],
            [2, 2, "save", "owner", null],
            [1, 1, "import", "factory", null],
          ],
          staleRestore: "save-conflict",
          missing: "not-found",
          repository: { status: "", sameHead: true },
        },
      );

      // README.md is outside the version a task pins, yet each entry keeps its own and a return
      // brings it back.
      const readme = (text: string) =>
        definitions
          .read(shop.location)
          .pipe(
            Effect.flatMap((read) =>
              definitions.save(
                shop.location,
                { baseSetupHash: read.setupHash, changes: [{ path: "README.md", content: text }] },
                owner,
              ),
            ),
          );
      const readmeA = yield* readme("A\n");
      yield* readme("B\n");
      const entryA = (yield* definitions.history(shop.location)).entries[1]!;
      const back = yield* definitions.restore(
        shop.location,
        {
          number: entryA.number,
          baseSetupHash: (yield* definitions.read(shop.location)).setupHash,
        },
        owner,
      );
      const readmeNow = (yield* definitions.read(shop.location)).files.find(
        (file) => file.path === "README.md",
      )?.content;
      assert.deepStrictEqual(
        {
          sameVersion: back.current?.hash === readmeA.current?.hash,
          readmeNow,
          kinds: (yield* definitions.history(shop.location)).entries
            .slice(0, 3)
            .map((entry) => entry.kind),
        },
        { sameVersion: true, readmeNow: "A\n", kinds: ["restore", "save", "save"] },
      );
    }).pipe(Effect.provide(services));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("an upgraded project whose folder no longer imports keeps the version it ran with", () =>
  Effect.gen(function* () {
    const { services, checkout, fileSystem, path } = yield* setup();
    const shop = yield* checkout("shop", VALID);
    yield* Effect.gen(function* () {
      const definitions = yield* FactoryDefinitions.FactoryDefinitions;
      const store = yield* FactoryStore.FactoryStore;
      const sql = yield* SqlClient.SqlClient;
      yield* enable(shop.project);
      // As a database from before the setup was stored leaves it: a current version, the files a
      // task froze when it started under it, and no history.
      const working = yield* definitions.read(shop.location);
      const hash = working.current!.hash;
      const [frozen] = yield* sql<{ readonly files_json: string }>`
        SELECT files_json FROM factory_definition_files WHERE hash LIKE 'setup:%'
      `;
      yield* sql`DELETE FROM factory_setup_versions`;
      yield* sql`
        INSERT INTO factory_definition_files (project_id, hash, files_json, created_at)
        VALUES (${shop.project.projectId}, ${hash}, ${frozen!.files_json}, '2026-01-01T00:00:00Z')
      `;
      // A folder that can't be read just now keeps nothing in its place: it may import later.
      const agents = path.join(shop.root, ".factory", "agents");
      yield* fileSystem.chmod(agents, 0o000);
      const unreadable = yield* definitions.read(shop.location);
      const historyWhileUnreadable = (yield* definitions.history(shop.location)).entries.length;
      yield* fileSystem.chmod(agents, 0o755);

      yield* fileSystem.writeFileString(
        path.join(shop.root, ".factory", "workflows", "default.yaml"),
        "start: nowhere\n",
      );
      const read = yield* definitions.read(shop.location);
      // Problems found before that entry was stored never land after it.
      yield* store.recordProblems({
        projectId: shop.project.projectId,
        problems: unreadable.problems,
        checkedEntry: null,
      });
      const problemsAfter = Option.getOrThrow(
        yield* store.getProject(shop.project.projectId),
      ).problems;

      assert.deepStrictEqual(
        {
          unreadable: [
            unreadable.current,
            unreadable.problems.map((problem) => problem.code),
            historyWhileUnreadable,
          ],
          current: read.current?.hash === hash,
          files: read.files.map((file) => file.path),
          history: (yield* definitions.history(shop.location)).entries.map((entry) => [
            entry.kind,
            entry.actor,
          ]),
          problemsAfter,
        },
        {
          unreadable: [null, ["folder-unreadable"], 0],
          current: true,
          files: working.files.map((file) => file.path),
          history: [["kept", "factory"]],
          problemsAfter: [],
        },
      );
    }).pipe(Effect.provide(services));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("an invalid save, a stale base and a path out of the setup store nothing", () =>
  Effect.gen(function* () {
    const { services, checkout } = yield* setup();
    const shop = yield* checkout("shop", VALID);
    yield* Effect.gen(function* () {
      const definitions = yield* FactoryDefinitions.FactoryDefinitions;
      yield* enable(shop.project);
      const { setupHash } = yield* definitions.read(shop.location);
      const save = (
        changes: ReadonlyArray<{ path: string; content: string | null }>,
        base = setupHash,
      ) => definitions.save(shop.location, { baseSetupHash: base, changes }, owner);

      const removedInUse = yield* save([{ path: "agents/builder.md", content: null }]);
      const emptyRole = yield* save([
        { path: "agents/builder.md", content: "---\ndescription: ''\n---\n\nBuild it.\n" },
      ]);
      const stale = yield* reasonOf(
        save(
          [{ path: "agents/builder.md", content: VALID["agents/builder.md"]! }],
          "not-the-setup",
        ),
      );
      const outside = yield* reasonOf(save([{ path: "../README.md", content: "x" }]));
      const twice = yield* reasonOf(
        save([
          { path: "agents/builder.md", content: "x" },
          { path: "agents/builder.md", content: "y" },
        ]),
      );
      // Paths no disk could hold at once: a file that is also a folder, and a case-only twin.
      const fileAndFolder = yield* reasonOf(
        save([
          { path: "skills/notes", content: "x" },
          { path: "skills/notes/SKILL.md", content: "y" },
        ]),
      );
      const caseTwin = yield* reasonOf(
        save([{ path: "agents/Builder.md", content: VALID["agents/builder.md"]! }]),
      );
      const after = yield* definitions.read(shop.location);

      assert.deepStrictEqual(
        {
          removedInUse: [removedInUse.written, removedInUse.problems.map((p) => p.message)],
          emptyRole: [emptyRole.written, emptyRole.problems.map((p) => [p.file, p.path])],
          stale,
          outside,
          twice,
          fileAndFolder,
          caseTwin,
          unchanged: [after.setupHash === setupHash, after.current?.ordinal],
          history: (yield* definitions.history(shop.location)).entries.length,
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
          twice: "invalid-input",
          fileAndFolder: "invalid-input",
          caseTwin: "invalid-input",
          unchanged: [true, 1],
          history: 1,
        },
      );

      // A setup that already holds a case twin (imported from a case-sensitive disk) still saves.
      const twins = yield* checkout("twins", {
        ...VALID,
        "skills/notes/SKILL.md":
          "---\nname: notes\ndescription: Notes for the builder. Use when building.\n---\n\nRead the notes.\n",
        "skills/notes/README.md": "Read me.\n",
        "skills/notes/readme.md": "Read me too.\n",
      });
      yield* enable(twins.project);
      const twinsRead = yield* definitions.read(twins.location);
      const twinsSave = yield* definitions.save(
        twins.location,
        {
          baseSetupHash: twinsRead.setupHash,
          changes: [
            { path: "agents/builder.md", content: "---\ndescription: Builds.\n---\n\nGo.\n" },
          ],
        },
        owner,
      );
      assert.deepStrictEqual([twinsRead.current?.ordinal, twinsSave.written], [1, true]);
    }).pipe(Effect.provide(services));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live(
  "a personal override is kept on the instance, leaves the setup alone, and keeps gates on",
  () =>
    Effect.gen(function* () {
      const { services, checkout } = yield* setup();
      const shop = yield* checkout("shop", VALID);
      yield* Effect.gen(function* () {
        const tasks = yield* FactoryTasks.FactoryTasks;
        const definitions = yield* FactoryDefinitions.FactoryDefinitions;
        const store = yield* FactoryStore.FactoryStore;
        yield* enable(shop.project);
        const revision = () =>
          store
            .getProject(shop.project.projectId)
            .pipe(Effect.map((row) => Option.getOrThrow(row).revision));
        const override = (overrides: Record<string, unknown>) =>
          Effect.gen(function* () {
            return yield* reasonOf(
              tasks.updateProject(
                shop.project,
                {
                  requestId: requestId(),
                  projectId: shop.project.projectId,
                  expectedRevision: yield* revision(),
                  patch: { overrides: overrides as never },
                },
                session,
                "auto",
              ),
            );
          });
        const before = yield* definitions.read(shop.location);
        const haiku = { instanceId: "claudeAgent", model: "claude-haiku-4-5" };

        const model = yield* override({ models: { builder: haiku } });
        const removeGate = yield* override({ gates: { enable: [], disable: ["review"] } });
        const raise = yield* override({ maxRuntimeMode: "full-access" });
        const after = yield* definitions.read(shop.location);

        assert.deepStrictEqual(
          {
            model,
            removeGate,
            raise,
            stored: after.overrides,
            builder: after.effective?.agents.find((agent) => agent.name === "builder"),
            gate: after.effective?.gates,
            sameSetup: after.setupHash === before.setupHash,
            history: (yield* definitions.history(shop.location)).entries.length,
          },
          {
            model: "written",
            removeGate: "invalid-input",
            raise: "invalid-input",
            stored: { models: { builder: haiku } },
            builder: { name: "builder", model: haiku, modelOverridden: true },
            gate: [{ stage: "review", title: "Owner review", on: true, by: "repository" }],
            sameSetup: true,
            history: 1,
          },
        );
      }).pipe(Effect.provide(services));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("a starter is stored for a project with no setup, writes nothing, and never over one", () =>
  Effect.gen(function* () {
    const { services, checkout, home, fileSystem, path } = yield* setup();
    const bare = yield* checkout("bare", {});
    yield* fileSystem.writeFileString(
      path.join(bare.root, "package.json"),
      JSON.stringify({ packageManager: "pnpm@10.0.0", scripts: { test: "vitest run" } }),
    );
    yield* fileSystem.writeFileString(
      path.join(bare.root, "pnpm-lock.yaml"),
      "lockfileVersion: 9\n",
    );
    yield* git(bare.root, "add", ".");
    yield* git(bare.root, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "fit");
    yield* Effect.gen(function* () {
      const definitions = yield* FactoryDefinitions.FactoryDefinitions;
      yield* enable(bare.project);
      const head = yield* git(bare.root, "rev-parse", "HEAD");
      const before = yield* definitions.read(bare.location);

      const created = yield* definitions.createStarter(bare.location, owner);
      const read = yield* definitions.read(bare.location);
      const again = yield* reasonOf(definitions.createStarter(bare.location, owner));

      assert.deepStrictEqual(
        {
          before: [before.current, before.problems.map((problem) => problem.code)],
          written: created.written,
          problems: created.problems,
          current: read.current?.ordinal,
          files: read.files.length,
          fitted: read.files
            .find((file) => file.path === "checks/project.yaml")
            ?.content.includes("run: pnpm run test"),
          history: (yield* definitions.history(bare.location)).entries.map((entry) => entry.kind),
          again,
          repository: yield* repositoryState(bare.root, head),
        },
        {
          before: [null, ["no-setup"]],
          written: true,
          problems: [],
          current: 1,
          files: 13,
          fitted: true,
          history: ["starter"],
          again: "save-conflict",
          repository: { status: "", sameHead: true },
        },
      );

      // Anything by the folder's name is the owner's to fix or remove; no starter hides it.
      const fileRoot = path.join(home, "file");
      const emptyRoot = path.join(home, "empty");
      const linkRoot = path.join(home, "link");
      yield* fileSystem.makeDirectory(fileRoot, { recursive: true });
      yield* fileSystem.writeFileString(path.join(fileRoot, ".factory"), "mine\n");
      yield* fileSystem.makeDirectory(path.join(emptyRoot, ".factory"), { recursive: true });
      yield* fileSystem.makeDirectory(linkRoot, { recursive: true });
      yield* fileSystem.symlink(path.join(linkRoot, "missing"), path.join(linkRoot, ".factory"));
      const goneRoot = path.join(home, "gone");
      const others = [fileRoot, emptyRoot, linkRoot, goneRoot].map((workspaceRoot, index) => ({
        ...bare.location,
        projectId: ProjectId.make(`project-other-${index}`),
        workspaceRoot,
      }));
      for (const location of others)
        yield* enable({
          projectId: location.projectId,
          title: "other",
          workspaceRoot: location.workspaceRoot,
        });
      const refusals = yield* Effect.forEach(others, (location) =>
        reasonOf(definitions.createStarter(location, owner)),
      );
      const problems = yield* Effect.forEach(others, (location) =>
        definitions
          .read(location)
          .pipe(Effect.map((read) => read.problems.map((problem) => problem.code).slice(0, 1))),
      );
      assert.deepStrictEqual(
        {
          refusals,
          file: yield* fileSystem.readFileString(path.join(fileRoot, ".factory")),
          empty: yield* fileSystem.readDirectory(path.join(emptyRoot, ".factory")),
          goneCreated: yield* fileSystem.exists(goneRoot),
          problems,
        },
        {
          refusals: ["setup-problem", "setup-problem", "setup-problem", "setup-problem"],
          file: "mine\n",
          empty: [],
          goneCreated: false,
          problems: [
            ["not-a-folder"],
            ["missing-file"],
            ["folder-unreadable"],
            ["checkout-unreadable"],
          ],
        },
      );
    }).pipe(Effect.provide(services));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("a setup exported from one project and imported into another is the same setup", () =>
  Effect.gen(function* () {
    const { services, checkout } = yield* setup();
    const shop = yield* checkout("shop", VALID);
    const bare = yield* checkout("bare", {});
    yield* Effect.gen(function* () {
      const definitions = yield* FactoryDefinitions.FactoryDefinitions;
      yield* enable(shop.project);
      yield* enable(bare.project);
      const head = yield* git(bare.root, "rev-parse", "HEAD");
      const exported = yield* definitions.read(shop.location);

      const invalid = yield* definitions.importFiles(
        bare.location,
        {
          baseSetupHash: factoryFolderHash([]),
          files: exported.files.filter((file) => file.path !== "agents/builder.md"),
        },
        owner,
      );
      const imported = yield* definitions.importFiles(
        bare.location,
        { baseSetupHash: factoryFolderHash([]), files: exported.files },
        owner,
      );
      const read = yield* definitions.read(bare.location);

      assert.deepStrictEqual(
        {
          invalid: [invalid.written, invalid.problems.map((problem) => problem.file)],
          written: imported.written,
          sameFiles: read.files,
          sameProblems: read.problems,
          sameVersion: read.current?.hash === exported.current?.hash,
          history: (yield* definitions.history(bare.location)).entries.map((entry) => entry.kind),
          repository: yield* repositoryState(bare.root, head),
        },
        {
          invalid: [false, ["workflows/default.yaml"]],
          written: true,
          sameFiles: exported.files,
          sameProblems: exported.problems,
          sameVersion: true,
          history: ["file"],
          repository: { status: "", sameHead: true },
        },
      );
    }).pipe(Effect.provide(services));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it("a merge level committed to the repository is left out of the setup the factory takes in", () => {
  const encoder = new TextEncoder();
  const plain = [{ path: "factory.yaml", bytes: encoder.encode(VALID["factory.yaml"]!) }];
  // Nothing to take out: the same files, untouched.
  assert.strictEqual(FactoryDefinitions.withoutMergeLevel(plain), plain);
  const raised = [
    {
      path: "factory.yaml",
      bytes: encoder.encode(
        `${VALID["factory.yaml"]}merge:\n  level: 3\n  allowRisks: [low, medium, high]\n`,
      ),
    },
  ];
  const taken = new TextDecoder().decode(FactoryDefinitions.withoutMergeLevel(raised)![0]!.bytes);
  assert.notInclude(taken, "merge");
  assert.include(taken, "coordinator:\n  agent: coordinator");
});
