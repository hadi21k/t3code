import {
  FactoryTaskId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
} from "@t3tools/contracts";
import { FACTORY_PROJECT_PATH, readFactoryMerge } from "@t3tools/shared/factorySetupFile";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../../config.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import { ProcessRunner } from "../../processRunner.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { resolveAttachmentPath } from "../../attachmentStore.ts";
import { TaskContainers } from "../containers/TaskContainers.ts";
import { taskGitEnv, taskGitOf } from "../containers/taskGit.ts";
import { FactoryStore } from "../FactoryStore.ts";
import { FactoryTaskFiles } from "../FactoryTaskFiles.ts";
import { FactoryFileStore } from "../record/FactoryFileStore.ts";
import { FactoryRunRecord } from "../record/FactoryRunRecord.ts";
import { commitIdentityCommands, identityFromForgeUser, identityToSet } from "./commitIdentity.ts";
import { restoreTo, snapshotOf } from "./worktreeSnapshot.ts";
import {
  coordinatorStageOf,
  fixerStageOf,
  pluginSkillsOf,
  reviewModelOf,
  stageLaunchOf,
} from "./agentProfile.ts";
import { diffRangeOf, worktreePathOf } from "./FactoryChanges.ts";
import { FactoryForge, forgeOf, makeFake } from "./FactoryForge.ts";
import { evidenceNameOf, readEvidenceFile } from "./evidenceFiles.ts";
import { type EvidenceRow, FactoryRunStore } from "./FactoryRunStore.ts";
import {
  applyRunOverrides,
  filesOf,
  freezeDefinition,
  type FrozenDefinition,
  stageOf,
} from "./frozen.ts";
import {
  type BaselineRun,
  type CheckCommandResult,
  type FactoryRunPayload,
  FactoryStepError,
  FactoryStepPort,
  type KeptEvidence,
  type RevertedMerge,
} from "./FactoryStepPort.ts";
import { lowerMode } from "./factoryTask.ts";
import { cleanEntries, knowledgeBriefOf } from "../knowledge.ts";
import {
  blockerBranchesOf,
  diffBaseOf,
  remoteBaseOf,
  startedOnBlockersKey,
  startOnBlockers,
} from "../objectives/blockers.ts";
import { objectiveBriefOf } from "../objectives/objectiveRecord.ts";
import { ObjectiveStore } from "../objectives/ObjectiveStore.ts";
import { probeInstance } from "./instanceNote.ts";
import { roomOf } from "./toolRoom.ts";
import { factoryDeniedToolNames } from "./t3ToolPolicy.ts";

const TAIL_CHARS = 2_000;
/** Skills reach Claude as `factory:<name>` (tech-spec 5.7). */
const PLUGIN_MANIFEST = JSON.stringify({
  name: "factory",
  description: "Skills of this project's factory setup",
});
/** How long a pull request is left between looks (D26); a dev or test home may shorten it. */
const LOOK_EVERY = process.env.T3CODE_FACTORY_PR_LOOK_EVERY ?? "30 minutes";
/** The fake forge (layer.ts) opens pull requests with no login an agent could use. */
const FAKE_FORGE = (process.env.T3CODE_FACTORY_FAKE_FORGE ?? "").length > 0;

const fieldsOf = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {};

/** A `merge.reverted` event as the next attempt's brief reads it (D48). */
const revertedOf = (data: unknown): RevertedMerge => {
  const fields = fieldsOf(data);
  return {
    number: typeof fields.number === "number" ? fields.number : 0,
    cause: fields.cause === "ci" ? "ci" : "checks",
    names: Array.isArray(fields.names)
      ? fields.names.filter((name): name is string => typeof name === "string")
      : [],
  };
};

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const failed = (operation: string) => (cause: unknown) =>
  new FactoryStepError({
    operation,
    detail:
      cause !== null && typeof cause === "object" && "message" in cause
        ? String(cause.message)
        : String(cause),
  });

const secondsOf = (duration: string | null, fallback: number) => {
  const match = duration === null ? null : /^(\d+) (second|minute|hour)s?$/.exec(duration);
  if (match === null) return fallback;
  const amount = Number(match[1]);
  return match[2] === "hour" ? amount * 3600 : match[2] === "minute" ? amount * 60 : amount;
};

/** The secret-bearing variables a repository's check command must not read (tech-spec 11). */
export const SECRET_ENV = /^(T3CODE_|ANTHROPIC_|OPENAI_|CLAUDE_CODE_OAUTH|GH_TOKEN$|GITHUB_TOKEN$)/;

export const layer = Layer.effect(
  FactoryStepPort,
  Effect.gen(function* () {
    const store = yield* FactoryStore;
    const runs = yield* FactoryRunStore;
    const realForge = yield* FactoryForge;
    // A benchmark's runs keep their pull requests here, in memory: nothing leaves the server (D44).
    const localForge = yield* makeFake(null);
    const forges = { real: realForge, local: localForge };
    const runner = yield* ProcessRunner;
    const taskFiles = yield* FactoryTaskFiles;
    const settings = yield* ServerSettings.ServerSettingsService;
    const config = yield* ServerConfig.ServerConfig;
    const projects = yield* ProjectStore.ProjectStoreV2;
    const adapters = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
    const containers = yield* TaskContainers;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const record = yield* FactoryRunRecord;
    const objectives = yield* ObjectiveStore;
    const files = yield* FactoryFileStore;
    const factoryHome = path.join(config.stateDir, "factory");
    /** The run record is kept beside the run (D40); a failure to keep it never fails a stage. */
    const keep = <E>(what: string, effect: Effect.Effect<unknown, E>) =>
      effect.pipe(
        Effect.asVoid,
        Effect.catchCause((cause) =>
          Effect.logWarning(`The factory could not record ${what}`, { cause }),
        ),
      );
    const headOf = (cwd: string) =>
      runner.run({ command: "git", args: ["rev-parse", "HEAD"], cwd }).pipe(
        Effect.map((out) => (Number(out.code ?? 1) === 0 ? out.stdout.trim() : null)),
        Effect.orElseSucceed(() => null),
      );
    const nowIso = Effect.map(DateTime.now, DateTime.formatIso);
    /**
     * Git run by the server in a task's worktree: through the folders the server made, never the
     * `.git` pointer the task may have changed (D49), and with no hook or monitor of the task's.
     */
    const serverGit = Effect.fn("FactoryStepPort.serverGit")(function* (
      p: FactoryRunPayload,
      worktree: string,
      operation: string,
    ) {
      const taskGit = yield* taskGitOf(yield* rootOf(p), worktree).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
        Effect.orElseSucceed(() => null),
      );
      // Without the folders the server made, git would follow a pointer the task may have
      // written, and a config of its choosing could run commands here.
      if (taskGit === null) {
        return yield* new FactoryStepError({
          operation,
          detail: "the project's repository does not list the task's worktree",
        });
      }
      return (args: ReadonlyArray<string>) =>
        runner
          .run({
            command: "git",
            args: ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args],
            cwd: worktree,
            env: taskGitEnv(taskGit, worktree),
          })
          .pipe(
            Effect.mapError(failed(operation)),
            Effect.flatMap((out) =>
              Number(out.code ?? 1) === 0
                ? Effect.succeed(out.stdout)
                : Effect.fail(
                    new FactoryStepError({
                      operation,
                      detail: out.stderr.trim() || `git ${args[0]} exited ${String(out.code)}`,
                    }),
                  ),
            ),
          );
    });

    const frozenOf = Effect.fn("FactoryStepPort.frozen")(function* (
      projectId: string,
      hash: string,
    ) {
      const files = yield* runs
        .definitionFiles(ProjectId.make(projectId), hash)
        .pipe(Effect.mapError(failed("read the pinned setup")));
      if (Option.isNone(files)) {
        return yield* new FactoryStepError({
          operation: "read the pinned setup",
          detail: `version ${hash.slice(0, 8)} was not kept`,
        });
      }
      return {
        files: filesOf(files.value),
        definition: yield* Effect.try({
          try: () => freezeDefinition(filesOf(files.value)),
          catch: failed("read the pinned setup"),
        }),
      };
    });

    /** The project's own checkout, whose git store the task's worktree belongs to. */
    const rootOf = Effect.fn("FactoryStepPort.rootOf")(function* (p: FactoryRunPayload) {
      const project = yield* projects.get(ProjectId.make(p.projectId)).pipe(
        Effect.mapError(failed("read the project")),
        // Also read from a run's body, where the engine reads integers as BigInt; its steps do not.
        Effect.provideService(SqlClient.SafeIntegers, false),
      );
      if (Option.isNone(project)) {
        return yield* new FactoryStepError({ operation: "read the project", detail: "it is gone" });
      }
      return project.value.workspaceRoot;
    });

    const supportsProfiles = Effect.fn("FactoryStepPort.supportsProfiles")(function* (
      instanceId: string,
    ) {
      const adapter = yield* adapters.get(ProviderInstanceId.make(instanceId)).pipe(Effect.option);
      if (Option.isNone(adapter)) return false;
      const capabilities = yield* adapter.value.getCapabilities().pipe(Effect.option);
      return Option.isSome(capabilities) && capabilities.value.tools.supportsAgentProfiles === true;
    });

    /**
     * Claude's launch enters the task's container by its folder; no other provider's does, and
     * neither does Claude set to a script, which the SDK runs through node directly.
     */
    const entersContainers = Effect.fn("FactoryStepPort.entersContainers")(function* (
      instanceId: string | null,
      instances: Readonly<Record<string, { readonly config?: unknown }>>,
    ) {
      if (instanceId === null) return false;
      const adapter = yield* adapters.get(ProviderInstanceId.make(instanceId)).pipe(Effect.option);
      if (Option.isNone(adapter)) return false;
      if (adapter.value.driver !== ProviderDriverKind.make("claudeAgent")) return false;
      const config = instances[instanceId]?.config;
      const binary =
        config !== null && typeof config === "object" && "binaryPath" in config
          ? config.binaryPath
          : undefined;
      return !(typeof binary === "string" && /\.(m?js|jsx|tsx?)$/.test(binary.trim()));
    });

    /** Copies the agent's skills from the pinned version into a plugin folder outside the repository. */
    const pluginFolder = Effect.fn("FactoryStepPort.pluginFolder")(function* (
      hash: string,
      agent: string,
      files: ReadonlyArray<{ readonly path: string; readonly bytes: Uint8Array }>,
      skills: ReadonlyArray<string>,
    ) {
      if (skills.length === 0) return null;
      const root = path.join(factoryHome, "plugins", hash.slice(0, 16), agent);
      yield* fileSystem.makeDirectory(path.join(root, ".claude-plugin"), { recursive: true });
      yield* fileSystem.writeFileString(
        path.join(root, ".claude-plugin", "plugin.json"),
        PLUGIN_MANIFEST,
      );
      for (const file of files) {
        const [top, skill, ...rest] = file.path.split("/");
        if (top !== "skills" || skill === undefined || !skills.includes(skill) || rest.length === 0)
          continue;
        const target = path.join(root, "skills", skill, ...rest);
        yield* fileSystem.makeDirectory(path.dirname(target), { recursive: true });
        yield* fileSystem.writeFile(target, file.bytes);
      }
      return root;
    });

    /** Runs a check's commands in `cwd`, one after another, keeping each one's log. */
    const runCommands = Effect.fn("FactoryStepPort.runCommands")(function* (
      commands: FrozenDefinition["checks"][string],
      cwd: string,
      logs: string,
      prefix: string,
    ) {
      yield* fileSystem
        .makeDirectory(logs, { recursive: true })
        .pipe(Effect.mapError(failed("keep the check logs")));
      const environment = Object.fromEntries(
        Object.entries(process.env).filter(([name]) => !SECRET_ENV.test(name)),
      );
      const windows = (yield* HostProcess.Platform) === "win32";
      const results: Array<CheckCommandResult> = [];
      for (const command of commands) {
        const started = yield* Clock.currentTimeMillis;
        const output = windows
          ? yield* runner
              .run({
                command: "cmd",
                args: ["/c", command.run],
                cwd: command.cwd === null ? cwd : path.join(cwd, command.cwd),
                env: { ...environment, ...command.env },
                extendEnv: false,
                timeout: `${secondsOf(command.timeout, 600)} seconds`,
                timeoutBehavior: "timedOutResult",
                outputMode: "truncate",
              })
              .pipe(Effect.mapError(failed(`run the check command ${command.name}`)))
          : // In the task's container when it has one (D49), on the server otherwise.
            yield* containers.run({
              command: command.run,
              cwd: command.cwd === null ? cwd : path.join(cwd, command.cwd),
              env: { ...environment, ...command.env },
              timeoutSeconds: secondsOf(command.timeout, 600),
            });
        const text = `${output.stdout}${output.stderr.length === 0 ? "" : `\n${output.stderr}`}`;
        const logPath = path.join(logs, `${prefix}-${command.name}.log`);
        yield* fileSystem
          .writeFileString(logPath, text)
          .pipe(Effect.mapError(failed("keep a check log")));
        results.push({
          name: command.name,
          required: command.required,
          exitCode: output.timedOut ? null : Number(output.code ?? 1),
          durationMs: (yield* Clock.currentTimeMillis) - started,
          logPath,
          tail: text.slice(-TAIL_CHARS),
        });
      }
      return results;
    });

    /**
     * Who the factory's commits are by (D39): the instance's setting, else the forge login,
     * which is saved as the setting so the owner sees and can change it. Null when neither names
     * anyone; the worktree then keeps git's own identity, or the fallback when git has none.
     */
    const commitIdentity = Effect.fn("FactoryStepPort.commitIdentity")(function* (
      readOnly: boolean,
    ) {
      const current = yield* settings.getSettings.pipe(
        Effect.mapError(failed("read the settings")),
      );
      const typed = { name: current.factoryCommitName, email: current.factoryCommitEmail };
      if (typed.name.length > 0 && typed.email.length > 0) return typed;
      // What the owner typed stays; the forge login, then git in the worktree, fill the rest.
      const partial = typed.name.length > 0 || typed.email.length > 0 ? typed : null;
      if (FAKE_FORGE || readOnly) return partial;
      const login = yield* runner
        .run({ command: "gh", args: ["api", "user"], timeout: "20 seconds" })
        .pipe(Effect.option);
      if (Option.isNone(login) || Number(login.value.code ?? 1) !== 0) return partial;
      const found = identityFromForgeUser(Option.getOrNull(decodeJson(login.value.stdout)));
      if (found === null) return partial;
      const filled = {
        name: typed.name.length > 0 ? typed.name : found.name,
        email: typed.email.length > 0 ? typed.email : found.email,
      };
      yield* settings
        .updateSettings({ factoryCommitName: filled.name, factoryCommitEmail: filled.email })
        .pipe(Effect.mapError(failed("save the commit author")));
      return filled;
    });

    /**
     * The check's commands on a commit of the base branch: the one the task's branch started from
     * (D39), or `at`, a commit a merge put there (D48), fetched first since the forge made it.
     */
    const checksOnBase = Effect.fn("FactoryStepPort.checksOnBase")(function* (
      p: FactoryRunPayload,
      runId: string,
      worktree: string,
      check: string,
      definition: FrozenDefinition,
      baseBranch: string,
      at: string | null,
    ) {
      const root = yield* rootOf(p);
      // The worktree's own `.git` pointer is the task's to change; git here reads the folders
      // the server made (D49), and makes and removes checkouts from the project itself.
      const taskGit = yield* taskGitOf(root, worktree).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
        Effect.orElseSucceed(() => null),
      );
      const git = (args: ReadonlyArray<string>, inWorktree = true) =>
        runner
          .run({
            command: "git",
            args,
            cwd: inWorktree ? worktree : root,
            ...(inWorktree && taskGit !== null ? { env: taskGitEnv(taskGit, worktree) } : {}),
          })
          .pipe(Effect.mapError(failed(`run git ${args[0]}`)));
      let commit: string;
      if (at === null) {
        const found = yield* git(["merge-base", "HEAD", baseBranch]);
        commit = found.stdout.trim();
        if (Number(found.code ?? 1) !== 0 || commit.length === 0) {
          return yield* new FactoryStepError({
            operation: "find the base commit",
            detail: found.stderr.trim() || `no common commit with ${baseBranch}`,
          });
        }
      } else {
        commit = at;
        const fetched = yield* git(["fetch", "--quiet", "origin", baseBranch], false);
        if (Number(fetched.code ?? 1) !== 0) {
          return yield* new FactoryStepError({
            operation: "fetch the base branch",
            detail: fetched.stderr.trim(),
          });
        }
      }
      // Once per base commit, command set and check, whichever task asks first.
      const cached = path.join(
        factoryHome,
        "baselines",
        p.projectId,
        // `v2`: results kept before a base failure could count as unknown are not reused.
        `v2-${commit}-${definition.commandsHash.slice(0, 16)}-${check}.json`,
      );
      const kept = yield* fileSystem.readFileString(cached).pipe(Effect.option);
      const parsed = Option.flatMap(kept, decodeJson);
      if (Option.isSome(parsed)) return parsed.value as BaselineRun;
      // A checkout of its own: the task's worktree is never moved off its branch. It sits in the
      // task's own folder, which its container holds (D49).
      const folder = path.join(containers.scratchOf(p.taskId), "baselines", `${runId}-${check}`);
      yield* containers.enter({
        taskId: p.taskId,
        local: p.bench !== undefined,
        runId,
        stage: check,
        kind: "baseline",
        projectRoot: root,
        worktree,
        readOnly: [],
      });
      yield* fileSystem
        .remove(folder, { recursive: true })
        .pipe(Effect.orElseSucceed(() => undefined));
      yield* git(["worktree", "prune"], false);
      const added = yield* git(["worktree", "add", "--detach", folder, commit], false);
      if (Number(added.code ?? 1) !== 0) {
        return yield* new FactoryStepError({
          operation: "check out the base commit",
          detail: added.stderr.trim(),
        });
      }
      const commands = yield* runCommands(
        definition.checks[check] ?? [],
        folder,
        path.join(factoryHome, "logs", p.taskId, runId),
        `baseline-${commit.slice(0, 12)}`,
      ).pipe(
        Effect.ensuring(git(["worktree", "remove", "--force", folder], false).pipe(Effect.ignore)),
      );
      yield* keep(
        "the base check runs",
        record.recordChecks({
          taskId: p.taskId,
          runId,
          step: `baseline:${check}:${commit.slice(0, 12)}`,
          commit,
          onBase: true,
          commands,
        }),
      );
      const run: BaselineRun = { commit, commands };
      yield* fileSystem.makeDirectory(path.dirname(cached), { recursive: true }).pipe(
        Effect.andThen(encodeJson(run)),
        Effect.flatMap((text) => fileSystem.writeFileString(cached, text)),
        Effect.mapError(failed("keep the base run")),
      );
      return run;
    });

    return FactoryStepPort.of({
      definition: Effect.fn("FactoryStepPort.definition")(function* (p) {
        return applyRunOverrides(
          (yield* frozenOf(p.projectId, p.definitionHash)).definition,
          p.overrides,
        );
      }),
      setup: Effect.fn("FactoryStepPort.setup")(function* (p) {
        const task = yield* store
          .getTask(FactoryTaskId.make(p.taskId))
          .pipe(Effect.mapError(failed("read the task")));
        const project = yield* store
          .getProject(ProjectId.make(p.projectId))
          .pipe(Effect.mapError(failed("read the project")));
        if (Option.isNone(task) || Option.isNone(project)) {
          return yield* new FactoryStepError({
            operation: "read the task",
            detail: "it no longer exists",
          });
        }
        const current = yield* settings.getSettings.pipe(
          Effect.mapError(failed("read the settings")),
        );
        const projectRow = yield* projects
          .get(ProjectId.make(p.projectId))
          .pipe(Effect.mapError(failed("read the project")));
        const workspaceRoot = Option.match(projectRow, {
          onNone: () => null,
          onSome: (row) => row.workspaceRoot,
        });
        const { definition } = yield* frozenOf(p.projectId, p.definitionHash);
        const approved = yield* runs
          .approvedCommands(ProjectId.make(p.projectId))
          .pipe(Effect.mapError(failed("read approved commands")));
        const context =
          workspaceRoot === null
            ? []
            : yield* Effect.forEach(definition.context, (file) =>
                fileSystem.readFileString(path.join(workspaceRoot, file)).pipe(
                  Effect.map((text) => [{ path: file, text }]),
                  Effect.orElseSucceed(() => []),
                ),
              ).pipe(Effect.map((all) => all.flat()));
        const key = `${project.value.taskPrefix}-${task.value.number}`;
        return {
          key,
          number: task.value.number,
          title: task.value.title,
          description: task.value.description,
          criteria: task.value.criteria.map((criterion) => ({
            id: criterion.id,
            text: criterion.text,
          })),
          baseBranch: task.value.baseBranch,
          branch: `factory/${key.toLowerCase()}-a${p.attempt}`,
          // An organization's managed cap holds over the instance's own; threads above it are refused.
          cap: lowerMode(
            current.factorySealedInstance ? "full-access" : "auto",
            settings.managedPolicy?.limits?.maxRuntimeMode ?? "full-access",
          ),
          poolSize: current.factoryMaxConcurrentRuns,
          enabledGates: task.value.extraGates,
          commandsApproved: approved === definition.commandsHash,
          sealed: current.factorySealedInstance,
          attachments: task.value.attachments,
          context,
          lookEvery: LOOK_EVERY,
          commitIdentity: yield* commitIdentity(p.bench !== undefined),
          reverted: yield* runs
            .lastRunEvent(FactoryTaskId.make(p.taskId), ["merge.reverted"], true)
            .pipe(
              Effect.map(
                Option.flatMap((found) =>
                  fieldsOf(found.data).merged === true
                    ? Option.some(revertedOf(found.data))
                    : Option.none(),
                ),
              ),
              Effect.map(Option.getOrNull),
              Effect.mapError(failed("read the task's last revert")),
            ),
        };
      }),
      event: Effect.fn("FactoryStepPort.event")(function* (p, runId, step, write) {
        yield* runs
          .appendEvent(FactoryTaskId.make(p.taskId), runId, {
            kind: write.kind,
            actor: write.actor,
            data: write.data,
            dedupeKey: `run:${runId}:${step}`,
          })
          .pipe(Effect.mapError(failed("record an event")));
      }),
      launch: Effect.fn("FactoryStepPort.launch")(function* (
        p,
        definition,
        stageName,
        setup,
        role = "stage",
        options,
      ) {
        const named = stageOf(definition, stageName);
        const stage =
          role === "coordinator"
            ? coordinatorStageOf(definition)
            : role === "fixer" && named !== undefined
              ? fixerStageOf(definition, named)
              : named;
        const agent = definition.agents[stage?.agent ?? ""];
        if (stage === undefined) {
          return yield* new FactoryStepError({
            operation: "start a stage",
            detail: `no stage ${stageName}`,
          });
        }
        const current = yield* settings.getSettings.pipe(
          Effect.mapError(failed("read the settings")),
        );
        const projectServers = Object.entries(
          current.projectSettingsOverrides[ProjectId.make(p.projectId)]?.mcpServers ?? {},
        )
          .filter(([, server]) => server !== null)
          .map(([name]) => name);
        const projectRow = yield* projects
          .get(ProjectId.make(p.projectId))
          .pipe(Effect.mapError(failed("read the project")));
        const defaultInstance = Option.match(projectRow, {
          onNone: () => null,
          onSome: (row) => row.defaultModelSelection?.instanceId ?? null,
        });
        const byRisk =
          role === "stage" && stage !== undefined
            ? reviewModelOf(definition, stage, options?.risk)
            : null;
        const instanceId =
          byRisk?.instanceId ??
          agent?.model?.instanceId ??
          definition.defaults.model?.instanceId ??
          defaultInstance;
        const supported = instanceId === null ? false : yield* supportsProfiles(instanceId);
        const { files } = yield* frozenOf(p.projectId, p.definitionHash);
        const pluginDir =
          agent === undefined
            ? null
            : yield* pluginFolder(
                p.definitionHash,
                agent.name,
                files,
                pluginSkillsOf(definition, agent),
              ).pipe(Effect.mapError(failed("prepare the agent's skills")));
        const instanceServers = [
          ...new Set([...Object.keys(current.mcpServers), ...projectServers]),
        ];
        const launch = stageLaunchOf({
          definition,
          stage,
          pluginDir,
          role,
          risk: options?.risk ?? null,
          local: p.bench !== undefined,
          instance: {
            cap: setup.cap,
            mcpServers: instanceServers,
            supportsProfiles: () => supported,
            deniedTools: factoryDeniedToolNames(),
            room: roomOf(
              current.projectSettingsOverrides[ProjectId.make(p.projectId)]?.factoryTools,
            ),
          },
        });
        // A sealed instance runs every agent of a task in the task's container (D49); a provider
        // that would run on the server instead is refused, never run uncontained.
        if (
          launch.blocked === null &&
          current.factorySealedInstance &&
          !(yield* entersContainers(
            launch.model?.instanceId ?? instanceId,
            current.providerInstances,
          ))
        ) {
          return {
            ...launch,
            blocked:
              "On this sealed instance each factory task runs in a container of its own, which only Claude stages enter, with Claude as a program rather than a script. Pick a Claude model for this agent, or set Claude's program in Providers.",
          };
        }
        // The coordinator only reads the record; a stage that does the work gets the note.
        if (role === "coordinator" || launch.blocked !== null) return launch;
        const stageFiles = yield* taskFiles.forStage(setup.attachments ?? []);
        const knowledge = yield* (
          p.bench === undefined
            ? store.receiveKnowledge(ProjectId.make(p.projectId))
            : store.knowledge(ProjectId.make(p.projectId))
        ).pipe(Effect.mapError(failed("read the project's knowledge")));
        const objective = yield* objectiveBriefOf(
          { objectives, store },
          FactoryTaskId.make(p.taskId),
        ).pipe(Effect.mapError(failed("read the task's objective")));
        const probed = yield* probeInstance(runner, {
          runtimeMode: launch.runtimeMode,
          fakeForge: FAKE_FORGE || p.bench !== undefined,
        });
        return {
          ...launch,
          knowledge: knowledgeBriefOf(knowledge),
          ...(objective === null ? {} : { objective }),
          instanceNote:
            launch.toolNote === undefined || launch.toolNote === null
              ? probed
              : `${probed}\n${launch.toolNote}`,
          ...(stageFiles.images.length === 0 ? {} : { attachments: stageFiles.images }),
          ...(stageFiles.files.length === 0 ? {} : { files: stageFiles.files }),
        };
      }),
      prepareWorktree: Effect.fn("FactoryStepPort.prepareWorktree")(function* (p, setup) {
        const project = yield* projects
          .get(ProjectId.make(p.projectId))
          .pipe(Effect.mapError(failed("read the project")));
        if (Option.isNone(project)) {
          return yield* new FactoryStepError({
            operation: "make the worktree",
            detail: "the project is gone",
          });
        }
        const root = project.value.workspaceRoot;
        if (diffRangeOf(setup.baseBranch, setup.branch) === null) {
          return yield* new FactoryStepError({
            operation: "make the worktree",
            detail: `the base branch ${setup.baseBranch} is not a plain branch name`,
          });
        }
        const target = worktreePathOf(path, config.worktreesDir, {
          root,
          projectId: p.projectId,
          branch: setup.branch,
        });
        const git = (args: ReadonlyArray<string>) =>
          runner
            .run({ command: "git", args, cwd: root })
            .pipe(Effect.mapError(failed(`run git ${args[0]}`)));
        // A task of an objective starts on the work of the tasks it waits on (D47).
        const blockers = yield* blockerBranchesOf(store, FactoryTaskId.make(p.taskId)).pipe(
          Effect.mapError(failed("read the tasks it waits on")),
        );
        const startedKey = startedOnBlockersKey(setup.branch);
        if (
          !(yield* fileSystem
            .exists(path.join(target, ".git"))
            .pipe(Effect.orElseSucceed(() => false)))
        ) {
          const branch = yield* git([
            "rev-parse",
            "--verify",
            "--quiet",
            `refs/heads/${setup.branch}`,
          ]);
          const fresh = Number(branch.code ?? 1) !== 0;
          const remoteBase =
            fresh && blockers.length > 0
              ? yield* remoteBaseOf(runner, root, setup.baseBranch)
              : null;
          // Set first: a branch made from the remote's base must never get its blockers merged in.
          if (remoteBase !== null) yield* git(["config", startedKey, remoteBase]);
          const added = yield* git(
            fresh
              ? ["worktree", "add", "-b", setup.branch, target, remoteBase ?? setup.baseBranch]
              : ["worktree", "add", target, setup.branch],
          );
          if (Number(added.code ?? 1) !== 0) {
            return yield* new FactoryStepError({
              operation: "make the worktree",
              detail: added.stderr.trim(),
            });
          }
          // The pull request opens against the task's base, which T3 reads from this key.
          yield* git(["config", `branch.${setup.branch}.t3-merge-base`, setup.baseBranch]);
        }
        if (blockers.length > 0) {
          // Unset until the blockers' branches merged in, so a retry after a failure does it again.
          const started = yield* git(["config", "--get", startedKey]);
          if (Number(started.code ?? 1) !== 0) {
            const value = (key: string) =>
              git(["config", "--get", key]).pipe(
                Effect.map((out) => (Number(out.code ?? 1) === 0 ? out.stdout.trim() : "")),
              );
            const own = { name: yield* value("user.name"), email: yield* value("user.email") };
            const merged = yield* startOnBlockers(
              runner,
              target,
              blockers,
              identityToSet(setup.commitIdentity ?? null, own) ?? own,
            ).pipe(Effect.mapError(failed("start on the tasks it waits on")));
            if (merged.stopped !== null) {
              return yield* new FactoryStepError({
                operation: "start on the tasks it waits on",
                detail:
                  merged.stopped.why === "missing"
                    ? `the branch of ${merged.stopped.branch}, which this task waits on, is not in the repository`
                    : `the work of ${merged.stopped.branch} does not merge cleanly with the others it waits on`,
              });
            }
            yield* git(["config", startedKey, "merged"]);
          }
        }
        return target;
      }),
      identify: Effect.fn("FactoryStepPort.identify")(function* (worktree, identity) {
        const git = (args: ReadonlyArray<string>) =>
          runner
            .run({ command: "git", args, cwd: worktree })
            .pipe(Effect.mapError(failed(`run git ${args[0]}`)));
        const value = (key: string) =>
          git(["config", key]).pipe(
            Effect.map((out) => (Number(out.code ?? 1) === 0 ? out.stdout.trim() : "")),
          );
        const chosen = identityToSet(identity, {
          name: yield* value("user.name"),
          email: yield* value("user.email"),
        });
        if (chosen === null) return;
        for (const args of commitIdentityCommands(chosen)) {
          const set = yield* git(args);
          if (Number(set.code ?? 1) !== 0) {
            return yield* new FactoryStepError({
              operation: "set the commit author",
              detail: set.stderr.trim(),
            });
          }
        }
      }),
      saveKnowledge: Effect.fn("FactoryStepPort.saveKnowledge")(function* (p, runId, step, input) {
        const entries = cleanEntries(input.entries);
        // A benchmark never changes the project's knowledge, which production runs read (D44).
        if (entries.length === 0 || p.bench !== undefined) return;
        const { removed } = yield* store
          .saveKnowledge({
            projectId: ProjectId.make(p.projectId),
            entries,
            source: { kind: "agent", task: input.task, stage: input.stage },
          })
          .pipe(Effect.mapError(failed("save the project's knowledge")));
        yield* runs
          .appendEvent(FactoryTaskId.make(p.taskId), runId, {
            kind: "knowledge.saved",
            actor: "agent",
            data: { stage: input.stage, topics: entries.map((entry) => entry.topic), removed },
            dedupeKey: `run:${runId}:${step}`,
          })
          .pipe(Effect.mapError(failed("record an event")));
      }),
      recordStage: Effect.fn("FactoryStepPort.recordStage")(function* (p, runId, step, result) {
        const startedAt = yield* record
          .stageStart(runId, result.stage, result.iteration)
          .pipe(Effect.orElseSucceed(() => null));
        yield* runs
          .recordStage(
            FactoryTaskId.make(p.taskId),
            runId,
            step,
            result,
            startedAt ?? (yield* nowIso),
          )
          .pipe(Effect.mapError(failed("record a stage result")));
        yield* keep("the run", record.sweep(p.taskId, runId));
      }),
      runChecks: Effect.fn("FactoryStepPort.runChecks")(
        function* (p, runId, step, worktree, check, definition) {
          yield* containers.enter({
            taskId: p.taskId,
            local: p.bench !== undefined,
            runId,
            stage: check,
            kind: "check",
            projectRoot: yield* rootOf(p),
            worktree,
            readOnly: [],
          });
          const results = yield* runCommands(
            definition.checks[check] ?? [],
            worktree,
            path.join(factoryHome, "logs", p.taskId, runId),
            step.replaceAll(":", "-"),
          );
          yield* keep(
            "the check runs",
            record.recordChecks({
              taskId: p.taskId,
              runId,
              step,
              commit: yield* headOf(worktree),
              onBase: false,
              commands: results,
            }),
          );
          const passed = results.every((result) => !result.required || result.exitCode === 0);
          return { outcome: passed ? ("pass" as const) : ("fail" as const), commands: results };
        },
      ),
      baselineChecks: Effect.fn("FactoryStepPort.baselineChecks")(
        (p, runId, worktree, check, definition, baseBranch) =>
          checksOnBase(p, runId, worktree, check, definition, baseBranch, null),
      ),
      checksAt: Effect.fn("FactoryStepPort.checksAt")(
        (p, runId, worktree, check, definition, baseBranch, commit) =>
          checksOnBase(p, runId, worktree, check, definition, baseBranch, commit),
      ),
      followUp: Effect.fn("FactoryStepPort.followUp")(function* (p, input) {
        // A benchmark's run adds nothing to the board (D44).
        if (p.bench !== undefined) return "";
        const project = yield* store
          .getProject(ProjectId.make(p.projectId))
          .pipe(Effect.mapError(failed("read the project")));
        const task = yield* store
          .getTask(FactoryTaskId.make(p.taskId))
          .pipe(Effect.mapError(failed("read the task")));
        if (Option.isNone(project) || Option.isNone(task)) {
          return yield* new FactoryStepError({
            operation: "add a follow-up task",
            detail: "the project or task is gone",
          });
        }
        const title = `Fix the check "${input.name}", which fails on ${task.value.baseBranch}`;
        const tasks = yield* store
          .listBoardTasks(ProjectId.make(p.projectId))
          .pipe(Effect.mapError(failed("read the board")));
        const open = tasks.find(
          (entry) =>
            entry.title === title && entry.state !== "archived" && entry.finishedAt === null,
        );
        const keyOf = (number: number) => `${project.value.taskPrefix}-${number}`;
        if (open !== undefined) return keyOf(open.number);
        const requestId = `factory:follow-up:${p.projectId}:${input.name}:${input.baseCommit}`;
        const created = yield* store
          .createTask(
            {
              projectId: ProjectId.make(p.projectId),
              title,
              description: [
                `The check command "${input.name}" fails on ${task.value.baseBranch} (commit ${input.baseCommit.slice(0, 12)}), before any task changes it. Make it pass.`,
                "",
                "Last lines of its output:",
                "",
                "```",
                input.tail.trimEnd().split("\n").slice(-30).join("\n"),
                "```",
              ].join("\n"),
              criteria: [{ id: "AC1", text: `The check command "${input.name}" passes.` }],
              priority: "normal",
              labels: [],
              attachments: [],
              repository: task.value.repository,
              baseBranch: task.value.baseBranch,
              state: "backlog",
            },
            () => ({
              kind: "task.created",
              actor: "factory",
              data: { title, criteriaIssued: 1, from: keyOf(task.value.number) },
              dedupeKey: `run:${requestId}`,
            }),
            { requestId, method: "factory.follow-up", sessionId: "factory", payload: input },
            (row) => ({ number: row.number }),
          )
          .pipe(Effect.mapError(failed("add a follow-up task")));
        return keyOf(created.task.number);
      }),
      approval: Effect.fn("FactoryStepPort.approval")(function* (runId, question) {
        const row = yield* runs
          .approval(runId, question)
          .pipe(Effect.mapError(failed("read an answer")));
        return Option.match(row, {
          onNone: () => null,
          onSome: (found) => ({
            decision: found.decision,
            comment: found.comment,
            by: found.label,
          }),
        });
      }),
      openPullRequest: Effect.fn("FactoryStepPort.openPullRequest")(function* (p, runId, input) {
        const previous = yield* runs
          .lastRunEvent(FactoryTaskId.make(p.taskId), ["pr.opened"])
          .pipe(Effect.mapError(failed("read the pull request")));
        const existing = Option.flatMap(previous, (found) => {
          const data = found.data as { readonly number?: number; readonly url?: string };
          return data.number === undefined || data.url === undefined
            ? Option.none()
            : Option.some({ number: data.number, url: data.url, commit: null, pushed: false });
        });
        // The server commits and pushes here with git; nothing of the task may run meanwhile or
        // have pointed the worktree at git folders of its choosing (D49).
        yield* containers.secure(p.taskId, yield* rootOf(p), input.worktree);
        return yield* forgeOf(p.bench, forges).open({
          projectId: ProjectId.make(p.projectId),
          actionId: `factory:${runId}:pr:${input.round}`,
          round: input.round,
          worktree: input.worktree,
          branch: input.branch,
          baseBranch: input.baseBranch,
          title: input.title,
          body: input.body,
          draft: input.draft,
          existing: input.round === 0 ? null : Option.getOrNull(existing),
        });
      }),
      lookPullRequest: Effect.fn("FactoryStepPort.lookPullRequest")(
        function* (p, pullRequest, seen) {
          const look = yield* forgeOf(p.bench, forges).look(
            ProjectId.make(p.projectId),
            pullRequest,
            seen,
          );
          yield* keep(
            "the pull request",
            record.recordPullRequest({
              taskId: p.taskId,
              step: "pr",
              number: pullRequest.number,
              look,
            }),
          );
          return look;
        },
      ),
      runEnded: Effect.fn("FactoryStepPort.runEnded")(function* (p, end) {
        const taskId = FactoryTaskId.make(p.taskId);
        const event = {
          kind: "run.ended",
          actor: "engine" as const,
          data: { runId: end.id, outcome: end.outcome, reason: end.reason ?? null },
          dedupeKey: `run:${end.id}:end`,
        };
        // A run cancelled after its merge (D48) only stops watching the base: the task is merged.
        const merged =
          end.outcome === "cancelled" &&
          Option.isSome(
            yield* runs
              .lastRunEvent(taskId, ["pr.opened", "pr.merged", "pr.closed"])
              .pipe(
                Effect.map(Option.filter((found) => found.kind === "pr.merged")),
                Effect.mapError(failed("read the run's pull request")),
              ),
          );
        // A watch cut short says so, so the task never shows as still watching.
        const watch = merged
          ? yield* runs
              .lastRunEvent(taskId, ["merge.watching", "merge.watched"])
              .pipe(Effect.mapError(failed("read the run's watch")))
          : Option.none();
        if (Option.isSome(watch) && watch.value.kind === "merge.watching") {
          yield* runs
            .appendEvent(taskId, end.id, {
              kind: "merge.watched",
              actor: "engine",
              data: { ...fieldsOf(watch.value.data), after: "unknown", unsure: "stopped" },
              dedupeKey: `run:${end.id}:watch-stopped`,
            })
            .pipe(Effect.mapError(failed("record the stopped watch")));
        }
        if (end.outcome === "cancelled" && !merged) {
          // A cancel from the Workflows page or the CLI returns the task as the factory's would.
          yield* runs
            .returnToBacklog(taskId, end.id, {
              kind: "run.cancelled",
              actor: "engine",
              data: { runId: end.id, reason: end.reason ?? null },
              dedupeKey: `run:${end.id}:cancelled`,
            })
            .pipe(Effect.mapError(failed("return the task to the backlog")));
        }
        // The factory reverted its own merge (D48): the task goes back to Ready for rework.
        const reverted =
          end.outcome === "completed"
            ? yield* runs
                .lastRunEvent(taskId, ["merge.reverted"])
                .pipe(Effect.mapError(failed("read the run's revert")))
            : Option.none();
        // Only a merged revert took the change off the base; an open one leaves it for the owner.
        if (Option.isSome(reverted) && fieldsOf(reverted.value.data).merged === true) {
          yield* runs
            .returnToBacklog(
              taskId,
              end.id,
              {
                kind: "task.rework",
                actor: "engine",
                data: { runId: end.id, ...fieldsOf(reverted.value.data) },
                dedupeKey: `run:${end.id}:rework`,
              },
              "ready",
            )
            .pipe(Effect.mapError(failed("return the task for rework")));
        }
        yield* runs
          .finishTask(taskId, end.id, event)
          .pipe(Effect.mapError(failed("record the run's end")));
        yield* keep("the run", record.sweep(p.taskId, end.id));
        // The run is over: its container goes; the worktree stays where the task keeps it.
        yield* containers.remove(p.taskId, end.id);
      }),
      isolate: Effect.fn("FactoryStepPort.isolate")(
        function* (p, runId, stage, kind, worktree, setup) {
          // Made here, so the engine never makes it, root-owned, for the mount.
          yield* fileSystem
            .makeDirectory(path.join(factoryHome, "plugins"), { recursive: true })
            .pipe(Effect.mapError(failed("make the skills folder")));
          // Every stage's container gets all the task's files: whichever stage makes it first.
          const files = (setup.attachments ?? []).flatMap((attachment) => {
            const stored = resolveAttachmentPath({
              attachmentsDir: config.attachmentsDir,
              attachment,
            });
            return stored === null ? [] : [stored];
          });
          return yield* containers.enter({
            taskId: p.taskId,
            local: p.bench !== undefined,
            runId,
            stage,
            kind,
            projectRoot: yield* rootOf(p),
            worktree,
            // Skills are handed to the provider as plugin folders, the task's files by path.
            readOnly: [path.join(factoryHome, "plugins"), ...files],
          });
        },
      ),
      pause: Effect.fn("FactoryStepPort.pause")(function* (p) {
        yield* containers.pause(p.taskId);
      }),
      taskClass: Effect.fn("FactoryStepPort.taskClass")(function* (p) {
        return yield* runs
          .taskClass(FactoryTaskId.make(p.taskId))
          .pipe(Effect.mapError(failed("read the task's type")));
      }),
      classify: Effect.fn("FactoryStepPort.classify")(function* (p, runId, step, input) {
        return yield* runs
          .classify(FactoryTaskId.make(p.taskId), runId, input, `run:${runId}:${step}`)
          .pipe(Effect.mapError(failed("keep the task's type")));
      }),
      head: Effect.fn("FactoryStepPort.head")(function* (p, worktree) {
        const git = yield* serverGit(p, worktree, "read the task's commit");
        const commit = (yield* git(["rev-parse", "HEAD"])).trim();
        const status = yield* git(["status", "--porcelain"]);
        const changes = status.split("\n").filter((line) => line.trim().length > 0);
        return { commit, dirty: changes.length > 0, changes: changes.slice(0, 30) };
      }),
      commitWork: Effect.fn("FactoryStepPort.commitWork")(function* (p, worktree, message) {
        const git = yield* serverGit(p, worktree, "commit the task's work");
        yield* git(["add", "-A"]);
        yield* git(["commit", "-q", "--no-verify", "-m", message]);
        return (yield* git(["rev-parse", "HEAD"])).trim();
      }),
      evidenceFolder: Effect.fn("FactoryStepPort.evidenceFolder")(function* (p, runId, step) {
        // In the task's own folder, which its container mounts at the same path (D49), and never
        // in the worktree, whose files the pull request commits.
        const folder = path.join(
          containers.scratchOf(p.taskId),
          "evidence",
          runId,
          step.replaceAll(/[^\w.-]/g, "-"),
        );
        yield* fileSystem
          .remove(folder, { recursive: true })
          .pipe(Effect.orElseSucceed(() => undefined));
        yield* fileSystem
          .makeDirectory(folder, { recursive: true })
          .pipe(Effect.mapError(failed("make the evidence folder")));
        return folder;
      }),
      keepEvidence: Effect.fn("FactoryStepPort.keepEvidence")(function* (p, runId, step, input) {
        const base = `tasks/${p.taskId}/evidence/${runId}/${step.replaceAll(/[^\w.-]/g, "-")}`;
        const verdictOf = new Map(input.verdicts.map((verdict) => [verdict.id, verdict]));
        const rows: Array<EvidenceRow> = [];
        const kept: Array<KeptEvidence> = [];
        const put = (name: string, bytes: Uint8Array) =>
          files.put(`${base}/${name}`, bytes).pipe(Effect.mapError(failed("keep evidence")));
        if (input.check !== null) {
          const checkPath = yield* put("check.md", new TextEncoder().encode(input.check));
          kept.push({ criterion: null, kind: "check", path: checkPath, name: "check.md" });
          rows.push({
            id: `${runId}:${step}:check`,
            stepName: step,
            stage: input.stage,
            agent: input.agent,
            phase: input.phase,
            commit: input.commit,
            kind: "check",
            file: checkPath,
            name: "check.md",
            criterion: null,
            verdict: null,
            method: null,
            note: null,
            threadId: input.threadId,
          });
        }
        const names = new Set(["check.md"]);
        for (const [index, item] of input.items.entries()) {
          const bytes = yield* readEvidenceFile(input.folder, item.file).pipe(
            Effect.provideService(FileSystem.FileSystem, fileSystem),
            Effect.provideService(Path.Path, path),
          );
          // A claim with no file behind it is not evidence (D41): it is left out.
          if (Option.isNone(bytes)) continue;
          const name = evidenceNameOf(item.file, index, names);
          names.add(name);
          const stored = yield* put(name, bytes.value);
          const verdict = item.criterion === null ? undefined : verdictOf.get(item.criterion);
          kept.push({ criterion: item.criterion, kind: item.kind, path: stored, name });
          rows.push({
            id: `${runId}:${step}:${index}`,
            stepName: step,
            stage: input.stage,
            agent: input.agent,
            phase: input.phase,
            commit: input.commit,
            kind: item.kind,
            file: stored,
            name,
            criterion: item.criterion,
            verdict: verdict?.verdict ?? null,
            method: verdict?.method ?? null,
            note: item.note.length === 0 ? null : item.note,
            threadId: input.threadId,
          });
        }
        yield* runs
          .insertEvidence(FactoryTaskId.make(p.taskId), runId, rows, {
            kind: "evidence.kept",
            actor: "agent",
            data: {
              stage: input.stage,
              phase: input.phase,
              commit: input.commit,
              files: rows.filter((row) => row.kind !== "check").length,
              claimed: input.items.length,
            },
            dedupeKey: `run:${runId}:${step}`,
          })
          .pipe(Effect.mapError(failed("keep evidence")));
        return kept;
      }),
      markStale: Effect.fn("FactoryStepPort.markStale")(function* (p, runId, commit) {
        return yield* runs
          .markStale(FactoryTaskId.make(p.taskId), runId, commit)
          .pipe(Effect.mapError(failed("mark evidence stale")));
      }),
      runRecord: Effect.fn("FactoryStepPort.runRecord")(function* (p, runId) {
        return yield* runs
          .runRecordOf(FactoryTaskId.make(p.taskId), runId)
          .pipe(Effect.mapError(failed("read the run record")));
      }),
      diff: Effect.fn("FactoryStepPort.diff")(function* (p, worktree, baseBranch, limit) {
        if (diffRangeOf(baseBranch, "HEAD") === null) {
          return yield* new FactoryStepError({
            operation: "read the task's change",
            detail: "the base is not a plain branch name",
          });
        }
        const git = yield* serverGit(p, worktree, "read the task's change");
        // A task that started from the remote's base is measured against it, not a stale local one.
        const started = yield* runner
          .run({
            command: "git",
            args: [
              "config",
              "--get",
              startedOnBlockersKey((yield* git(["rev-parse", "--abbrev-ref", "HEAD"])).trim()),
            ],
            cwd: yield* rootOf(p),
          })
          .pipe(
            Effect.map((out) => (Number(out.code ?? 1) === 0 ? out.stdout.trim() : "")),
            Effect.orElseSucceed(() => ""),
          );
        const base = (yield* git(["merge-base", diffBaseOf(started, baseBranch), "HEAD"])).trim();
        const flags = ["--no-color", "--no-ext-diff", "--no-textconv"];
        const stat = yield* git(["diff", ...flags, "--stat", base]);
        const patch = yield* git(["diff", ...flags, base]);
        const added = (yield* git(["status", "--porcelain"]))
          .split("\n")
          .filter((line) => line.startsWith("?? "))
          .map((line) => line.slice(3));
        const note =
          added.length === 0 ? "" : `New files not yet added: ${added.slice(0, 50).join(", ")}\n`;
        return {
          base,
          stat: stat + note,
          patch: patch.length > limit ? patch.slice(0, limit) : patch,
          truncated: patch.length > limit,
        };
      }),
      snapshot: Effect.fn("FactoryStepPort.snapshot")(function* (p, worktree) {
        return yield* snapshotOf(yield* serverGit(p, worktree, "read the task's worktree"));
      }),
      restore: Effect.fn("FactoryStepPort.restore")(function* (p, worktree, snapshot) {
        yield* restoreTo(yield* serverGit(p, worktree, "restore the task's worktree"), snapshot);
      }),
      recordReview: Effect.fn("FactoryStepPort.recordReview")(function* (p, runId, step, review) {
        yield* runs
          .insertReview(
            FactoryTaskId.make(p.taskId),
            runId,
            { ...review, step },
            {
              kind: "review.finished",
              actor: "agent",
              data: {
                stage: review.stage,
                route: review.route,
                risk: review.risk,
                taskRisk: review.taskRisk,
                model: review.model,
                effort: review.effort,
                findings: review.findings.length,
                high: review.findings.filter((finding) => finding.severity === "high").length,
                missing: review.missing.length,
                process: review.process.length,
                commit: review.commit,
                threadId: review.threadId,
              },
              dedupeKey: `run:${runId}:${step}`,
            },
          )
          .pipe(Effect.mapError(failed("keep the review")));
      }),
      benchAttached: Effect.fn("FactoryStepPort.benchAttached")(function* (p, runId) {
        if (p.bench === undefined) return;
        yield* runs
          .benchAttached(FactoryTaskId.make(p.taskId), p.attempt, p.bench.attemptId, runId)
          .pipe(Effect.mapError(failed("start the benchmark run")));
      }),
      benchKey: Effect.fn("FactoryStepPort.benchKey")(function* (caseId) {
        return yield* runs
          .benchKey(caseId)
          .pipe(Effect.mapError(failed("read the benchmark case")));
      }),
      describePullRequest: Effect.fn("FactoryStepPort.describePullRequest")(
        function* (p, pullRequest, body, images) {
          yield* forgeOf(p.bench, forges).describe(
            ProjectId.make(p.projectId),
            pullRequest,
            body,
            images,
          );
        },
      ),
      mergePolicy: Effect.fn("FactoryStepPort.mergePolicy")(function* (p) {
        const projectId = ProjectId.make(p.projectId);
        const project = yield* store
          .getProject(projectId)
          .pipe(Effect.mapError(failed("read the project")));
        if (Option.isNone(project) || !project.value.enabled) return readFactoryMerge(null);
        // The version in use now, which no task may have started under yet: never the pinned one.
        const current = yield* store
          .currentSetup(projectId)
          .pipe(Effect.mapError(failed("read the setup")));
        if (Option.isNone(current)) return readFactoryMerge(null);
        const files = yield* store
          .setupFiles(projectId, current.value.filesHash)
          .pipe(Effect.mapError(failed("read the setup")));
        const file = Option.getOrUndefined(files)?.find(
          (entry) => entry.path === FACTORY_PROJECT_PATH,
        );
        return readFactoryMerge(file === undefined ? null : new TextDecoder().decode(file.bytes));
      }),
      standing: Effect.fn("FactoryStepPort.standing")(function* (p, pullRequest) {
        return yield* forgeOf(p.bench, forges).standing(ProjectId.make(p.projectId), pullRequest);
      }),
      merge: Effect.fn("FactoryStepPort.merge")(function* (p, pullRequest, commit) {
        const current = yield* settings.getSettings.pipe(
          Effect.mapError(failed("read the settings")),
        );
        // The method the owner set for this project in T3 Code, else the repository's first.
        const method = resolveProjectSettings(current, ProjectId.make(p.projectId)).settings
          .pullRequestMergeMethod;
        return yield* forgeOf(p.bench, forges).merge(
          ProjectId.make(p.projectId),
          pullRequest,
          commit,
          method,
        );
      }),
      baseCi: Effect.fn("FactoryStepPort.baseCi")(function* (p, pullRequest, commit) {
        return yield* forgeOf(p.bench, forges).ci(ProjectId.make(p.projectId), pullRequest, commit);
      }),
      revert: Effect.fn("FactoryStepPort.revert")(function* (p, pullRequest, why) {
        return yield* forgeOf(p.bench, forges).revert(
          ProjectId.make(p.projectId),
          pullRequest,
          why,
        );
      }),
    });
  }),
);
