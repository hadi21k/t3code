import {
  type FactoryAttention,
  type FactoryCard,
  type FactoryCriterionState,
  FACTORY_OWNER_REASONS,
  type FactoryOpenQuestion,
  type FactoryPipelineStep,
  type FactoryStageResult,
} from "@t3tools/contracts";

/** What the board reads of the engine's run (T3's `WorkflowRun`). */
export interface RunState {
  readonly status:
    | "running"
    | "waiting"
    | "paused"
    | "completed"
    | "stopped"
    | "skipped"
    | "cancelled";
  readonly detail: string | null;
}

/** An open question of the run, as `Workflows.questions` lists it. */
export interface RunQuestion {
  readonly name: string;
  readonly kind?: string | undefined;
  readonly request: unknown;
  readonly askedAt: string;
}

export interface TaskEvent {
  readonly kind: string;
  readonly data: unknown;
}

/** The run side of one started task, enough to draw its card. */
export interface RunOverlayInput {
  /** The task's events since its latest start, oldest first. */
  readonly events: ReadonlyArray<TaskEvent>;
  /** Null: the run is not found (lost, or not started yet). */
  readonly run: RunState | null;
  /** True once the startup check has looked and found no run. */
  readonly reconciled: boolean;
  readonly question: RunQuestion | null;
  /** When the current stage's thread hit a usage limit, the reset time. */
  readonly limitedUntil: string | null;
  readonly criteriaTotal: number;
  readonly criteriaPassed: number;
}

export type CardOverlay = Pick<
  FactoryCard,
  "column" | "stageLabel" | "attention" | "failed" | "pullRequest" | "waitingUntil" | "criteria"
>;

const record = (value: unknown) => (value ?? {}) as Record<string, unknown>;
const lastOf = (events: ReadonlyArray<TaskEvent>, kinds: ReadonlyArray<string>) =>
  events.findLast((event) => kinds.includes(event.kind));

const attention = (
  kind: FactoryAttention["kind"],
  title: string,
  detail: string,
  options: { readonly question?: string; readonly canResume?: boolean } = {},
): FactoryAttention => ({
  kind,
  title,
  detail,
  question: options.question ?? null,
  canResume: options.canResume ?? false,
  canCancel: true,
});

const ASK_TITLES: Record<string, string> = {
  gate: "Waiting for your approval",
  budget: "Retries spent",
  question: "Needs an answer",
  commands: "New check commands to approve",
};

/** Asks announced on the timeline and the answers that close them, by question name. */
const pendingAsk = (events: ReadonlyArray<TaskEvent>) => {
  const open = new Map<string, TaskEvent>();
  for (const event of events) {
    const question = record(event.data).question;
    if (typeof question !== "string") continue;
    if (["gate.asked", "budget.spent", "question.asked", "commands.pending"].includes(event.kind)) {
      open.set(question, event);
    } else if (
      [
        "approval.decided",
        "question.answered",
        "commands.approved",
        "approval.withdrawn",
        "approval.ignored",
      ].includes(event.kind)
    ) {
      open.delete(question);
    }
  }
  return [...open.values()].at(-1) ?? null;
};

/** A request of a stage that may write, which only the owner answers (events.md 7, rule 10). */
const pendingPermission = (events: ReadonlyArray<TaskEvent>) => {
  const open = new Map<string, TaskEvent>();
  for (const event of events) {
    const requestId = record(event.data).requestId;
    if (typeof requestId !== "string") continue;
    if (event.kind === "permission.asked") open.set(requestId, event);
    if (event.kind === "permission.answered") open.delete(requestId);
  }
  return [...open.values()].at(-1) ?? null;
};

const kindOfAsk = (eventKind: string): FactoryAttention["kind"] =>
  eventKind === "gate.asked"
    ? "gate"
    : eventKind === "budget.spent"
      ? "budget"
      : eventKind === "commands.pending"
        ? "commands"
        : "question";

/**
 * A started task's column and card details, from the run and the timeline (events.md section
 * 7): the first rule that matches wins.
 */
export function runOverlayOf(input: RunOverlayInput): CardOverlay {
  const { events, run } = input;
  const opened = lastOf(events, ["pr.opened"]);
  const ended = lastOf(events, ["pr.merged", "pr.closed"]);
  const pr = opened === undefined ? null : record(opened.data);
  const pullRequest =
    pr === null || typeof pr.number !== "number" || typeof pr.url !== "string"
      ? null
      : {
          number: pr.number,
          url: pr.url,
          state:
            ended === undefined
              ? ("open" as const)
              : ended.kind === "pr.merged"
                ? ("merged" as const)
                : ("closed" as const),
          checks: "none" as const,
        };
  const stage = lastOf(events, ["stage.started"]);
  const stageData = record(stage?.data);
  const stageTitle = typeof stageData.title === "string" ? stageData.title : null;
  const tries = typeof stageData.iteration === "number" ? stageData.iteration : 1;
  const feedback = lastOf(events, ["pr.feedback"]);
  const round =
    typeof record(feedback?.data).round === "number" ? Number(record(feedback?.data).round) : 0;
  const base = {
    failed: false,
    pullRequest,
    waitingUntil: null,
    criteria: { passed: input.criteriaPassed, total: input.criteriaTotal },
  };
  const working = (label: string | null): CardOverlay => ({
    ...base,
    column: "working",
    stageLabel: label,
    attention: null,
    waitingUntil: input.limitedUntil,
  });

  if (run === null) {
    return input.reconciled
      ? {
          ...base,
          column: "needs-you",
          failed: true,
          stageLabel: "The run is missing",
          attention: attention(
            "run-missing",
            "The run is missing",
            "Resume starts a new attempt.",
            {
              canResume: true,
            },
          ),
        }
      : working(stageTitle);
  }
  if (run.status === "completed") {
    const label =
      ended?.kind === "pr.merged"
        ? "Merged"
        : pullRequest !== null
          ? "Pull request opened"
          : "Finished";
    return { ...base, column: "done", stageLabel: label, attention: null };
  }
  if (run.status === "stopped" || run.status === "skipped") {
    const reason = run.detail ?? "";
    if (reason.startsWith("rejected")) {
      return {
        ...base,
        column: "done",
        failed: true,
        stageLabel: "Rejected",
        attention: attention("rejected", "Rejected", reason.replace(/^rejected:\s*/, "")),
      };
    }
    if (ended?.kind === "pr.closed" || reason === "pr-closed") {
      return {
        ...base,
        column: "done",
        failed: true,
        stageLabel: "Pull request closed",
        attention: attention("pr-closed", "Pull request closed", "Closed without merging."),
      };
    }
    return {
      ...base,
      column: "done",
      failed: run.status === "stopped",
      stageLabel: reason.length === 0 ? "Stopped" : `Stopped: ${reason}`,
      attention: null,
    };
  }
  if (run.status === "cancelled")
    return { ...base, column: "backlog", stageLabel: null, attention: null };
  if (run.status === "paused") {
    return {
      ...base,
      column: "needs-you",
      failed: true,
      stageLabel: stageTitle === null ? "Stopped" : `${stageTitle} stopped`,
      attention: attention("paused", "Stopped", run.detail ?? "A step failed.", {
        canResume: true,
      }),
    };
  }
  const asked = pendingAsk(events);
  if (input.question !== null || asked !== null) {
    const kind =
      (input.question?.kind as FactoryAttention["kind"] | undefined) ??
      kindOfAsk(asked?.kind ?? "");
    const text =
      typeof record(asked?.data).text === "string"
        ? String(record(asked?.data).text)
        : (ASK_TITLES[kind] ?? "Needs you");
    return {
      ...base,
      column: "needs-you",
      failed: kind === "budget",
      stageLabel: ASK_TITLES[kind] ?? text,
      attention: attention(kind, ASK_TITLES[kind] ?? text, text, {
        question: input.question?.name ?? String(record(asked?.data).question ?? ""),
        canResume: kind === "budget",
      }),
    };
  }
  const waitingPermission = pendingPermission(events);
  if (waitingPermission !== null) {
    return {
      ...base,
      column: "needs-you",
      stageLabel: "Waiting for your answer",
      attention: attention(
        "permission",
        "Waiting for your answer",
        `${stageTitle ?? "A stage"} asks to ${String(record(waitingPermission.data).tool ?? "act")}.`,
      ),
    };
  }
  if (pullRequest !== null && pullRequest.state === "open") {
    const waiting = (run.detail ?? "").startsWith("sleep pr:wait");
    return {
      ...base,
      column: "in-review",
      stageLabel: waiting
        ? "Waiting for review comments"
        : round > 0 && stageTitle !== null
          ? `${stageTitle} · review round ${round}`
          : stageTitle,
      attention: null,
    };
  }
  if ((run.detail ?? "").startsWith("queue ")) return working("Queued");
  if ((run.detail ?? "").startsWith("agent coordinator:"))
    return working("Choosing the next stage");
  return working(
    stageTitle === null ? null : tries > 1 ? `${stageTitle} · try ${tries}` : stageTitle,
  );
}

/** The latest verdict per criterion, from the newest stage that judged it. */
export function criteriaOf(
  criteria: ReadonlyArray<{ readonly id: string; readonly text: string }>,
  results: ReadonlyArray<{
    readonly stage: string;
    readonly criteria: ReadonlyArray<{
      readonly id: string;
      readonly verdict: string;
      readonly evidence: string;
    }>;
  }>,
): ReadonlyArray<FactoryCriterionState> {
  return criteria.map((criterion) => {
    const judged = results
      .flatMap((result) =>
        result.criteria
          .filter((entry) => entry.id === criterion.id)
          .map((entry) => ({ ...entry, stage: result.stage })),
      )
      .at(-1);
    return {
      ...criterion,
      verdict: (judged?.verdict ?? "todo") as FactoryCriterionState["verdict"],
      evidence: judged?.evidence ?? null,
      fromStage: judged?.stage ?? null,
    };
  });
}

/**
 * The stage a started run is at: the gate it asks about, else the last stage started, else the
 * pull request stage once a pull request exists. None before any stage has started.
 */
export function currentStageOf(
  events: ReadonlyArray<{ readonly kind: string; readonly data: unknown }>,
  askingGate: string | null,
  prStage: string | null,
): string | null {
  if (askingGate !== null) return askingGate;
  const current = events.findLast((event) =>
    ["stage.started", "pr.opened", "pr.pushed"].includes(event.kind),
  );
  if (current === undefined) return null;
  // A pull request waited on is the pull request stage's time, whatever ran before it.
  return current.kind === "stage.started"
    ? ((current.data as { readonly stage?: string } | null)?.stage ?? null)
    : prStage;
}

/** Stages the coordinator skipped in this run (`coordinator.decided`). */
export function skippedStagesOf(
  events: ReadonlyArray<{ readonly kind: string; readonly data: unknown }>,
): ReadonlyArray<string> {
  return events.flatMap((event) => {
    const skipped = (event.data as { readonly skipped?: unknown } | null)?.skipped;
    return event.kind === "coordinator.decided" && Array.isArray(skipped)
      ? skipped.filter((stage): stage is string => typeof stage === "string")
      : [];
  });
}

/** Gates leave no stage result: an approved gate counts as passed, a rejected one as failed. */
export function gateResultsOf(
  events: ReadonlyArray<{ readonly kind: string; readonly data: unknown }>,
): ReadonlyArray<Pick<FactoryStageResult, "stage" | "outcome">> {
  return events.flatMap((event): ReadonlyArray<Pick<FactoryStageResult, "stage" | "outcome">> => {
    const data = event.data as { readonly question?: string; readonly decision?: string };
    const gate = /^gate:(.+):\d+$/.exec(data.question ?? "");
    if (event.kind !== "approval.decided" || gate === null) return [];
    if (data.decision === "approve") return [{ stage: gate[1]!, outcome: "pass" as const }];
    if (data.decision === "reject") return [{ stage: gate[1]!, outcome: "fail" as const }];
    return [];
  });
}

/** Each stage of the setup with what the run has done of it. */
export function pipelineOf(
  stages: ReadonlyArray<{
    readonly name: string;
    readonly title: string;
    readonly kind: FactoryPipelineStep["kind"];
  }>,
  results: ReadonlyArray<Pick<FactoryStageResult, "stage" | "outcome">>,
  current: string | null,
  gateOpen: boolean,
  merged = false,
  skipped: ReadonlyArray<string> = [],
): ReadonlyArray<FactoryPipelineStep> {
  return stages.map((stage) => {
    const ran = results.filter((result) => result.stage === stage.name);
    const last = ran.at(-1);
    const state: FactoryPipelineStep["state"] =
      stage.name === current
        ? stage.kind === "gate" && gateOpen
          ? "gate"
          : "now"
        : stage.kind === "pr" && merged
          ? "done"
          : last === undefined
            ? skipped.includes(stage.name)
              ? "skipped"
              : "todo"
            : last.outcome === "pass"
              ? "done"
              : "failed";
    return {
      stage: stage.name,
      title: stage.title,
      kind: stage.kind,
      state,
      iterations: ran.length,
    };
  });
}

/** The open question as the task page offers it to the owner. */
export function openQuestionOf(question: RunQuestion | null): FactoryOpenQuestion | null {
  if (question === null) return null;
  const request = record(question.request);
  const details = Array.isArray(request.choiceDetails)
    ? (request.choiceDetails as ReadonlyArray<Record<string, unknown>>)
    : [];
  const choices = (
    Array.isArray(request.choices) ? (request.choices as ReadonlyArray<string>) : []
  ).map((value) => ({
    value: value as FactoryOpenQuestion["choices"][number]["value"],
    requireReason: details.some(
      (detail) => detail.value === value && detail.requireReason === true,
    ),
  }));
  const data = record(request.data);
  const commands = Array.isArray(data.commands)
    ? (data.commands as ReadonlyArray<{ check: string; name: string; run: string }>).map(
        ({ check, name, run }) => ({
          check,
          name,
          run,
        }),
      )
    : undefined;
  const ownerReason = FACTORY_OWNER_REASONS.find((reason) => reason === data.ownerReason);
  return {
    name: question.name,
    kind: (question.kind ?? "question") as FactoryOpenQuestion["kind"],
    title: typeof request.title === "string" ? request.title : question.name,
    choices,
    ...(commands === undefined ? {} : { commands }),
    ...(ownerReason === undefined ? {} : { ownerReason }),
    askedAt: question.askedAt,
  };
}
