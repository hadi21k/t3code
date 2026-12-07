import {
  type FactoryObjectiveCommandInput,
  type FactoryObjectiveCommandResult,
  FactoryRequestError,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as Workflows from "../../workflows/Workflows.ts";
import type { FactoryProjectContext } from "../FactoryBoard.ts";
import { factoryProjectUnavailable } from "../factoryCards.ts";
import * as FactoryDefinitions from "../FactoryDefinitions.ts";
import { FactoryStore, type FactoryStoreError } from "../FactoryStore.ts";
import type { FactorySession } from "../FactoryTasks.ts";
import { diffRangeOf } from "../run/FactoryChanges.ts";
import { checkBreakdown } from "./objectiveLogic.ts";
import { FACTORY_OBJECTIVE_PLAN_WORKFLOW } from "./objectivePlan.ts";
import { approveBreakdown, breakdownOffsetOf } from "./objectiveRecord.ts";
import { type ObjectiveRow, ObjectiveStore } from "./ObjectiveStore.ts";

type CommandError = FactoryStoreError | FactoryRequestError;

/** The owner's commands on an objective (D47); the engine moves it on from there. */
export class FactoryObjectives extends Context.Service<
  FactoryObjectives,
  {
    readonly command: (
      projectOf: (
        projectId: FactoryProjectContext["projectId"],
      ) => Effect.Effect<FactoryProjectContext, FactoryRequestError>,
      input: FactoryObjectiveCommandInput,
      session: FactorySession,
    ) => Effect.Effect<FactoryObjectiveCommandResult, CommandError>;
  }
>()("t3/factory/objectives/FactoryObjectives") {}

const stale = () =>
  new FactoryRequestError({
    reason: "stale",
    message: "This objective changed since it was shown. Look at it again and retry.",
  });
const notFound = () =>
  new FactoryRequestError({ reason: "not-found", message: "This objective does not exist." });
const refusedNow = (message: string) => new FactoryRequestError({ reason: "stale", message });

/** The event each command writes, which a retry of it finds. */
const COMMAND_EVENT = {
  edit: "breakdown.edited",
  approve: "breakdown.approved",
  "plan-again": "breakdown.asked",
  "go-on": "milestone.approved",
  adjust: "milestone.adjusted",
  stop: "objective.stopped",
} as const;

const resultOf = (row: ObjectiveRow): FactoryObjectiveCommandResult => ({
  objectiveId: row.objectiveId,
  number: row.number,
  revision: row.revision,
});

const make = Effect.gen(function* () {
  const objectives = yield* ObjectiveStore;
  const store = yield* FactoryStore;
  const workflows = yield* Workflows.Workflows;
  const definitions = yield* FactoryDefinitions.FactoryDefinitions;
  const deps = { objectives, store };

  const enabledProject = Effect.fn("FactoryObjectives.enabledProject")(function* (
    projectId: FactoryProjectContext["projectId"],
  ) {
    const project = yield* store.getProject(projectId);
    if (Option.isNone(project) || !project.value.enabled)
      return yield* factoryProjectUnavailable(Option.isSome(project));
    return project.value;
  });

  /** Sends the objective to its Planner, as a new run with its own attempt number. */
  const startPlan = Effect.fn("FactoryObjectives.startPlan")(function* (
    objective: ObjectiveRow,
    expectedRevision: number | null,
    patch: { readonly note: string | null; readonly reviewedThrough?: number },
    event: { readonly kind: string; readonly sessionId: string; readonly dedupeKey: string },
  ) {
    const attempt = objective.planAttempt + 1;
    const changed = yield* objectives.change(
      objective.objectiveId,
      expectedRevision,
      {
        state: "planning",
        planAttempt: attempt,
        planRunId: null,
        planFailure: null,
        note: patch.note,
        ...(patch.reviewedThrough === undefined ? {} : { reviewedThrough: patch.reviewedThrough }),
      },
      {
        kind: event.kind,
        actor: "owner",
        sessionId: event.sessionId,
        data: { attempt, ...(patch.note === null ? {} : { note: patch.note }) },
        dedupeKey: event.dedupeKey,
      },
    );
    if (Option.isNone(changed)) return yield* stale();
    const { runId } = yield* workflows
      .start(
        FACTORY_OBJECTIVE_PLAN_WORKFLOW,
        { objectiveId: objective.objectiveId, projectId: objective.projectId, attempt },
        {
          idempotencyKey: `${FACTORY_OBJECTIVE_PLAN_WORKFLOW}:${objective.objectiveId}:${attempt}`,
        },
      )
      .pipe(Effect.orDie);
    const named = yield* objectives.change(objective.objectiveId, null, { planRunId: runId }, null);
    return Option.getOrElse(named, () => changed.value);
  });

  /** Starts, or finds, the Planner run of the objective's current attempt and records it. */
  const startRecordedPlan = Effect.fn("FactoryObjectives.startRecordedPlan")(function* (
    objective: ObjectiveRow,
  ) {
    const { runId } = yield* workflows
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
      .pipe(Effect.orDie);
    yield* objectives.change(objective.objectiveId, null, { planRunId: runId }, null);
  });

  /** The objective in one of the states a command acts in, at the revision the owner saw. */
  const objectiveIn = Effect.fn("FactoryObjectives.objectiveIn")(function* (
    input: { readonly objectiveId: ObjectiveRow["objectiveId"]; readonly expectedRevision: number },
    states: ReadonlyArray<ObjectiveRow["state"]>,
    refusal: string,
  ) {
    const found = yield* objectives.get(input.objectiveId);
    if (Option.isNone(found)) return yield* notFound();
    yield* enabledProject(found.value.projectId);
    if (!states.includes(found.value.state)) return yield* refusedNow(refusal);
    if (found.value.revision !== input.expectedRevision) return yield* stale();
    return found.value;
  });

  return FactoryObjectives.of({
    command: Effect.fn("FactoryObjectives.command")(function* (projectOf, input, session) {
      const dedupeKey = `cmd:${input.requestId}`;
      // A retry of a command whose answer was lost finds its own event and answers with the
      // objective as it is now; the client reads only its number from it.
      if (input.action !== "create") {
        const found = yield* objectives.get(input.objectiveId);
        if (Option.isSome(found)) yield* enabledProject(found.value.projectId);
        const kind = Option.isSome(found)
          ? yield* objectives.eventKind(input.objectiveId, dedupeKey)
          : null;
        if (Option.isSome(found) && kind !== null) {
          if (kind !== COMMAND_EVENT[input.action])
            return yield* new FactoryRequestError({
              reason: "request-reused",
              message: "This request id was already used for a different change.",
            });
          return resultOf(found.value);
        }
      }
      switch (input.action) {
        case "create": {
          const project = yield* projectOf(input.projectId);
          yield* enabledProject(project.projectId);
          const before = yield* objectives.byRequest(project.projectId, dedupeKey);
          if (Option.isSome(before)) {
            // The first try stopped before its Planner run was started: start it under its key.
            if (before.value.state === "planning" && before.value.planRunId === null)
              yield* startRecordedPlan(before.value);
            return resultOf(before.value);
          }
          const baseBranch =
            input.baseBranch ?? (yield* definitions.currentBranch(project.workspaceRoot));
          if (diffRangeOf(baseBranch, "HEAD") === null)
            return yield* new FactoryRequestError({
              reason: "invalid-input",
              message: `Tasks open their pull requests into a branch, and ${baseBranch} is not a plain branch name.`,
            });
          const created = yield* objectives.create({
            projectId: project.projectId,
            title: input.title,
            goal: input.goal,
            criteria: input.criteria,
            baseBranch,
            event: {
              kind: "objective.created",
              actor: "owner",
              sessionId: session.sessionId,
              data: { title: input.title },
              dedupeKey,
            },
          });
          const planning = yield* startPlan(
            created,
            created.revision,
            { note: null },
            {
              kind: "breakdown.asked",
              sessionId: session.sessionId,
              dedupeKey: `${dedupeKey}:plan`,
            },
          );
          return resultOf(planning);
        }
        case "edit": {
          const objective = yield* objectiveIn(
            input,
            ["breakdown"],
            "This breakdown is no longer waiting for approval.",
          );
          const offset = breakdownOffsetOf(objective);
          const kept = objective.milestones.slice(0, offset);
          if (
            input.milestones.length < offset ||
            input.milestones.slice(0, offset).some((title, index) => title !== kept[index])
          )
            return yield* new FactoryRequestError({
              reason: "invalid-input",
              message: "A milestone already reviewed cannot change.",
            });
          if (input.breakdown.length > 0) {
            const checked = checkBreakdown(input.milestones, input.breakdown);
            if (!checked.ok)
              return yield* new FactoryRequestError({
                reason: "invalid-input",
                message: checked.problem,
              });
            const early = input.breakdown.find((task) => task.milestone < offset);
            if (early !== undefined)
              return yield* new FactoryRequestError({
                reason: "invalid-input",
                message: `"${early.title}" is in a milestone that was already reviewed.`,
              });
          }
          const changed = yield* objectives.change(
            objective.objectiveId,
            input.expectedRevision,
            { milestones: input.milestones, breakdown: input.breakdown, planFailure: null },
            {
              kind: "breakdown.edited",
              actor: "owner",
              sessionId: session.sessionId,
              data: { tasks: input.breakdown.length, milestones: input.milestones.length },
              dedupeKey,
            },
          );
          if (Option.isNone(changed)) return yield* stale();
          return resultOf(changed.value);
        }
        case "approve": {
          const objective = yield* objectiveIn(
            input,
            ["breakdown"],
            "This breakdown is no longer waiting for approval.",
          );
          const project = yield* projectOf(objective.projectId);
          const approved = yield* approveBreakdown(deps, {
            objective,
            expectedRevision: input.expectedRevision,
            repository: project.title,
            actor: "owner",
            sessionId: session.sessionId,
            dedupeKey,
          });
          if (!approved.applied)
            return yield* approved.problem === null
              ? stale()
              : new FactoryRequestError({ reason: "invalid-input", message: approved.problem });
          const after = yield* objectives.get(objective.objectiveId);
          return resultOf(Option.getOrElse(after, () => objective));
        }
        case "plan-again": {
          const objective = yield* objectiveIn(
            input,
            ["breakdown"],
            "This breakdown is no longer waiting for approval.",
          );
          return resultOf(
            yield* startPlan(
              objective,
              input.expectedRevision,
              { note: input.note },
              { kind: "breakdown.asked", sessionId: session.sessionId, dedupeKey },
            ),
          );
        }
        case "go-on": {
          const objective = yield* objectiveIn(
            input,
            ["milestone-review"],
            "This milestone is no longer waiting for your review.",
          );
          const milestone = objective.reviewedThrough + 1;
          const changed = yield* objectives.change(
            objective.objectiveId,
            input.expectedRevision,
            { state: "running", reviewedThrough: milestone },
            {
              kind: "milestone.approved",
              actor: "owner",
              sessionId: session.sessionId,
              data: { milestone },
              dedupeKey,
            },
          );
          if (Option.isNone(changed)) return yield* stale();
          return resultOf(changed.value);
        }
        case "adjust": {
          // At a review it accepts the milestone; while running (a task waits on one that was
          // archived, say) it re-plans the work left from the milestone at work.
          const objective = yield* objectiveIn(
            input,
            ["milestone-review", "running"],
            "This objective is no longer running.",
          );
          return resultOf(
            yield* startPlan(
              objective,
              input.expectedRevision,
              {
                note: input.note,
                reviewedThrough:
                  objective.state === "milestone-review"
                    ? objective.reviewedThrough + 1
                    : objective.reviewedThrough,
              },
              { kind: "milestone.adjusted", sessionId: session.sessionId, dedupeKey },
            ),
          );
        }
        case "stop": {
          const objective = yield* objectiveIn(
            input,
            ["planning", "breakdown", "running", "milestone-review"],
            "This objective has already ended.",
          );
          const changed = yield* objectives.stop(objective.objectiveId, input.expectedRevision, {
            kind: "objective.stopped",
            actor: "owner",
            sessionId: session.sessionId,
            data: { from: objective.state },
            dedupeKey,
          });
          if (Option.isNone(changed)) return yield* stale();
          if (objective.state === "planning" && objective.planRunId !== null)
            yield* workflows
              .cancel(objective.planRunId, "the owner stopped the objective")
              .pipe(Effect.ignore);
          return resultOf(changed.value);
        }
      }
    }),
  });
});

export const layer = Layer.effect(FactoryObjectives, make);
