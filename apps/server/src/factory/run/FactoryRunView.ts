import {
  type FactoryCard,
  type FactoryOutboundAddress,
  type FactoryStageResult,
  type FactoryTaskDetail,
  type RuntimeMode,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as Workflows from "../../workflows/Workflows.ts";
import {
  FactoryOutbound,
  layer as FactoryOutboundLayer,
  type OutboundRow,
} from "../containers/FactoryOutbound.ts";
import type { FactoryTaskRow } from "../FactoryStore.ts";
import { taskBranch } from "./FactoryChanges.ts";
import { FactoryRunStore } from "./FactoryRunStore.ts";
import {
  gateResultsOf,
  criteriaOf,
  currentStageOf,
  decisionsOf,
  mergeStateOf,
  openQuestionOf,
  preExistingChecksOf,
  pipelineOf,
  runOverlayOf,
  type RunState,
  skippedStagesOf,
} from "./runView.ts";

/** The task's outbound log across its runs: one row per stage and address, oldest first. */
const outboundOf = (rows: ReadonlyArray<OutboundRow>): Array<FactoryOutboundAddress> => {
  const byAddress = new Map<string, FactoryOutboundAddress>();
  for (const row of rows) {
    const key = `${row.kind}\u0000${row.stage}\u0000${row.host}\u0000${row.port}`;
    const seen = byAddress.get(key);
    byAddress.set(
      key,
      seen === undefined
        ? {
            stage: row.stage,
            kind: row.kind,
            host: row.host,
            port: row.port,
            firstAt: row.firstAt,
            lastAt: row.lastAt,
            count: row.count,
            blocked: row.blocked,
          }
        : {
            ...seen,
            firstAt: row.firstAt < seen.firstAt ? row.firstAt : seen.firstAt,
            lastAt: row.lastAt > seen.lastAt ? row.lastAt : seen.lastAt,
            count: seen.count + row.count,
            blocked: seen.blocked + row.blocked,
          },
    );
  }
  return [...byAddress.values()].toSorted((a, b) => a.firstAt.localeCompare(b.firstAt));
};

/**
 * How a started task looks on the board and its page, read from the run each time a card is
 * sent, so the board and the run cannot disagree (D17).
 */
export class FactoryRunView extends Context.Service<
  FactoryRunView,
  {
    readonly card: (card: FactoryCard, task: FactoryTaskRow) => Effect.Effect<FactoryCard>;
    readonly detail: (
      detail: FactoryTaskDetail,
      task: FactoryTaskRow,
      prefix: string,
    ) => Effect.Effect<FactoryTaskDetail>;
  }
>()("t3/factory/run/FactoryRunView") {}

export const layer = Layer.effect(
  FactoryRunView,
  Effect.gen(function* () {
    const runs = yield* FactoryRunStore;
    const workflows = yield* Workflows.Workflows;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const outbound = yield* FactoryOutbound;

    const stateOf = Effect.fn("FactoryRunView.state")(function* (task: FactoryTaskRow) {
      const events = yield* runs.runEvents(task.taskId).pipe(Effect.orElseSucceed(() => []));
      const results = yield* runs.stageResults(task.taskId).pipe(Effect.orElseSucceed(() => []));
      // An ended run is read from its recorded end: the engine has nothing more to say about it.
      // A cancelled attempt's end can land after the next attempt began, so only this run's counts.
      const end = events.findLast(
        (event) =>
          event.kind === "run.ended" &&
          task.runId !== null &&
          (event.data as { readonly runId?: string }).runId === task.runId,
      );
      const ended = task.finishedAt !== null && end !== undefined;
      const found =
        task.runId === null || ended
          ? Option.none()
          : yield* workflows.get(task.runId).pipe(Effect.option);
      const endData = (end?.data ?? {}) as { readonly outcome?: string; readonly reason?: string };
      const run = ended
        ? Option.some({
            status: (endData.outcome ?? "completed") as RunState["status"],
            detail: endData.reason ?? null,
          })
        : Option.map(found, (value) => value.run);
      const questions =
        task.runId === null || ended
          ? []
          : yield* workflows.questions.pipe(Effect.orElseSucceed(() => []));
      const question = questions.find((entry) => entry.runId === task.runId) ?? null;
      // The working step's thread, for a usage-limit pause.
      const threadId = Option.match(found, {
        onNone: () => null,
        onSome: (value) =>
          value.steps.findLast((step) => step.kind === "agent" && step.status === "running")
            ?.threadId ?? null,
      });
      const shell =
        threadId === null
          ? null
          : yield* projections
              .getThreadShell(ThreadId.make(threadId))
              .pipe(Effect.orElseSucceed(() => null));
      const recovery = shell?.limitRecovery ?? null;
      const ofRun =
        task.runId === null ? results : results.filter((result) => result.runId === task.runId);
      const criteria = criteriaOf(task.criteria, ofRun);
      return {
        events,
        end,
        results,
        ofRun,
        question,
        overlay:
          task.state !== "started"
            ? null
            : runOverlayOf({
                events,
                run: Option.getOrNull(run),
                reconciled: events.some((event) => event.kind === "run.reconciled"),
                question,
                limitedUntil: recovery?.resetAt ?? null,
                criteriaTotal: task.criteria.length,
                criteriaPassed: criteria.filter((criterion) => criterion.verdict === "pass").length,
              }),
        criteria,
      };
    });

    return FactoryRunView.of({
      card: Effect.fn("FactoryRunView.card")(function* (card, task) {
        if (task.state !== "started") return card;
        const { overlay } = yield* stateOf(task);
        return overlay === null ? card : { ...card, ...overlay };
      }),
      detail: Effect.fn("FactoryRunView.detail")(function* (detail, task, prefix) {
        // The owner may type a task before it ever runs (D41).
        const taskClass = yield* runs.taskClass(task.taskId).pipe(Effect.orElseSucceed(() => null));
        if (task.attempt === 0) return { ...detail, taskClass };
        const state = yield* stateOf(task);
        const asking =
          state.question?.kind === "gate"
            ? ((state.question.request as { readonly data?: { readonly stage?: string } }).data
                ?.stage ?? null)
            : null;
        const merged = state.events.some((event) => event.kind === "pr.merged");
        const currentStage =
          task.state !== "started" || state.end !== undefined
            ? null
            : currentStageOf(
                state.events,
                asking,
                detail.pipeline.find((step) => step.kind === "pr")?.stage ?? null,
              );
        const titles = new Map(detail.pipeline.map((step) => [step.stage, step.title]));
        const stageOf = (result: (typeof state.results)[number]): FactoryStageResult => ({
          resultId: result.resultId,
          stage: result.stage,
          title: titles.get(result.stage) ?? result.stage,
          kind: result.kind,
          iteration: result.iteration,
          outcome: result.outcome as FactoryStageResult["outcome"],
          summary: result.summary,
          threadId: result.threadId === null ? null : ThreadId.make(result.threadId),
          requestedRuntimeMode: result.requestedRuntimeMode as RuntimeMode | null,
          runtimeMode: result.runtimeMode as RuntimeMode | null,
          endedAt: result.endedAt,
        });
        const stages = state.results.map(stageOf);
        const card = state.overlay === null ? detail.card : { ...detail.card, ...state.overlay };
        return {
          ...detail,
          card,
          criteria: state.criteria,
          pipeline: pipelineOf(
            detail.pipeline.map((step) => ({
              name: step.stage,
              title: step.title,
              kind: step.kind,
            })),
            [...state.ofRun.map(stageOf), ...gateResultsOf(state.events)],
            currentStage,
            state.question?.kind === "gate",
            merged,
            skippedStagesOf(state.events),
          ),
          branch: taskBranch(`${prefix}-${task.number}`, task.attempt),
          stages,
          question: openQuestionOf(state.question),
          decisions: decisionsOf(state.events),
          preExistingChecks: preExistingChecksOf(state.events),
          outbound: outboundOf(yield* outbound.forTask(task.taskId)),
          taskClass,
          evidence: yield* runs.evidence(task.taskId).pipe(Effect.orElseSucceed(() => [])),
          review: Option.getOrNull(
            yield* runs.review(task.taskId).pipe(Effect.orElseSucceed(() => Option.none())),
          ),
          merge: mergeStateOf(state.events),
        };
      }),
    });
  }),
).pipe(Layer.provide(FactoryOutboundLayer));
