/**
 * What the engine does with an objective's record (D47), shared by the owner's commands, the
 * Planner's run and the scheduler: approve a breakdown, move the objective on as its tasks
 * merge, show it on the board, and write its shared context into each task's brief.
 */

import {
  FACTORY_EVIDENCE_KINDS,
  type FactoryObjective,
  type FactoryTaskId,
  type ProjectId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { factoryTaskKey } from "../factoryCards.ts";
import { objectiveCheckpointsOf } from "../FactoryDefinition.ts";
import type { FactoryStore, FactoryStoreError } from "../FactoryStore.ts";
import {
  checkBreakdown,
  finishedSummaryOf,
  milestoneStatesOf,
  objectiveContextOf,
  objectiveStepOf,
  type ObjectiveFacts,
} from "./objectiveLogic.ts";
import type { ObjectiveRow, ObjectiveStore, ObjectiveTaskRow } from "./ObjectiveStore.ts";

export interface ObjectiveDeps {
  readonly objectives: ObjectiveStore["Service"];
  readonly store: FactoryStore["Service"];
}

/** The project's checkpoints as its current setup holds them; both on with no setup. */
export const checkpointsOf = Effect.fn("FactoryObjectives.checkpoints")(function* (
  store: FactoryStore["Service"],
  projectId: ProjectId,
) {
  const project = yield* store.getProject(projectId);
  const hash = Option.getOrUndefined(project)?.currentDefinitionHash ?? null;
  const version = hash === null ? Option.none() : yield* store.getVersion(projectId, hash);
  return objectiveCheckpointsOf(Option.isSome(version) ? version.value.content : null);
});

const factsOf = (
  objective: ObjectiveRow,
  tasks: ReadonlyArray<ObjectiveTaskRow>,
  milestoneReview: boolean,
): ObjectiveFacts => ({
  state: objective.state,
  milestoneCount: objective.milestones.length,
  reviewedThrough: objective.reviewedThrough,
  milestoneReview,
  tasks,
});

/** The first milestone a breakdown of this objective may hold: the ones reviewed stay. */
export const breakdownOffsetOf = (objective: Pick<ObjectiveRow, "reviewedThrough">) =>
  objective.reviewedThrough + 1;

/**
 * Puts the objective's breakdown on the board: its tasks in Backlog with their waits, the
 * objective running. The scheduler moves each task to Ready once its blockers merged.
 */
export const approveBreakdown = Effect.fn("FactoryObjectives.approve")(function* (
  deps: ObjectiveDeps,
  input: {
    readonly objective: ObjectiveRow;
    readonly expectedRevision: number;
    readonly repository: string;
    readonly actor: "owner" | "engine";
    readonly sessionId: string | null;
    readonly dedupeKey: string;
  },
) {
  const { objective } = input;
  const offset = breakdownOffsetOf(objective);
  const checked = checkBreakdown(objective.milestones, objective.breakdown);
  if (!checked.ok) return { applied: false as const, problem: checked.problem };
  const early = objective.breakdown.find((task) => task.milestone < offset);
  if (early !== undefined)
    return {
      applied: false as const,
      problem: `"${early.title}" is in a milestone that was already reviewed.`,
    };
  const applied = yield* deps.objectives.approve({
    objective,
    expectedRevision: input.expectedRevision,
    repository: input.repository,
    milestones: objective.milestones,
    tasks: objective.breakdown,
    offset,
    event: {
      kind: "breakdown.approved",
      actor: input.actor,
      sessionId: input.sessionId,
      data: {
        tasks: objective.breakdown.length,
        milestones: objective.milestones.length - offset,
        by: input.actor === "owner" ? "you" : "the setup",
      },
      dedupeKey: input.dedupeKey,
    },
  });
  return applied ? { applied: true as const } : { applied: false as const, problem: null };
});

/**
 * Moves every running objective on (D47): a merged task gets its summary, every task whose
 * blockers merged becomes Ready, a milestone whose tasks all merged stops for its review, and an
 * objective with every task merged and every milestone reviewed is done. The run limit is the
 * scheduler's, which starts Ready tasks after this.
 */
export const advanceObjectives = Effect.fn("FactoryObjectives.advance")(function* (
  deps: ObjectiveDeps,
) {
  for (const objective of yield* deps.objectives.active) {
    if (objective.state !== "running") continue;
    const tasks = yield* deps.objectives.tasks(objective.objectiveId);
    for (const task of tasks) {
      if (!task.merged || task.summary !== null) continue;
      const work = yield* deps.objectives.workSummary(task.taskId);
      yield* deps.objectives.setSummary(task.taskId, finishedSummaryOf(work, task.title));
    }
    const { milestoneReview } = yield* checkpointsOf(deps.store, objective.projectId);
    const step = objectiveStepOf(factsOf(objective, tasks, milestoneReview));
    for (const taskId of step.ready) {
      yield* deps.objectives.markReady(
        objective.projectId,
        taskId as FactoryTaskId,
        "every task it waits on is merged",
      );
    }
    if (step.state === objective.state && step.reviewedThrough === objective.reviewedThrough)
      continue;
    const milestone = step.reviewedThrough + 1;
    const kind: string =
      step.state === "milestone-review"
        ? "milestone.review"
        : step.state === "done"
          ? "objective.done"
          : "milestone.passed";
    yield* deps.objectives.change(
      objective.objectiveId,
      objective.revision,
      { state: step.state, reviewedThrough: step.reviewedThrough },
      {
        kind,
        actor: "engine",
        data: { milestone },
        dedupeKey: `engine:${kind}:${objective.planAttempt}:${milestone}`,
      },
    );
  }
});

/** The prefix of a project's task keys, `T` when it is gone. */
const prefixOf = (store: FactoryStore["Service"], projectId: ProjectId) =>
  store
    .getProject(projectId)
    .pipe(Effect.map((project) => Option.getOrUndefined(project)?.taskPrefix ?? "T"));

/** Every objective of a project as the board shows it, newest first. */
export const objectiveViewsOf = Effect.fn("FactoryObjectives.views")(function* (
  deps: ObjectiveDeps,
  projectId: ProjectId,
) {
  const rows = yield* deps.objectives.list(projectId);
  if (rows.length === 0) return [];
  const prefix = yield* prefixOf(deps.store, projectId);
  const checkpoints = yield* checkpointsOf(deps.store, projectId);
  const views: Array<FactoryObjective> = [];
  for (const objective of rows) {
    const tasks = yield* deps.objectives.tasks(objective.objectiveId);
    const decisions = yield* deps.objectives.decisions(objective.objectiveId);
    const facts = factsOf(objective, tasks, checkpoints.milestoneReview);
    const reviewing = objective.reviewedThrough + 1;
    const review =
      objective.state !== "milestone-review"
        ? null
        : {
            milestone: reviewing,
            tasks: yield* Effect.forEach(
              tasks.filter((task) => task.state !== "archived" && task.milestone === reviewing),
              Effect.fn("FactoryObjectives.demoTask")(function* (task) {
                const evidence = yield* deps.objectives.evidence(task.taskId);
                return {
                  taskId: task.taskId,
                  number: task.number,
                  key: factoryTaskKey(prefix, task.number),
                  title: task.title,
                  summary: task.summary ?? task.title,
                  pullRequest: task.pullRequest,
                  criteria: task.criteria.map((criterion) => ({
                    id: criterion.id,
                    text: criterion.text,
                    verdict:
                      evidence.findLast((row) => row.criterion === criterion.id)?.verdict ??
                      "not-verified",
                  })),
                  // A check run or a bare verdict is no demo; the kept files are.
                  evidence: evidence.flatMap((row) => {
                    const kind = FACTORY_EVIDENCE_KINDS.find(
                      (known) => known === row.kind && known !== "proof",
                    );
                    return kind === undefined ? [] : [{ kind, criterion: row.criterion }];
                  }),
                };
              }),
            ),
          };
    views.push({
      objectiveId: objective.objectiveId,
      projectId: objective.projectId,
      number: objective.number,
      title: objective.title,
      goal: objective.goal,
      criteria: objective.criteria,
      state: objective.state,
      checkpoints,
      milestones: milestoneStatesOf(facts, objective.milestones),
      breakdown: objective.breakdown,
      planFailure: objective.planFailure,
      note: objective.note,
      review,
      decisions: decisions.map((decision) => ({
        taskKey: factoryTaskKey(prefix, decision.taskNumber),
        stage: decision.stage,
        text: decision.text,
      })),
      baseBranch: objective.baseBranch,
      revision: objective.revision,
      createdAt: objective.createdAt,
      updatedAt: objective.updatedAt,
    });
  }
  return views;
});

/**
 * The objective's shared context for a stage of one of its tasks (D47), read when the stage
 * launches; null for a task of its own.
 */
export const objectiveBriefOf = Effect.fn("FactoryObjectives.brief")(function* (
  deps: ObjectiveDeps,
  taskId: FactoryTaskId,
): Effect.fn.Return<string | null, FactoryStoreError> {
  const id = yield* deps.objectives.objectiveOfTask(taskId);
  if (Option.isNone(id)) return null;
  const objective = yield* deps.objectives.get(id.value);
  if (Option.isNone(objective)) return null;
  const prefix = yield* prefixOf(deps.store, objective.value.projectId);
  const tasks = yield* deps.objectives.tasks(id.value);
  const self = tasks.find((task) => task.taskId === taskId);
  const decisions = yield* deps.objectives.decisions(id.value);
  return objectiveContextOf({
    title: objective.value.title,
    goal: objective.value.goal,
    criteria: objective.value.criteria,
    taskKey: factoryTaskKey(prefix, self?.number ?? 0),
    decisions: decisions.map((decision) => ({
      taskKey: factoryTaskKey(prefix, decision.taskNumber),
      stage: decision.stage,
      text: decision.text,
    })),
    finished: tasks
      .filter((task) => task.merged && task.taskId !== taskId)
      .map((task) => ({
        key: factoryTaskKey(prefix, task.number),
        title: task.title,
        summary: task.summary ?? finishedSummaryOf(null, task.title),
        pullRequest: task.pullRequest?.number ?? null,
      })),
  });
});
