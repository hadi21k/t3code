import { ProjectId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as FactoryDefinitions from "../FactoryDefinitions.ts";
import { FactoryStore } from "../FactoryStore.ts";
import { knowledgeBriefOf } from "../knowledge.ts";
import { FactoryStepError } from "../run/FactoryStepPort.ts";
import {
  applyRunOverrides,
  type FrozenAgent,
  type FrozenDefinition,
  freezeDefinition,
  runOverridesOf,
} from "../run/frozen.ts";
import { plannerBrief, tidyBreakdown } from "./objectiveLogic.ts";
import { ObjectivePlanPort } from "./objectivePlan.ts";
import { approveBreakdown, breakdownOffsetOf, checkpointsOf } from "./objectiveRecord.ts";
import { type ObjectiveRow, ObjectiveStore } from "./ObjectiveStore.ts";

const CONTEXT_TEXT_LIMIT = 20_000;

/** Shown to the owner when the Planner left nothing to approve. */
const NO_BREAKDOWN =
  "The Planner could not finish the breakdown. Plan again with a note, or add the tasks yourself.";

const failed = (operation: string) => (cause: unknown) =>
  new FactoryStepError({
    operation,
    detail:
      cause !== null && typeof cause === "object" && "message" in cause
        ? String(cause.message)
        : String(cause),
  });

/** The setup's planner: the agent named so, else the agent of its plan-mode stage. */
function plannerOf(definition: FrozenDefinition): FrozenAgent | null {
  const named = definition.agents.planner;
  if (named !== undefined) return named;
  const planStage = definition.stages.find(
    (stage) =>
      stage.kind === "agent" &&
      stage.agent !== null &&
      (stage.interactionMode === "plan" ||
        definition.agents[stage.agent]?.interactionMode === "plan"),
  );
  return planStage?.agent === undefined || planStage.agent === null
    ? null
    : (definition.agents[planStage.agent] ?? null);
}

const OBJECTIVE_ROLE =
  "Here you break a whole objective into tasks of one pull request each, rather than plan one task. You only read: you never change a file, run a build or ask anyone a question.";

export const layer = Layer.effect(
  ObjectivePlanPort,
  Effect.gen(function* () {
    const objectives = yield* ObjectiveStore;
    const store = yield* FactoryStore;
    const projects = yield* ProjectStore.ProjectStoreV2;
    const definitions = yield* FactoryDefinitions.FactoryDefinitions;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const deps = { objectives, store };

    const projectOf = Effect.fn("ObjectivePlanPort.project")(function* (projectId: string) {
      const project = yield* projects
        .get(ProjectId.make(projectId))
        .pipe(Effect.mapError(failed("read the project")));
      if (Option.isNone(project))
        return yield* new FactoryStepError({ operation: "read the project", detail: "it is gone" });
      return project.value;
    });

    /** The objective while it still waits for this run of its Planner. */
    const waitingOn = Effect.fn("ObjectivePlanPort.waitingOn")(function* (
      objectiveId: string,
      attempt: number,
    ) {
      const objective = yield* objectives
        .get(objectiveId as never)
        .pipe(Effect.mapError(failed("read the objective")));
      return Option.filter(
        objective,
        (row) => row.state === "planning" && row.planAttempt === attempt,
      );
    });

    const readContext = (root: string, file: string) =>
      fileSystem.readFileString(path.join(root, file)).pipe(
        Effect.map((text) => [{ path: file, text: text.slice(0, CONTEXT_TEXT_LIMIT) }]),
        Effect.orElseSucceed(() => []),
      );

    /** The owner turned the approval checkpoint off: the breakdown goes on the board as planned. */
    const approveIfRelaxed = Effect.fn("ObjectivePlanPort.approveIfRelaxed")(function* (
      p: { readonly projectId: string; readonly attempt: number },
      objective: ObjectiveRow,
    ) {
      if (objective.breakdown.length === 0 || objective.planFailure !== null) return;
      const { approveBreakdown: asks } = yield* checkpointsOf(
        store,
        ProjectId.make(p.projectId),
      ).pipe(Effect.mapError(failed("read the project's checkpoints")));
      if (asks) return;
      const project = yield* projectOf(p.projectId);
      yield* approveBreakdown(deps, {
        objective,
        expectedRevision: objective.revision,
        repository: project.title,
        actor: "engine",
        sessionId: null,
        dedupeKey: `plan:${p.attempt}:approved`,
      }).pipe(Effect.mapError(failed("approve the breakdown")));
    });

    return ObjectivePlanPort.of({
      prepare: Effect.fn("ObjectivePlanPort.prepare")(function* (p, runId) {
        const waiting = yield* waitingOn(p.objectiveId, p.attempt);
        if (Option.isNone(waiting))
          return yield* new FactoryStepError({
            operation: "break the objective down",
            detail: "the objective no longer waits for this breakdown",
          });
        const objective = waiting.value;
        if (objective.planRunId !== runId) {
          yield* objectives
            .change(objective.objectiveId, null, { planRunId: runId }, null)
            .pipe(Effect.mapError(failed("record the Planner's run")));
        }
        const project = yield* projectOf(p.projectId);
        const row = yield* store
          .getProject(ProjectId.make(p.projectId))
          .pipe(Effect.mapError(failed("read the project's factory")));
        if (Option.isNone(row))
          return yield* new FactoryStepError({
            operation: "read the project's factory",
            detail: "the project has no factory",
          });
        const read = yield* definitions
          .read({
            projectId: ProjectId.make(p.projectId),
            workspaceRoot: project.workspaceRoot,
            folder: row.value.folder,
          })
          .pipe(Effect.mapError(failed("read the project's setup")));
        if (read.current === null || read.problems.some((problem) => problem.severity === "error"))
          return yield* new FactoryStepError({
            operation: "read the project's setup",
            detail: "the project has no working factory setup",
          });
        const encoder = new TextEncoder();
        const frozen = yield* Effect.try({
          try: () =>
            freezeDefinition(
              read.files.map((file) => ({ path: file.path, bytes: encoder.encode(file.content) })),
            ),
          catch: failed("read the project's setup"),
        });
        const definition = applyRunOverrides(
          frozen,
          read.effective === null ? undefined : runOverridesOf(read.effective),
        );
        const planner = plannerOf(definition);
        const knowledge = yield* store
          .receiveKnowledge(ProjectId.make(p.projectId))
          .pipe(Effect.mapError(failed("read the project's knowledge")));
        const context = (yield* Effect.forEach(definition.context, (file) =>
          readContext(project.workspaceRoot, file),
        )).flat();
        const tasks = yield* objectives
          .tasks(objective.objectiveId)
          .pipe(Effect.mapError(failed("read the objective's tasks")));
        const live = tasks.filter((task) => task.state !== "archived");
        return {
          brief: plannerBrief({
            title: objective.title,
            goal: objective.goal,
            criteria: objective.criteria,
            baseBranch: objective.baseBranch,
            note: objective.note,
            finished: live
              .filter((task) => task.merged)
              .map((task) => ({ title: task.title, summary: task.summary ?? task.title })),
            replaced: live
              .filter((task) => !task.everStarted)
              .map((task) => ({ title: task.title, description: task.description })),
            knowledge: knowledgeBriefOf(knowledge),
            context,
          }),
          title: objective.title,
          model: planner?.model ?? definition.defaults.model,
          instructions:
            planner === null
              ? OBJECTIVE_ROLE
              : `${planner.instructions.trim()}\n\n${OBJECTIVE_ROLE}`,
          timeout: planner?.timeout ?? definition.defaults.timeout,
        };
      }),
      write: Effect.fn("ObjectivePlanPort.write")(function* (p, runId, outcome) {
        const waiting = yield* waitingOn(p.objectiveId, p.attempt);
        if (Option.isNone(waiting)) {
          // Saved before a restart cut the step short: only the approval may be left to do.
          const saved = yield* objectives
            .get(p.objectiveId as never)
            .pipe(Effect.mapError(failed("read the objective")));
          if (
            Option.isSome(saved) &&
            saved.value.state === "breakdown" &&
            saved.value.planAttempt === p.attempt
          )
            yield* approveIfRelaxed(p, saved.value);
          return;
        }
        const objective = waiting.value;
        if ("failed" in outcome) {
          yield* objectives
            .change(
              objective.objectiveId,
              objective.revision,
              { state: "breakdown", planFailure: NO_BREAKDOWN },
              {
                kind: "breakdown.failed",
                actor: "factory",
                data: { reason: outcome.failed, runId },
                dedupeKey: `plan:${p.attempt}:failed`,
              },
            )
            .pipe(Effect.mapError(failed("keep the breakdown")));
          return;
        }
        const offset = breakdownOffsetOf(objective);
        const tidy = tidyBreakdown(outcome.result, objective.title);
        const milestones = tidy.ok
          ? [...objective.milestones.slice(0, offset), ...tidy.milestones]
          : objective.milestones.slice(0, offset);
        const breakdown = tidy.ok
          ? tidy.tasks.map((task) => ({ ...task, milestone: task.milestone + offset }))
          : [];
        const changed = yield* objectives
          .change(
            objective.objectiveId,
            objective.revision,
            {
              state: "breakdown",
              milestones,
              breakdown,
              planFailure: tidy.ok ? null : tidy.problem,
            },
            {
              kind: "breakdown.planned",
              actor: "agent",
              data: {
                tasks: breakdown.length,
                summary: outcome.result.summary,
                runId,
                ...(tidy.ok ? {} : { problem: tidy.problem }),
              },
              dedupeKey: `plan:${p.attempt}:planned`,
            },
          )
          .pipe(Effect.mapError(failed("keep the breakdown")));
        if (Option.isNone(changed) || !tidy.ok) return;
        yield* approveIfRelaxed(p, changed.value);
      }),
      finish: Effect.fn("ObjectivePlanPort.finish")(function* (p, end) {
        const waiting = yield* waitingOn(p.objectiveId, p.attempt).pipe(
          Effect.orElseSucceed(() => Option.none()),
        );
        if (Option.isNone(waiting)) return;
        yield* objectives
          .change(
            waiting.value.objectiveId,
            waiting.value.revision,
            { state: "breakdown", planFailure: NO_BREAKDOWN },
            {
              kind: "breakdown.failed",
              actor: "factory",
              data: { reason: end.reason ?? end.outcome, runId: end.id },
              dedupeKey: `plan:${p.attempt}:ended`,
            },
          )
          .pipe(Effect.ignore);
      }),
    });
  }),
);
