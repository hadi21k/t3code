import {
  CommandId,
  FactoryRequestError,
  FactoryTaskId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2TurnItem,
  ProjectId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import {
  COMMAND_TOOLS,
  isMergeCommand,
  MERGE_REFUSED,
} from "../../orchestration-v2/Adapters/ClaudeAgentProfile.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import { forkParked } from "../../serverActivation.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as Workflows from "../../workflows/Workflows.ts";
import * as FactoryDefinitions from "../FactoryDefinitions.ts";
import { FactoryStore } from "../FactoryStore.ts";
import { FACTORY_WORKFLOW } from "./factoryTask.ts";
import { FactoryRunStore, type StartedTask } from "./FactoryRunStore.ts";
import { layerFactoryOverrides, storedFactoryOverrides } from "../FactoryOverrides.ts";
import { FACTORY_OBJECTIVE_PLAN_WORKFLOW } from "../objectives/objectivePlan.ts";
import { advanceObjectives } from "../objectives/objectiveRecord.ts";
import { ObjectiveStore } from "../objectives/ObjectiveStore.ts";
import { runOverridesOf, storeFiles } from "./frozen.ts";

/** Who answered, as the WebSocket handler knows the session. */
export interface FactorySession {
  readonly sessionId: string;
  readonly label?: string | undefined;
}

export type AnswerDecision = "approve" | "request-changes" | "reject" | "retry" | "answer";

/** What a read-only stage may not do; its reads, questions and sign-ins are the owner's to answer. */
const WRITE_REQUESTS = new Set(["file-change", "command"]);

const READ_ONLY_FEEDBACK =
  "This stage is read-only. Do not change files; report what should change in your result.";

const textOf = (value: unknown): string =>
  typeof value === "string" ? value : value === undefined ? "" : JSON.stringify(value);

/**
 * Whether a turn item is the merge guard's own refusal: a merge command whose output opens with
 * its reason. Bash comes as a command item; Monitor and PowerShell as tool items. The cheap test
 * comes first: this runs on every update of every thread.
 */
export const refusedMergeOf = (item: OrchestrationV2TurnItem): boolean => {
  const [command, output] =
    item.type === "command_execution"
      ? [item.input, textOf(item.output)]
      : item.type === "dynamic_tool" && item.toolName !== null && COMMAND_TOOLS.has(item.toolName)
        ? [
            textOf((item.input as { readonly command?: unknown } | null)?.command),
            textOf(item.output),
          ]
        : [null, ""];
  return (
    command !== null && output.slice(0, 400).includes(MERGE_REFUSED) && isMergeCommand(command)
  );
};

/** A run holds a slot while an agent, a check or a pull request push of it works (tech-spec 8.1). */
export const holdsSlot = (run: { readonly status: string; readonly detail: string | null }) =>
  run.status === "running" ||
  (run.status === "waiting" &&
    run.detail !== null &&
    (run.detail.startsWith("agent ") || run.detail.startsWith("queue ")));

const refused = (message: string, reason: FactoryRequestError["reason"] = "move-refused") =>
  new FactoryRequestError({ reason, message });

export class FactoryRuns extends Context.Service<
  FactoryRuns,
  {
    /** Starts the scheduler, the observer, the read-only guard and the startup reconcile. */
    readonly start: Effect.Effect<void, never, Scope.Scope>;
    /** Fills free run slots with Ready tasks, highest priority first. */
    readonly tick: Effect.Effect<void>;
    readonly cancel: (
      taskId: FactoryTaskId,
      session: FactorySession,
      requestId: string,
    ) => Effect.Effect<void, FactoryRequestError>;
    readonly resume: (
      taskId: FactoryTaskId,
      session: FactorySession,
      requestId: string,
    ) => Effect.Effect<void, FactoryRequestError>;
    readonly answer: (input: {
      readonly taskId: FactoryTaskId;
      readonly question: string;
      readonly decision: AnswerDecision;
      readonly comment: string | null;
      readonly session: FactorySession;
      readonly requestId: string;
    }) => Effect.Effect<void, FactoryRequestError>;
  }
>()("t3/factory/run/FactoryRuns") {}

const make = Effect.gen(function* () {
  const store = yield* FactoryStore;
  const runs = yield* FactoryRunStore;
  const workflows = yield* Workflows.Workflows;
  const settings = yield* ServerSettings.ServerSettingsService;
  const definitions = yield* FactoryDefinitions.FactoryDefinitions;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const objectives = yield* ObjectiveStore;
  const tickLock = yield* Semaphore.make(1);

  const enabled = settings.getSettings.pipe(
    Effect.map((current) => current.factoryEnabled),
    Effect.orElseSucceed(() => false),
  );

  const runOf = (runId: string) =>
    workflows.get(runId).pipe(
      Effect.map((found) => Option.some(found.run)),
      Effect.orElseSucceed(() => Option.none()),
    );

  /**
   * Starts one Ready task: pins the version it starts under, then the engine's run. True when it
   * took a run slot.
   */
  const startTask = Effect.fn("FactoryRuns.startTask")(function* (
    taskId: FactoryTaskId,
    projectId: ProjectId,
  ) {
    const project = yield* store.getProject(projectId);
    const row = yield* projects.get(projectId).pipe(Effect.orElseSucceed(() => Option.none()));
    if (Option.isNone(project) || Option.isNone(row)) return false;
    const location = {
      projectId,
      title: row.value.title,
      workspaceRoot: row.value.workspaceRoot,
      folder: project.value.folder,
    };
    const read = yield* definitions.read(location);
    // The task pins the stored setup's current version as it stands at its start.
    const pinned = read.current?.hash;
    if (pinned === undefined || read.problems.some((problem) => problem.severity === "error"))
      return false;
    const encoder = new TextEncoder();
    const files = read.files.map((file) => ({
      path: file.path,
      bytes: encoder.encode(file.content),
    }));
    const started = yield* runs.startTask(taskId, pinned, storeFiles(files));
    if (Option.isNone(started)) return false;
    yield* launchRun(started.value);
    return true;
  });

  /** The instance's overrides as they stand now, layered over the pinned version (D20). */
  const overridesAtStart = Effect.fn("FactoryRuns.overridesAtStart")(function* (task: StartedTask) {
    const project = yield* store.getProject(task.projectId);
    const version = yield* store.getVersion(task.projectId, task.definitionHash);
    if (Option.isNone(project) || Option.isNone(version)) return undefined;
    return runOverridesOf(
      layerFactoryOverrides(version.value.content, storedFactoryOverrides(project.value.overrides)),
    );
  });

  const launchRun = Effect.fn("FactoryRuns.launchRun")(function* (task: StartedTask) {
    const overrides = yield* overridesAtStart(task);
    const { runId } = yield* workflows
      .start(
        FACTORY_WORKFLOW,
        {
          taskId: task.taskId,
          projectId: task.projectId,
          attempt: task.attempt,
          definitionHash: task.definitionHash,
          ...(overrides === undefined ? {} : { overrides }),
        },
        { idempotencyKey: `${FACTORY_WORKFLOW}:${task.taskId}:${task.attempt}` },
      )
      .pipe(Effect.orDie);
    yield* runs.setRunId(task.taskId, task.attempt, runId);
  });

  const tick = tickLock
    .withPermits(1)(
      Effect.gen(function* () {
        if (!(yield* enabled)) return;
        // Objectives first: a task whose blockers just merged is Ready before slots are filled.
        yield* advanceObjectives({ objectives, store }).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("The factory could not move its objectives on", { cause }),
          ),
        );
        const current = yield* settings.getSettings.pipe(Effect.orDie);
        const started = yield* runs.startedTasks;
        let holding = 0;
        for (const task of started) {
          if (task.runId === null) {
            holding += 1;
            continue;
          }
          const run = yield* runOf(task.runId);
          if (Option.isNone(run) || holdsSlot(run.value)) holding += 1;
        }
        let free = current.factoryMaxConcurrentRuns - holding;
        if (free <= 0) return;
        for (const candidate of yield* runs.readyCandidates) {
          if (free <= 0) break;
          if (yield* startTask(candidate.taskId, candidate.projectId)) free -= 1;
        }
      }),
    )
    .pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("The factory scheduler could not start tasks", { cause }),
      ),
    );

  const requireRun = Effect.fn("FactoryRuns.requireRun")(function* (taskId: FactoryTaskId) {
    const task = yield* store.getTask(taskId).pipe(Effect.orDie);
    if (Option.isNone(task)) return yield* refused("This task does not exist.", "not-found");
    if (task.value.state !== "started" || task.value.runId === null) {
      return yield* refused("This task is not running.");
    }
    return { task: task.value, runId: task.value.runId };
  });

  const openQuestions = (runId: string) =>
    workflows.questions.pipe(
      Effect.map((questions) => questions.filter((question) => question.runId === runId)),
      Effect.orElseSucceed(() => []),
    );

  /** The factory's approval row first, then the engine's answer: a gate passes on the row only. */
  const answer = Effect.fn("FactoryRuns.answer")(function* (input: {
    readonly taskId: FactoryTaskId;
    readonly question: string;
    readonly decision: AnswerDecision;
    readonly comment: string | null;
    readonly session: FactorySession;
    readonly requestId: string;
  }) {
    const { task, runId } = yield* requireRun(input.taskId);
    const open = (yield* openQuestions(runId)).find((question) => question.name === input.question);
    if (open === undefined) return yield* refused("This question is no longer open.", "stale");
    const kind = (open.kind ?? "question") as "gate" | "budget" | "question" | "commands";
    const comment = input.comment?.trim() ?? "";
    if (["request-changes", "reject", "answer"].includes(input.decision) && comment.length === 0) {
      return yield* refused(
        input.decision === "reject"
          ? "Say why this should not go ahead."
          : input.decision === "answer"
            ? "Write your answer."
            : "Say what should change.",
        "invalid-input",
      );
    }
    const request = open.request as {
      readonly choices?: ReadonlyArray<string>;
      readonly data?: { readonly stage?: string; readonly commandsHash?: string };
    };
    const choice = input.decision === "answer" ? "answer" : input.decision;
    if (request.choices !== undefined && !request.choices.includes(choice)) {
      return yield* refused(`This question takes ${request.choices.join(", ")}.`, "invalid-input");
    }
    const label = input.session.label ?? "you";
    const iteration = Number(/:(\d+)(?::|$)/.exec(input.question)?.[1] ?? "1") || 1;
    const { inserted } = yield* runs
      .insertApproval(
        {
          taskId: input.taskId,
          runId,
          question: input.question,
          kind,
          stage: request.data?.stage ?? null,
          iteration,
          decision: input.decision,
          comment: comment.length === 0 ? null : comment,
          sessionId: input.session.sessionId,
          label,
          requestId: input.requestId,
        },
        {
          kind:
            kind === "commands"
              ? "commands.approved"
              : kind === "question"
                ? "question.answered"
                : "approval.decided",
          actor: "owner",
          data: {
            question: input.question,
            decision: input.decision,
            comment: comment.length === 0 ? null : comment,
            by: label,
            session: input.session.sessionId,
            ...(kind === "commands" ? { commandsHash: request.data?.commandsHash ?? null } : {}),
          },
          dedupeKey: `cmd:${input.requestId}`,
        },
        task.projectId,
      )
      .pipe(Effect.orDie);
    if (!inserted) {
      // A withdrawal or another device's answer won; only a retry of this request goes on.
      const stored = yield* runs.approval(runId, input.question).pipe(Effect.orDie);
      if (Option.isNone(stored) || stored.value.requestId !== input.requestId) {
        return yield* refused("This question is no longer open.", "stale");
      }
    }
    if (kind === "commands" && request.data?.commandsHash !== undefined) {
      yield* runs.approveCommands(task.projectId, request.data.commandsHash).pipe(Effect.orDie);
    }
    yield* workflows
      .answer(
        runId,
        input.question,
        { choice, ...(comment.length === 0 ? {} : { reason: comment }) },
        {
          label,
          sessionId: input.session.sessionId,
        },
      )
      .pipe(Effect.orDie);
  });

  const cancel = Effect.fn("FactoryRuns.cancel")(function* (
    taskId: FactoryTaskId,
    session: FactorySession,
    requestId: string,
  ) {
    const { task, runId } = yield* requireRun(taskId);
    const opened = yield* runs
      .lastRunEvent(taskId, ["pr.opened", "pr.merged", "pr.closed"])
      .pipe(Effect.orDie);
    if (Option.isSome(opened) && opened.value.kind === "pr.opened") {
      return yield* refused("The pull request is open; close it on the forge to stop this task.");
    }
    // After a merge at level 2 or 3 the run watches the base branch (D48); its change is merged,
    // so it never goes back to Backlog: the watch ends on its own.
    if (Option.isSome(opened) && opened.value.kind === "pr.merged") {
      return yield* refused(
        "The pull request is merged; the factory is checking the base branch and finishes on its own.",
      );
    }
    for (const question of yield* openQuestions(runId)) {
      yield* runs
        .insertApproval(
          {
            taskId,
            runId,
            question: question.name,
            kind: (question.kind ?? "question") as "gate",
            stage: null,
            iteration: 1,
            decision: "withdrawn",
            comment: null,
            sessionId: session.sessionId,
            label: session.label ?? "you",
            requestId: `${requestId}:${question.name}`,
          },
          {
            kind: "approval.withdrawn",
            actor: "owner",
            data: { question: question.name, by: session.label ?? "you" },
            dedupeKey: `cmd:${requestId}:${question.name}`,
          },
          task.projectId,
        )
        .pipe(Effect.orDie);
    }
    yield* runs
      .returnToBacklog(taskId, runId, {
        kind: "run.cancelled",
        actor: "owner",
        data: { runId, reason: "cancelled by you" },
        dedupeKey: `cmd:${requestId}`,
      })
      .pipe(Effect.orDie);
    yield* workflows.cancel(runId, "cancelled by the owner").pipe(Effect.ignore);
  });

  /** Resume: a paused run's failed step again, a spent budget's retry, or a lost run anew. */
  const resume = Effect.fn("FactoryRuns.resume")(function* (
    taskId: FactoryTaskId,
    session: FactorySession,
    requestId: string,
  ) {
    const task = yield* store.getTask(taskId).pipe(Effect.orDie);
    if (Option.isNone(task) || task.value.state !== "started") {
      return yield* refused("This task is not running.");
    }
    const runId = task.value.runId;
    const run = runId === null ? Option.none() : yield* runOf(runId);
    // A task the verifier ended before any change (D41) starts again, under the type it has now.
    const endedByPremise =
      Option.isSome(run) &&
      run.value.status === "stopped" &&
      (run.value.detail === "cannot-reproduce" || run.value.detail === "wrong-premise");
    if (runId === null || Option.isNone(run) || endedByPremise) {
      // The run is gone (run-missing): a new attempt from Ready.
      yield* runs
        .returnToBacklog(
          taskId,
          runId,
          {
            kind: "run.resumed",
            actor: "owner",
            data: { stage: null, by: session.label ?? "you", newAttempt: true },
            dedupeKey: `cmd:${requestId}`,
          },
          "ready",
        )
        .pipe(Effect.orDie);
      return;
    }
    const budget = (yield* openQuestions(runId)).find((question) => question.kind === "budget");
    if (budget !== undefined) {
      return yield* answer({
        taskId,
        question: budget.name,
        decision: "retry",
        comment: null,
        session,
        requestId,
      });
    }
    if (run.value.status !== "paused") return yield* refused("This task is not stopped.");
    yield* runs
      .appendEvent(taskId, runId, {
        kind: "run.resumed",
        actor: "owner",
        data: { by: session.label ?? "you" },
        dedupeKey: `cmd:${requestId}`,
      })
      .pipe(Effect.orDie);
    yield* workflows.resume(runId).pipe(Effect.orDie);
  });

  /**
   * Refuses a write attempt in a read-only factory stage (D24). A request from a stage that may
   * write is the owner's to answer in the stage's thread; the task shows it in Needs you.
   */
  const guard = Effect.fn("FactoryRuns.guard")(function* (threadId: ThreadId, requestId: string) {
    const shell = yield* projections
      .getThreadShell(threadId)
      .pipe(Effect.orElseSucceed(() => null));
    const origin = shell?.workflowRun;
    const stageName = (step: string) =>
      step.startsWith("coordinator:") ? "Coordinator" : (step.split(":")[1] ?? step);
    if (shell === null || origin === undefined || origin.workflow !== FACTORY_WORKFLOW) return;
    const task = yield* runs
      .taskOfRun(origin.runId)
      .pipe(Effect.orElseSucceed(() => Option.none()));
    if (Option.isNone(task)) return;
    const request = yield* projections
      .getRuntimeRequest(threadId, RuntimeRequestId.make(requestId))
      .pipe(Effect.orElseSucceed(() => null));
    if (request === null || request === undefined) return;
    if (shell.interactionMode !== "plan" || !WRITE_REQUESTS.has(request.kind)) {
      const pending = request.status === "pending";
      yield* runs.appendEvent(task.value.taskId, origin.runId, {
        kind: pending ? "permission.asked" : "permission.answered",
        actor: pending ? "agent" : "owner",
        data: {
          stage: stageName(origin.step),
          threadId,
          requestId,
          tool: request.kind,
        },
        dedupeKey: `${pending ? "perm-ask" : "perm-done"}:${threadId}:${requestId}`,
      });
      return;
    }
    if (request.status !== "pending") return;
    const fresh = yield* runs.appendEvent(task.value.taskId, origin.runId, {
      kind: "permission.refused",
      actor: "factory",
      data: {
        stage: stageName(origin.step),
        step: origin.step,
        threadId,
        requestId,
        tool: request.kind,
        detail: READ_ONLY_FEEDBACK,
      },
      dedupeKey: `perm:${threadId}:${requestId}`,
    });
    yield* engine
      .dispatch({
        type: "runtime-request.respond",
        commandId: CommandId.make(`server:factory-refuse:${threadId}:${requestId}`),
        threadId,
        requestId: RuntimeRequestId.make(requestId),
        decision: "decline",
        feedback: READ_ONLY_FEEDBACK,
      })
      .pipe(
        Effect.catchCause((cause) =>
          fresh
            ? Effect.logWarning("The factory could not refuse a write attempt", { cause })
            : Effect.void,
        ),
      );
  });

  /** Records a stage's refused merge (D37); the refusal itself is the thread's merge guard. */
  const recordMergeRefusal = Effect.fn("FactoryRuns.recordMergeRefusal")(function* (
    threadId: ThreadId,
    itemId: string,
  ) {
    const shell = yield* projections
      .getThreadShell(threadId)
      .pipe(Effect.orElseSucceed(() => null));
    const origin = shell?.workflowRun;
    if (shell === null || origin === undefined || origin.workflow !== FACTORY_WORKFLOW) return;
    const task = yield* runs
      .taskOfRun(origin.runId)
      .pipe(Effect.orElseSucceed(() => Option.none()));
    if (Option.isNone(task)) return;
    yield* runs
      .appendEvent(task.value.taskId, origin.runId, {
        kind: "merge.refused",
        actor: "factory",
        data: {
          stage: origin.step.startsWith("coordinator:")
            ? "Coordinator"
            : (origin.step.split(":")[1] ?? origin.step),
          threadId,
        },
        dedupeKey: `merge:${threadId}:${itemId}`,
      })
      .pipe(Effect.ignore);
  });

  const onDomainEvent = (event: OrchestrationV2DomainEvent) =>
    event.type === "runtime-request.updated"
      ? guard(event.threadId, event.payload.id)
      : event.type === "turn-item.updated" && refusedMergeOf(event.payload)
        ? recordMergeRefusal(event.payload.threadId, event.payload.id)
        : Effect.void;

  /** Pending requests of factory threads at start, which no live event will announce again. */
  const refuseWaiting = Effect.fn("FactoryRuns.refuseWaiting")(function* () {
    for (const task of yield* runs.startedTasks) {
      if (task.runId === null) continue;
      const running = yield* workflows.get(task.runId).pipe(
        Effect.map((found) =>
          found.steps.flatMap((step) => (step.threadId ? [step.threadId] : [])),
        ),
        Effect.orElseSucceed((): ReadonlyArray<string> => []),
      );
      const finished = yield* runs.threadsOfRun(task.runId);
      for (const threadId of new Set([...finished, ...running])) {
        const records = yield* projections
          .getThreadRecords(ThreadId.make(threadId), ["runtimeRequests"])
          .pipe(Effect.orElseSucceed(() => null));
        for (const request of records?.runtimeRequests ?? []) {
          if (request.status === "pending") yield* guard(ThreadId.make(threadId), request.id);
        }
      }
    }
  });

  /** Writes what no step can: a run paused or going again, so the board follows it (tech-spec 2.1). */
  const observe = (update: {
    readonly runs?: ReadonlyArray<{
      readonly runId: string;
      readonly workflow: string;
      readonly status: string;
      readonly detail: string | null;
      readonly updatedAt: string;
    }>;
  }) =>
    Effect.forEach(
      (update.runs ?? []).filter((run) => run.workflow === FACTORY_WORKFLOW),
      (run) =>
        Effect.gen(function* () {
          const task = yield* runs.taskOfRun(run.runId);
          if (Option.isNone(task)) return;
          if (run.status === "paused") {
            yield* runs.appendEvent(task.value.taskId, run.runId, {
              kind: "run.paused",
              actor: "engine",
              data: { detail: run.detail },
              dedupeKey: `run:${run.runId}:status:paused:${run.updatedAt}`,
            });
          }
          // Any change may free a slot; only this task's views show the run.
          yield* PubSub.publish(store.wakeUps, {
            projectId: task.value.projectId,
            taskId: task.value.taskId,
          });
        }).pipe(Effect.ignore),
      { discard: true },
    );

  /** At start: repair what a crash left between the task rows and the engine (tech-spec 10). */
  const reconcile = Effect.fn("FactoryRuns.reconcile")(function* () {
    for (const task of yield* runs.startedTasks) {
      if (task.runId === null) {
        yield* launchRun(task).pipe(Effect.ignore);
        continue;
      }
      const run = yield* runOf(task.runId);
      if (Option.isNone(run)) {
        yield* runs.appendEvent(task.taskId, task.runId, {
          kind: "run.reconciled",
          actor: "factory",
          data: { runId: task.runId, problem: "run-missing" },
          dedupeKey: `reconcile:${task.runId}:run-missing`,
        });
        continue;
      }
      if (run.value.endedAt !== null) {
        yield* runs.finishTask(task.taskId, task.runId, {
          kind: "run.ended",
          actor: "engine",
          data: { runId: task.runId, outcome: run.value.status, reason: run.value.detail },
          dedupeKey: `run:${task.runId}:end`,
        });
        continue;
      }
      for (const question of yield* openQuestions(task.runId)) {
        const row = yield* runs.approval(task.runId, question.name);
        if (Option.isSome(row) && row.value.decision !== "withdrawn") {
          yield* workflows
            .answer(
              task.runId,
              question.name,
              {
                choice: row.value.decision,
                ...(row.value.comment === null ? {} : { reason: row.value.comment }),
              },
              { label: row.value.label, sessionId: row.value.sessionId },
            )
            .pipe(Effect.ignore);
        }
      }
    }
    // A cancel is written before the engine is told, so a failed or interrupted one goes again.
    for (const cancelled of yield* runs.cancelledOpenRuns) {
      const run = yield* runOf(cancelled.runId);
      if (Option.isNone(run)) continue;
      if (run.value.endedAt === null) {
        yield* workflows.cancel(cancelled.runId, "cancelled by the owner").pipe(Effect.ignore);
        continue;
      }
      yield* runs.finishTask(cancelled.taskId, cancelled.runId, {
        kind: "run.ended",
        actor: "engine",
        data: { runId: cancelled.runId, outcome: run.value.status, reason: run.value.detail },
        dedupeKey: `run:${cancelled.runId}:end`,
      });
    }
  });

  /**
   * A breakdown whose Planner run was never recorded (the server stopped between asking and
   * starting it) is started again under the same key, so it runs once.
   */
  const resumePlans = Effect.fn("FactoryRuns.resumePlans")(function* () {
    for (const objective of yield* objectives.active) {
      if (objective.state !== "planning" || objective.planRunId !== null) continue;
      const started = yield* workflows
        .start(
          FACTORY_OBJECTIVE_PLAN_WORKFLOW,
          {
            objectiveId: objective.objectiveId,
            projectId: objective.projectId,
            attempt: objective.planAttempt,
          },
          {
            idempotencyKey: `${FACTORY_OBJECTIVE_PLAN_WORKFLOW}:${objective.objectiveId}:${objective.planAttempt}`,
          },
        )
        .pipe(Effect.option);
      // Recorded, so a stop can cancel it.
      if (Option.isSome(started))
        yield* objectives
          .change(objective.objectiveId, null, { planRunId: started.value.runId }, null)
          .pipe(Effect.ignore);
    }
  });

  const start = Effect.gen(function* () {
    const wakeUps = yield* PubSub.subscribe(store.wakeUps);
    yield* forkParked(
      Effect.gen(function* () {
        if (!(yield* enabled)) return;
        yield* store.ready.pipe(Effect.ignore);
        yield* refuseWaiting().pipe(Effect.ignore);
        yield* reconcile().pipe(Effect.ignore);
        yield* resumePlans().pipe(Effect.ignore);
        yield* tick;
      }),
    );
    yield* forkParked(
      Stream.fromSubscription(wakeUps).pipe(
        Stream.debounce("200 millis"),
        Stream.runForEach(() => tick),
      ),
    );
    yield* forkParked(
      settings.subscribeChanges.pipe(
        Effect.flatMap((changes) => changes.pipe(Stream.runForEach(() => tick))),
        Effect.ignore,
      ),
    );
    yield* forkParked(
      Stream.runForEach(engine.streamDomainEvents, (event) =>
        onDomainEvent(event).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("The factory guard failed on an event", { cause }),
          ),
        ),
      ),
    );
    yield* forkParked(
      workflows.watch.pipe(
        Stream.runForEach((update) => observe(update as never)),
        Effect.catchCause((cause) =>
          Effect.logWarning("The factory stopped following runs", { cause }),
        ),
      ),
    );
  });

  return FactoryRuns.of({ start, tick, cancel, resume, answer });
});

export const layer = Layer.effect(FactoryRuns, make);
