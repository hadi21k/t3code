import {
  type FactoryAttention,
  type FactoryCard,
  type FactoryCriterionState,
  FACTORY_OWNER_REASONS,
  type FactoryOpenQuestion,
  type FactoryPipelineStep,
  type FactoryStageResult,
  type FactoryDecision,
  type FactoryMergeReadiness,
  type FactoryMergeState,
  type FactoryOwnerStops,
  type FactoryPreExistingCheck,
  FACTORY_STOP_REASONS,
  type FactoryStopReason,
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
  options: {
    readonly question?: string;
    readonly canResume?: boolean;
    readonly reason?: FactoryStopReason | null;
  } = {},
): FactoryAttention => ({
  kind,
  title,
  detail,
  question: options.question ?? null,
  canResume: options.canResume ?? false,
  canCancel: true,
  ...(options.reason === undefined || options.reason === null ? {} : { reason: options.reason }),
});

/** Why an ask reached the owner (D39), from its event; older events name only `ownerReason`. */
export const stopReasonOf = (eventKind: string, data: unknown): FactoryStopReason | null => {
  const fields = record(data);
  const named = FACTORY_STOP_REASONS.find(
    (reason) => reason === fields.reason || reason === fields.ownerReason,
  );
  if (named !== undefined) return named;
  if (eventKind === "gate.asked" || eventKind === "commands.pending") return "gate";
  if (eventKind === "budget.spent") return "retries-spent";
  return null;
};

const ASK_TITLES: Record<string, string> = {
  gate: "Waiting for your approval",
  budget: "Retries spent",
  question: "Needs an answer",
  commands: "New check commands to approve",
};

/** The timeline events that put a question to the owner. */
export const OWNER_ASK_EVENTS = [
  "gate.asked",
  "budget.spent",
  "question.asked",
  "commands.pending",
];

/** Stops that reached the owner per finished task, by reason (D39). */
export function ownerStopsOf(
  input: {
    readonly finishedTasks: number;
    readonly asks: ReadonlyArray<{ readonly kind: string; readonly data: unknown }>;
  },
  days: number,
): FactoryOwnerStops {
  const counts = new Map<FactoryStopReason, number>();
  for (const ask of input.asks) {
    const reason = stopReasonOf(ask.kind, ask.data) ?? "business-rule";
    counts.set(reason, (counts.get(reason) ?? 0) + 1);
  }
  return {
    days,
    finishedTasks: input.finishedTasks,
    stops: input.asks.length,
    reasons: FACTORY_STOP_REASONS.flatMap((reason) => {
      const count = counts.get(reason);
      return count === undefined ? [] : [{ reason, count }];
    }),
  };
}

/** What the agents decided on their own in the run, oldest first (D39). */
export function decisionsOf(events: ReadonlyArray<TaskEvent>): ReadonlyArray<FactoryDecision> {
  return events.flatMap((event) => {
    const data = record(event.data);
    return event.kind === "decision.recorded" && typeof data.text === "string"
      ? [{ stage: String(data.title ?? data.stage ?? ""), text: data.text }]
      : [];
  });
}

/**
 * The run's readiness report, merge, the base branch after it and any revert (D48); null when
 * the run never reported on readiness nor merged at level 2 or 3.
 */
export function mergeStateOf(events: ReadonlyArray<TaskEvent>): FactoryMergeState | null {
  let readiness: FactoryMergeReadiness | null = null;
  let merged: FactoryMergeState["merged"] = null;
  let after: FactoryMergeState["after"] = null;
  let broke: FactoryMergeState["broke"] = null;
  let revert: FactoryMergeState["revert"] = null;
  let unsure: NonNullable<FactoryMergeState["unsure"]> | null = null;
  const names = (value: unknown) =>
    Array.isArray(value) ? value.filter((name): name is string => typeof name === "string") : [];
  for (const event of events) {
    const data = record(event.data);
    switch (event.kind) {
      case "merge.readiness": {
        const { number: _number, ...report } = data;
        readiness = report as unknown as FactoryMergeReadiness;
        break;
      }
      case "merge.readiness.cleared":
        readiness = null;
        break;
      case "pr.merged":
        if (typeof data.level === "number" && data.level > 1) {
          merged = {
            by: data.by === "factory" ? "factory" : "owner",
            commit: typeof data.commit === "string" ? data.commit : null,
          };
        }
        break;
      case "merge.watching":
        after = "watching";
        break;
      case "merge.watched":
        after =
          data.after === "broken" ? "broken" : data.after === "unknown" ? "unknown" : "healthy";
        unsure =
          data.unsure === "ci-unread" ||
          data.unsure === "ci-running" ||
          data.unsure === "checks-unrun" ||
          data.unsure === "stopped"
            ? data.unsure
            : null;
        broke =
          data.cause === "ci" || data.cause === "checks"
            ? { cause: data.cause, names: names(data.names) }
            : null;
        break;
      case "merge.reverted":
      case "merge.revert.proposed":
        if (typeof data.revert === "number" && typeof data.url === "string") {
          revert = {
            number: data.revert,
            url: data.url,
            merged: event.kind === "merge.reverted" && data.merged === true,
          };
        }
        break;
    }
  }
  if (readiness === null && merged === null) return null;
  return { readiness, merged, after, unsure, broke, revert };
}

/** Checks the run found already failing on the base commit (D39). */
export function preExistingChecksOf(
  events: ReadonlyArray<TaskEvent>,
): ReadonlyArray<FactoryPreExistingCheck> {
  return events.flatMap((event) => {
    const data = record(event.data);
    return event.kind === "check.pre-existing" &&
      typeof data.name === "string" &&
      typeof data.baseCommit === "string"
      ? [
          {
            name: data.name,
            baseCommit: data.baseCommit,
            tail: typeof data.tail === "string" ? data.tail : "",
            followUp: typeof data.followUp === "string" ? data.followUp : null,
          },
        ]
      : [];
  });
}

/** Asks announced on the timeline and the answers that close them, by question name. */
const pendingAsk = (events: ReadonlyArray<TaskEvent>) => {
  const open = new Map<string, TaskEvent>();
  for (const event of events) {
    const question = record(event.data).question;
    if (typeof question !== "string") continue;
    if (OWNER_ASK_EVENTS.includes(event.kind)) {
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
    // The factory's merge broke the base and its revert did not land: the base stays broken.
    const reverted = lastOf(events, ["merge.reverted"]);
    const stillBroken =
      lastOf(events, ["merge.revert.failed"]) !== undefined ||
      (reverted !== undefined &&
        record(reverted.data).merged !== true &&
        record(reverted.data).queued !== true);
    const label =
      ended?.kind === "pr.merged"
        ? stillBroken
          ? "Merged · base branch broken"
          : lastOf(events, ["merge.revert.proposed"]) === undefined
            ? "Merged"
            : "Merged · revert proposed"
        : pullRequest !== null
          ? "Pull request opened"
          : "Finished";
    return {
      ...base,
      column: "done",
      failed: ended?.kind === "pr.merged" && stillBroken,
      stageLabel: label,
      attention: null,
    };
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
    // The verifier's run before the change ended the task (D41): an outcome, not a failure.
    if (reason === "cannot-reproduce") {
      return {
        ...base,
        column: "done",
        failed: false,
        stageLabel: "Could not reproduce",
        attention: attention(
          "cannot-reproduce",
          "Could not reproduce",
          "The verifier ran the check before any fix and saw nothing fail. Its evidence is below. Resume runs the task again, with the type it has then.",
          { canResume: true },
        ),
      };
    }
    if (reason === "wrong-premise") {
      return {
        ...base,
        column: "done",
        failed: false,
        stageLabel: "Already works",
        attention: attention(
          "wrong-premise",
          "Already works",
          "The verifier ran the check before any change and it already passed. Its evidence is below. Resume runs the task again, with the type it has then.",
          { canResume: true },
        ),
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
  // A watch stopped after the merge (D48) leaves the change merged: the task is done.
  if (run.status === "cancelled" && ended?.kind === "pr.merged")
    return { ...base, column: "done", stageLabel: "Merged", attention: null };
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
        reason: "machine-failed",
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
    const reason = asked === null ? null : stopReasonOf(asked.kind, asked.data);
    const title =
      reason === "machine-failed"
        ? "The machine failed"
        : reason === "owner-stopped"
          ? "Stopped by you"
          : (ASK_TITLES[kind] ?? text);
    return {
      ...base,
      column: "needs-you",
      failed: kind === "budget",
      stageLabel: title,
      attention: attention(kind, title, text, {
        question: input.question?.name ?? String(record(asked?.data).question ?? ""),
        canResume: kind === "budget",
        reason,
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
  // After a merge at level 2 or 3 the run still follows it, on the base branch (D48).
  if (pullRequest?.state === "merged" && lastOf(events, ["merge.watching"]) !== undefined) {
    return {
      ...base,
      column: "in-review",
      stageLabel: "Merged · watching the base branch",
      attention: null,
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
  const reason = FACTORY_STOP_REASONS.find((entry) => entry === data.reason);
  return {
    name: question.name,
    kind: (question.kind ?? "question") as FactoryOpenQuestion["kind"],
    title: typeof request.title === "string" ? request.title : question.name,
    choices,
    ...(commands === undefined ? {} : { commands }),
    ...(ownerReason === undefined ? {} : { ownerReason }),
    ...(reason === undefined ? {} : { reason }),
    askedAt: question.askedAt,
  };
}
