import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../../config.ts";
import {
  LOCAL_GIT_CONFIG_FILES,
  localClaudeJson,
  localGitConfig,
  localTaskEnv,
} from "./localHome.ts";
import { ProcessRunner, type ProcessRunOutput } from "../../processRunner.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { FactoryStepError } from "../run/FactoryStepPort.ts";
import { realPathOf, serveDockerGuard } from "./dockerGuard.ts";
import { FactoryOutbound } from "./FactoryOutbound.ts";
import {
  type OutboundKind,
  type OutboundOwner,
  type OutboundPolicy,
  proxyEnvironment,
  serveOutboundProxy,
} from "./outboundProxy.ts";
import {
  clearAgentsArgs,
  containerNameOf,
  egressArgs,
  endAgentsArgs,
  execArgs,
  killArgs,
  randomToken,
  reapArgs,
  runArgs,
  TASK_LABEL,
  WORKTREE_LABEL,
} from "./taskContainerCommands.ts";
import { TaskContainerRegistry } from "./TaskContainerRegistry.ts";
import { restorePointer, type TaskGit, taskGitOf } from "./taskGit.ts";

/** The engine the instance's own Docker commands reach (D36). */
const dockerHostConfig = Config.String("DOCKER_HOST").pipe(Config.option);
/** The image task containers run, set by the runbook to the server's own image (D38). */
const taskImageConfig = Config.String("T3CODE_FACTORY_TASK_IMAGE").pipe(Config.option);
const homeConfig = Config.String("HOME").pipe(Config.withDefault("/data/home"));

/** What a task's own home gets from the server's: its logins and config, never its Claude folder. */
const HOME_COPIES = [".gitconfig", ".config/git", ".config/gh", ".ssh", ".claude.json"];
/** Parts of the shared Claude folder every session obeys or runs: read-only in a task. */
const CLAUDE_READ_ONLY = [
  "plugins",
  "agents",
  "skills",
  "commands",
  "output-styles",
  "hooks",
  "rules",
  "workflows",
];
/** Parts of it each session writes and others read back: the task's own copy. */
const CLAUDE_PER_TASK = [
  "shell-snapshots",
  "session-env",
  "todos",
  "ide",
  "statsig",
  "projects",
  "file-history",
  "plans",
  "paste-cache",
  "debug",
];
/** Files of it that are the same: every prompt typed, kept for the task alone. */
const CLAUDE_PER_TASK_FILES = ["history.jsonl"];

/** The folder Claude keeps a working folder's sessions in, under its `projects`. */
const claudeProjectOf = (folder: string) => folder.replaceAll(/[^A-Za-z0-9]/g, "-");

export interface EnterInput {
  readonly taskId: string;
  readonly runId: string;
  /** The stage or check the process belongs to, for the outbound log. */
  readonly stage: string;
  readonly kind: OutboundKind;
  /** The project's own checkout, whose git store the worktree belongs to. */
  readonly projectRoot: string;
  readonly worktree: string;
  /** Files and folders the task's stages are handed by path: its files, skills. */
  readonly readOnly: ReadonlyArray<string>;
  /** Its work stays on the instance (a benchmark's run): no forge or SSH sign-in reaches it. */
  readonly local?: boolean;
}

/**
 * One container per factory task on a sealed instance (D49): it holds only that task's worktree,
 * its git objects and refs, its own home and the shared Claude sign-in, reaches Docker through a
 * socket that refuses what would reach past the task, and reaches the internet only through the
 * outbound proxy, which logs every address.
 */
export class TaskContainers extends Context.Service<
  TaskContainers,
  {
    /**
     * Points the next processes in the task's worktree at its container, for `stage`; the
     * container itself starts when one of them launches. False when the instance runs tasks on
     * the server itself (not sealed).
     */
    readonly enter: (input: EnterInput) => Effect.Effect<boolean, FactoryStepError>;
    /** Runs a command in the container that holds `cwd`, or on the server when none does. */
    readonly run: (input: {
      readonly command: string;
      readonly cwd: string;
      readonly env: NodeJS.ProcessEnv;
      readonly timeoutSeconds: number;
    }) => Effect.Effect<ProcessRunOutput, FactoryStepError>;
    /** Stops the task's containers while the task waits; their files stay. */
    readonly pause: (taskId: string) => Effect.Effect<void>;
    /**
     * Stops the task's containers and puts the worktree's `.git` pointer back, so git the server
     * runs there reads only the folders it made. The task's git folders, or null.
     */
    readonly secure: (
      taskId: string,
      projectRoot: string,
      worktree: string,
    ) => Effect.Effect<TaskGit | null>;
    /** Removes the task's containers and its socket; the run will not enter them again. */
    readonly remove: (taskId: string, runId: string) => Effect.Effect<void>;
    /** The folder of the task's own outside its worktree, inside its container. */
    readonly scratchOf: (taskId: string) => string;
  }
>()("t3/factory/containers/TaskContainers") {}

const failed = (operation: string) => (cause: unknown) =>
  new FactoryStepError({
    operation,
    detail: cause instanceof Error ? cause.message : String(cause),
  });

const engineSocketOf = (dockerHost: Option.Option<string>) =>
  Option.isSome(dockerHost) && dockerHost.value.startsWith("unix://")
    ? dockerHost.value.slice("unix://".length)
    : null;

export const layer = Layer.effect(
  TaskContainers,
  Effect.gen(function* () {
    const runner = yield* ProcessRunner;
    const settings = yield* ServerSettings.ServerSettingsService;
    const config = yield* ServerConfig.ServerConfig;
    const registry = yield* TaskContainerRegistry;
    const outbound = yield* FactoryOutbound;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dockerHost = yield* dockerHostConfig;
    const taskImage = Option.getOrElse(yield* taskImageConfig, () => "").trim();
    const home = yield* homeConfig;
    const factoryHome = path.join(config.stateDir, "factory");
    const lock = yield* Semaphore.make(1);
    // A cancelled run's end can be handled while its body still unwinds; that body must not make
    // the container again once its run is over.
    const ended = new Set<string>();
    /** The latest stage each task entered, which the container is made for. */
    const wanted = new Map<string, EnterInput>();
    /** Tasks whose container this server got running and ruled. */
    const running = new Set<string>();
    /** The container process each task's network rule was made for. */
    const ruled = new Map<string, string>();
    /**
     * The task image by its engine id, pinned on first use: a name a task could retag never
     * decides what later containers and network rules run.
     */
    const pinned = yield* Ref.make<string | null>(null);
    // Kept on the server's volume, out of tasks' reach, so a restart does not read the tag again.
    const pinFile = path.join(factoryHome, "task-image");
    const imageId = Effect.gen(function* () {
      const known = yield* Ref.get(pinned);
      if (known !== null) return known;
      // Two lines: the configured image, then the engine id it had when first used.
      const [keptImage, keptId] = (yield* fileSystem
        .readFileString(pinFile)
        .pipe(Effect.orElseSucceed(() => ""))).split("\n");
      const kept = { image: keptImage, id: keptId };
      if (
        kept.image === taskImage &&
        typeof kept.id === "string" &&
        kept.id.startsWith("sha256:")
      ) {
        const still = yield* docker(["image", "inspect", "--format", "{{.Id}}", kept.id]);
        if (Number(still.code ?? 1) === 0) {
          yield* Ref.set(pinned, kept.id);
          return kept.id;
        }
      }
      const inspectId = docker(["image", "inspect", "--format", "{{.Id}}", taskImage]);
      let found = yield* inspectId;
      if (Number(found.code ?? 1) !== 0) {
        yield* dockerOk(
          "pull the task containers' image",
          ["pull", "--quiet", taskImage],
          "30 minutes",
        );
        found = yield* inspectId;
      }
      const id = found.stdout.trim();
      if (!id.startsWith("sha256:")) {
        return yield* new FactoryStepError({
          operation: "start the task's container",
          detail: "the task containers' image could not be read",
        });
      }
      yield* Ref.set(pinned, id);
      yield* fileSystem
        .makeDirectory(factoryHome, { recursive: true })
        .pipe(
          Effect.andThen(fileSystem.writeFileString(pinFile, `${taskImage}\n${id}\n`)),
          Effect.ignore,
        );
      return id;
    });
    const tokens = new Map<string, OutboundOwner>();
    const tokenOf = new Map<string, string>();
    const guards = new Map<string, { readonly close: () => Promise<void> }>();
    const proxy = yield* Ref.make<{
      readonly port: number;
      readonly close: () => Promise<void>;
    } | null>(null);
    const policy = yield* Ref.make<OutboundPolicy>({ allowListEnabled: false, allowList: [] });
    const services = yield* Effect.context<never>();
    const runFork = Effect.runForkWith(services);
    const runSync = Effect.runSyncWith(services);

    const withFiles = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>) =>
      effect.pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      );
    const gitOf = (projectRoot: string, worktree: string) =>
      withFiles(taskGitOf(projectRoot, worktree));

    const folderOf = (taskId: string) => containerNameOf(taskId).slice("t3-factory-".length);
    const scratchOf = (taskId: string) => path.join(factoryHome, "tasks", folderOf(taskId));
    const socketFolderOf = (taskId: string) => path.join(factoryHome, "sockets", folderOf(taskId));

    const docker = (args: ReadonlyArray<string>, timeout: Duration.Input = "2 minutes") =>
      runner.run({ command: "docker", args, timeout }).pipe(Effect.mapError(failed("run Docker")));
    const dockerOk = (
      operation: string,
      args: ReadonlyArray<string>,
      timeout: Duration.Input = "2 minutes",
    ) =>
      docker(args, timeout).pipe(
        Effect.flatMap((output) =>
          Number(output.code ?? 1) === 0
            ? Effect.succeed(output.stdout.trim())
            : Effect.fail(
                new FactoryStepError({
                  operation,
                  detail: output.stderr.trim() || `Docker exited with ${String(output.code)}`,
                }),
              ),
        ),
      );
    /** Ids of the containers a task's agents started through its socket. */
    const startedBy = (taskId: string, all: boolean) =>
      docker([
        "ps",
        ...(all ? ["--all"] : []),
        "--quiet",
        "--filter",
        `label=${TASK_LABEL}=${taskId}`,
      ]).pipe(
        Effect.map((output) =>
          Number(output.code ?? 1) === 0 ? output.stdout.split("\n").filter(Boolean) : [],
        ),
        Effect.orElseSucceed((): Array<string> => []),
      );

    const ensureProxy = Effect.gen(function* () {
      const current = yield* Ref.get(proxy);
      if (current !== null) return current.port;
      const served = yield* Effect.tryPromise({
        try: () =>
          serveOutboundProxy({
            identify: (token) => tokens.get(token) ?? null,
            policy: () => runSync(Ref.get(policy)),
            record: (attempt) =>
              void runFork(
                DateTime.now.pipe(
                  Effect.map(DateTime.formatIso),
                  Effect.flatMap((at) => outbound.record(attempt, at)),
                ),
              ),
          }),
        catch: failed("start the outbound proxy"),
      });
      yield* Ref.set(proxy, served);
      return served.port;
    });

    const ensureGuard = Effect.fn("TaskContainers.ensureGuard")(function* (input: EnterInput) {
      const socket = path.join(socketFolderOf(input.taskId), "docker.sock");
      if (guards.has(input.taskId)) return socket;
      const engine = engineSocketOf(dockerHost);
      if (engine === null) {
        return yield* new FactoryStepError({
          operation: "give the task its Docker socket",
          detail: "this instance's Docker engine is not reached through a local socket",
        });
      }
      const guard = yield* Effect.tryPromise({
        try: () =>
          serveDockerGuard({
            socket,
            engine,
            rules: {
              taskId: input.taskId,
              taskContainer: containerNameOf(input.taskId),
              taskImage: taskImage.length === 0 ? null : taskImage,
              bindable: [realPathOf(input.worktree), realPathOf(scratchOf(input.taskId))],
              resolve: realPathOf,
            },
          }),
        catch: failed("give the task its Docker socket"),
      });
      guards.set(input.taskId, guard);
      return socket;
    });

    const exists = (target: string) =>
      fileSystem.exists(target).pipe(Effect.orElseSucceed(() => false));

    /**
     * The task's own home: copies of the server's logins and config, refreshed when made. The
     * shared Claude folder keeps the sign-in and the task's own sessions, which the server resumes;
     * what other sessions run or obey is the task's own or read-only.
     */
    const ownHome = Effect.fn("TaskContainers.ownHome")(function* (
      taskId: string,
      worktree: string,
      local: boolean,
    ) {
      const own = path.join(scratchOf(taskId), "home");
      const ownClaude = path.join(scratchOf(taskId), "claude");
      for (const folder of [own, ownClaude]) {
        yield* fileSystem.remove(folder, { recursive: true }).pipe(Effect.ignore);
        yield* fileSystem.makeDirectory(folder, { recursive: true });
      }
      if (local) {
        // A benchmark's run (D44): git that commits and behaves as the server's, and no sign-in.
        const gitconfig = yield* fileSystem
          .readFileString(path.join(home, ".gitconfig"))
          .pipe(Effect.orElseSucceed(() => ""));
        yield* fileSystem
          .writeFileString(path.join(own, ".gitconfig"), localGitConfig(gitconfig))
          .pipe(Effect.ignore);
        for (const file of LOCAL_GIT_CONFIG_FILES) {
          const from = path.join(home, ".config", "git", file);
          if (!(yield* exists(from))) continue;
          yield* fileSystem.makeDirectory(path.join(own, ".config", "git"), { recursive: true });
          yield* fileSystem.copy(from, path.join(own, ".config", "git", file)).pipe(Effect.ignore);
        }
        const claudeJson = yield* fileSystem
          .readFileString(path.join(home, ".claude.json"))
          .pipe(Effect.option);
        if (Option.isSome(claudeJson)) {
          yield* fileSystem
            .writeFileString(path.join(own, ".claude.json"), localClaudeJson(claudeJson.value))
            .pipe(Effect.ignore);
        }
      } else {
        for (const entry of HOME_COPIES) {
          const from = path.join(home, entry);
          if (!(yield* exists(from))) continue;
          yield* fileSystem.makeDirectory(path.dirname(path.join(own, entry)), {
            recursive: true,
          });
          yield* fileSystem.copy(from, path.join(own, entry)).pipe(Effect.ignore);
        }
      }
      const claude = path.join(home, ".claude");
      yield* fileSystem.makeDirectory(claude, { recursive: true });
      // Mounted read-only, so each must exist before the engine would make a root-owned folder.
      if (!(yield* exists(path.join(claude, "settings.json")))) {
        yield* fileSystem.writeFileString(path.join(claude, "settings.json"), "{}\n");
      }
      const overlays: Array<{ source: string; target: string; mode: "rw" | "ro" }> = [];
      for (const folder of CLAUDE_READ_ONLY) {
        yield* fileSystem.makeDirectory(path.join(claude, folder), { recursive: true });
        overlays.push({ source: path.join(claude, folder), target: folder, mode: "ro" });
      }
      // Every session reads it; an empty one is the same as none, and a task cannot add one.
      if (!(yield* exists(path.join(claude, "CLAUDE.md")))) {
        yield* fileSystem.writeFileString(path.join(claude, "CLAUDE.md"), "");
      }
      overlays.push({ source: path.join(claude, "CLAUDE.md"), target: "CLAUDE.md", mode: "ro" });
      for (const folder of CLAUDE_PER_TASK) {
        yield* fileSystem.makeDirectory(path.join(ownClaude, folder), { recursive: true });
        overlays.push({ source: path.join(ownClaude, folder), target: folder, mode: "rw" });
      }
      for (const file of CLAUDE_PER_TASK_FILES) {
        yield* fileSystem.writeFileString(path.join(ownClaude, file), "");
        overlays.push({ source: path.join(ownClaude, file), target: file, mode: "rw" });
      }
      // Only the task's own sessions are shared, for the server to resume and read them.
      const sessions = path.join(claude, "projects", claudeProjectOf(worktree));
      yield* fileSystem.makeDirectory(sessions, { recursive: true });
      overlays.push({
        source: sessions,
        target: `projects/${claudeProjectOf(worktree)}`,
        mode: "rw",
      });
      return { path: home, own, claude, overlays };
    });

    const create = Effect.fn("TaskContainers.create")(function* (
      input: EnterInput,
      socket: string,
    ) {
      const current = yield* settings.getSettings.pipe(
        Effect.mapError(failed("read the instance's settings")),
      );
      const image = yield* imageId;
      const git = yield* gitOf(input.projectRoot, input.worktree);
      if (git === null) {
        return yield* new FactoryStepError({
          operation: "start the task's container",
          detail: "the project's git store does not list the task's worktree",
        });
      }
      const writable: Array<string> = [];
      for (const folder of ["objects", "refs", "logs"]) {
        const full = path.join(git.store, folder);
        if (yield* fileSystem.exists(full).pipe(Effect.orElseSucceed(() => false))) {
          writable.push(full);
        }
      }
      // Read-only in the container, so it exists before the engine would make a folder there.
      const worktreeConfig = path.join(git.admin, "config.worktree");
      if (!(yield* exists(worktreeConfig))) {
        yield* fileSystem
          .writeFileString(worktreeConfig, "")
          .pipe(Effect.mapError(failed("prepare the task's git folder")));
      }
      yield* fileSystem
        .makeDirectory(scratchOf(input.taskId), { recursive: true })
        .pipe(Effect.mapError(failed("make the task's folder")));
      const homes = yield* ownHome(input.taskId, input.worktree, input.local === true).pipe(
        Effect.mapError(failed("make the task's home")),
      );
      yield* dockerOk(
        "start the task's container",
        runArgs({
          taskId: input.taskId,
          image,
          worktree: input.worktree,
          git: { ...git, writable },
          scratch: scratchOf(input.taskId),
          home: homes,
          readOnly: [...new Set(input.readOnly)],
          dockerSocket: path.dirname(socket),
          user: `${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}`,
          memoryMb: current.factoryTaskMemoryMb,
          cpus: current.factoryTaskCpus,
        }),
      );
    });

    /** The state of the task's container: running, its process and start, and whose it is. */
    const stateOf = (name: string) =>
      docker([
        "container",
        "inspect",
        "--format",
        `{{.State.Running}}\t{{.State.Pid}}\t{{.State.StartedAt}}\t{{index .Config.Labels "${TASK_LABEL}"}}\t{{index .Config.Labels "${WORKTREE_LABEL}"}}`,
        name,
      ]).pipe(
        Effect.map((output) => {
          if (Number(output.code ?? 1) !== 0) return null;
          const [isRunning, pid, startedAt, task, worktree] = output.stdout.trim().split("\t");
          return { running: isRunning === "true", pid: Number(pid), startedAt, task, worktree };
        }),
      );

    /**
     * Gets the task's container running and its network ruled. Asked on every launch: a container
     * started again by anyone gets a new cgroup, which the earlier rule no longer covers.
     */
    const ensure = (taskId: string) =>
      lock.withPermits(1)(
        Effect.gen(function* () {
          const input = wanted.get(taskId);
          if (input === undefined || ended.has(input.runId)) {
            return yield* new FactoryStepError({
              operation: "start the task's container",
              detail: "the run has ended",
            });
          }
          const name = containerNameOf(taskId);
          const socket = yield* ensureGuard(input);
          let state = yield* stateOf(name);
          if (
            state !== null &&
            state.running &&
            ruled.get(taskId) === `${state.pid}@${state.startedAt}`
          ) {
            return;
          }
          // A container by this name that the factory did not make for this worktree is not it.
          if (state !== null && (state.task !== taskId || state.worktree !== input.worktree)) {
            yield* docker(["rm", "--force", name]).pipe(Effect.ignore);
            state = null;
          }
          if (state === null) {
            yield* create(input, socket);
          } else if (!state.running) {
            yield* dockerOk("start the task's container", ["start", name]);
            // Its processes died with the stop; a pid left on file could name a new one.
            yield* docker(clearAgentsArgs(name)).pipe(Effect.ignore);
          } else {
            // Agents an earlier run of the server started here would work beside resumed ones.
            yield* docker(reapArgs(name, [...registry.launched])).pipe(Effect.ignore);
          }
          const started = yield* stateOf(name);
          if (started === null || !started.running) {
            return yield* new FactoryStepError({
              operation: "start the task's container",
              detail: "it is not running",
            });
          }
          // Fails closed: a container whose egress is not ruled never runs a stage.
          yield* dockerOk("rule the task's network", egressArgs(yield* imageId, started.pid)).pipe(
            Effect.tapError(() => docker(["stop", "--time", "5", name]).pipe(Effect.ignore)),
          );
          ruled.set(taskId, `${started.pid}@${started.startedAt}`);
          running.add(taskId);
        }),
      );

    const enter = Effect.fn("TaskContainers.enter")(function* (input: EnterInput) {
      const current = yield* settings.getSettings.pipe(
        Effect.mapError(failed("read the instance's settings")),
      );
      if (!current.factorySealedInstance) return false;
      if (ended.has(input.runId)) {
        return yield* new FactoryStepError({
          operation: "start the task's container",
          detail: "the run has ended",
        });
      }
      yield* Ref.set(policy, {
        allowListEnabled: current.factoryOutboundAllowListEnabled,
        allowList: current.factoryOutboundAllowList,
      });
      if (Option.isNone(dockerHost)) {
        return yield* new FactoryStepError({
          operation: "start the task's container",
          detail:
            "this sealed instance runs each factory task in a container of its own, and no Docker engine answers on it",
        });
      }
      if (taskImage.length === 0) {
        return yield* new FactoryStepError({
          operation: "start the task's container",
          detail: "no image is set for task containers; see the server runbook",
        });
      }
      const port = yield* lock.withPermits(1)(ensureProxy);
      const key = `${input.runId}\u0000${input.kind}\u0000${input.stage}`;
      const token = tokenOf.get(key) ?? randomToken();
      tokenOf.set(key, token);
      tokens.set(token, {
        taskId: input.taskId,
        runId: input.runId,
        stage: input.stage,
        kind: input.kind,
      });
      wanted.set(input.taskId, input);
      const entry = {
        container: containerNameOf(input.taskId),
        env: proxyEnvironment(port, token),
        local: input.local === true,
        ensure: ensure(input.taskId),
      };
      yield* registry.register(input.worktree, entry);
      yield* registry.register(scratchOf(input.taskId), entry);
      return true;
    });

    const run = Effect.fn("TaskContainers.run")(function* (input: {
      readonly command: string;
      readonly cwd: string;
      readonly env: NodeJS.ProcessEnv;
      readonly timeoutSeconds: number;
    }) {
      const entry = yield* registry.holding(input.cwd);
      const timeout: Duration.Input = `${input.timeoutSeconds} seconds`;
      if (entry === undefined) {
        return yield* runner
          .run({
            command: "sh",
            args: ["-c", input.command],
            cwd: input.cwd,
            env: input.env,
            extendEnv: false,
            timeout,
            timeoutBehavior: "timedOutResult",
            outputMode: "truncate",
          })
          .pipe(Effect.mapError(failed("run a check command")));
      }
      yield* entry.ensure.pipe(Effect.mapError(failed("start the task's container")));
      const token = `check-${randomToken()}`;
      registry.launched.add(token);
      return yield* runner
        .run({
          command: "docker",
          args: execArgs({
            container: entry.container,
            cwd: input.cwd,
            env: input.env,
            extra: entry.local ? { ...localTaskEnv(input.env), ...entry.env } : entry.env,
            token,
            command: "sh",
            args: ["-c", input.command],
          }),
          // The check's environment goes in by name; the engine is reached with the server's.
          env: {
            ...input.env,
            ...(Option.isSome(dockerHost) ? { DOCKER_HOST: dockerHost.value } : {}),
          },
          extendEnv: false,
          timeout,
          timeoutBehavior: "timedOutResult",
          outputMode: "truncate",
        })
        .pipe(
          Effect.mapError(failed("run a check command")),
          // What the check left running stops with it, as it would on the server.
          Effect.ensuring(
            docker(killArgs(entry.container, token)).pipe(
              Effect.ignore,
              Effect.andThen(Effect.sync(() => registry.launched.delete(token))),
            ),
          ),
        );
    });

    const stopAll = Effect.fn("TaskContainers.stopAll")(function* (taskId: string) {
      const name = containerNameOf(taskId);
      // The task's container and every one its agents started carry the task's label.
      const all = yield* startedBy(taskId, false);
      yield* docker(["stop", "--time", "10", name, ...all]).pipe(Effect.ignore);
      running.delete(taskId);
      ruled.delete(taskId);
    });

    /**
     * A benchmark's cost is a measure: before its container stops, its agents get to write what
     * their sessions cost. Outside the lock, which every task's launches share.
     */
    const endBenchAgents = (taskId: string) =>
      Effect.suspend(() =>
        running.has(taskId) && wanted.get(taskId)?.local === true
          ? docker(endAgentsArgs(containerNameOf(taskId), 10)).pipe(Effect.ignore)
          : Effect.void,
      );

    const pause = Effect.fn("TaskContainers.pause")(function* (taskId: string) {
      yield* endBenchAgents(taskId);
      // A replayed run pauses at every wait it passed; only a container this server runs stops.
      yield* lock.withPermits(1)(
        Effect.suspend(() => (running.has(taskId) ? stopAll(taskId) : Effect.void)),
      );
    });

    const secure = Effect.fn("TaskContainers.secure")(function* (
      taskId: string,
      projectRoot: string,
      worktree: string,
    ) {
      yield* endBenchAgents(taskId);
      yield* lock.withPermits(1)(stopAll(taskId));
      const git = yield* gitOf(projectRoot, worktree).pipe(Effect.orElseSucceed(() => null));
      if (git !== null) yield* withFiles(restorePointer(git, worktree)).pipe(Effect.ignore);
      return git;
    });

    const remove = Effect.fn("TaskContainers.remove")(function* (taskId: string, runId: string) {
      ended.add(runId);
      yield* endBenchAgents(taskId);
      yield* lock.withPermits(1)(
        Effect.gen(function* () {
          const name = containerNameOf(taskId);
          const children = yield* startedBy(taskId, true);
          yield* docker(["rm", "--force", name, ...children]).pipe(Effect.ignore);
          running.delete(taskId);
          ruled.delete(taskId);
          wanted.delete(taskId);
          yield* registry.forget(name);
          for (const [token, owner] of tokens) {
            if (owner.taskId === taskId) tokens.delete(token);
          }
          const guard = guards.get(taskId);
          guards.delete(taskId);
          if (guard !== undefined) yield* Effect.promise(guard.close);
          yield* fileSystem.remove(socketFolderOf(taskId), { recursive: true }).pipe(Effect.ignore);
        }),
      );
    });

    yield* Effect.addFinalizer(() =>
      Effect.gen(function* () {
        const served = yield* Ref.get(proxy);
        yield* Effect.promise(() =>
          Promise.all([
            ...[...guards.values()].map((guard) => guard.close()),
            ...(served === null ? [] : [served.close()]),
          ]),
        );
      }),
    );

    return TaskContainers.of({ enter, run, pause, secure, remove, scratchOf });
  }),
);
