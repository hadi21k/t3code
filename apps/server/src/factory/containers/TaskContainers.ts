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
  execArgs,
  killArgs,
  randomToken,
  reapArgs,
  runArgs,
  TASK_LABEL,
} from "./taskContainerCommands.ts";
import { TaskContainerRegistry } from "./TaskContainerRegistry.ts";

/** The engine the instance's own Docker commands reach (D36). */
const dockerHostConfig = Config.String("DOCKER_HOST").pipe(Config.option);
/** The image task containers run, set by the runbook to the server's own image (D38). */
const taskImageConfig = Config.String("T3CODE_FACTORY_TASK_IMAGE").pipe(Config.option);
const homeConfig = Config.String("HOME").pipe(Config.withDefault("/data/home"));

export interface EnterInput {
  readonly taskId: string;
  readonly runId: string;
  /** The stage or check the process belongs to, for the outbound log. */
  readonly stage: string;
  readonly kind: OutboundKind;
  readonly worktree: string;
  /** Files and folders the stage is handed by path: the task's files, skills. */
  readonly readOnly: ReadonlyArray<string>;
}

/**
 * One container per factory task on a sealed instance (D49): it holds only that task's worktree,
 * its git store and the logins, reaches Docker through a socket that refuses what would reach past
 * the task, and reaches the internet only through the outbound proxy, which logs every address.
 */
export class TaskContainers extends Context.Service<
  TaskContainers,
  {
    /**
     * Makes or restarts the task's container and points the next processes of `stage` at it. False
     * when the instance runs tasks on the server itself (not sealed).
     */
    readonly enter: (input: EnterInput) => Effect.Effect<boolean, FactoryStepError>;
    /** Runs a command in the container that holds `cwd`, or on the server when none does. */
    readonly run: (input: {
      readonly command: string;
      readonly cwd: string;
      readonly env: NodeJS.ProcessEnv;
      readonly timeoutSeconds: number;
    }) => Effect.Effect<ProcessRunOutput, FactoryStepError>;
    /** Stops the task's container while the task waits; its files stay. */
    readonly pause: (taskId: string) => Effect.Effect<void>;
    /** Removes the task's container and its socket. */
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
    const tokens = new Map<string, OutboundOwner>();
    const guards = new Map<string, { readonly close: () => Promise<void> }>();
    const proxy = yield* Ref.make<{
      readonly port: number;
      readonly close: () => Promise<void>;
    } | null>(null);
    const policy = yield* Ref.make<OutboundPolicy>({ allowListEnabled: false, allowList: [] });
    const services = yield* Effect.context<never>();
    const runFork = Effect.runForkWith(services);
    const runSync = Effect.runSyncWith(services);
    const runPromise = Effect.runPromiseWith(services);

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

    const ownerOf = (container: string) =>
      runPromise(
        docker([
          "container",
          "inspect",
          "--format",
          `{{index .Config.Labels "${TASK_LABEL}"}}`,
          container,
        ]).pipe(
          Effect.map((output) =>
            Number(output.code ?? 1) === 0 && output.stdout.trim().length > 0
              ? output.stdout.trim()
              : null,
          ),
          Effect.orElseSucceed(() => null),
        ),
      );

    const ensureGuard = Effect.fn("TaskContainers.ensureGuard")(function* (
      taskId: string,
      worktree: string,
    ) {
      const socket = path.join(socketFolderOf(taskId), "docker.sock");
      if (guards.has(taskId)) return socket;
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
              taskId,
              bindable: [realPathOf(worktree), realPathOf(scratchOf(taskId))],
              resolve: realPathOf,
            },
            owner: ownerOf,
          }),
        catch: failed("give the task its Docker socket"),
      });
      guards.set(taskId, guard);
      return socket;
    });

    const gitDirOf = (worktree: string) =>
      runner
        .run({
          command: "git",
          args: ["rev-parse", "--path-format=absolute", "--git-common-dir"],
          cwd: worktree,
        })
        .pipe(
          Effect.map((output) =>
            Number(output.code ?? 1) === 0 ? output.stdout.trim() || null : null,
          ),
          Effect.mapError(failed("find the task's git store")),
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
      const name = containerNameOf(input.taskId);
      const scratch = scratchOf(input.taskId);
      const port = yield* ensureProxy;
      return yield* lock.withPermits(1)(
        Effect.gen(function* () {
          // Asked again under the lock: the end may have come while this entry waited for it.
          if (ended.has(input.runId)) {
            return yield* new FactoryStepError({
              operation: "start the task's container",
              detail: "the run has ended",
            });
          }
          const socket = yield* ensureGuard(input.taskId, input.worktree);
          const state = yield* docker([
            "container",
            "inspect",
            "--format",
            "{{.State.Running}}",
            name,
          ]);
          if (Number(state.code ?? 1) !== 0) {
            const present = yield* docker(["image", "inspect", "--format", "{{.Id}}", taskImage]);
            if (Number(present.code ?? 1) !== 0) {
              yield* dockerOk(
                "pull the task containers' image",
                ["pull", "--quiet", taskImage],
                "30 minutes",
              );
            }
            const gitDir = yield* gitDirOf(input.worktree);
            yield* fileSystem
              .makeDirectory(scratch, { recursive: true })
              .pipe(Effect.mapError(failed("make the task's folder")));
            yield* dockerOk(
              "start the task's container",
              runArgs({
                taskId: input.taskId,
                image: taskImage,
                worktree: input.worktree,
                gitDir,
                scratch,
                home,
                readOnly: [...new Set(input.readOnly)],
                dockerSocket: path.dirname(socket),
                user: `${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}`,
                memoryMb: current.factoryTaskMemoryMb,
                cpus: current.factoryTaskCpus,
              }),
            );
          } else if (state.stdout.trim() !== "true") {
            yield* dockerOk("start the task's container", ["start", name]);
            // Its processes died with the stop; a pid left on file could name a new one.
            yield* docker(clearAgentsArgs(name)).pipe(Effect.ignore);
          } else {
            // Agents an earlier run of the server started here would work beside the resumed ones.
            yield* docker(reapArgs(name, [...registry.launched])).pipe(Effect.ignore);
          }
          const pid = Number(
            yield* dockerOk("read the task's container", [
              "container",
              "inspect",
              "--format",
              "{{.State.Pid}}",
              name,
            ]),
          );
          // Fails closed: a container whose egress is not ruled never runs a stage.
          yield* dockerOk("rule the task's network", egressArgs(taskImage, pid)).pipe(
            Effect.tapError(() => docker(["stop", "--time", "5", name]).pipe(Effect.ignore)),
          );
          const token = randomToken();
          tokens.set(token, {
            taskId: input.taskId,
            runId: input.runId,
            stage: input.stage,
            kind: input.kind,
          });
          const env = proxyEnvironment(port, token);
          yield* registry.register(input.worktree, name, env);
          yield* registry.register(scratch, name, env);
          return true;
        }),
      );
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
      const token = `check-${randomToken()}`;
      registry.launched.add(token);
      return yield* runner
        .run({
          command: "docker",
          args: execArgs({
            container: entry.container,
            cwd: input.cwd,
            env: input.env,
            extra: entry.env,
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

    const pause = Effect.fn("TaskContainers.pause")(function* (taskId: string) {
      yield* docker(["stop", "--time", "10", containerNameOf(taskId)]).pipe(Effect.ignore);
    });

    const remove = Effect.fn("TaskContainers.remove")(function* (taskId: string, runId: string) {
      ended.add(runId);
      yield* lock.withPermits(1)(
        Effect.gen(function* () {
          const name = containerNameOf(taskId);
          yield* docker(["rm", "--force", name]).pipe(Effect.ignore);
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

    return TaskContainers.of({ enter, run, pause, remove, scratchOf });
  }),
);
