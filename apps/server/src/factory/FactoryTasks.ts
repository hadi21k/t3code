import {
  type FactoryCommandAck,
  type FactoryCriterion,
  factoryMoveDecision,
  type FactoryProjectEnableInput,
  FactoryRequestError,
  type FactoryTaskCreateInput,
  type FactoryTaskCreateResult,
  type FactoryTaskMoveInput,
  type FactoryTaskMoveResult,
  type FactoryTaskUpdateInput,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import type { FactoryProjectContext } from "./FactoryBoard.ts";
import { defaultTaskPrefix, factoryColumnOf, factoryTaskKey } from "./factoryCards.ts";
import * as FactoryDefinitions from "./FactoryDefinitions.ts";
import * as FactoryStore from "./FactoryStore.ts";

/** Who sent a command: the authenticated client session the WebSocket handler holds. */
export interface FactorySession {
  readonly sessionId: string;
}

type TaskError = FactoryStore.FactoryStoreError | FactoryRequestError;

export class FactoryTasks extends Context.Service<
  FactoryTasks,
  {
    readonly enableProject: (
      project: FactoryProjectContext,
      input: FactoryProjectEnableInput,
      session: FactorySession,
    ) => Effect.Effect<FactoryCommandAck, TaskError>;
    readonly create: (
      project: FactoryProjectContext,
      input: FactoryTaskCreateInput,
      session: FactorySession,
    ) => Effect.Effect<FactoryTaskCreateResult, TaskError>;
    readonly update: (
      input: FactoryTaskUpdateInput,
      session: FactorySession,
    ) => Effect.Effect<
      { readonly sequence: number; readonly replayed: boolean; readonly revision: number },
      TaskError
    >;
    readonly move: (
      project: (
        projectId: FactoryProjectContext["projectId"],
      ) => Effect.Effect<FactoryProjectContext, TaskError>,
      input: FactoryTaskMoveInput,
      session: FactorySession,
    ) => Effect.Effect<FactoryTaskMoveResult, TaskError>;
  }
>()("t3/factory/FactoryTasks") {}

const notEnabled = () =>
  new FactoryRequestError({
    reason: "project-not-enabled",
    message: "This project has no factory on this instance yet.",
  });
const notFound = () =>
  new FactoryRequestError({ reason: "not-found", message: "This task does not exist." });
const stale = () =>
  new FactoryRequestError({
    reason: "stale",
    message: "This task changed since it was shown. Look at it again and retry.",
  });

const make = Effect.gen(function* () {
  const store = yield* FactoryStore.FactoryStore;
  const definitions = yield* FactoryDefinitions.FactoryDefinitions;

  const enabledProject = Effect.fn("FactoryTasks.enabledProject")(function* (
    projectId: FactoryProjectContext["projectId"],
  ) {
    const project = yield* store.getProject(projectId);
    if (Option.isNone(project) || !project.value.enabled) return yield* notEnabled();
    return project.value;
  });

  const taskOf = Effect.fn("FactoryTasks.taskOf")(function* (
    taskId: FactoryTaskUpdateInput["taskId"],
  ) {
    const task = yield* store.getTask(taskId);
    if (Option.isNone(task) || task.value.state === "archived") return yield* notFound();
    return task.value;
  });

  return FactoryTasks.of({
    enableProject: Effect.fn("FactoryTasks.enableProject")(function* (project, input, session) {
      yield* store.enableProject({
        projectId: project.projectId,
        taskPrefix: input.taskPrefix ?? defaultTaskPrefix(project.title),
        receipt: {
          requestId: input.requestId,
          method: "factory.project.enable",
          sessionId: session.sessionId,
          payload: input,
        },
      });
      const row = yield* enabledProject(project.projectId);
      yield* definitions.refresh({
        projectId: project.projectId,
        workspaceRoot: project.workspaceRoot,
        folder: row.folder,
      });
      return { sequence: 0, replayed: false };
    }),
    create: Effect.fn("FactoryTasks.create")(function* (project, input, session) {
      const row = yield* enabledProject(project.projectId);
      const current =
        row.currentDefinitionHash === null
          ? Option.none()
          : yield* store.getVersion(project.projectId, row.currentDefinitionHash);
      // New tasks wait in Backlog unless the project's setup sends them straight to Ready.
      const state =
        Option.isSome(current) && current.value.content.backlogToReady ? "ready" : "backlog";
      const criteria: ReadonlyArray<FactoryCriterion> = (input.acceptanceCriteria ?? []).map(
        (text, index) => ({ id: `AC${index + 1}`, text }),
      );
      const baseBranch =
        input.baseBranch ?? (yield* definitions.currentBranch(project.workspaceRoot));
      const { task, sequence } = yield* store.createTask(
        {
          projectId: project.projectId,
          title: input.title,
          description: input.description ?? "",
          criteria,
          priority: input.priority ?? "normal",
          labels: input.labels ?? [],
          repository: project.title,
          baseBranch,
          state,
        },
        () => ({
          kind: "task.created",
          actor: "owner",
          data: { title: input.title },
          dedupeKey: `cmd:${input.requestId}`,
        }),
        {
          requestId: input.requestId,
          method: "factory.task.create",
          sessionId: session.sessionId,
          payload: input,
        },
        (created, eventSequence) => ({
          sequence: eventSequence,
          replayed: false,
          taskId: created.taskId,
          number: created.number,
          key: factoryTaskKey(row.taskPrefix, created.number),
          column: state,
        }),
      );
      return {
        sequence,
        replayed: false,
        taskId: task.taskId,
        number: task.number,
        key: factoryTaskKey(row.taskPrefix, task.number),
        column: state,
      };
    }),
    update: Effect.fn("FactoryTasks.update")(function* (input, session) {
      const task = yield* taskOf(input.taskId);
      if (task.revision !== input.expectedRevision) return yield* stale();
      const patch = input.patch;
      const basisFields = ["description", "acceptanceCriteria", "baseBranch"] as const;
      // A running task's brief was frozen at start; only its title, priority and labels change.
      if (task.state === "started" && basisFields.some((field) => patch[field] !== undefined))
        return yield* new FactoryRequestError({
          reason: "move-refused",
          refusal: "locked-while-running",
          message:
            "The description, acceptance criteria and base branch are fixed while the task runs.",
        });
      let criteria: ReadonlyArray<FactoryCriterion> | undefined;
      if (patch.acceptanceCriteria !== undefined) {
        const used = new Set(task.criteria.map((criterion) => Number(criterion.id.slice(2))));
        let next = Math.max(0, ...used) + 1;
        criteria = patch.acceptanceCriteria.map((criterion) =>
          criterion.id !== undefined
            ? { id: criterion.id, text: criterion.text }
            : { id: `AC${next++}`, text: criterion.text },
        );
      }
      const fields = Object.keys(patch).filter(
        (field) => patch[field as keyof typeof patch] !== undefined,
      );
      const changed = yield* store.changeTask(
        task.taskId,
        input.expectedRevision,
        {
          ...(patch.title === undefined ? {} : { title: patch.title }),
          ...(patch.description === undefined ? {} : { description: patch.description }),
          ...(criteria === undefined ? {} : { criteria }),
          ...(patch.priority === undefined ? {} : { priority: patch.priority }),
          ...(patch.labels === undefined ? {} : { labels: patch.labels }),
          ...(patch.baseBranch === undefined ? {} : { baseBranch: patch.baseBranch }),
        },
        {
          kind: "task.updated",
          actor: "owner",
          data: { fields },
          dedupeKey: `cmd:${input.requestId}`,
        },
        {
          requestId: input.requestId,
          method: "factory.task.update",
          sessionId: session.sessionId,
          payload: input,
        },
        (updated, sequence) => ({ sequence, replayed: false, revision: updated.revision }),
      );
      if (Option.isNone(changed)) return yield* stale();
      return {
        sequence: changed.value.sequence,
        replayed: false,
        revision: changed.value.task.revision,
      };
    }),
    move: Effect.fn("FactoryTasks.move")(function* (projectOf, input, session) {
      const task = yield* taskOf(input.taskId);
      const row = yield* enabledProject(task.projectId);
      const key = factoryTaskKey(row.taskPrefix, task.number);
      const from = factoryColumnOf(task);
      const decision = factoryMoveDecision(from, input.to);
      if (decision.kind === "refused")
        return yield* new FactoryRequestError({
          reason: "move-refused",
          refusal: decision.refusal,
          taskId: task.taskId,
          message:
            decision.refusal === "only-backlog-or-ready"
              ? "A task can only go to Ready from here. The factory moves it after that."
              : `${key} moves on its own while the factory works. To stop it, open the task and cancel the run.`,
        });
      if (task.revision !== input.expectedRevision) return yield* stale();
      if (decision.kind === "same")
        return {
          sequence: 0,
          replayed: false,
          column: from,
          revision: task.revision,
          started: false,
        };
      if (decision.to === "ready") {
        // The folder is read again just before a task may start, so a fresh edit counts.
        const project = yield* projectOf(task.projectId);
        const check = yield* definitions.refresh({
          projectId: task.projectId,
          workspaceRoot: project.workspaceRoot,
          folder: row.folder,
        });
        // As the approved board shows it: while the folder on disk has a problem, nothing starts.
        if (!check.valid)
          return yield* new FactoryRequestError({
            reason: "setup-problem",
            taskId: task.taskId,
            message:
              "Tasks can't start until the factory setup is fixed. The problem is shown above the board.",
          });
      }
      const changed = yield* store.changeTask(
        task.taskId,
        input.expectedRevision,
        { state: decision.to },
        {
          kind: "task.moved",
          actor: "owner",
          data: { from, to: decision.to },
          dedupeKey: `cmd:${input.requestId}`,
        },
        {
          requestId: input.requestId,
          method: "factory.task.move",
          sessionId: session.sessionId,
          payload: input,
        },
        (moved, sequence) => ({
          sequence,
          replayed: false,
          column: decision.to,
          revision: moved.revision,
          started: false,
        }),
      );
      if (Option.isNone(changed)) return yield* stale();
      return {
        sequence: changed.value.sequence,
        replayed: false,
        column: decision.to,
        revision: changed.value.task.revision,
        started: false,
      };
    }),
  });
});

export const layer = Layer.effect(FactoryTasks, make);
