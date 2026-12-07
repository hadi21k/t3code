import {
  type FactoryCommandAck,
  type FactoryCriterion,
  factoryMoveDecision,
  type FactoryProjectEnableInput,
  type FactoryProjectUpdateInput,
  FactoryRequestError,
  type FactoryTaskArchiveInput,
  type FactoryTaskCreateInput,
  type FactoryTaskCreateResult,
  type FactoryTaskMoveInput,
  type FactoryTaskMoveResult,
  type FactoryTaskUpdateInput,
  type RuntimeMode,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import type { FactoryProjectContext } from "./FactoryBoard.ts";
import {
  defaultTaskPrefix,
  factoryColumnOf,
  factoryProjectUnavailable,
  factoryTaskKey,
} from "./factoryCards.ts";
import * as FactoryDefinitions from "./FactoryDefinitions.ts";
import { decideFactoryOverrides } from "./FactoryOverrides.ts";
import * as FactoryStore from "./FactoryStore.ts";
import { FactoryTaskFiles } from "./FactoryTaskFiles.ts";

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
    readonly archive: (
      input: FactoryTaskArchiveInput,
      session: FactorySession,
    ) => Effect.Effect<FactoryCommandAck, TaskError>;
    /**
     * Turns the project's factory off on this instance, or back on (nothing is deleted), or
     * replaces its personal overrides, which may never loosen the factory.
     */
    readonly updateProject: (
      project: FactoryProjectContext,
      input: FactoryProjectUpdateInput,
      session: FactorySession,
      /** The highest mode this instance grants the project's stages. */
      instanceCap: RuntimeMode,
    ) => Effect.Effect<FactoryCommandAck, TaskError>;
  }
>()("t3/factory/FactoryTasks") {}

const notEnabled = () => factoryProjectUnavailable(false);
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
  const files = yield* FactoryTaskFiles;

  const enabledProject = Effect.fn("FactoryTasks.enabledProject")(function* (
    projectId: FactoryProjectContext["projectId"],
  ) {
    const project = yield* store.getProject(projectId);
    if (Option.isNone(project) || !project.value.enabled)
      return yield* factoryProjectUnavailable(Option.isSome(project));
    return project.value;
  });

  const taskOf = Effect.fn("FactoryTasks.taskOf")(function* (
    taskId: FactoryTaskUpdateInput["taskId"],
  ) {
    const task = yield* store.getTask(taskId);
    if (Option.isNone(task) || task.value.state === "archived") return yield* notFound();
    return task.value;
  });

  /**
   * The state an archived task left, from its newest archive line: a run's late events can follow
   * it. An archive that did not note it is from before a run's task could be archived.
   */
  const archivedStateOf = Effect.fn("FactoryTasks.archivedStateOf")(function* (
    task: FactoryStore.FactoryTaskRow,
  ) {
    const archived = yield* store.lastTaskEvent(task.taskId, { kind: "task.archived" });
    const from = Option.getOrUndefined(archived)?.data as { readonly from?: string } | undefined;
    return from?.from ?? (task.runId === null ? "backlog" : null);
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
      // New tasks wait in Backlog unless the project's setup is valid and sends them on.
      const check = yield* definitions.refresh({
        projectId: project.projectId,
        workspaceRoot: project.workspaceRoot,
        folder: row.folder,
      });
      const state = check.valid && check.content?.backlogToReady === true ? "ready" : "backlog";
      const criteria: ReadonlyArray<FactoryCriterion> = (input.acceptanceCriteria ?? []).map(
        (text, index) => ({ id: `AC${index + 1}`, text }),
      );
      const baseBranch =
        input.baseBranch ?? (yield* definitions.currentBranch(project.workspaceRoot));
      // A new task has no files of its own yet: only uploads.
      const kept = yield* files.keep(input.attachments ?? [], []);
      const attachments = kept.attachments;
      const { task, sequence } = yield* store
        .createTask(
          {
            projectId: project.projectId,
            title: input.title,
            description: input.description ?? "",
            criteria,
            priority: input.priority ?? "normal",
            labels: input.labels ?? [],
            attachments,
            repository: project.title,
            baseBranch,
            state,
          },
          () => ({
            kind: "task.created",
            actor: "owner",
            // The highest criterion number issued, so a removed id is never given out again.
            data: { title: input.title, criteriaIssued: criteria.length },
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
        )
        .pipe(Effect.tapError(() => kept.release));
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
      yield* enabledProject(task.projectId);
      if (task.revision !== input.expectedRevision) return yield* stale();
      const patch = input.patch;
      const basisFields = [
        "description",
        "acceptanceCriteria",
        "attachments",
        "baseBranch",
      ] as const;
      // A running task's brief was frozen at start; only its title, priority and labels change.
      if (task.state === "started" && basisFields.some((field) => patch[field] !== undefined))
        return yield* new FactoryRequestError({
          reason: "move-refused",
          refusal: "locked-while-running",
          message:
            "The description, acceptance criteria, files and base branch are fixed while the task runs.",
        });
      let criteria: ReadonlyArray<FactoryCriterion> | undefined;
      let criteriaIssued: number | undefined;
      if (patch.acceptanceCriteria !== undefined) {
        // Ids are the task's own and never renumbered: a kept id must be one it has, once.
        const held = new Set(task.criteria.map((criterion) => criterion.id));
        const kept = patch.acceptanceCriteria.flatMap((criterion) =>
          criterion.id === undefined ? [] : [criterion.id],
        );
        if (kept.some((id) => !held.has(id)) || new Set(kept).size !== kept.length)
          return yield* new FactoryRequestError({
            reason: "invalid-input",
            message: "A kept acceptance criterion must be one this task has, listed once.",
          });
        const issued = Math.max(
          yield* store.criteriaIssued(task.taskId),
          ...task.criteria.map((criterion) => Number(criterion.id.slice(2))),
        );
        const added = patch.acceptanceCriteria.filter((criterion) => criterion.id === undefined);
        // Ids run to AC999, the contract's id pattern.
        if (issued + added.length > 999)
          return yield* new FactoryRequestError({
            reason: "invalid-input",
            message: `A task has at most 999 acceptance criterion ids, and this one can take ${Math.max(0, 999 - issued)} more.`,
          });
        let next = issued + 1;
        criteria = patch.acceptanceCriteria.map((criterion) =>
          criterion.id !== undefined
            ? { id: criterion.id, text: criterion.text }
            : { id: `AC${next++}`, text: criterion.text },
        );
        criteriaIssued = next - 1;
      }
      const fields = Object.keys(patch).filter(
        (field) => patch[field as keyof typeof patch] !== undefined,
      );
      // Last before the write, so a refused patch copies nothing.
      const kept =
        patch.attachments === undefined
          ? undefined
          : yield* files.keep(patch.attachments, task.attachments);
      const attachments = kept?.attachments;
      const changed = yield* store
        .changeTask(
          task.taskId,
          input.expectedRevision,
          {
            ...(patch.title === undefined ? {} : { title: patch.title }),
            ...(patch.description === undefined ? {} : { description: patch.description }),
            ...(criteria === undefined ? {} : { criteria }),
            ...(patch.priority === undefined ? {} : { priority: patch.priority }),
            ...(patch.labels === undefined ? {} : { labels: patch.labels }),
            ...(attachments === undefined ? {} : { attachments }),
            ...(patch.baseBranch === undefined ? {} : { baseBranch: patch.baseBranch }),
            ...(patch.taskType === undefined ? {} : { taskType: patch.taskType }),
          },
          {
            kind: "task.updated",
            actor: "owner",
            data: criteriaIssued === undefined ? { fields } : { fields, criteriaIssued },
            dedupeKey: `cmd:${input.requestId}`,
          },
          {
            requestId: input.requestId,
            method: "factory.task.update",
            sessionId: session.sessionId,
            payload: input,
          },
          (updated, sequence) => ({ sequence, replayed: false, revision: updated.revision }),
        )
        .pipe(Effect.tapError(() => kept?.release ?? Effect.void));
      if (Option.isNone(changed)) {
        if (kept !== undefined) yield* kept.release;
        return yield* stale();
      }
      if (attachments !== undefined) {
        const listed = new Set(attachments.map((attachment) => attachment.id));
        yield* files.drop(task.attachments.filter((attachment) => !listed.has(attachment.id)));
      }
      return {
        sequence: changed.value.sequence,
        replayed: false,
        revision: changed.value.task.revision,
      };
    }),
    move: Effect.fn("FactoryTasks.move")(function* (projectOf, input, session) {
      const stored = yield* store.getTask(input.taskId);
      // An archived task comes back to Backlog this way, and only this way.
      if (Option.isSome(stored) && stored.value.state === "archived" && input.to === "backlog") {
        yield* enabledProject(stored.value.projectId);
        // Its objective planned it; a new breakdown, not a restore, brings its work back (D47).
        if (stored.value.objective !== null)
          return yield* new FactoryRequestError({
            reason: "move-refused",
            taskId: stored.value.taskId,
            message:
              "A task of an objective cannot come back on its own. Adjust the objective to plan the work again.",
          });
        if (stored.value.revision !== input.expectedRevision) return yield* stale();
        // A restored task goes back where it was archived from: Backlog, or Done for a finished run.
        const archivedFrom = yield* archivedStateOf(stored.value);
        if (archivedFrom === null)
          return yield* new FactoryRequestError({
            reason: "move-refused",
            taskId: stored.value.taskId,
            message: "A task that has run cannot go back to Backlog. Create a new task instead.",
          });
        const back = archivedFrom === "started" ? ("started" as const) : ("backlog" as const);
        const column = back === "started" ? ("done" as const) : ("backlog" as const);
        const restored = yield* store.changeTask(
          stored.value.taskId,
          input.expectedRevision,
          { state: back },
          {
            kind: "task.restored",
            actor: "owner",
            data: { to: column },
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
            column,
            revision: moved.revision,
            started: false,
          }),
        );
        if (Option.isNone(restored)) return yield* stale();
        return {
          sequence: restored.value.sequence,
          replayed: false,
          column,
          revision: restored.value.task.revision,
          started: false,
        };
      }
      const task = yield* taskOf(input.taskId);
      const row = yield* enabledProject(task.projectId);
      const key = factoryTaskKey(row.taskPrefix, task.number);
      const from = factoryColumnOf(task);
      const decision = factoryMoveDecision(from, input.to);
      // An objective moves its own tasks to Ready once their blockers merged (D47).
      if (decision.kind === "allowed" && task.objective !== null)
        return yield* new FactoryRequestError({
          reason: "move-refused",
          refusal: "moves-on-its-own",
          taskId: task.taskId,
          message: `${key} belongs to an objective, which moves it to Ready once the tasks it waits on are merged.`,
        });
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
        const project = yield* projectOf(task.projectId);
        const check = yield* definitions.refresh({
          projectId: task.projectId,
          workspaceRoot: project.workspaceRoot,
          folder: row.folder,
        });
        // As the approved board shows it: while the project has no working setup, nothing starts.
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
    archive: Effect.fn("FactoryTasks.archive")(function* (input, session) {
      const task = yield* taskOf(input.taskId);
      yield* enabledProject(task.projectId);
      // A running task is stopped from its page first; archiving only hides one at rest, which
      // for a started task means its run has ended.
      const atRest =
        task.state === "backlog" || (task.state === "started" && task.finishedAt !== null);
      if (!atRest)
        return yield* new FactoryRequestError({
          reason: "move-refused",
          taskId: task.taskId,
          message: "Only a task in Backlog or Done can be archived.",
        });
      const changed = yield* store.changeTask(
        task.taskId,
        task.revision,
        { state: "archived" },
        {
          kind: "task.archived",
          actor: "owner",
          data: { from: task.state },
          dedupeKey: `cmd:${input.requestId}`,
        },
        {
          requestId: input.requestId,
          method: "factory.task.archive",
          sessionId: session.sessionId,
          payload: input,
        },
        (_archived, sequence) => ({ sequence, replayed: false }),
      );
      if (Option.isNone(changed)) return yield* stale();
      return { sequence: changed.value.sequence, replayed: false };
    }),
    updateProject: Effect.fn("FactoryTasks.updateProject")(
      function* (project, input, session, instanceCap) {
        const row = yield* store.getProject(project.projectId);
        if (Option.isNone(row)) return yield* notEnabled();
        const projectStale = new FactoryRequestError({
          reason: "stale",
          message: "This project's factory changed since it was shown. Look at it again and retry.",
        });
        const receipt = {
          requestId: input.requestId,
          method: "factory.project.update",
          sessionId: session.sessionId,
          payload: input,
        };
        if (input.patch.enabled !== undefined && input.patch.overrides !== undefined)
          return yield* new FactoryRequestError({
            reason: "invalid-input",
            message: "Turn the factory on or off and change overrides in separate requests.",
          });
        if (input.patch.overrides !== undefined) {
          const current = row.value.currentDefinitionHash;
          const version =
            current === null ? Option.none() : yield* store.getVersion(project.projectId, current);
          if (Option.isNone(version))
            return yield* new FactoryRequestError({
              reason: "setup-problem",
              message: "Overrides need a working setup to check them against. Set one up first.",
            });
          const decision = decideFactoryOverrides(
            input.patch.overrides,
            version.value.content,
            instanceCap,
          );
          if (!decision.ok)
            return yield* new FactoryRequestError({
              reason: "invalid-input",
              message: decision.message,
            });
          const { applied } = yield* store.setProjectOverrides({
            projectId: project.projectId,
            overrides: decision.overrides,
            expectedRevision: input.expectedRevision,
            receipt,
          });
          if (!applied) return yield* projectStale;
          return { sequence: 0, replayed: false };
        }
        if (input.patch.enabled === undefined) return { sequence: 0, replayed: false };
        const { applied } = yield* store.setProjectEnabled({
          projectId: project.projectId,
          enabled: input.patch.enabled,
          expectedRevision: input.expectedRevision,
          receipt,
        });
        if (!applied) return yield* projectStale;
        return { sequence: 0, replayed: false };
      },
    ),
  });
});

export const layer = Layer.effect(FactoryTasks, make);
