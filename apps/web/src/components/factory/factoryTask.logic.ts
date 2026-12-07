import type {
  FactoryAnswerDecision,
  FactoryCard,
  FactoryOpenQuestion,
  FactoryPipelineStep,
  FactoryStageResult,
  FactoryTimelineEntry,
  ThreadId,
} from "@t3tools/contracts";

/** The thread whose permission request waits, and its stage's title: the newest ask still open. */
export function factoryPermissionThread(
  timeline: ReadonlyArray<FactoryTimelineEntry>,
  pipeline: ReadonlyArray<FactoryPipelineStep>,
): { readonly threadId: ThreadId; readonly title: string } | null {
  const requestOf = (entry: FactoryTimelineEntry) =>
    (entry.data as { readonly requestId?: string } | null)?.requestId;
  const answered = new Set(
    timeline.filter((entry) => entry.kind === "permission.answered").map(requestOf),
  );
  const asked = timeline.findLast(
    (entry) => entry.kind === "permission.asked" && !answered.has(requestOf(entry)),
  );
  const threadId = asked?.link?.threadId;
  if (threadId === undefined) return null;
  const stage = (asked?.data as { readonly stage?: string } | null)?.stage;
  return { threadId, title: pipeline.find((step) => step.stage === stage)?.title ?? stage ?? "" };
}

/**
 * Whether the page offers Cancel: a run that exists and has not ended can be cancelled until its
 * pull request opens; from then on the server refuses, so the button stays and says why. Once
 * merged, a run that still watches the base branch can be cancelled: that only ends the watch.
 */
export function factoryCancelState(
  card: Pick<FactoryCard, "column" | "pullRequest">,
  runId: string | null,
): "allowed" | "pull-request-open" | "hidden" {
  if (runId === null || card.column === "backlog" || card.column === "done") return "hidden";
  if (card.pullRequest?.state === "merged") return "allowed";
  if (card.column === "in-review" || card.pullRequest?.state === "open") return "pull-request-open";
  return "allowed";
}

/** Request changes, reject and a written answer take the owner's words; the server refuses them bare. */
export function factoryAnswerNeedsComment(choice: FactoryOpenQuestion["choices"][number]): boolean {
  return (
    choice.requireReason ||
    choice.value === "request-changes" ||
    choice.value === "reject" ||
    choice.value === "answer"
  );
}

/** A comment field shows when any choice can carry one. */
export function factoryQuestionTakesComment(question: FactoryOpenQuestion): boolean {
  return question.kind === "question" || question.choices.some(factoryAnswerNeedsComment);
}

/** The order the gate's buttons stand in; a choice the page does not know is not offered. */
const ANSWER_ORDER: ReadonlyArray<FactoryAnswerDecision> = [
  "approve",
  "answer",
  "request-changes",
  "reject",
];

export function factoryQuestionChoices(
  question: FactoryOpenQuestion,
): FactoryOpenQuestion["choices"] {
  const choices =
    question.kind === "question" && question.choices.length === 0
      ? [{ value: "answer" as const, requireReason: true }]
      : question.choices;
  return ANSWER_ORDER.flatMap((value) => choices.filter((choice) => choice.value === value));
}

/** The stage the open question came from, when that newest stage ran an agent thread. */
export function factoryQuestionSource(
  stages: ReadonlyArray<FactoryStageResult>,
): FactoryStageResult | null {
  const last = stages.at(-1);
  return last !== undefined && last.threadId !== null ? last : null;
}

/**
 * The environment a task runs on, by the name T3 Code gives it (the one Settings shows and the
 * owner can rename), never the server's own host label. Null with one environment: T3 Code shows
 * no environment where there is nothing to choose between.
 */
export function factoryTaskEnvironmentName(
  environmentId: string,
  environments: ReadonlyArray<{ readonly environmentId: string; readonly label: string }>,
): string | null {
  if (environments.length <= 1) return null;
  return (
    environments.find((environment) => environment.environmentId === environmentId)?.label ?? null
  );
}
