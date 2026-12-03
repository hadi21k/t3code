import { ProjectId, ProviderInstanceId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import { ProcessRunner } from "../../processRunner.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { TaskContainers } from "../containers/TaskContainers.ts";
import * as FactoryDefinitions from "../FactoryDefinitions.ts";
import {
  STARTER_PROBED_FILES,
  STARTER_READ_FILES,
  starterCheckCommands,
} from "../factoryStarter.ts";
import { FactoryStore } from "../FactoryStore.ts";
import { FactoryStepError } from "../run/FactoryStepPort.ts";
import { SECRET_ENV } from "../run/port.ts";
import { BUILD_FILES, CI_FILES, draftChecks, WORKFLOWS_FOLDER } from "./draftChecks.ts";
import { FactoryStarterPort, type StarterCandidate } from "./factoryStarterRun.ts";

/** Root files fit for every agent's brief, when the project has them. */
const GUIDES = ["AGENTS.md", "CLAUDE.md", "README.md", "CONTRIBUTING.md"];
/** Programs a drafted check may need, probed on the instance. */
const TOOLS = [
  "go",
  "cargo",
  "dotnet",
  "mvn",
  "gradle",
  "python3",
  "ruby",
  "composer",
  "node",
  "make",
];
const MAX_FILE_BYTES = 200_000;
/** What one file and all files may give the drafting agent, and the run's journal keeps. */
const FILE_TEXT_LIMIT = 6000;
const JOURNAL_TEXT_LIMIT = 60_000;
const MAX_WORKFLOWS = 20;
/** The model that drafts the starter: Claude's fastest, as the starter's own helpers use. */
const DRAFTING_MODEL = { instanceId: "claudeAgent", model: "claude-haiku-5-5" };

/** A draft is a task of no task: its checks run in a container of their own on a sealed instance. */
const starterTaskIdOf = (projectId: string) => `starter-${projectId}`;

const failed = (operation: string) => (cause: unknown) =>
  new FactoryStepError({
    operation,
    detail:
      cause !== null && typeof cause === "object" && "message" in cause
        ? String(cause.message)
        : String(cause),
  });

const lastLine = (text: string) =>
  text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .pop()
    ?.slice(0, 240) ?? "";

const secondsOf = (timeout: string) => {
  const match = /^(\d+) (second|minute|hour)s?$/.exec(timeout);
  if (match === null) return 1800;
  const amount = Number(match[1]);
  return match[2] === "hour" ? amount * 3600 : match[2] === "minute" ? amount * 60 : amount;
};

export const layer = Layer.effect(
  FactoryStarterPort,
  Effect.gen(function* () {
    const store = yield* FactoryStore;
    const definitions = yield* FactoryDefinitions.FactoryDefinitions;
    const projects = yield* ProjectStore.ProjectStoreV2;
    const runner = yield* ProcessRunner;
    const adapters = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
    const containers = yield* TaskContainers;
    const settings = yield* ServerSettings.ServerSettingsService;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    const rootOf = Effect.fn("FactoryStarterPort.root")(function* (projectId: string) {
      const project = yield* projects
        .get(ProjectId.make(projectId))
        .pipe(Effect.mapError(failed("read the project")));
      if (Option.isNone(project))
        return yield* new FactoryStepError({ operation: "read the project", detail: "it is gone" });
      return project.value.workspaceRoot;
    });

    const git = (cwd: string, args: ReadonlyArray<string>) =>
      runner.run({ command: "git", args, cwd, timeout: "60 seconds" }).pipe(
        Effect.map((out) => ({
          ok: Number(out.code ?? 1) === 0,
          text: out.stdout.trim(),
          err: out.stderr.trim(),
        })),
        Effect.mapError(failed(`run git ${args[0]}`)),
      );

    const answers = (command: string, args: ReadonlyArray<string>) =>
      runner
        .run({
          command,
          args,
          timeout: "5 seconds",
          timeoutBehavior: "timedOutResult",
          outputMode: "truncate",
        })
        .pipe(
          Effect.map((out) => !out.timedOut && Number(out.code ?? 1) === 0),
          Effect.orElseSucceed(() => false),
        );

    const readText = (file: string) =>
      fileSystem.stat(file).pipe(
        Effect.flatMap((info) =>
          info.type === "File" && Number(info.size) <= MAX_FILE_BYTES
            ? fileSystem.readFileString(file).pipe(Effect.asSome)
            : Effect.succeed(Option.none<string>()),
        ),
        Effect.orElseSucceed(() => Option.none<string>()),
      );

    /** Each draft's own checkout, so one run's cleanup never removes another's. */
    const checkoutOf = (projectId: string, runId: string) =>
      path.join(containers.scratchOf(starterTaskIdOf(projectId)), `checkout-${runId}`);

    /** The branch a task would start from: the remote's default, else the checkout's own. */
    const baseOf = Effect.fn("FactoryStarterPort.base")(function* (root: string) {
      const remote = yield* git(root, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]);
      const ref = remote.ok && remote.text.length > 0 ? remote.text : "HEAD";
      const branch = remote.ok
        ? remote.text.replace(/^origin\//, "")
        : (yield* git(root, ["rev-parse", "--abbrev-ref", "HEAD"])).text;
      const commit = yield* git(root, ["rev-parse", ref]);
      if (!commit.ok)
        return yield* new FactoryStepError({
          operation: "find the base branch",
          detail: commit.err || "the repository has no commit yet",
        });
      return { branch, commit: commit.text };
    });

    return FactoryStarterPort.of({
      prepare: Effect.fn("FactoryStarterPort.prepare")(function* (p, runId) {
        // First, so a draft that fails below is still the one its run ends.
        yield* store
          .setStarter(ProjectId.make(p.projectId), runId, { kind: "run" })
          .pipe(Effect.mapError(failed("record the draft")));
        const root = yield* rootOf(p.projectId);
        const base = yield* baseOf(root);
        const folder = checkoutOf(p.projectId, runId);
        yield* fileSystem.remove(folder, { recursive: true }).pipe(Effect.ignore);
        yield* git(root, ["worktree", "prune"]);
        const added = yield* git(root, ["worktree", "add", "--detach", folder, base.commit]);
        if (!added.ok)
          return yield* new FactoryStepError({
            operation: "check out the base branch",
            detail: added.err,
          });
        const names = new Set(
          yield* fileSystem.readDirectory(folder).pipe(Effect.mapError(failed("read the project"))),
        );
        const workflows = names.has(".github")
          ? (yield* fileSystem
              .readDirectory(path.join(folder, WORKFLOWS_FOLDER))
              .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => [])))
              .filter((file) => /\.ya?ml$/.test(file))
              .toSorted()
              .slice(0, MAX_WORKFLOWS)
              .map((file) => `${WORKFLOWS_FOLDER}/${file}`)
          : [];
        const wanted = [
          ...new Set([
            ...workflows,
            ...CI_FILES,
            ...BUILD_FILES,
            ...STARTER_READ_FILES,
            "package.json",
            ...GUIDES,
            ...[...names].filter((name) => /\.(sln|slnx|csproj|fsproj)$/.test(name)),
          ]),
        ];
        const texts: Array<readonly [string, string]> = [];
        for (const file of wanted) {
          if (!file.includes("/") && !names.has(file)) continue;
          const text = yield* readText(path.join(folder, file));
          if (Option.isSome(text)) texts.push([file, text.value]);
        }
        const textOf = new Map(texts);
        const CUT = "\n[... the rest of this file is left out ...]";
        const UNREAD = "[not read: the drafting agent's reading limit was reached]";
        // The drafting agent reads at most this much; the run's journal keeps no more.
        let budget = JOURNAL_TEXT_LIMIT;
        const kept = texts.map(([file, text]): readonly [string, string] => {
          const room = Math.max(0, Math.min(FILE_TEXT_LIMIT, budget - CUT.length));
          const clipped =
            room === 0 ? UNREAD : text.length <= room ? text : `${text.slice(0, room)}${CUT}`;
          budget -= clipped.length;
          return [file, clipped];
        });
        const sealed = (yield* settings.getSettings.pipe(
          Effect.mapError(failed("read the settings")),
        )).factorySealedInstance;
        // A JavaScript project keeps the checks its package.json scripts name, as before (D55).
        const scripts = starterCheckCommands({
          packageJson: textOf.get("package.json") ?? null,
          rootFiles: new Set(STARTER_PROBED_FILES.filter((file) => names.has(file))),
          texts: new Map(
            STARTER_READ_FILES.flatMap((file) =>
              textOf.has(file) ? [[file, textOf.get(file)!] as const] : [],
            ),
          ),
          services: sealed,
          key: FactoryDefinitions.starterKeyOf(root),
        });
        const drafted: ReadonlyArray<StarterCandidate> =
          scripts === null
            ? draftChecks({ rootNames: names, texts: textOf })
            : scripts.map((command) => ({
                ...command,
                source:
                  command.name === "database"
                    ? "From the project's compose file and example environment file"
                    : "From the package.json scripts",
                tool: command.name === "database" ? null : "node",
                image: null,
              }));
        const tools: Array<string> = [];
        for (const tool of TOOLS)
          if (yield* answers("sh", ["-c", `command -v ${tool}`])) tools.push(tool);
        if (yield* answers("docker", ["version", "--format", "{{.Server.Version}}"]))
          tools.push("docker");
        const adapter = yield* adapters
          .get(ProviderInstanceId.make(DRAFTING_MODEL.instanceId))
          .pipe(Effect.option);
        const capable =
          Option.isSome(adapter) &&
          (yield* adapter.value.getCapabilities().pipe(
            Effect.map((capabilities) => capabilities.tools.supportsAgentProfiles === true),
            Effect.orElseSucceed(() => false),
          ));
        return {
          folder,
          base: `${base.branch} at ${base.commit.slice(0, 7)}`,
          rootNames: [...names].toSorted(),
          texts: kept,
          drafted,
          guides: GUIDES.filter((file) => names.has(file)),
          keepDraft: scripts !== null,
          sealed,
          tools: tools.filter((tool) => tool !== "docker"),
          docker: tools.includes("docker"),
          model: capable ? DRAFTING_MODEL : null,
        };
      }),
      tryChecks: Effect.fn("FactoryStarterPort.tryChecks")(
        function* (p, runId, prepared, checks, texts) {
          const root = yield* rootOf(p.projectId);
          yield* containers.enter({
            taskId: starterTaskIdOf(p.projectId),
            runId,
            stage: "starter",
            kind: "baseline",
            projectRoot: root,
            worktree: prepared.folder,
            readOnly: [],
          });
          const environment = Object.fromEntries(
            Object.entries(process.env).filter(([name]) => !SECRET_ENV.test(name)),
          );
          const results = [];
          for (const check of checks) {
            // Exactly the texts the owner was shown, never worked out again here.
            const runnable = texts.find((text) => text.name === check.name) ?? null;
            if (runnable === null) {
              results.push({
                name: check.name,
                passed: false,
                ran: false,
                run: check.run,
                why: prepared.docker
                  ? `It needs ${check.tool ?? "a program"}, which this instance does not have, and no image was named for it.`
                  : `It needs ${check.tool ?? "a program"}, which this instance does not have, and there is no Docker to run it in.`,
              });
              continue;
            }
            const attempt = (run: string) =>
              containers.run({
                command: run,
                cwd: prepared.folder,
                env: { ...environment, ...check.env },
                timeoutSeconds: secondsOf(check.timeout),
              });
            let run = runnable.run;
            let output = yield* attempt(run);
            // The image the project's CI pins, when the instance's own tool did not do: the owner
            // saw both texts before either ran.
            if (
              (output.timedOut || Number(output.code ?? 1) !== 0) &&
              runnable.fallback !== undefined
            ) {
              run = runnable.fallback;
              output = yield* attempt(run);
            }
            const code = output.timedOut ? null : Number(output.code ?? 1);
            results.push({
              name: check.name,
              passed: code === 0,
              ran: true,
              run,
              why:
                code === null
                  ? `It did not finish within ${check.timeout}.`
                  : code === 0
                    ? ""
                    : `It exited with ${code}: ${lastLine(`${output.stdout}\n${output.stderr}`) || "no output"}`,
            });
          }
          return results;
        },
      ),
      awaiting: Effect.fn("FactoryStarterPort.awaiting")(function* (p, runId, change) {
        yield* store
          .setStarter(
            ProjectId.make(p.projectId),
            runId,
            change === "resumed"
              ? { kind: "resumed" }
              : "failed" in change
                ? { kind: "ended", state: "failed", reason: change.failed }
                : { kind: "approval", commands: change.commands },
          )
          .pipe(Effect.mapError(failed("record the draft")));
      }),
      write: Effect.fn("FactoryStarterPort.write")(function* (p, runId, input) {
        const root = yield* rootOf(p.projectId);
        const row = yield* store
          .getProject(ProjectId.make(p.projectId))
          .pipe(Effect.mapError(failed("read the project")));
        const sealed = (yield* settings.getSettings.pipe(
          Effect.mapError(failed("read the settings")),
        )).factorySealedInstance;
        const result = yield* definitions
          .createStarter(
            {
              projectId: ProjectId.make(p.projectId),
              workspaceRoot: root,
              folder: Option.match(row, {
                onNone: () => ".factory",
                onSome: (value) => value.folder,
              }),
            },
            { actor: "factory", sessionId: null },
            undefined,
            { services: sealed, checks: input.checks, context: input.context },
          )
          .pipe(Effect.mapError(failed("store the starter setup")));
        if (!result.written)
          return yield* new FactoryStepError({
            operation: "store the starter setup",
            detail:
              result.problems.find((problem) => problem.severity === "error")?.message ??
              "the drafted setup did not pass the setup's own checks",
          });
        yield* store
          .setStarter(ProjectId.make(p.projectId), runId, {
            kind: "tried",
            failed: input.checks.failed.map((check) => ({
              name: check.name,
              source: check.source,
              ran: check.ran !== false,
              ...(check.tooLong === true ? { tooLong: true } : {}),
            })),
          })
          .pipe(Effect.mapError(failed("record the draft")));
      }),
      finish: Effect.fn("FactoryStarterPort.finish")(function* (p, end) {
        const projectId = ProjectId.make(p.projectId);
        yield* containers.remove(starterTaskIdOf(p.projectId), end.id);
        const root = yield* rootOf(p.projectId).pipe(Effect.option);
        const folder = checkoutOf(p.projectId, end.id);
        yield* fileSystem.remove(folder, { recursive: true }).pipe(Effect.ignore);
        if (Option.isSome(root)) yield* git(root.value, ["worktree", "prune"]).pipe(Effect.ignore);
        yield* store
          .setStarter(projectId, end.id, {
            kind: "ended",
            state: end.outcome === "completed" ? "done" : "failed",
            reason: end.outcome === "completed" ? null : (end.reason ?? end.outcome),
          })
          .pipe(Effect.ignore);
      }),
    });
  }),
);
