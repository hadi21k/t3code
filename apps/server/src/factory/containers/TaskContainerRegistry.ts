import { AgentScope, type AgentScopeShape } from "@t3tools/shared/AgentScope";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";

import { ProcessRunner } from "../../processRunner.ts";
import {
  containerHolding,
  execArgs,
  killArgs,
  randomToken,
  TASK_LABEL,
  WORKTREE_LABEL,
} from "./taskContainerCommands.ts";

interface Entry {
  readonly container: string;
  /** What a process entering the container gets beyond the server's environment. */
  readonly env: Readonly<Record<string, string>>;
}

/**
 * Which factory task container holds a worktree (D49), so a provider launched there runs inside
 * it. Kept by the factory as it makes and removes containers; after a restart, read once from
 * the engine's labels until the factory registers each container again.
 */
export class TaskContainerRegistry extends Context.Service<
  TaskContainerRegistry,
  {
    readonly register: (
      worktree: string,
      container: string,
      env: Readonly<Record<string, string>>,
    ) => Effect.Effect<void>;
    readonly forget: (container: string) => Effect.Effect<void>;
    readonly holding: (path: string) => Effect.Effect<Entry | undefined>;
    /**
     * Process groups this server started in task containers, by token. A group in a container
     * under any other token was started by an earlier run of the server and is an orphan.
     */
    readonly launched: Set<string>;
  }
>()("t3/factory/containers/TaskContainerRegistry") {}

const UNIT_PREFIX = "factory-container:";

export const layer = Layer.effect(
  TaskContainerRegistry,
  Effect.gen(function* () {
    const runner = yield* ProcessRunner;
    // No engine means no task containers: nothing to read back.
    const engine = Option.isSome(yield* Config.String("DOCKER_HOST").pipe(Config.option));
    const entries = yield* Ref.make(new Map<string, Entry>());
    const loaded = yield* Ref.make(!engine);
    const fromEngine = runner
      .run({
        command: "docker",
        args: [
          "ps",
          "--all",
          "--filter",
          `label=${TASK_LABEL}`,
          "--format",
          `{{.Names}}\t{{.Label "${WORKTREE_LABEL}"}}`,
        ],
        timeout: "20 seconds",
      })
      .pipe(
        Effect.map((output) =>
          Number(output.code ?? 1) !== 0
            ? []
            : output.stdout
                .split("\n")
                .map((line) => line.split("\t"))
                .flatMap(([container, worktree]) =>
                  container && worktree ? [[worktree, container] as const] : [],
                ),
        ),
        Effect.orElseSucceed(() => []),
      );
    const load = Effect.gen(function* () {
      if (yield* Ref.getAndSet(loaded, true)) return;
      const found = yield* fromEngine;
      yield* Ref.update(entries, (map) => {
        const next = new Map(map);
        for (const [worktree, container] of found) {
          if (!next.has(worktree)) next.set(worktree, { container, env: {} });
        }
        return next;
      });
    });
    const register = Effect.fn("TaskContainerRegistry.register")(function* (
      worktree: string,
      container: string,
      env: Readonly<Record<string, string>>,
    ) {
      yield* Ref.update(entries, (map) => new Map(map).set(worktree, { container, env }));
    });
    const forget = Effect.fn("TaskContainerRegistry.forget")(function* (container: string) {
      yield* Ref.update(
        entries,
        (map) => new Map([...map].filter(([, entry]) => entry.container !== container)),
      );
    });
    const holding = Effect.fn("TaskContainerRegistry.holding")(function* (path: string) {
      yield* load;
      const map = yield* Ref.get(entries);
      const container = containerHolding(
        new Map([...map].map(([worktree, entry]) => [worktree, entry.container])),
        path,
      );
      return container === undefined
        ? undefined
        : [...map.values()].find((entry) => entry.container === container);
    });
    return TaskContainerRegistry.of({ register, forget, holding, launched: new Set() });
  }),
);

/**
 * The agent launcher, with a launch in a task container's worktree entering that container: the
 * provider's process and every tool it runs see only that task's files (D49). Other launches go
 * to the server's own launcher unchanged.
 */
export const layerAgentScope = Layer.effect(
  AgentScope,
  Effect.gen(function* () {
    const base = yield* AgentScope;
    const registry = yield* TaskContainerRegistry;
    const runner = yield* ProcessRunner;
    const threads = yield* Ref.make(new Map<string, string>());
    const stopUnit = Effect.fn("TaskContainerAgents.stop")(function* (unit: string) {
      const [container, token] = unit.slice(UNIT_PREFIX.length).split("/");
      if (container === undefined || token === undefined) return;
      yield* runner
        .run({ command: "docker", args: killArgs(container, token), timeout: "20 seconds" })
        .pipe(Effect.ignore);
      registry.launched.delete(token);
    });
    const wrap = Effect.fn("TaskContainerAgents.wrap")(function* (
      input: Parameters<AgentScopeShape["wrap"]>[0],
    ) {
      const entry = input.cwd === undefined ? undefined : yield* registry.holding(input.cwd);
      if (entry === undefined || input.cwd === undefined) return yield* base.wrap(input);
      const token = `${input.name}-${randomToken()}`;
      registry.launched.add(token);
      const unit = `${UNIT_PREFIX}${entry.container}/${token}`;
      if (input.threadId !== undefined) {
        const threadId = input.threadId;
        yield* Ref.update(threads, (map) => new Map(map).set(threadId, unit));
      }
      return {
        command: "docker",
        args: execArgs({
          container: entry.container,
          cwd: input.cwd,
          env: input.env,
          extra: entry.env,
          token,
          command: input.command,
          args: input.args,
        }),
        unit,
      };
    });
    const kill = Effect.fn("TaskContainerAgents.kill")(function* (threadId: string) {
      const unit = (yield* Ref.get(threads)).get(threadId);
      if (unit === undefined) return yield* base.kill(threadId);
      yield* stopUnit(unit);
      return true;
    });
    return {
      ...base,
      wrap,
      stop: (unit) => (unit.startsWith(UNIT_PREFIX) ? stopUnit(unit) : base.stop(unit)),
      kill,
      clear: (threadId) =>
        Ref.update(threads, (map) => {
          const next = new Map(map);
          next.delete(threadId);
          return next;
        }).pipe(Effect.andThen(base.clear(threadId))),
    } satisfies AgentScopeShape;
  }),
);
