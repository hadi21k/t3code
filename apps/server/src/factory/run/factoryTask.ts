import {
  FACTORY_OWNER_REASONS,
  type FactoryMergeReadiness,
  type FactoryOwnerReason,
  type FactoryReviewFinding,
  type FactoryReviewRoute,
  type FactoryStopReason,
  type FactoryTaskClass,
} from "@t3tools/contracts";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  sleep,
  step,
  StepFailed,
  stop,
  subject,
  tags,
  title,
  within,
  workflow,
} from "../../workflows/workflow.ts";
import { agent, ask } from "../../workflows/workflowAgent.ts";
import {
  AgentStageResult,
  buildBrief,
  FixerResult,
  fixerBrief,
  machineResumeBrief,
  type PreExistingCheck,
  type ProofRow,
  pullRequestBody,
  ReviewResult,
  reviewerBrief,
  type SendBack,
  VerifierResult,
  verifierBrief,
} from "./brief.ts";
import {
  allowedMovesOf,
  checkMove,
  CoordinatorMove,
  type CoordinatorEvent,
  coordinatorBrief,
  foremanBrief,
  foremanMovesOf,
  type ForemanRecord,
  REFUSALS_BEFORE_DEFAULT,
  type Situation,
  stagesBehind,
} from "./coordinator.ts";
import { type FrozenDefinition, type FrozenStage, stageOf } from "./frozen.ts";
import {
  BENCH_OWNER_STOP,
  REFERENCE_STAGE,
  ReferenceResult,
  referenceBrief,
  withReference,
} from "../bench/reference.ts";
import { mergeReadinessOf, readinessKey } from "./mergePolicy.ts";
import { changesSince } from "./worktreeSnapshot.ts";
import {
  type ApprovalRecord,
  type BaselineRun,
  type BenchRun,
  type CheckRun,
  type CiStanding,
  type FactoryEventWrite,
  FactoryRunPayload,
  type FactoryStepPort,
  type KeptEvidence,
  type MergeOutcome,
  type MergePolicy,
  type PullRequestStanding,
  type WorktreeHead,
  type PullRequestLook,
  type PullRequestOpened,
  type RunRecordSnapshot,
  type RunSetup,
  type StageLaunch,
  type StageRecord,
  type WorktreeDiff,
  type WorktreeSnapshot,
} from "./FactoryStepPort.ts";

/** One pool for the whole instance: what the run limit counts (tech-spec 8.1). */
const FACTORY_POOL = "factory";
export const FACTORY_WORKFLOW = "factory-task";

// Journaled values are plain JSON the port already shaped; the codec only carries them.
const json = <A>() => Schema.Unknown as unknown as Schema.Codec<A, A>;
const nothing = Schema.Void;
/** Fixer turns a stage gets before its spent budget stops the task (D37). */
const FIXER_ROUNDS = 2;
/**
 * Waits before each automatic retry of a stage the machine cut short (D39); after the last the
 * task stops with the machine's error.
 */
const MACHINE_WAITS = ["30 seconds", "2 minutes", "5 minutes"] as const;
/** `.factory/` durations are validated as "<n> <unit>" by the loader. */
const duration = (text: string) => text as Duration.Input;

const MODE_ORDER = ["approval-required", "auto-accept-edits", "auto", "full-access"] as const;
/** The lower of two permission modes (D25): what a stage runs with when it asked for more. */
export const lowerMode = <A extends (typeof MODE_ORDER)[number]>(asked: A, cap: A): A =>
  MODE_ORDER.indexOf(asked) <= MODE_ORDER.indexOf(cap) ? asked : cap;

interface Position {
  stage: string;
  sendBack: SendBack | null;
  readonly runs: Map<string, number>;
  readonly failures: Map<string, number>;
  readonly grants: Map<string, number>;
  readonly threads: Map<string, string>;
  readonly latest: Record<string, StageRecord>;
  worktree: string | null;
  pullRequest: PullRequestOpened | null;
  rounds: number;
  readonly seen: Array<string>;
  commandsApproved: boolean;
  /** Fixer turns per stage (D37). */
  readonly fixes: Map<string, number>;
  /** Coordinator turns so far, and how many the run may take before the owner is asked. */
  turns: number;
  turnsAllowed: number;
  /** Every stage result of the run, oldest first, for the coordinator's record. */
  readonly history: Array<StageRecord>;
  /** The owner's answers to the coordinator's questions; `answersPassed` reached a stage. */
  readonly answers: Array<{ readonly question: string; readonly answer: string }>;
  answersPassed: number;
  /** The coordinator's note for the stage it chose, with any new answers of the owner. */
  note: string | null;
  /** What the agents decided on their own, for the pull request (D39). */
  readonly decisions: Array<{ readonly stage: string; readonly text: string }>;
  /** Checks that already fail on the base commit (D39). */
  readonly preExisting: Array<PreExistingCheck>;
  /** The cause the last fixer turn found and fixed. */
  fixerFound: string | null;
  /** The task's type and risk as the run last read them (D41). */
  taskClass: FactoryTaskClass | null;
  /** The commit each proof stage last passed on (D41): checks and stages judging every criterion. */
  readonly proof: Map<string, string>;
  /** The check the verifier saved, which every later run of it repeats. */
  savedCheck: string | null;
  /** Each verifier stage's kept evidence from its latest run. */
  readonly evidence: Map<string, ReadonlyArray<KeptEvidence>>;
  /** The commit the first run before the change checked, before anything was built. */
  beforeCommit: string | null;
  /** Gates the owner approved, each with the stages behind it then (D43). */
  readonly approved: Map<string, ReadonlySet<string>>;
  /** Times each review sent the work back to the verifier for missing evidence (D42). */
  readonly evidenceRounds: Map<string, number>;
  /** The latest review of the run, for the pull request and the Foreman (D42). */
  review: LatestReview | null;
  /** The commit the pull request carries, as the run proved it before pushing (D41). */
  pushed: string | null;
  /** The latest readiness report at merge level 2 or 3, and its key without its time (D48). */
  readiness: FactoryMergeReadiness | null;
  readinessKey: string | null;
  /** The last reason the forge refused the factory's merge, so it is reported once. */
  refusal: string | null;
  /**
   * The head the factory asked the forge to merge and the forge did not refuse: a queue took it,
   * or its reply was lost. A merge that lands later on this head is the factory's.
   */
  asked: string | null;
  /** The look the factory last asked at. */
  askedAt: number;
}

/** Looks at the base branch's CI after a merge before the factory stops waiting on it (D48). */
const WATCH_LOOKS = 12;

/** Looks a queued merge is left to land before the factory asks for it again (D48). */
const QUEUE_LOOKS = 6;

/** A new push, or a level lowered to 1, leaves no report standing (D48). */
const forgetReadiness = (pos: Position) => {
  pos.readiness = null;
  pos.readinessKey = null;
  pos.refusal = null;
  pos.asked = null;
};

interface LatestReview {
  readonly result: ReviewResult;
  readonly commit: string;
  readonly route: FactoryReviewRoute;
  readonly model: string | null;
}

/** How much of the diff a review's brief carries; the rest it reads with git. */
const REVIEW_PATCH_LIMIT = 60_000;

/** A task type whose change gets one check after it and none before (D41). */
const CHECKED_AFTER_ONLY = new Set(["docs", "config"]);

/**
 * A stage whose pass proves the change: a check, or an agent stage that judges every criterion,
 * except the verifier's run before the change. Its pass counts only for its commit (D41).
 */
export const provesChange = (stage: FrozenStage) =>
  stage.kind === "check" ||
  stage.verify === "after" ||
  stage.review === true ||
  (stage.kind === "agent" && stage.criteria === "required" && stage.verify !== "before");

/** A stage that builds the work: it may write, and neither verifies nor reviews. */
const writesWork = (definition: FrozenDefinition, stage: FrozenStage | undefined) =>
  stage?.kind === "agent" &&
  stage.interactionMode !== "plan" &&
  definition.agents[stage.agent ?? ""]?.interactionMode !== "plan" &&
  (stage.verify ?? null) === null &&
  stage.review !== true;

/** The stage a review's defect goes to: its `onFail` when that builds, else the first builder. */
const builderOf = (definition: FrozenDefinition, from: FrozenStage): string | null => {
  if (from.onFail !== null && writesWork(definition, stageOf(definition, from.onFail))) {
    return from.onFail;
  }
  return definition.stages.find((stage) => writesWork(definition, stage))?.name ?? null;
};

/**
 * The stages that prove the change and have not passed on `head` (D43): what stands between the
 * run and its pull request. Every one of them is due, whether it passed on an older commit or
 * never ran.
 */
export const missingProofOf = (
  definition: FrozenDefinition,
  proof: ReadonlyMap<string, string>,
  head: string | null,
): ReadonlyArray<FrozenStage> =>
  definition.stages.filter(
    (stage) => provesChange(stage) && (head === null || proof.get(stage.name) !== head),
  );

/** What the Foreman reads each turn beyond the stage results (D43). */
const foremanRecordOf = (
  definition: FrozenDefinition,
  setup: RunSetup,
  pos: Position,
  head: string | null,
  snapshot: RunRecordSnapshot | null,
  behind: ReadonlyMap<string, string>,
): ForemanRecord => {
  const verifier = definition.stages
    .filter((stage) => stage.verify === "after" && pos.latest[stage.name] !== undefined)
    .at(-1);
  const verified = verifier === undefined ? undefined : pos.latest[verifier.name];
  const verifiedAt =
    (verified?.output as { readonly verifiedCommit?: string } | null)?.verifiedCommit ?? null;
  return {
    head,
    proof: definition.stages
      .filter(provesChange)
      .map((stage) => ({ stage: stage.name, commit: pos.proof.get(stage.name) ?? null })),
    budgets: definition.stages
      .filter((stage) => stage.retries > 0)
      .map((stage) => ({
        stage: stage.name,
        failures: pos.failures.get(stage.name) ?? 0,
        allowance: stage.retries * (1 + (pos.grants.get(stage.name) ?? 0)),
      })),
    turns: { used: pos.turns, allowed: pos.turnsAllowed },
    evidence: setup.criteria.map((criterion) => ({
      criterion: criterion.id,
      verdict: verified?.criteria.find((entry) => entry.id === criterion.id)?.verdict ?? "not run",
      commit: verified === undefined ? null : verifiedAt,
    })),
    review:
      pos.review === null
        ? null
        : {
            route: pos.review.route,
            risk: pos.review.result.risk.rating,
            commit: pos.review.commit,
            findings: pos.review.result.findings.map(findingLine),
            missing: pos.review.result.missingEvidence.map(
              (item) => `${item.criterion === null ? "" : `${item.criterion}: `}${item.what}`,
            ),
          },
    waits: (snapshot?.waits ?? []).map((wait) => ({ kind: wait.kind, ms: wait.ms })),
    behind,
  };
};

/** A finding as one line the builder and the Foreman read. */
const findingLine = (finding: FactoryReviewFinding) =>
  `${finding.severity} ${finding.category}${finding.file === null ? "" : ` in ${finding.file}${finding.line === null ? "" : `:${finding.line}`}`}: ${finding.text}${finding.fix.length === 0 ? "" : ` Fix: ${finding.fix}`}`;

/** The owner-only reason a stop names, or null when it names none (D39). */
const ownerReasonOf = (value: unknown): FactoryOwnerReason | null =>
  FACTORY_OWNER_REASONS.find((reason) => reason === value) ?? null;

const bump = (map: Map<string, number>, key: string) => {
  const next = (map.get(key) ?? 0) + 1;
  map.set(key, next);
  return next;
};

/**
 * The factory run; older versions stay for runs started under them. 7: the review of the whole
 * run and the Foreman free within fixed rules (D42, D43). 6: verifier and evidence per commit
 * (D41). 5: project knowledge (D55). 4: the owner-only exit (D39). 3: sealed checks and the fixer
 * (D37). 2: the coordinator (F-13). 1: the default path.
 */
export const factoryTask = (
  port: FactoryStepPort["Service"],
  version: 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 = 8,
) => {
  const coordinated = version >= 2;
  const sealedRuns = version >= 3;
  const gated = version >= 4;
  const learns = version >= 5;
  const verifies = version >= 6;
  const foreman = version >= 7;
  const merges = version >= 8;

  /** Keeps what a stage or fixer saved for the next agents, once per turn (D55). */
  const keepKnowledge = (
    p: FactoryRunPayload,
    runId: string,
    name: string,
    setup: RunSetup,
    title: string,
    entries: ReadonlyArray<{ readonly topic: string; readonly text: string }> | undefined,
  ) =>
    !learns || entries === undefined || entries.length === 0
      ? Effect.void
      : step(
          `knowledge:${name}`,
          { returns: nothing },
          port.saveKnowledge(p, runId, `knowledge:${name}`, {
            task: setup.key,
            stage: title,
            entries,
          }),
        );
  const event = (p: FactoryRunPayload, runId: string, name: string, write: FactoryEventWrite) =>
    step(name, { returns: nothing }, port.event(p, runId, name, write));
  /** The task's container for `stage`, entered on every replay; a failure pauses the run. */
  const isolate = (
    p: FactoryRunPayload,
    runId: string,
    stage: string,
    kind: "agent" | "coordinator" | "fixer",
    worktree: string,
    setup: RunSetup,
  ) =>
    port
      .isolate(p, runId, stage, kind, worktree, setup)
      .pipe(
        Effect.mapError(
          (error) => new StepFailed({ step: `container:${kind}:${stage}`, reason: error.message }),
        ),
      );

  /**
   * Asks the owner and passes only on the factory's own approval row for that asking. An answer
   * that came another way is recorded as ignored and the question is asked again (F-09).
   */
  const askOwner = Effect.fn("factory.askOwner")(function* (
    p: FactoryRunPayload,
    runId: string,
    name: string,
    question: {
      readonly title: string;
      readonly kind: "gate" | "budget" | "question" | "commands";
      readonly choices: ReadonlyArray<{ value: string; requireReason?: boolean }>;
      readonly data: Schema.Json;
      /** Who raised it: the coordinator's own questions are its (events.md 9). */
      readonly actor?: "factory" | "coordinator";
      /** Why it reached the owner, for the card and the board's count (D39). */
      readonly reason: FactoryStopReason;
    },
  ) {
    for (let k = 0; ; k++) {
      const asking = k === 0 ? name : `${name}:r${k}`;
      yield* event(p, runId, `ev:asked:${asking}`, {
        kind:
          question.kind === "gate"
            ? "gate.asked"
            : question.kind === "budget"
              ? "budget.spent"
              : question.kind === "commands"
                ? "commands.pending"
                : "question.asked",
        actor: question.actor ?? "factory",
        data: {
          question: asking,
          text: question.title,
          reason: question.reason,
          ...(question.data as object),
        },
      });
      // A benchmark's run has no owner to answer: reaching one ends it, counted as a stop (D44).
      if (p.bench !== undefined) return yield* stop(BENCH_OWNER_STOP);
      // The task leaves its running state: its container stops until the next stage (D49).
      yield* port.pause(p);
      const answered = yield* ask(asking, {
        title: question.title,
        kind: question.kind,
        choices: question.choices,
        data: { ...(question.data as object), taskId: p.taskId, reason: question.reason },
      });
      const approval = yield* step(
        `check:${asking}`,
        { returns: json<ApprovalRecord | null>() },
        port.approval(runId, asking),
      );
      if (approval !== null && approval.decision !== "withdrawn") return approval;
      if (Option.isSome(answered) || approval?.decision === "withdrawn") {
        yield* event(p, runId, `ev:ignored:${asking}`, {
          kind: "approval.ignored",
          actor: "factory",
          data: { question: asking },
        });
      }
    }
  });

  /** Writes each decision an agent made to the task's history and the run's list (D39). */
  const recordDecisions = Effect.fn("factory.recordDecisions")(function* (
    p: FactoryRunPayload,
    runId: string,
    at: string,
    stage: FrozenStage,
    decisions: ReadonlyArray<string> | undefined,
    pos?: Position,
  ) {
    const list = (decisions ?? []).map((text) => text.trim()).filter((text) => text.length > 0);
    for (const [i, text] of list.entries()) {
      yield* event(p, runId, `ev:decided-alone:${at}:${i}`, {
        kind: "decision.recorded",
        actor: "agent",
        data: { stage: stage.name, title: stage.title, text },
      });
      pos?.decisions.push({ stage: stage.title, text });
    }
  });

  /**
   * The one exit to the owner refuses a stop that names no owner-only reason (D39): the work
   * goes back to the agents to decide and record.
   */
  const refuseStop = (
    p: FactoryRunPayload,
    runId: string,
    at: string,
    stage: FrozenStage,
    source: "stage" | "fixer",
    question: string,
  ) =>
    event(p, runId, `ev:stop-refused:${at}`, {
      kind: "stop.refused",
      actor: "factory",
      data: { stage: stage.name, title: stage.title, source, question },
    });

  /**
   * The task's one worktree, made in its own step and not by an agent's launch: a retried launch
   * would ask for the branch again, and later stages must find the same folder.
   */
  const worktreeOf = Effect.fn("factory.worktree")(function* (
    p: FactoryRunPayload,
    setup: RunSetup,
    pos: Position,
  ) {
    if (pos.worktree !== null) return pos.worktree;
    const made = yield* step(
      "worktree",
      { returns: Schema.String },
      port.prepareWorktree(p, setup),
    );
    if (gated) {
      yield* step(
        "identity",
        { returns: nothing },
        port.identify(made, setup.commitIdentity ?? null),
      );
    }
    pos.worktree = made;
    return made;
  });

  const allowanceOf = (stage: FrozenStage, pos: Position) =>
    stage.retries * (1 + (pos.grants.get(stage.name) ?? 0));

  /**
   * The next stage after an event (tech-spec 6.1, 6.3): a fresh coordinator turn proposes a move,
   * code checks it, and after three refusals in a row the run takes the default. A question
   * stops the task for the owner, and the answer goes into the next turn's record.
   */
  const decide = Effect.fn("factory.decide")(function* (
    p: FactoryRunPayload,
    runId: string,
    definition: FrozenDefinition,
    setup: RunSetup,
    pos: Position,
    situation: Situation,
    happened: CoordinatorEvent,
  ) {
    const path = allowedMovesOf(definition, situation, setup.enabledGates);
    const { fallback } = path;
    // D43: the Foreman may run any stage; the engine still holds gates, proof and budgets.
    const free = foreman
      ? foremanMovesOf(definition, setup.enabledGates, new Set(pos.approved.keys()))
      : null;
    const allowed = free?.allowed ?? path.allowed;
    if (!coordinated || allowed.length === 0) {
      if (fallback === null) return yield* stop("no-next-stage");
      return fallback;
    }
    const refused: Array<string> = [];
    for (;;) {
      const t = ++pos.turns;
      if (t > pos.turnsAllowed) {
        yield* askOwner(p, runId, `budget:run:${t}`, {
          title: `The run reached its limit of ${pos.turnsAllowed} steps. Run paused`,
          kind: "budget",
          reason: "retries-spent",
          choices: [{ value: "retry" }],
          data: { stage: pos.stage, failures: pos.turnsAllowed },
        });
        pos.turnsAllowed += definition.maxIterations;
      }
      // The Foreman reads the head and the run record afresh every turn (D43).
      const head =
        free === null || pos.worktree === null
          ? null
          : yield* step(
              `foreman-head:${t}`,
              { returns: json<WorktreeHead>() },
              port.head(p, pos.worktree),
            );
      const snapshot =
        free === null
          ? null
          : yield* step(
              `foreman-record:${t}`,
              { returns: json<RunRecordSnapshot>() },
              port.runRecord(p, runId),
            );
      // Not `launch:<stage>:<n>`: a stage may be named "coordinator".
      const launch = yield* step(
        `coordinator-launch:${t}`,
        { returns: json<StageLaunch>() },
        port.launch(p, definition, definition.coordinatorAgent, setup, "coordinator"),
      );
      // On a sealed instance the coordinator reads from inside the task's container, in its
      // worktree, like every other agent of the task (D49); elsewhere from the project root.
      const contained =
        launch.blocked === null && setup.sealed === true ? yield* worktreeOf(p, setup, pos) : null;
      if (contained !== null) {
        yield* isolate(p, runId, "coordinator", "coordinator", contained, setup);
      }
      // A coordinator that cannot start counts as a refused move (tech-spec 6.1), so the
      // default next stage still comes after three.
      const proposed =
        launch.blocked !== null
          ? { outcome: "failed" as const, reason: launch.blocked, thread: undefined }
          : yield* within(
              FACTORY_POOL,
              { limit: setup.poolSize },
              agent.try(`coordinator:${t}`, {
                brief:
                  free === null
                    ? coordinatorBrief({
                        definition,
                        setup,
                        event: happened,
                        results: pos.history,
                        answers: pos.answers,
                        refused,
                        allowed,
                        fallback,
                      })
                    : foremanBrief({
                        definition,
                        setup,
                        event: happened,
                        results: pos.history,
                        answers: pos.answers,
                        refused,
                        allowed,
                        fallback,
                        record: foremanRecordOf(
                          definition,
                          setup,
                          pos,
                          head?.commit ?? null,
                          snapshot,
                          free.behind,
                        ),
                      }),
                returns: CoordinatorMove,
                timeout: duration(launch.timeout),
                project: p.projectId,
                title: `${setup.key} Coordinator`,
                ...(launch.model === null ? {} : { model: launch.model }),
                runtimeMode: launch.runtimeMode,
                interactionMode: launch.interactionMode,
                agentProfile: launch.agentProfile,
                toolOverrides: launch.toolOverrides,
                workspace:
                  contained === null
                    ? { type: "root" as const }
                    : {
                        type: "existing_worktree" as const,
                        worktreePath: contained,
                        branch: setup.branch,
                      },
              }),
            );
      const move = proposed.outcome === "done" ? proposed.value : null;
      const threadId = proposed.thread?.threadId ?? null;
      const checked = checkMove({
        definition,
        situation,
        allowed,
        enabledGates: setup.enabledGates,
        ownersOnly: sealedRuns,
        move,
        ...(proposed.outcome === "failed" ? { failure: proposed.reason } : {}),
        ...(free === null
          ? {}
          : {
              behind: free.behind,
              proofMissing: (name: string) => {
                if (stageOf(definition, name)?.kind !== "pr") return null;
                const missing = missingProofOf(definition, pos.proof, head?.commit ?? null);
                return missing.length === 0
                  ? null
                  : `the pull request waits until ${missing.map((stage) => stage.title).join(", ")} ${missing.length === 1 ? "passes" : "pass"} on the head commit${head === null ? "" : ` ${head.commit.slice(0, 12)}`}`;
              },
            }),
        budgetSpent: (name) => {
          const stage = stageOf(definition, name);
          // A stage with no retries is never "spent": the owner's Resume runs it again.
          return (
            stage !== undefined &&
            stage.retries > 0 &&
            (pos.failures.get(name) ?? 0) > allowanceOf(stage, pos)
          );
        },
      });
      const proposal = { kind: move?.kind ?? null, stage: move?.stage ?? null };
      if (checked._tag === "Run") {
        // Only an agent reads a note; the owner's answers wait for the next agent stage.
        if (stageOf(definition, checked.stage)?.kind === "agent") {
          const fresh = pos.answers.slice(pos.answersPassed);
          pos.answersPassed = pos.answers.length;
          const note = [
            move?.brief.trim() ?? "",
            ...fresh.map(
              (a) => `The owner was asked: ${a.question}\nThe owner answered: ${a.answer}`,
            ),
          ].filter((part) => part.length > 0);
          pos.note = note.length === 0 ? null : note.join("\n\n");
        }
        // A Foreman's move is checked against every stage; what it passes over on the default
        // path is still recorded as skipped.
        const skipped =
          free === null
            ? checked.skipped
            : (path.allowed.find((entry) => entry.stage === checked.stage)?.skipped ?? []);
        yield* event(p, runId, `ev:decided:${t}`, {
          kind: "coordinator.decided",
          actor: "coordinator",
          data: {
            iteration: t,
            move: proposal,
            stage: checked.stage,
            title: stageOf(definition, checked.stage)?.title ?? checked.stage,
            stageKind: stageOf(definition, checked.stage)?.kind,
            skipped,
            skippedTitles: skipped.map((name) => stageOf(definition, name)?.title ?? name),
            reason: move?.reason ?? "",
            threadId,
            ...(free === null
              ? {}
              : {
                  foreman: true,
                  again: (pos.runs.get(checked.stage) ?? 0) > 0,
                  outOfOrder: checked.stage !== fallback,
                }),
          },
        });
        return checked.stage;
      }
      if (checked._tag === "Ask") {
        yield* event(p, runId, `ev:decided:${t}`, {
          kind: "coordinator.decided",
          actor: "coordinator",
          data: { iteration: t, move: proposal, reason: move?.reason ?? "", threadId },
        });
        const answer = yield* askOwner(p, runId, `question:${t}`, {
          title: checked.question,
          kind: "question",
          choices: [{ value: "answer", requireReason: true }],
          data: { stage: null, reason: move?.reason ?? "", ownerReason: checked.ownerReason },
          actor: "coordinator",
          reason: checked.ownerReason,
        });
        pos.answers.push({ question: checked.question, answer: answer.comment ?? "" });
        refused.length = 0;
        continue;
      }
      // The owner decides on a spent budget; it does not count toward the default (6.3, rule 3).
      const counts = !(checked.rule === "budget-spent" && proposal.stage !== null);
      const line = `Your choice of ${proposal.stage ?? proposal.kind ?? "a move"} was refused: ${checked.detail}.`;
      if (counts) refused.push(line);
      yield* event(p, runId, `ev:refused:${t}`, {
        kind: "coordinator.refused",
        actor: "factory",
        data: {
          iteration: t,
          move: proposal,
          rule: checked.rule,
          detail: checked.detail,
          inARow: refused.length,
          title: proposal.stage === null ? undefined : stageOf(definition, proposal.stage)?.title,
          threadId,
          ...(free === null ? {} : { foreman: true }),
        },
      });
      if (!counts && proposal.stage !== null) {
        const stage = stageOf(definition, proposal.stage)!;
        const allowance = allowanceOf(stage, pos);
        yield* askOwner(p, runId, `budget:${stage.name}:c${t}`, {
          title: `${stage.title} failed (${allowance} of ${allowance}). Run paused`,
          kind: "budget",
          reason: "retries-spent",
          choices: [{ value: "retry" }],
          data: { stage: stage.name, failures: pos.failures.get(stage.name) ?? 0 },
        });
        bump(pos.grants, stage.name);
        continue;
      }
      // A coordinator that cannot start will not start on a retry: the frozen definition decides.
      if (launch.blocked !== null || refused.length >= REFUSALS_BEFORE_DEFAULT) {
        if (fallback === null) return yield* stop("no-next-stage");
        pos.note = null;
        yield* event(p, runId, `ev:defaulted:${t}`, {
          kind: "coordinator.defaulted",
          actor: "factory",
          data: {
            iteration: t,
            stage: fallback,
            title: stageOf(definition, fallback)?.title ?? fallback,
            blocked: launch.blocked,
          },
        });
        return fallback;
      }
    }
  });

  /**
   * Keeps a verifier run's evidence on the data volume and judges its record by it (D41): a
   * verdict with no file behind it counts as not verified, and after the change any criterion
   * seen failing fails the stage, whatever the verifier's own outcome says.
   */
  const keepVerification = Effect.fn("factory.keepVerification")(function* (
    p: FactoryRunPayload,
    runId: string,
    stage: FrozenStage,
    phase: "before" | "after",
    n: number,
    pos: Position,
    record: StageRecord,
    setup: RunSetup,
    run: { readonly commit: string; readonly folder: string },
    definition: FrozenDefinition,
  ) {
    const output = record.output as VerifierResult;
    const name = `evidence:${stage.name}:${n}`;
    const kept = yield* step(
      name,
      { returns: json<ReadonlyArray<KeptEvidence>>() },
      port.keepEvidence(p, runId, name, {
        stage: stage.name,
        agent: stage.agent,
        phase,
        commit: run.commit,
        folder: run.folder,
        threadId: record.threadId,
        check: output.check,
        items: output.evidence,
        verdicts: output.criteria.map(({ id, verdict, method }) => ({ id, verdict, method })),
      }),
    );
    pos.evidence.set(stage.name, kept);
    // The before run's check is the one every later run repeats; with none, the first after run's.
    // Once the change is built, a run before it no longer replaces the check (D41, D43).
    const replaces =
      phase === "before" &&
      (!foreman ||
        !pos.history.some((entry) => writesWork(definition, stageOf(definition, entry.stage))));
    if (output.check.trim().length > 0 && (replaces || pos.savedCheck === null)) {
      pos.savedCheck = output.check;
    }
    const backed = new Set(
      kept.filter((item) => item.kind !== "check").map((item) => item.criterion),
    );
    const short = run.commit.slice(0, 12);
    const criteria = output.criteria.map((criterion) =>
      criterion.verdict !== "not-verified" && !backed.has(criterion.id)
        ? {
            id: criterion.id,
            verdict: "not-verified" as const,
            evidence: `Said ${criterion.verdict} with no evidence file behind it: ${criterion.evidence}`,
          }
        : {
            id: criterion.id,
            verdict: criterion.verdict,
            evidence: `${criterion.method}: ${criterion.evidence} (commit ${short})`,
          },
    );
    const checked = setup.criteria.length > 0;
    const nothingChecked =
      checked && criteria.every((criterion) => criterion.verdict === "not-verified");
    const failing = criteria.filter((criterion) => criterion.verdict === "fail");
    const outcome =
      record.outcome !== "pass"
        ? record.outcome
        : nothingChecked || (phase === "after" && failing.length > 0)
          ? "fail"
          : "pass";
    return {
      ...record,
      outcome,
      summary: `${record.summary} (commit ${short})`,
      criteria,
      findings: [
        ...record.findings,
        ...(nothingChecked && record.outcome === "pass"
          ? ["The verifier proved no criterion: every verdict lacks an evidence file."]
          : []),
        ...(phase === "after"
          ? failing.map((criterion) => `${criterion.id} failed: ${criterion.evidence}`)
          : []),
      ],
      output: { ...output, verifiedCommit: run.commit },
    } satisfies StageRecord;
  });

  /**
   * After a review (D42): one that changed the work is set aside and undone. Otherwise its cause
   * routes the work: a defect to the builder, missing evidence to the verifier, and once the
   * verifier's tries are spent the unproven criteria go on as not verified.
   */
  /**
   * A review may change nothing (D42). Whatever it returned, a worktree whose branch, commit or
   * tracked content moved is put back as it was, and the review's result is set aside. New
   * untracked files alone (a test run's output) are removed without setting it aside.
   */
  const undoReview = Effect.fn("factory.undoReview")(function* (
    p: FactoryRunPayload,
    runId: string,
    stage: FrozenStage,
    n: number,
    pos: Position,
    record: StageRecord,
    before: WorktreeSnapshot,
  ) {
    const worktree = pos.worktree ?? "";
    const after = yield* step(
      `snapshot-after:${stage.name}:${n}`,
      { returns: json<WorktreeSnapshot>() },
      port.snapshot(p, worktree),
    );
    const { moved: committed, edited, added } = changesSince(before, after);
    if (!committed && !edited && added.length === 0) return null;
    yield* step(
      `restore:${stage.name}:${n}`,
      { returns: nothing },
      port.restore(p, worktree, before),
    );
    if (!committed && !edited) return null;
    const changed = committed
      ? after.branch === before.branch
        ? `it committed ${after.commit.slice(0, 12)}`
        : "it moved the task's branch"
      : "it changed files of the work";
    yield* event(p, runId, `ev:review-wrote:${stage.name}:${n}`, {
      kind: "review.wrote",
      actor: "factory",
      data: {
        stage: stage.name,
        title: stage.title,
        iteration: n,
        changed,
        threadId: record.threadId,
      },
    });
    return {
      ...record,
      outcome: "fail",
      summary: `The review changed the work (${changed}), which a review may not do. Its changes were undone and its result set aside.`,
      findings: [],
      criteria: [],
      output: { wrote: changed },
    } satisfies StageRecord;
  });

  const keepReview = Effect.fn("factory.keepReview")(function* (
    p: FactoryRunPayload,
    runId: string,
    stage: FrozenStage,
    n: number,
    pos: Position,
    record: StageRecord,
    setup: RunSetup,
    launch: StageLaunch,
    run: {
      readonly before: WorktreeSnapshot;
      readonly folder: string;
      readonly definition: FrozenDefinition;
    },
  ) {
    const { before, definition } = run;
    const output = record.output as ReviewResult;
    if (record.outcome === "blocked") return record;
    const kept = yield* step(
      `evidence:${stage.name}:${n}`,
      { returns: json<ReadonlyArray<KeptEvidence>>() },
      port.keepEvidence(p, runId, `evidence:${stage.name}:${n}`, {
        stage: stage.name,
        agent: stage.agent,
        phase: "after",
        commit: before.commit,
        folder: run.folder,
        threadId: record.threadId,
        check: null,
        items: output.evidence,
        verdicts: output.criteria.map(({ id, verdict }) => ({ id, verdict, method: "review" })),
      }),
    );
    pos.evidence.set(stage.name, kept);
    const criteria = setup.criteria.map(
      (criterion) =>
        output.criteria.find((entry) => entry.id === criterion.id) ?? {
          id: criterion.id,
          verdict: "not-verified" as const,
          evidence: "The review gave this criterion no verdict.",
        },
    );
    const defect =
      criteria.some((criterion) => criterion.verdict === "fail") ||
      output.findings.some((finding) => finding.severity !== "low");
    const unproven =
      output.missingEvidence.length > 0 ||
      criteria.some((criterion) => criterion.verdict === "not-verified");
    const verifier = definition.stages.filter((entry) => entry.verify === "after").at(-1);
    // The verifier gets its rounds again on every new commit.
    const rounds = pos.evidenceRounds.get(`${stage.name}:${before.commit}`) ?? 0;
    const route: FactoryReviewRoute =
      defect || (output.outcome === "fail" && !unproven)
        ? "builder"
        : unproven
          ? verifier !== undefined && rounds < Math.max(stage.retries, 1)
            ? "verifier"
            : "not-verified"
          : "pass";
    const effort = launch.model?.options?.find((option) => option.id === "effort")?.value;
    const model = launch.model?.model ?? null;
    yield* step(
      `review:${stage.name}:${n}`,
      { returns: nothing },
      port.recordReview(p, runId, `review:${stage.name}:${n}`, {
        stage: stage.name,
        commit: before.commit,
        route,
        outcome: output.outcome,
        summary: output.summary,
        risk: output.risk.rating,
        reasons: output.risk.reasons,
        taskRisk: pos.taskClass?.risk ?? null,
        model,
        effort: typeof effort === "string" ? effort : null,
        criteria,
        findings: output.findings,
        process: output.process,
        missing: output.missingEvidence,
        threadId: record.threadId,
      }),
    );
    if (route === "not-verified") {
      const left = criteria.filter((criterion) => criterion.verdict === "not-verified");
      yield* recordDecisions(
        p,
        runId,
        `not-verified:${stage.name}:${n}`,
        stage,
        left.length === 0
          ? [
              `Opened the pull request with evidence still missing after ${rounds} rounds of the verifier.`,
            ]
          : [
              `Left ${left.map((criterion) => criterion.id).join(", ")} not verified: the verifier could not prove ${left.length === 1 ? "it" : "them"} in ${rounds} more ${rounds === 1 ? "round" : "rounds"}.`,
            ],
        pos,
      );
    }
    pos.review = { result: output, commit: before.commit, route, model };
    const short = before.commit.slice(0, 12);
    return {
      ...record,
      outcome: route === "pass" || route === "not-verified" ? "pass" : "fail",
      summary: `${output.summary} (commit ${short})`,
      criteria,
      findings: [
        ...output.findings.map(findingLine),
        ...output.process.map(
          (item) =>
            `How the work was done${item.stage === null ? "" : ` (${item.stage})`}: ${item.text}`,
        ),
        ...output.missingEvidence.map(
          (item) =>
            `Missing evidence${item.criterion === null ? "" : ` for ${item.criterion}`}: ${item.what}`,
        ),
      ],
      output: { ...output, verifiedCommit: before.commit, route },
    } satisfies StageRecord;
  });

  const runAgentStage = Effect.fn("factory.agentStage")(function* (
    p: FactoryRunPayload,
    runId: string,
    definition: FrozenDefinition,
    setup: RunSetup,
    stage: FrozenStage,
    n: number,
    pos: Position,
  ) {
    const verifying = verifies && stage.verify !== undefined ? stage.verify : null;
    const reviewing = foreman && stage.review === true;
    if (verifying !== null || reviewing) {
      // The owner may have changed the type and risk since the run read them.
      pos.taskClass = yield* step(
        `class:${stage.name}:${n}`,
        { returns: json<FactoryTaskClass | null>() },
        port.taskClass(p),
      );
      const type = pos.taskClass?.type;
      if (verifying === "before" && type !== undefined && CHECKED_AFTER_ONLY.has(type)) {
        const skipped: StageRecord = {
          stage: stage.name,
          kind: "agent",
          iteration: n,
          outcome: "pass",
          summary: `A ${type} change gets one check after it, so nothing runs before it.`,
          findings: [],
          criteria: [],
          question: null,
          threadId: null,
          requestedRuntimeMode: null,
          runtimeMode: null,
          output: { skipped: true },
        };
        yield* step(
          `result:${stage.name}:${n}`,
          { returns: nothing },
          port.recordStage(p, runId, `result:${stage.name}:${n}`, skipped),
        );
        return skipped;
      }
    }
    // A verifier starts fresh every time: it never sees an earlier turn's reasoning (D41). A
    // review starts fresh too, with the whole run in its brief (D42).
    const continuing =
      verifying === null && !reviewing && stage.session === "continue"
        ? pos.threads.get(stage.name)
        : undefined;
    const launch = yield* step(
      `launch:${stage.name}:${n}`,
      { returns: json<StageLaunch>() },
      reviewing
        ? port.launch(p, definition, stage.name, setup, "stage", {
            risk: pos.taskClass?.risk ?? null,
          })
        : port.launch(p, definition, stage.name, setup),
    );
    if (launch.blocked !== null) {
      yield* askOwner(p, runId, `question:${stage.name}:${n}:blocked`, {
        title: launch.blocked,
        kind: "question",
        choices: [{ value: "answer", requireReason: true }],
        // A provider or server only the instance's settings can add.
        data: { stage: stage.name, ownerReason: "sign-in" },
        reason: "sign-in",
      });
      return null;
    }
    yield* event(p, runId, `ev:stage:${stage.name}:${n}`, {
      kind: "stage.started",
      actor: "factory",
      data: {
        stage: stage.name,
        title: stage.title,
        iteration: n,
        runtimeMode: launch.runtimeMode,
        requestedRuntimeMode: launch.requestedRuntimeMode,
      },
    });
    if (launch.runtimeMode !== launch.requestedRuntimeMode && continuing === undefined) {
      yield* event(p, runId, `ev:capped:${stage.name}:${n}`, {
        kind: "stage.capped",
        actor: "factory",
        data: {
          stage: stage.name,
          title: stage.title,
          iteration: n,
          requested: launch.requestedRuntimeMode,
          granted: launch.runtimeMode,
          by: "instance",
        },
      });
    }
    const worktree = yield* worktreeOf(p, setup, pos);
    yield* isolate(p, runId, stage.name, "agent", worktree, setup);
    let verifyRun: { readonly commit: string; readonly folder: string } | null = null;
    if (verifying !== null) {
      const head = yield* step(
        `head:${stage.name}:${n}`,
        { returns: json<WorktreeHead>() },
        port.head(p, worktree),
      );
      const folder = yield* step(
        `evidence-folder:${stage.name}:${n}`,
        { returns: Schema.String },
        port.evidenceFolder(p, runId, `${stage.name}-${n}`),
      );
      verifyRun = { commit: head.commit, folder };
    }
    let reviewRun: {
      readonly before: WorktreeSnapshot;
      readonly folder: string;
      readonly snapshot: RunRecordSnapshot;
      readonly diff: WorktreeDiff;
    } | null = null;
    if (reviewing) {
      // The worktree as the review found it: a review that changes it is set aside (D42).
      const before = yield* step(
        `snapshot:${stage.name}:${n}`,
        { returns: json<WorktreeSnapshot>() },
        port.snapshot(p, worktree),
      );
      const folder = yield* step(
        `evidence-folder:${stage.name}:${n}`,
        { returns: Schema.String },
        port.evidenceFolder(p, runId, `${stage.name}-${n}`),
      );
      const snapshot = yield* step(
        `record:${stage.name}:${n}`,
        { returns: json<RunRecordSnapshot>() },
        port.runRecord(p, runId),
      );
      const diff = yield* step(
        `diff:${stage.name}:${n}`,
        { returns: json<WorktreeDiff>() },
        port.diff(p, worktree, setup.baseBranch, REVIEW_PATCH_LIMIT),
      );
      reviewRun = { before, folder, snapshot, diff };
    }
    const briefFor = (onThread: boolean) =>
      reviewRun !== null
        ? reviewerBrief({
            definition,
            setup,
            stage,
            taskClass: pos.taskClass,
            commit: reviewRun.before.commit,
            folder: reviewRun.folder,
            history: pos.history,
            snapshot: reviewRun.snapshot,
            diff: reviewRun.diff,
            savedCheck: pos.savedCheck,
            sendBack: pos.sendBack,
            note: pos.note,
            instanceNote: launch.instanceNote ?? null,
            knowledge: launch.knowledge ?? null,
            ...(launch.files === undefined ? {} : { files: launch.files }),
            learns,
          })
        : verifyRun !== null && verifying !== null
          ? verifierBrief({
              definition,
              setup,
              stage,
              phase: verifying,
              type: pos.taskClass?.type ?? null,
              commit: verifyRun.commit,
              folder: verifyRun.folder,
              savedCheck: verifying === "after" ? pos.savedCheck : null,
              sendBack: pos.sendBack,
              instanceNote: launch.instanceNote ?? null,
              knowledge: launch.knowledge ?? null,
              ...(launch.files === undefined ? {} : { files: launch.files }),
              ownerGate: gated,
              learns,
              facts: foreman,
            })
          : buildBrief({
              definition,
              setup,
              stage,
              latest: pos.latest,
              sendBack: pos.sendBack,
              continuing: onThread,
              note: pos.note,
              instanceNote: launch.instanceNote ?? null,
              ...(launch.files === undefined ? {} : { files: launch.files }),
              readOnly: launch.interactionMode === "plan",
              ownerGate: gated,
              knowledge: launch.knowledge ?? null,
              learns,
              classify: verifies && pos.taskClass === null,
              facts: foreman,
            });
    // A task of an objective reads the objective's shared context first, once per thread (D47).
    const withObjective = (text: string, onThread: boolean) =>
      onThread || launch.objective === undefined || launch.objective === null
        ? text
        : `${launch.objective}\n${text}`;
    const brief = withObjective(briefFor(continuing !== undefined), continuing !== undefined);
    // A new thread, when the stage's own one is dropped, needs the whole task again.
    const newThreadBrief = continuing === undefined ? brief : withObjective(briefFor(false), false);
    pos.note = null;
    // The schemas share the fields a stage record reads; the verifier's and the review's extras
    // are read below.
    const returns = (
      reviewRun !== null ? ReviewResult : verifyRun === null ? AgentStageResult : VerifierResult
    ) as typeof AgentStageResult;
    const options = (thread: string | undefined, text: string) => ({
      brief: text,
      returns,
      timeout: duration(launch.timeout),
      ...(thread !== undefined
        ? { thread: { threadId: thread } }
        : {
            project: p.projectId,
            title: `${setup.key} ${stage.title}`,
            ...(launch.model === null ? {} : { model: launch.model }),
            runtimeMode: launch.runtimeMode,
            interactionMode: launch.interactionMode,
            agentProfile: launch.agentProfile,
            toolOverrides: launch.toolOverrides,
            ...(launch.attachments === undefined ? {} : { attachments: launch.attachments }),
            workspace: {
              type: "existing_worktree" as const,
              worktreePath: worktree,
              branch: setup.branch,
            },
          }),
    });
    const base = {
      stage: stage.name,
      kind: "agent" as const,
      iteration: n,
      requestedRuntimeMode: launch.requestedRuntimeMode,
      runtimeMode: launch.runtimeMode,
    };
    let record: StageRecord;
    if (!gated) {
      const result = yield* within(
        FACTORY_POOL,
        { limit: setup.poolSize },
        agent(`stage:${stage.name}:${n}`, options(continuing, brief)),
      );
      pos.threads.set(stage.name, result.thread.threadId);
      record = {
        ...base,
        outcome: result.value.outcome,
        summary: result.value.summary,
        findings: result.value.findings,
        criteria: result.value.criteria,
        question: result.value.question,
        threadId: result.thread.threadId,
        output: result.value,
      };
    } else {
      // D39: a turn the machine cut short (a crash, a kill, a restart) is retried on its own,
      // on the same thread when one was made, before the owner hears of it.
      // The thread a retry goes back to; dropped for good once it cannot be continued.
      let home = continuing;
      let thread = continuing;
      let text = brief;
      let retries = 0;
      for (let k = 0; ; k++) {
        const tried = yield* within(
          FACTORY_POOL,
          { limit: setup.poolSize },
          agent.try(`stage:${stage.name}:${n}${k === 0 ? "" : `:m${k}`}`, options(thread, text)),
        );
        // The step itself starts a killed turn once more at once; the history shows that too.
        for (const [i, cause] of (tried.recovered ?? []).entries()) {
          yield* event(p, runId, `ev:retried-at-once:${stage.name}:${n}:${k}:${i}`, {
            kind: "stage.retried",
            actor: "factory",
            data: {
              stage: stage.name,
              title: stage.title,
              iteration: n,
              cause,
              causeKind: "died",
              wait: null,
            },
          });
        }
        if (tried.outcome === "done") {
          pos.threads.set(stage.name, tried.thread.threadId);
          record = {
            ...base,
            outcome: tried.value.outcome,
            summary: tried.value.summary,
            findings: tried.value.findings,
            criteria: tried.value.criteria,
            question: tried.value.question,
            threadId: tried.thread.threadId,
            output: tried.value,
          };
          break;
        }
        if (tried.thread !== undefined) pos.threads.set(stage.name, tried.thread.threadId);
        if (tried.cause === "stopped") {
          // Someone stopped the turn on purpose: it is not started again behind their back.
          yield* askOwner(p, runId, `stopped:${stage.name}:${n}:${k + 1}`, {
            title: `${stage.title} was stopped. Resume starts it again`,
            kind: "budget",
            choices: [{ value: "retry" }],
            data: { stage: stage.name, failures: 0 },
            reason: "owner-stopped",
          });
          retries = 0;
          home = undefined;
          thread = undefined;
          text = newThreadBrief;
          continue;
        }
        if (
          tried.cause !== "died" &&
          tried.cause !== "not-started" &&
          tried.cause !== "cancelled"
        ) {
          // Out of time, or no result that fits: the stage failed, and its retries decide.
          record = {
            ...base,
            outcome: "fail",
            summary: `The stage ended without a result: ${tried.reason}`,
            findings: [tried.reason],
            criteria: [],
            question: null,
            threadId: tried.thread?.threadId ?? null,
            output: null,
          };
          break;
        }
        const wait = MACHINE_WAITS[retries];
        if (wait !== undefined) {
          retries += 1;
          yield* event(p, runId, `ev:retried:${stage.name}:${n}:${k + 1}`, {
            kind: "stage.retried",
            actor: "factory",
            data: {
              stage: stage.name,
              title: stage.title,
              iteration: n,
              retry: retries,
              of: MACHINE_WAITS.length,
              cause: tried.reason,
              causeKind: tried.cause,
              wait,
            },
          });
          yield* sleep(`machine-wait:${stage.name}:${n}:${k + 1}`, duration(wait));
        } else {
          yield* askOwner(p, runId, `machine:${stage.name}:${n}:${k + 1}`, {
            title: `The machine failed running ${stage.title} ${retries + 1} times. Last error: ${tried.reason}`,
            kind: "budget",
            choices: [{ value: "retry" }],
            data: { stage: stage.name, failures: retries + 1, lastError: tried.reason },
            reason: "machine-failed",
          });
          retries = 0;
        }
        // A thread that cannot be continued (deleted, say) gives way to a new one.
        if (tried.cause === "not-started" && thread !== undefined) home = undefined;
        thread =
          tried.cause === "not-started" && thread !== undefined
            ? undefined
            : (tried.thread?.threadId ?? home);
        text =
          thread === undefined
            ? newThreadBrief
            : tried.thread === undefined
              ? brief
              : machineResumeBrief(tried.reason);
      }
    }
    if (reviewRun !== null) {
      const undone = yield* undoReview(p, runId, stage, n, pos, record, reviewRun.before);
      if (undone !== null) record = undone;
      else if (record.output !== null) {
        record = yield* keepReview(p, runId, stage, n, pos, record, setup, launch, {
          ...reviewRun,
          definition,
        });
      }
    }
    if (verifyRun !== null && verifying !== null && record.output !== null) {
      record = yield* keepVerification(
        p,
        runId,
        stage,
        verifying,
        n,
        pos,
        record,
        setup,
        verifyRun,
        definition,
      );
    }
    yield* step(
      `result:${stage.name}:${n}`,
      { returns: nothing },
      port.recordStage(p, runId, `result:${stage.name}:${n}`, record),
    );
    // A failed stage keeps what it learned too: the trap it hit is often the most useful entry.
    yield* keepKnowledge(
      p,
      runId,
      `${stage.name}:${n}`,
      setup,
      stage.title,
      (record.output as AgentStageResult | null)?.knowledge,
    );
    return record;
  });

  /**
   * One fixer turn for a stage whose retries are spent (D37). True when it fixed the cause; an
   * owner-only cause is asked here and the answer comes back for the stage; false leaves the
   * budget stop to the caller.
   */
  const runFixer = Effect.fn("factory.fixer")(function* (
    p: FactoryRunPayload,
    runId: string,
    definition: FrozenDefinition,
    setup: RunSetup,
    stage: FrozenStage,
    pos: Position,
    /** A question that was not the owner's (D39), and who asked it. */
    refusedQuestion: { readonly text: string; readonly from: string } | null,
  ) {
    const k = bump(pos.fixes, stage.name);
    const name = `fixer:${stage.name}:${k}`;
    const launch = yield* step(
      `fixer-launch:${stage.name}:${k}`,
      { returns: json<StageLaunch>() },
      port.launch(p, definition, stage.name, setup, "fixer"),
    );
    yield* event(p, runId, `ev:fixer:${stage.name}:${k}`, {
      kind: "fixer.started",
      actor: "factory",
      data: { stage: stage.name, title: stage.title, round: k },
    });
    const worktree = yield* worktreeOf(p, setup, pos);
    if (launch.blocked === null) {
      yield* isolate(p, runId, stage.name, "fixer", worktree, setup);
    }
    const failures = pos.history
      .filter((record) => record.stage === stage.name && record.outcome !== "pass")
      .slice(-3);
    const result =
      launch.blocked !== null
        ? { outcome: "failed" as const, reason: launch.blocked, thread: undefined }
        : yield* within(
            FACTORY_POOL,
            { limit: setup.poolSize },
            agent.try(name, {
              brief: fixerBrief({
                refusedQuestion,
                ownerGate: gated,
                setup,
                stage,
                failures,
                instanceNote: launch.instanceNote ?? null,
                files: launch.files ?? [],
                knowledge: launch.knowledge ?? null,
                learns,
              }),
              ...(launch.attachments === undefined ? {} : { attachments: launch.attachments }),
              returns: FixerResult,
              timeout: duration(launch.timeout),
              project: p.projectId,
              title: `${setup.key} Fixer`,
              ...(launch.model === null ? {} : { model: launch.model }),
              runtimeMode: launch.runtimeMode,
              interactionMode: "default",
              agentProfile: launch.agentProfile,
              toolOverrides: launch.toolOverrides,
              workspace: {
                type: "existing_worktree" as const,
                worktreePath: worktree,
                branch: setup.branch,
              },
            }),
          );
    const value = result.outcome === "done" ? result.value : null;
    const threadId = result.thread?.threadId ?? null;
    const outcome = value?.outcome ?? "failed";
    yield* event(p, runId, `ev:fixed:${stage.name}:${k}`, {
      kind: "fixer.finished",
      actor: "agent",
      data: {
        stage: stage.name,
        title: stage.title,
        round: k,
        outcome,
        cause: value?.cause ?? (result.outcome === "failed" ? result.reason : ""),
        summary: value?.summary ?? "",
        ownerReason: value?.ownerReason ?? null,
        threadId,
      },
    });
    if (value !== null) {
      yield* recordDecisions(p, runId, `fixer:${stage.name}:${k}`, stage, value.decisions, pos);
      yield* keepKnowledge(p, runId, `fixer:${stage.name}:${k}`, setup, "Fixer", value.knowledge);
    }
    if (value === null || outcome === "failed") return false;
    if (outcome === "fixed") {
      pos.fixerFound = value.cause;
      if (gated) {
        yield* recordDecisions(
          p,
          runId,
          `fixer-kept:${stage.name}:${k}`,
          stage,
          [`Kept the fixer's fix on the branch: ${value.cause}`],
          pos,
        );
      }
      return true;
    }
    const question = value.question ?? value.cause;
    const ownerReason = ownerReasonOf(value.ownerReason);
    if (gated && ownerReason === null) {
      yield* refuseStop(p, runId, `fixer:${stage.name}:${k}`, stage, "fixer", question);
      return { kind: "decide", question } satisfies SendBack;
    }
    const answer = yield* askOwner(p, runId, `question:${name}`, {
      title: question,
      kind: "question",
      choices: [{ value: "answer", requireReason: true }],
      data: { stage: stage.name, ownerReason: ownerReason ?? "business-rule", threadId },
      reason: ownerReason ?? "business-rule",
    });
    return { kind: "answer", question, answer: answer.comment ?? "" } satisfies SendBack;
  });

  const runCheckStage = Effect.fn("factory.checkStage")(function* (
    p: FactoryRunPayload,
    runId: string,
    definition: FrozenDefinition,
    setup: RunSetup,
    stage: FrozenStage,
    n: number,
    pos: Position,
  ) {
    if (!pos.commandsApproved) {
      const commands = Object.entries(definition.checks).flatMap(([check, list]) =>
        list.map((command) => ({ check, name: command.name, run: command.run, cwd: command.cwd })),
      );
      const asking = `commands:${definition.commandsHash.slice(0, 8)}`;
      if (sealedRuns && setup.sealed === true) {
        // D37: the container is the sandbox, so its commands run as written. No approval row.
        yield* event(p, runId, `ev:unapproved:${asking}`, {
          kind: "commands.unapproved",
          actor: "factory",
          data: { commandsHash: definition.commandsHash, commands, reason: "sealed" },
        });
      } else {
        yield* askOwner(p, runId, asking, {
          title: "New check commands wait for your approval",
          kind: "commands",
          choices: [{ value: "approve" }],
          data: { commandsHash: definition.commandsHash, commands },
          // ADR 0014's approval of an unsealed instance's commands is a gate of its own.
          reason: "gate",
        });
      }
      pos.commandsApproved = true;
    }
    yield* event(p, runId, `ev:stage:${stage.name}:${n}`, {
      kind: "stage.started",
      actor: "factory",
      data: { stage: stage.name, title: stage.title, iteration: n },
    });
    const name = `checks:${stage.name}:${n}`;
    const worktree = pos.worktree;
    const run: CheckRun =
      worktree === null
        ? { outcome: "fail", commands: [] }
        : yield* within(
            FACTORY_POOL,
            { limit: setup.poolSize },
            step(
              name,
              { returns: json<CheckRun>() },
              port.runChecks(p, runId, name, worktree, stage.check ?? "", definition),
            ),
          );
    let failed = run.commands.filter((command) => command.required && command.exitCode !== 0);
    let outcome = run.outcome;
    const excused: Array<string> = [];
    let baseUnknown: string | null = null;
    if (gated && worktree !== null && failed.length > 0) {
      // D39: a check that already fails on the commit the task started from is not the task's.
      const checked = yield* within(
        FACTORY_POOL,
        { limit: setup.poolSize },
        step(
          `baseline:${stage.name}:${n}`,
          { returns: json<BaselineRun | { readonly unknown: string }>() },
          // A base that cannot be checked excuses nothing; the stage fails as it would have.
          port
            .baselineChecks(p, runId, worktree, stage.check ?? "", definition, setup.baseBranch)
            .pipe(
              Effect.catch((error) =>
                Effect.succeed<{ readonly unknown: string }>({ unknown: error.message }),
              ),
            ),
        ),
      );
      const base: BaselineRun = "unknown" in checked ? { commit: "", commands: [] } : checked;
      if ("unknown" in checked) baseUnknown = checked.unknown;
      // A command missing on the bare base (126, 127) or out of time there says nothing about
      // the base's code, so it excuses nothing.
      const failing = new Set(
        base.commands
          .filter(
            (command) =>
              command.required &&
              command.exitCode !== 0 &&
              command.exitCode !== null &&
              command.exitCode !== 126 &&
              command.exitCode !== 127,
          )
          .map((command) => command.name),
      );
      for (const command of failed.filter((entry) => failing.has(entry.name))) {
        excused.push(command.name);
        if (pos.preExisting.some((known) => known.name === command.name)) continue;
        const onBase = base.commands.find((entry) => entry.name === command.name);
        const followUp = yield* step(
          `follow-up:${command.name}:${base.commit}`,
          { returns: Schema.String },
          port.followUp(p, {
            name: command.name,
            baseCommit: base.commit,
            tail: onBase?.tail ?? "",
          }),
        );
        const check: PreExistingCheck = {
          name: command.name,
          baseCommit: base.commit,
          tail: onBase?.tail ?? "",
          followUp,
        };
        pos.preExisting.push(check);
        yield* event(p, runId, `ev:pre-existing:${command.name}:${base.commit}`, {
          kind: "check.pre-existing",
          actor: "factory",
          data: { stage: stage.name, title: stage.title, ...check },
        });
      }
      failed = failed.filter((command) => !failing.has(command.name));
      if (failed.length === 0) outcome = "pass";
    }
    const record: StageRecord = {
      stage: stage.name,
      kind: "check",
      iteration: n,
      outcome,
      summary:
        worktree === null
          ? "No worktree to run the checks in."
          : [
              failed.length === 0
                ? `${run.commands.length - excused.length} ${run.commands.length - excused.length === 1 ? "command" : "commands"} passed.`
                : `${failed.length} of ${run.commands.length} commands failed: ${failed.map((c) => c.name).join(", ")}.`,
              ...(excused.length === 0
                ? []
                : [`Already failing on the base, so not counted: ${excused.join(", ")}.`]),
            ].join(" "),
      findings: [
        ...failed.map((command) => `${command.name} exited ${command.exitCode}:\n${command.tail}`),
        ...(baseUnknown === null
          ? []
          : [`The base could not be checked, so no failure was excused: ${baseUnknown}`]),
      ],
      criteria: [],
      question: null,
      threadId: null,
      requestedRuntimeMode: null,
      runtimeMode: null,
      output: run,
    };
    yield* step(
      `result:${stage.name}:${n}`,
      { returns: nothing },
      port.recordStage(p, runId, `result:${stage.name}:${n}`, record),
    );
    return record;
  });

  /**
   * Nothing reaches the pull request on stale proof (D41). Changes no commit holds go back to
   * the stage that answers the pull request, which commits what belongs to the task; a workflow
   * with none has them committed here. Then every proof stage must have passed on the head, or
   * the task's older evidence is marked stale and the first stale proof stage runs again.
   */
  const freshProof = Effect.fn("factory.freshProof")(function* (
    p: FactoryRunPayload,
    runId: string,
    definition: FrozenDefinition,
    setup: RunSetup,
    pos: Position,
    stage: FrozenStage,
    n: number,
  ) {
    const worktree = pos.worktree ?? "";
    const head = yield* step(
      `head:pr:${n}`,
      { returns: json<WorktreeHead>() },
      port.head(p, worktree),
    );
    // Only an agent stage that may write can commit the changes; anything else gets them committed.
    const builder = stage.next.find((name) => {
      const next = stageOf(definition, name);
      return foreman
        ? writesWork(definition, next)
        : next?.kind === "agent" && next.interactionMode !== "plan" && next.verify == null;
    });
    if (head.dirty && builder !== undefined) {
      const files = head.changes ?? [];
      yield* event(p, runId, `ev:uncommitted:pr:${n}`, {
        kind: "pr.held",
        actor: "factory",
        data: { files, stage: builder, title: stageOf(definition, builder)?.title ?? builder },
      });
      return {
        stage: builder,
        sendBack: { kind: "uncommitted", files } satisfies SendBack,
      };
    }
    const commit = head.dirty
      ? yield* step(
          `commit-work:pr:${n}`,
          { returns: Schema.String },
          port.commitWork(p, worktree, `${setup.key} ${setup.title}`),
        )
      : head.commit;
    pos.pushed = commit;
    // Whatever reran on the way here, evidence of any other commit no longer proves this one.
    const marked = yield* step(
      `stale:pr:${n}`,
      { returns: Schema.Number },
      port.markStale(p, runId, commit),
    );
    const stale = definition.stages.filter((stage) => {
      const proved = pos.proof.get(stage.name);
      return proved !== undefined && proved !== commit;
    });
    // D43: a proof stage that never passed holds the pull request too, whatever order ran.
    const never = foreman
      ? missingProofOf(definition, pos.proof, commit).filter(
          (stage) => pos.proof.get(stage.name) === undefined,
        )
      : [];
    if (never.length > 0) {
      const due = definition.stages.filter(
        (stage) => stale.includes(stage) || never.includes(stage),
      );
      yield* event(p, runId, `ev:pr-refused:pr:${n}`, {
        kind: "pr.refused",
        actor: "engine",
        data: {
          commit,
          stages: never.map((stage) => stage.name),
          titles: never.map((stage) => stage.title),
          stage: due[0]!.name,
          title: due[0]!.title,
        },
      });
      return { stage: due[0]!.name, sendBack: null };
    }
    // Stale entries stay until their stage passes again, so a path that skips one still stops here.
    if (stale.length === 0) return null;
    const first = stale[0]!;
    yield* event(p, runId, `ev:stale:pr:${n}`, {
      kind: "evidence.stale",
      actor: "factory",
      data: {
        commit,
        marked,
        stages: stale.map((stage) => stage.name),
        titles: stale.map((stage) => stage.title),
        stage: first.name,
        title: first.title,
      },
    });
    return { stage: first.name, sendBack: null };
  });

  /** The pull request's body as it stands, with the readiness report when there is one. */
  const bodyOf = (definition: FrozenDefinition, setup: RunSetup, pos: Position) =>
    pullRequestBody({
      setup,
      latest: pos.latest,
      decisions: pos.decisions,
      preExisting: pos.preExisting,
      ...(verifies ? { proof: proofRows(definition, setup, pos) } : {}),
      ...(foreman
        ? { review: pos.review?.result ?? null, reviewModel: pos.review?.model ?? null }
        : {}),
      ...(merges ? { readiness: pos.readiness } : {}),
    });

  /**
   * One look's readiness report at merge level 2 or 3 (D48), written to the task and the pull
   * request when it changed. At level 3 with every condition met the engine merges, pinned to the
   * commit it checked: the merge commit, or null when the forge did not say. Undefined when the
   * pull request stays open.
   */
  const followReadiness = Effect.fn("factory.readiness")(function* (
    port_: FactoryStepPort["Service"],
    p: FactoryRunPayload,
    runId: string,
    definition: FrozenDefinition,
    setup: RunSetup,
    pos: Position,
    n: number,
    k: number,
  ) {
    const opened = pos.pullRequest!;
    const policy = yield* step(
      `pr:policy:${n}:${k}`,
      { returns: json<MergePolicy>() },
      port_.mergePolicy(p),
    );
    if (policy.level === 1) {
      // Lowered to 1: the report that stood is withdrawn from the task and the pull request.
      if (pos.readinessKey !== null) {
        forgetReadiness(pos);
        yield* event(p, runId, `ev:merge:cleared:${n}:${k}`, {
          kind: "merge.readiness.cleared",
          actor: "engine",
          data: { number: opened.number, level: 1 },
        });
        yield* step(
          `pr:readiness-body:${n}:${k}`,
          { returns: Schema.Boolean },
          port_
            .describePullRequest(
              p,
              opened,
              bodyOf(definition, setup, pos),
              proofRows(definition, setup, pos).flatMap((row) =>
                row.image === null ? [] : [row.image],
              ),
            )
            .pipe(
              Effect.as(true),
              Effect.orElseSucceed(() => false),
            ),
        );
      }
      return undefined;
    }
    const standing = yield* step(
      `pr:standing:${n}:${k}`,
      { returns: json<PullRequestStanding>() },
      port_.standing(p, opened),
    );
    const review =
      pos.review === null
        ? null
        : {
            commit: pos.review.commit,
            route: pos.review.route,
            risk: pos.review.result.risk.rating,
            findings: pos.review.result.findings,
            missing: pos.review.result.missingEvidence.map(
              (item) => `${item.criterion === null ? "" : `${item.criterion}: `}${item.what}`,
            ),
          };
    const readiness = mergeReadinessOf(policy, standing, {
      pushed: pos.pushed,
      unproven: missingProofOf(definition, pos.proof, standing.head).map((stage) => stage.title),
      review,
      verdicts: proofRows(definition, setup, pos).map((row) => ({
        id: row.id,
        verdict: row.verdict,
      })),
      criteria: setup.criteria.map((criterion) => criterion.id),
    });
    pos.readiness = readiness;
    const key = readinessKey(readiness);
    if (key !== pos.readinessKey) {
      pos.readinessKey = key;
      yield* event(p, runId, `ev:merge:readiness:${n}:${k}`, {
        kind: "merge.readiness",
        actor: "engine",
        data: { number: opened.number, ...readiness },
      });
      // The report on the pull request is a courtesy: a forge that refuses the edit stops nothing.
      yield* step(
        `pr:readiness-body:${n}:${k}`,
        { returns: Schema.Boolean },
        port_
          .describePullRequest(
            p,
            opened,
            bodyOf(definition, setup, pos),
            proofRows(definition, setup, pos).flatMap((row) =>
              row.image === null ? [] : [row.image],
            ),
          )
          .pipe(
            Effect.as(true),
            Effect.catch((error) =>
              Effect.logWarning("The pull request's readiness report was not written", {
                error,
              }).pipe(Effect.as(false)),
            ),
          ),
      );
    }
    if (policy.level !== 3 || !readiness.ready) return undefined;
    // Already in the forge's queue for this head: it is asked again only after a few looks, in
    // case the queue dropped it (a failed merge group, a conflict) and left it open.
    if (
      readiness.commit !== null &&
      pos.asked === readiness.commit &&
      k - pos.askedAt < QUEUE_LOOKS
    ) {
      return undefined;
    }
    // Journaled before the merge, so a merge whose reply is lost still counts as the factory's.
    pos.asked = yield* step(
      `pr:merge-asked:${n}:${k}`,
      { returns: json<string | null>() },
      Effect.succeed(readiness.commit),
    );
    pos.askedAt = k;
    // The forge maps its own uncertain answers to `queued`; any other failure never reached the
    // merge, so it is a refusal and the next look asks again.
    const outcome = yield* step(
      `pr:merge:${n}:${k}`,
      { returns: json<MergeOutcome>() },
      port_
        .merge(p, opened, readiness.commit)
        .pipe(
          Effect.catch((error) =>
            Effect.succeed<MergeOutcome>({ merged: false, detail: error.message }),
          ),
        ),
    );
    if (outcome.merged) return outcome.commit;
    if (outcome.queued === true) {
      // A merge queue took it, or the forge's answer was lost: the next looks tell.
      yield* event(p, runId, `ev:merge:queued:${n}:${k}`, {
        kind: "merge.queued",
        actor: "engine",
        data: { number: opened.number, commit: readiness.commit },
      });
      return undefined;
    }
    pos.asked = null;
    if (outcome.detail !== pos.refusal) {
      pos.refusal = outcome.detail;
      yield* event(p, runId, `ev:merge:declined:${n}:${k}`, {
        kind: "merge.declined",
        actor: "engine",
        data: { number: opened.number, commit: readiness.commit, detail: outcome.detail },
      });
    }
    return undefined;
  });

  /**
   * After a merge at level 2 or 3, waits for the base branch's CI on the merge commit and runs the
   * project's checks there (D48). When either fails, the factory reverts its own merge at once and
   * the task goes back to rework; a merge the owner made gets a revert proposal instead.
   */
  const watchBase = Effect.fn("factory.watchBase")(function* (
    port_: FactoryStepPort["Service"],
    p: FactoryRunPayload,
    runId: string,
    definition: FrozenDefinition,
    setup: RunSetup,
    pos: Position,
    opened: PullRequestOpened,
    commit: string,
    by: "factory" | "owner",
  ) {
    yield* event(p, runId, "ev:merge:watching", {
      kind: "merge.watching",
      actor: "engine",
      data: { number: opened.number, commit, by },
    });
    // A read the forge or the machine fails is an unknown, never a pause the owner must clear: the
    // merge is done, and a watch that cannot see says so.
    // Why the watch could not tell the base healthy, first reason first; empty when it could.
    const unsure: Array<"ci-unread" | "ci-running" | "checks-unrun"> = [];
    let ci: CiStanding | null = null;
    let lastUnread = false;
    for (let w = 1; w <= WATCH_LOOKS; w++) {
      yield* sleep(`merge:wait:${w}`, duration(setup.lookEvery));
      const read = yield* step(
        `merge:ci:${w}`,
        { returns: json<CiStanding | { readonly unknown: string }>() },
        port_
          .baseCi(p, opened, commit)
          .pipe(Effect.catch((error) => Effect.succeed({ unknown: error.message }))),
      );
      // Only the last look counts: a read that failed once and then worked is a read.
      lastUnread = "unknown" in read;
      if ("unknown" in read) continue;
      ci = read;
      if (ci.state !== "running") break;
    }
    if (lastUnread && ci?.state !== "failed") unsure.push("ci-unread");
    if (ci?.state === "running") unsure.push("ci-running");
    let broke: { readonly cause: "ci" | "checks"; readonly names: ReadonlyArray<string> } | null =
      ci?.state === "failed" ? { cause: "ci", names: ci.names } : null;
    // A check that already failed on the base before this task is not this merge's doing (D39).
    const known = new Set(pos.preExisting.map((check) => check.name));
    const checks = [
      ...new Set(
        definition.stages.flatMap((stage) =>
          stage.kind === "check" && stage.check !== null ? [stage.check] : [],
        ),
      ),
    ];
    if (broke === null && pos.worktree !== null) {
      const worktree = pos.worktree;
      for (const check of checks) {
        const ran = yield* within(
          FACTORY_POOL,
          { limit: setup.poolSize },
          step(
            `merge:checks:${check}`,
            { returns: json<BaselineRun | { readonly unknown: string }>() },
            port_
              .checksAt(p, runId, worktree, check, definition, setup.baseBranch, commit)
              .pipe(Effect.catch((error) => Effect.succeed({ unknown: error.message }))),
          ),
        );
        if ("unknown" in ran) {
          unsure.push("checks-unrun");
          continue;
        }
        const counted = ran.commands.filter(
          (command) => command.required && command.exitCode !== 0 && !known.has(command.name),
        );
        // A command that could not run on the bare checkout (126, 127) or ran out of time there
        // proves nothing either way: it neither breaks the merge nor clears it (D39).
        const unrunnable = counted.filter(
          (command) =>
            command.exitCode === null || command.exitCode === 126 || command.exitCode === 127,
        );
        if (unrunnable.length > 0) unsure.push("checks-unrun");
        const failing = counted
          .filter((command) => !unrunnable.includes(command))
          .map((command) => command.name);
        if (failing.length > 0) {
          broke = { cause: "checks", names: failing };
          break;
        }
      }
    }
    yield* event(p, runId, "ev:merge:watched", {
      kind: "merge.watched",
      actor: "engine",
      data: {
        number: opened.number,
        commit,
        by,
        after: broke !== null ? "broken" : unsure.length > 0 ? "unknown" : "healthy",
        unsure: broke !== null ? null : (unsure[0] ?? null),
        cause: broke?.cause ?? null,
        names: broke?.names ?? [],
      },
    });
    if (broke === null) return;
    const revert = yield* step(
      "merge:revert",
      { returns: json<PullRequestOpened | { readonly failed: string }>() },
      port_
        .revert(p, opened, { ...broke, by })
        .pipe(Effect.catch((error) => Effect.succeed({ failed: error.message }))),
    );
    if ("failed" in revert) {
      // The base stays broken until someone reverts it: the owner hears it, with the reason.
      yield* event(p, runId, "ev:merge:revert-failed", {
        kind: "merge.revert.failed",
        actor: "factory",
        data: { number: opened.number, detail: revert.failed, ...broke },
      });
      return;
    }
    if (by === "owner") {
      yield* event(p, runId, "ev:merge:revert-proposed", {
        kind: "merge.revert.proposed",
        actor: "factory",
        data: { number: opened.number, revert: revert.number, url: revert.url, ...broke },
      });
      return;
    }
    const outcome = yield* step(
      "merge:revert:merge",
      { returns: json<MergeOutcome>() },
      port_
        .merge(p, revert, null)
        .pipe(
          Effect.catch((error) =>
            Effect.succeed<MergeOutcome>({ merged: false, detail: error.message }),
          ),
        ),
    );
    // The run's end reads this event to put the task back to rework once the revert is merged.
    yield* event(p, runId, "ev:merge:reverted", {
      kind: "merge.reverted",
      actor: "factory",
      data: {
        number: opened.number,
        revert: revert.number,
        url: revert.url,
        merged: outcome.merged,
        // A queue took the revert: it lands later, and the owner sees it there.
        queued: !outcome.merged && outcome.queued === true,
        detail: outcome.merged ? null : outcome.detail,
        ...broke,
      },
    });
  });

  /** The pull request's table: the latest after-change verdicts, with their commit (D41). */
  const proofRows = (
    definition: FrozenDefinition,
    setup: RunSetup,
    pos: Position,
  ): ReadonlyArray<ProofRow> => {
    const verifier = definition.stages
      .filter((stage) => stage.verify === "after" && pos.latest[stage.name] !== undefined)
      .at(-1);
    const record = verifier === undefined ? undefined : pos.latest[verifier.name];
    if (verifier === undefined || record === undefined) return [];
    const output = record.output as (VerifierResult & { readonly verifiedCommit?: string }) | null;
    const kept = pos.evidence.get(verifier.name) ?? [];
    // The review's own verdict stands where it found the proof missing or the criterion failing,
    // on the commit the verifier proved (D42).
    const reviewed =
      foreman && pos.review !== null && pos.review.commit === output?.verifiedCommit
        ? definition.stages
            .filter((stage) => stage.review === true && pos.latest[stage.name] !== undefined)
            .map((stage) => pos.latest[stage.name]!)
            .at(-1)
        : undefined;
    return setup.criteria.map((criterion) => {
      const verdict = record.criteria.find((entry) => entry.id === criterion.id);
      const review = reviewed?.criteria.find((entry) => entry.id === criterion.id)?.verdict;
      const image =
        kept.find((item) => item.criterion === criterion.id && item.kind === "screenshot") ?? null;
      return {
        id: criterion.id,
        text: criterion.text,
        verdict:
          review === "fail" || review === "not-verified"
            ? review
            : (verdict?.verdict ?? "not-verified"),
        method: output?.criteria.find((entry) => entry.id === criterion.id)?.method ?? null,
        commit: output?.verifiedCommit ?? null,
        image: image === null ? null : { path: image.path, name: image.name },
      };
    });
  };

  const body = Effect.fn("factory.run")(function* (
    port_: FactoryStepPort["Service"],
    p: FactoryRunPayload,
    run: { readonly id: string },
  ) {
    yield* tags(["factory", `factory-project:${p.projectId}`, `factory-task:${p.taskId}`]);
    const definition = yield* step(
      "definition",
      { returns: json<FrozenDefinition>() },
      port_.definition(p),
    );
    const setup = yield* step("setup", { returns: json<RunSetup>() }, port_.setup(p, run.id));
    yield* title(`${setup.key} ${setup.title}`);
    yield* event(p, run.id, "ev:started", {
      kind: "run.started",
      actor: "factory",
      data: { runId: run.id, attempt: p.attempt },
    });

    const pos: Position = {
      stage: definition.start,
      sendBack: null,
      runs: new Map(),
      failures: new Map(),
      grants: new Map(),
      threads: new Map(),
      latest: {},
      worktree: null,
      pullRequest: null,
      rounds: 0,
      seen: [],
      commandsApproved: setup.commandsApproved,
      fixes: new Map(),
      turns: 0,
      turnsAllowed: definition.maxIterations,
      history: [],
      answers: [],
      answersPassed: 0,
      note: null,
      decisions: [],
      preExisting: [],
      fixerFound: null,
      taskClass: null,
      proof: new Map(),
      savedCheck: null,
      evidence: new Map(),
      beforeCommit: null,
      approved: new Map(),
      evidenceRounds: new Map(),
      review: null,
      pushed: null,
      readiness: null,
      readinessKey: null,
      refusal: null,
      asked: null,
      askedAt: 0,
    };
    if (verifies) {
      pos.taskClass = yield* step(
        "class",
        { returns: json<FactoryTaskClass | null>() },
        port_.taskClass(p),
      );
    }
    const next = (situation: Situation, happened: CoordinatorEvent) =>
      decide(p, run.id, definition, setup, pos, situation, happened);
    pos.stage = yield* next({ after: null, failed: false }, { kind: "started" });
    let turnsAllowed = definition.maxIterations;

    for (let i = 1; ; i++) {
      // Version 2 counts coordinator turns against the limit instead, in `decide`.
      if (!coordinated && i > turnsAllowed) {
        yield* askOwner(p, run.id, `budget:run:${i}`, {
          title: `The run reached its limit of ${turnsAllowed} steps. Run paused`,
          kind: "budget",
          reason: "retries-spent",
          choices: [{ value: "retry" }],
          data: { stage: pos.stage, failures: turnsAllowed },
        });
        turnsAllowed += definition.maxIterations;
      }
      const stage = stageOf(definition, pos.stage);
      if (stage === undefined) return yield* stop(`unknown-stage: ${pos.stage}`);
      const n = bump(pos.runs, stage.name);
      // A stage in front of an approved gate running again changes what the owner approved, so
      // the gate asks again before the stages behind it (D43).
      if (foreman && stage.kind !== "gate") {
        for (const [gate, behind] of pos.approved) {
          if (!behind.has(stage.name)) pos.approved.delete(gate);
        }
      }

      let record: StageRecord | null = null;
      switch (stage.kind) {
        case "agent": {
          record = yield* runAgentStage(p, run.id, definition, setup, stage, n, pos);
          if (record === null) continue;
          break;
        }
        case "check": {
          record = yield* runCheckStage(p, run.id, definition, setup, stage, n, pos);
          break;
        }
        case "gate": {
          const approval = yield* askOwner(p, run.id, `gate:${stage.name}:${n}`, {
            title: stage.title,
            kind: "gate",
            choices: stage.choices.map((value) => ({
              value,
              requireReason: stage.requireReason.includes(value),
            })),
            data: { stage: stage.name, shows: stage.shows },
            reason: "gate",
          });
          // The owner's answer wrote its own history line with its approval row.
          if (approval.decision === "reject") {
            return yield* stop(`rejected: ${approval.comment ?? ""}`);
          }
          if (approval.decision === "request-changes" && stage.onChanges !== null) {
            pos.sendBack = { kind: "gate", stage: stage.title, comment: approval.comment ?? "" };
            pos.stage = stage.onChanges;
          } else if (foreman && approval.decision === "request-changes") {
            // The gate stays closed: the Foreman reads the owner's comment and picks who acts on it.
            pos.sendBack = { kind: "gate", stage: stage.title, comment: approval.comment ?? "" };
            pos.stage = yield* next(
              { after: stage.name, failed: false },
              { kind: "changes", stage: stage.name, comment: approval.comment ?? "" },
            );
          } else {
            pos.sendBack = null;
            if (foreman) pos.approved.set(stage.name, stagesBehind(definition, stage.name));
            pos.stage = yield* next(
              { after: stage.name, failed: false },
              { kind: "approved", stage: stage.name },
            );
          }
          continue;
        }
        case "pr": {
          if (verifies && pos.worktree !== null) {
            const back = yield* freshProof(p, run.id, definition, setup, pos, stage, n);
            if (back !== null) {
              pos.sendBack = back.sendBack;
              pos.stage = back.stage;
              continue;
            }
          }
          const opened = yield* within(
            FACTORY_POOL,
            { limit: setup.poolSize },
            step(
              `pr:open:${n}`,
              { returns: json<PullRequestOpened>() },
              port_.openPullRequest(p, run.id, {
                round: pos.rounds,
                worktree: pos.worktree ?? "",
                branch: setup.branch,
                baseBranch: setup.baseBranch,
                title: `${setup.key} ${setup.title}`,
                body: pullRequestBody({
                  setup,
                  latest: pos.latest,
                  decisions: pos.decisions,
                  preExisting: pos.preExisting,
                  ...(verifies ? { proof: proofRows(definition, setup, pos) } : {}),
                  ...(foreman
                    ? { review: pos.review?.result ?? null, reviewModel: pos.review?.model ?? null }
                    : {}),
                }),
                draft: stage.draft,
              }),
            ),
          );
          const proof = verifies ? proofRows(definition, setup, pos) : [];
          if (proof.length > 0) {
            // Every push gets the table of the commit it carries, with its images uploaded. The pull
            // request is open already, so a forge that refuses the upload never stops the task.
            const described = yield* step(
              // Named apart from an earlier form of this step that recorded no result.
              `pr:described:${n}`,
              { returns: Schema.Boolean },
              port_
                .describePullRequest(
                  p,
                  opened,
                  pullRequestBody({
                    setup,
                    latest: pos.latest,
                    decisions: pos.decisions,
                    preExisting: pos.preExisting,
                    proof,
                    ...(foreman
                      ? {
                          review: pos.review?.result ?? null,
                          reviewModel: pos.review?.model ?? null,
                        }
                      : {}),
                  }),
                  proof.flatMap((row) => (row.image === null ? [] : [row.image])),
                )
                .pipe(
                  Effect.as(true),
                  Effect.catch((error) =>
                    Effect.logWarning("The pull request's verification table was not written", {
                      error,
                    }).pipe(Effect.as(false)),
                  ),
                ),
            );
            if (!described) {
              yield* event(p, run.id, `ev:pr:undescribed:${n}`, {
                kind: "pr.undescribed",
                actor: "factory",
                data: { number: opened.number },
              });
            }
          }
          if (pos.pullRequest === null) {
            yield* subject(opened.url);
            yield* event(p, run.id, `ev:pr:opened:${n}`, {
              kind: "pr.opened",
              actor: "factory",
              data: { number: opened.number, url: opened.url },
            });
          } else {
            yield* event(p, run.id, `ev:pr:pushed:${n}`, {
              kind: "pr.pushed",
              actor: "factory",
              data: { number: opened.number, round: pos.rounds, commit: opened.commit },
            });
          }
          pos.pullRequest = opened;
          // A report of an older commit no longer stands: the new head gets its own (D48).
          const stood = merges && pos.readinessKey !== null;
          forgetReadiness(pos);
          if (stood) {
            yield* event(p, run.id, `ev:merge:cleared:push:${n}`, {
              kind: "merge.readiness.cleared",
              actor: "engine",
              data: { number: opened.number, commit: opened.commit },
            });
          }
          // A benchmark run ends at its pull request: it is never followed, so never merged.
          if (!stage.watch || p.bench !== undefined) return { outcome: "opened" as const };
          // Waiting on reviewers is not running: the container stops until a round of fixes.
          yield* port_.pause(p);
          let look: PullRequestLook | null = null;
          let mergedByFactory: string | null | undefined;
          for (let k = 1; ; k++) {
            yield* sleep(`pr:wait:${n}:${k}`, duration(setup.lookEvery));
            look = yield* step(
              `pr:look:${n}:${k}`,
              { returns: json<PullRequestLook>() },
              port_.lookPullRequest(p, opened, pos.seen),
            );
            // Shown on the task and never sent to an agent (D49).
            for (const comment of look.outside ?? []) {
              yield* event(p, run.id, `ev:pr:outside:${comment.id}`, {
                kind: "pr.comment.outside",
                actor: "factory",
                data: {
                  number: opened.number,
                  author: comment.author,
                  url: comment.url,
                  excerpt: comment.body.trim().split("\n")[0]?.slice(0, 160) ?? "",
                },
              });
              pos.seen.push(comment.id);
            }
            if (merges && look.state === "open" && look.comments.length === 0) {
              const merged = yield* followReadiness(port_, p, run.id, definition, setup, pos, n, k);
              if (merged !== undefined) {
                mergedByFactory = merged;
                break;
              }
            }
            if (look.state !== "open" || look.comments.length > 0) break;
          }
          if (mergedByFactory !== undefined || look.state === "merged") {
            // The merged pull request as the forge has it; a failed read only loses the watch.
            const mergedStanding = step(
              `pr:standing:merged:${n}`,
              { returns: json<PullRequestStanding | null>() },
              port_.standing(p, opened).pipe(Effect.orElseSucceed(() => null)),
            );
            // A merge the factory asked for that landed later, on the head it asked for (a merge
            // queue, a lost reply), is the factory's; any other merge is the owner's.
            // The step is taken at most once: its name is unique in the run's journal.
            const askedRead = mergedByFactory === undefined && merges && pos.asked !== null;
            const landed = askedRead ? yield* mergedStanding : null;
            const by =
              mergedByFactory !== undefined || (landed !== null && landed.head === pos.asked)
                ? "factory"
                : "owner";
            // The level when it merged decides whether the base branch is watched: never at 1.
            const level = !merges
              ? 1
              : by === "factory"
                ? 3
                : (yield* step(
                    `pr:policy:merged:${n}`,
                    { returns: json<MergePolicy>() },
                    port_.mergePolicy(p),
                  )).level;
            const commit =
              mergedByFactory ??
              landed?.mergeCommit ??
              (level === 1 || askedRead ? null : ((yield* mergedStanding)?.mergeCommit ?? null));
            yield* event(p, run.id, `ev:pr:merged`, {
              kind: "pr.merged",
              actor: by === "factory" ? "factory" : "engine",
              data: {
                number: opened.number,
                url: opened.url,
                ...(merges
                  ? {
                      by,
                      level,
                      commit,
                      ready: pos.readiness?.ready ?? null,
                      risk: pos.review?.result.risk.rating ?? null,
                    }
                  : {}),
              },
            });
            if (merges && level > 1 && commit !== null) {
              yield* watchBase(port_, p, run.id, definition, setup, pos, opened, commit, by);
            }
            return { outcome: "merged" as const };
          }
          if (look.state === "closed") {
            yield* event(p, run.id, `ev:pr:closed`, {
              kind: "pr.closed",
              actor: "engine",
              data: {
                number: opened.number,
                url: opened.url,
                ...(merges && pos.readiness !== null
                  ? {
                      level: pos.readiness.level,
                      ready: pos.readiness.ready,
                      risk: pos.review?.result.risk.rating ?? null,
                    }
                  : {}),
              },
            });
            return yield* stop("pr-closed");
          }
          pos.seen.push(...look.comments.map((comment) => comment.id));
          pos.rounds += 1;
          const allowance = stage.retries * (1 + (pos.grants.get(stage.name) ?? 0));
          if (pos.rounds > allowance) {
            yield* askOwner(p, run.id, `budget:${stage.name}:${pos.rounds}`, {
              title: `Review rounds spent (${allowance} of ${allowance}). Run paused`,
              kind: "budget",
              reason: "retries-spent",
              choices: [{ value: "retry" }],
              data: { stage: stage.name, failures: allowance },
            });
            bump(pos.grants, stage.name);
          }
          yield* event(p, run.id, `ev:pr:feedback:${pos.rounds}`, {
            kind: "pr.feedback",
            actor: "factory",
            data: {
              number: opened.number,
              round: pos.rounds,
              rounds: stage.retries,
              comments: look.comments.map(({ id, author, url, path, line }) => ({
                id,
                author,
                url,
                path,
                line,
              })),
            },
          });
          const back = stage.next[0];
          if (back === undefined) {
            yield* askOwner(p, run.id, `question:${stage.name}:${pos.rounds}`, {
              title: "New review comments, and no stage is set to answer them",
              kind: "question",
              choices: [{ value: "answer", requireReason: true }],
              data: { stage: stage.name },
              // Only the owner can say who answers a review the workflow has no stage for.
              reason: "business-rule",
            });
            continue;
          }
          pos.sendBack = { kind: "review", round: pos.rounds, comments: look.comments };
          pos.stage = yield* next(
            { after: stage.name, failed: false },
            {
              kind: "feedback",
              round: pos.rounds,
              comments: look.comments.map(
                (comment) =>
                  `${comment.author ?? "someone"}${comment.path === null ? "" : ` on ${comment.path}${comment.line === null ? "" : `:${comment.line}`}`}: ${comment.body}`,
              ),
            },
          );
          continue;
        }
      }

      pos.latest[stage.name] = record;
      pos.history.push(record);
      if (gated && record.kind === "agent") {
        yield* recordDecisions(
          p,
          run.id,
          `${stage.name}:${n}`,
          stage,
          (record.output as { readonly decisions?: ReadonlyArray<string> } | null)?.decisions,
          pos,
        );
      }
      yield* event(p, run.id, `ev:finished:${stage.name}:${n}`, {
        kind: "stage.finished",
        actor: stage.kind === "agent" ? "agent" : "factory",
        data: {
          stage: stage.name,
          title: stage.title,
          iteration: n,
          outcome: record.outcome,
          summary: record.summary.split("\n")[0],
          threadId: record.threadId,
          ...(foreman && stage.review === true
            ? {
                routed: (record.output as { readonly route?: FactoryReviewRoute } | null)?.route,
              }
            : {}),
        },
      });

      if (verifies && record.kind === "agent" && pos.taskClass === null) {
        const given = (record.output as Pick<AgentStageResult, "classification"> | null)
          ?.classification;
        if (given !== undefined && given !== null) {
          pos.taskClass = yield* step(
            `classify:${stage.name}:${n}`,
            { returns: json<FactoryTaskClass>() },
            port_.classify(p, run.id, `classify:${stage.name}:${n}`, {
              stage: stage.title,
              ...given,
            }),
          );
        }
      }

      if (verifies && record.outcome === "pass" && provesChange(stage) && pos.worktree !== null) {
        // A verifier proves the commit it ran on; any other stage the head it passed on.
        const verified = (record.output as { readonly verifiedCommit?: string } | null)
          ?.verifiedCommit;
        const commit =
          verified ??
          (yield* step(
            `head:proof:${stage.name}:${n}`,
            { returns: json<WorktreeHead>() },
            port_.head(p, pos.worktree),
          )).commit;
        pos.proof.set(stage.name, commit);
      }
      // A proof stage the Foreman ran again and that failed proves nothing any more (D43).
      if (foreman && record.outcome !== "pass" && provesChange(stage)) {
        pos.proof.delete(stage.name);
      }

      if (foreman && stage.review === true) {
        const reviewed = record.output as {
          readonly wrote?: string;
          readonly route?: FactoryReviewRoute;
          readonly missingEvidence?: ReviewResult["missingEvidence"];
        } | null;
        if (reviewed?.wrote !== undefined) {
          // The review runs again, told why its last result was set aside; past its budget the
          // owner decides, since no fixer can change how a review behaves.
          const failures = bump(pos.failures, stage.name);
          const allowance = allowanceOf(stage, pos);
          if (failures > allowance) {
            yield* askOwner(p, run.id, `budget:${stage.name}:${n}`, {
              title: `${stage.title} failed (${allowance} of ${allowance}). Run paused`,
              kind: "budget",
              reason: "retries-spent",
              choices: [{ value: "retry" }],
              data: { stage: stage.name, failures },
            });
            bump(pos.grants, stage.name);
          }
          pos.sendBack = { kind: "wrote", changed: reviewed.wrote };
          pos.stage = stage.name;
          continue;
        }
        const verifier = definition.stages.filter((entry) => entry.verify === "after").at(-1);
        if (reviewed?.route === "verifier" && verifier !== undefined) {
          // Missing evidence is the verifier's to produce, on the same commit (D42).
          const reviewedAt = (record.output as { readonly verifiedCommit?: string } | null)
            ?.verifiedCommit;
          bump(pos.evidenceRounds, `${stage.name}:${reviewedAt ?? ""}`);
          const missing = reviewed.missingEvidence ?? [];
          yield* event(p, run.id, `ev:review-back:${stage.name}:${n}`, {
            kind: "review.sent-back",
            actor: "factory",
            data: {
              stage: stage.name,
              title: stage.title,
              to: verifier.name,
              toTitle: verifier.title,
              cause: "evidence",
              items: missing.map(
                (item) => `${item.criterion === null ? "" : `${item.criterion}: `}${item.what}`,
              ),
            },
          });
          pos.sendBack = { kind: "evidence", missing };
          pos.stage = verifier.name;
          continue;
        }
      }

      const skippedRun = (record.output as { readonly skipped?: boolean } | null)?.skipped;
      // Once the branch moved past the commit the first run before the change saw, a passing
      // check proves the work, not a wrong premise.
      const verifiedAt = (record.output as { readonly verifiedCommit?: string } | null)
        ?.verifiedCommit;
      if (stage.verify === "before" && pos.beforeCommit === null && verifiedAt !== undefined) {
        pos.beforeCommit = verifiedAt;
      }
      const built = verifiedAt !== undefined && verifiedAt !== pos.beforeCommit;
      if (
        verifies &&
        !built &&
        stage.verify === "before" &&
        record.outcome === "pass" &&
        skippedRun !== true &&
        setup.criteria.length > 0 &&
        !record.criteria.some((criterion) => criterion.verdict === "fail")
      ) {
        // Nothing failed before the change: the bug is not there, or the feature already is.
        const type = pos.taskClass?.type ?? "feature";
        const reason = type === "bug" ? "cannot-reproduce" : "wrong-premise";
        yield* event(p, run.id, `ev:premise:${stage.name}:${n}`, {
          kind: "verify.premise",
          actor: "factory",
          data: {
            stage: stage.name,
            title: stage.title,
            type,
            reason,
            summary: record.summary.split("\n")[0],
            threadId: record.threadId,
          },
        });
        return yield* stop(reason);
      }

      if (record.outcome === "pass") {
        pos.sendBack = null;
        pos.stage = yield* next({ after: stage.name, failed: false }, { kind: "finished", record });
        continue;
      }
      let refused = false;
      if (record.outcome === "blocked") {
        const named = ownerReasonOf(
          (record.output as { readonly ownerReason?: string | null } | null)?.ownerReason,
        );
        const question = record.question ?? `${stage.title} needs an answer`;
        if (!gated || named !== null) {
          const answer = yield* askOwner(p, run.id, `question:${stage.name}:${n}`, {
            title: question,
            kind: "question",
            choices: [{ value: "answer", requireReason: true }],
            data: { stage: stage.name, ownerReason: named ?? "business-rule" },
            reason: named ?? "business-rule",
          });
          pos.sendBack = {
            kind: "answer",
            question: record.question ?? "",
            answer: answer.comment ?? "",
          };
          continue;
        }
        // D39: not the owner's. The stage decides on its next try, within its retries.
        yield* refuseStop(p, run.id, `${stage.name}:${n}`, stage, "stage", question);
        refused = true;
        if (bump(pos.failures, stage.name) <= allowanceOf(stage, pos)) {
          pos.sendBack = { kind: "decide", question };
          pos.stage = stage.name;
          continue;
        }
      }
      // A failed result: back to `onFail` within the stage's budget, else the fixer and then
      // the owner decides.
      const failures = refused
        ? (pos.failures.get(stage.name) ?? 0)
        : bump(pos.failures, stage.name);
      const allowance = allowanceOf(stage, pos);
      // A review's defect goes to the builder by cause (D42), whatever its `onFail`; past its
      // budget the owner decides, never the environment's fixer.
      const reviewRoute = (record.output as { readonly route?: FactoryReviewRoute } | null)?.route;
      const builder =
        foreman && stage.review === true && reviewRoute === "builder"
          ? builderOf(definition, stage)
          : null;
      const routedToBuilder = builder !== null;
      if ((stage.onFail === null && !routedToBuilder) || failures > allowance) {
        if (
          !routedToBuilder &&
          sealedRuns &&
          setup.sealed === true &&
          (pos.fixes.get(stage.name) ?? 0) < FIXER_ROUNDS
        ) {
          let fixed = yield* runFixer(
            p,
            run.id,
            definition,
            setup,
            stage,
            pos,
            refused && record.question !== null
              ? { text: record.question, from: `The ${stage.title} stage` }
              : null,
          );
          // D39: a fixer question with no owner-only reason goes back to the fixer to decide.
          while (
            typeof fixed === "object" &&
            fixed.kind === "decide" &&
            (pos.fixes.get(stage.name) ?? 0) < FIXER_ROUNDS
          ) {
            fixed = yield* runFixer(p, run.id, definition, setup, stage, pos, {
              text: fixed.question,
              from: "You",
            });
          }
          if (typeof fixed === "object" && fixed.kind === "decide") fixed = false;
          if (fixed !== false) {
            // The cause is gone or answered: the same stage runs again with a fresh budget.
            bump(pos.grants, stage.name);
            pos.sendBack =
              fixed !== true
                ? fixed
                : refused
                  ? {
                      kind: "decide",
                      question: record.question ?? `${stage.title} needs an answer`,
                      ...(pos.fixerFound === null ? {} : { found: pos.fixerFound }),
                    }
                  : null;
            pos.stage = stage.name;
            continue;
          }
        }
        yield* askOwner(p, run.id, `budget:${stage.name}:${n}`, {
          title:
            stage.onFail === null
              ? `${stage.title} failed. Run paused`
              : `${stage.title} failed (${allowance} of ${allowance}). Run paused`,
          kind: "budget",
          reason: "retries-spent",
          choices: [{ value: "retry" }],
          data: { stage: stage.name, failures },
        });
        bump(pos.grants, stage.name);
      }
      if (refused) {
        // A question that was not the owner's still waits on the stage itself to decide it.
        pos.sendBack = {
          kind: "decide",
          question: record.question ?? `${stage.title} needs an answer`,
        };
        pos.stage = stage.name;
        continue;
      }
      pos.sendBack = { kind: "result", record };
      if (builder !== null) {
        // A defect or a failed criterion is the builder's to fix (D42).
        yield* event(p, run.id, `ev:review-back:${stage.name}:${n}`, {
          kind: "review.sent-back",
          actor: "factory",
          data: {
            stage: stage.name,
            title: stage.title,
            to: builder,
            toTitle: stageOf(definition, builder)?.title ?? builder,
            cause: "defect",
            items: record.findings.filter((line) => !line.startsWith("Missing evidence")),
          },
        });
        pos.stage = builder;
        continue;
      }
      // With no `onFail` the owner's Resume tries the same stage again.
      pos.stage =
        stage.onFail === null
          ? stage.name
          : yield* next({ after: stage.name, failed: true }, { kind: "finished", record });
    }
  });

  /**
   * A benchmark's run (D44): the run as any other, then, however it ended, the grade. The
   * project's checks of the production setup run on its last commit and on its base for
   * regressions, and the reference reviewer runs the case's saved checks.
   */
  const benchRun = Effect.fn("factory.benchRun")(function* (
    port_: FactoryStepPort["Service"],
    p: FactoryRunPayload,
    bench: BenchRun,
    run: { readonly id: string },
  ) {
    yield* step("bench:attached", { returns: nothing }, port_.benchAttached(p, run.id));
    const ended = yield* body(port_, p, run).pipe(
      Effect.map((value) => ({ value, stopped: null })),
      Effect.catchTags({
        WorkflowStop: (stopped) => Effect.succeed({ value: null, stopped }),
      }),
    );
    if (bench.kind === "task") yield* benchGrade(port_, p, bench, run);
    if (ended.stopped !== null) return yield* ended.stopped;
    return ended.value!;
  });

  const benchGrade = Effect.fn("factory.benchGrade")(function* (
    port_: FactoryStepPort["Service"],
    p: FactoryRunPayload,
    bench: BenchRun,
    run: { readonly id: string },
  ) {
    // Nothing here may pause the run: a benchmark waits on it, and nobody is there to resume
    // it. A step that fails ends the grade as an error, recorded with its reason.
    const ungraded = Effect.fn("factory.benchUngraded")(function* (reason: string) {
      yield* step(
        `result:${REFERENCE_STAGE}:1`,
        { returns: nothing },
        port_.recordStage(p, run.id, `result:${REFERENCE_STAGE}:1`, {
          stage: REFERENCE_STAGE,
          kind: "agent",
          iteration: 1,
          outcome: "error",
          summary: reason,
          findings: [],
          criteria: [],
          question: null,
          threadId: null,
          requestedRuntimeMode: null,
          runtimeMode: null,
          output: null,
        }),
      );
      yield* event(p, run.id, "ev:bench:graded", {
        kind: "bench.graded",
        actor: "engine",
        data: { verdict: null, regressions: null, error: reason },
      });
    });
    const setup = yield* step.try(
      "bench:setup",
      { returns: json<RunSetup>() },
      port_.setup(p, run.id),
    );
    if (setup.outcome === "failed") return yield* ungraded(setup.reason);
    const worktree = yield* step.try(
      "bench:worktree",
      { returns: Schema.String },
      port_.prepareWorktree(p, setup.value),
    );
    if (worktree.outcome === "failed") return yield* ungraded(worktree.reason);
    const grading = yield* step.try(
      "bench:grading",
      { returns: json<FrozenDefinition>() },
      port_.definition({ ...p, definitionHash: bench.gradeHash, overrides: undefined }),
    );
    if (grading.outcome === "failed") return yield* ungraded(grading.reason);
    const isolated = yield* isolate(
      p,
      run.id,
      REFERENCE_STAGE,
      "agent",
      worktree.value,
      setup.value,
    ).pipe(
      Effect.as(null),
      Effect.catch((error) => Effect.succeed(error.reason)),
    );
    // Entering runs again on every replay; which way the grade went the first time is kept.
    const entered = yield* step(
      "bench:isolated",
      { returns: Schema.NullOr(Schema.String) },
      Effect.succeed(isolated),
    );
    if (entered !== null) return yield* ungraded(entered);
    const regressions: Array<{ readonly name: string; readonly tail: string }> = [];
    const checkStages = grading.value.stages.filter(
      (stage) => stage.kind === "check" && stage.enabled && stage.check !== null,
    );
    for (const [i, stage] of checkStages.entries()) {
      const head = yield* within(
        FACTORY_POOL,
        { limit: setup.value.poolSize },
        step.try(
          `checks:bench-regressions:${i + 1}`,
          { returns: json<CheckRun>() },
          port_.runChecks(
            p,
            run.id,
            `checks:bench-regressions:${i + 1}`,
            worktree.value,
            stage.check ?? "",
            grading.value,
          ),
        ),
      );
      if (head.outcome === "failed") return yield* ungraded(head.reason);
      const failing = head.value.commands.filter(
        (command) => command.required && command.exitCode !== 0,
      );
      if (failing.length === 0) continue;
      const base = yield* within(
        FACTORY_POOL,
        { limit: setup.value.poolSize },
        step.try(
          `bench:baseline:${i + 1}`,
          { returns: json<BaselineRun>() },
          port_.baselineChecks(
            p,
            run.id,
            worktree.value,
            stage.check ?? "",
            grading.value,
            setup.value.baseBranch,
          ),
        ),
      );
      for (const command of failing) {
        const onBase =
          base.outcome === "done"
            ? base.value.commands.find((entry) => entry.name === command.name)
            : undefined;
        // A check that already fails on the base is not this run's doing.
        if (onBase !== undefined && onBase.exitCode !== 0) continue;
        regressions.push({ name: command.name, tail: command.tail.slice(-400) });
      }
    }
    const checks = yield* step.try(
      "bench:key",
      { returns: json<ReadonlyArray<string>>() },
      port_.benchKey(bench.caseId),
    );
    if (checks.outcome === "failed") return yield* ungraded(checks.reason);
    const diff = yield* step.try(
      "bench:diff",
      { returns: json<WorktreeDiff>() },
      port_.diff(p, worktree.value, setup.value.baseBranch, 60_000),
    );
    if (diff.outcome === "failed") return yield* ungraded(diff.reason);
    // The production setup's agents, so the reference runs on the same instance for both sides.
    const launched = yield* step.try(
      "bench:launch",
      { returns: json<StageLaunch>() },
      port_.launch(p, withReference(grading.value), REFERENCE_STAGE, setup.value),
    );
    if (launched.outcome === "failed") return yield* ungraded(launched.reason);
    const launch = launched.value;
    if (launch.blocked !== null) return yield* ungraded(launch.blocked);
    const graded = yield* within(
      FACTORY_POOL,
      { limit: setup.value.poolSize },
      agent.try(`stage:${REFERENCE_STAGE}:1`, {
        brief: referenceBrief({
          title: setup.value.title,
          description: setup.value.description,
          criteria: setup.value.criteria,
          checks: checks.value,
          diff: diff.value,
        }),
        returns: ReferenceResult,
        timeout: duration(launch.timeout),
        project: p.projectId,
        title: `${setup.value.key} Reference review`,
        ...(launch.model === null ? {} : { model: launch.model }),
        runtimeMode: launch.runtimeMode,
        interactionMode: launch.interactionMode,
        agentProfile: launch.agentProfile,
        toolOverrides: launch.toolOverrides,
        workspace: {
          type: "existing_worktree" as const,
          worktreePath: worktree.value,
          branch: setup.value.branch,
        },
      }),
    );
    if (graded.outcome === "failed") return yield* ungraded(graded.reason);
    const result = graded.value;
    yield* step(
      `result:${REFERENCE_STAGE}:1`,
      { returns: nothing },
      port_.recordStage(p, run.id, `result:${REFERENCE_STAGE}:1`, {
        stage: REFERENCE_STAGE,
        kind: "agent",
        iteration: 1,
        outcome: result.verdict,
        summary: result.summary,
        findings: [],
        criteria: result.criteria.map((criterion) => ({
          id: criterion.id,
          verdict: criterion.verdict,
          evidence: criterion.evidence,
        })),
        question: null,
        threadId: graded.thread.threadId,
        requestedRuntimeMode: launch.requestedRuntimeMode,
        runtimeMode: launch.runtimeMode,
        output: result,
      }),
    );
    yield* event(p, run.id, "ev:bench:graded", {
      kind: "bench.graded",
      actor: "engine",
      data: { verdict: result.verdict, regressions, checked: checkStages.length },
    });
  });

  return workflow(
    FACTORY_WORKFLOW,
    {
      version,
      payload: FactoryRunPayload,
      returns: Schema.Struct({ outcome: Schema.Literals(["merged", "opened"]) }),
      asks: {
        gate: "Factory gate",
        budget: "Factory retries spent",
        question: "Factory question",
        commands: "Factory commands",
      },
      onEnd: (payload, end) => port.runEnded(payload, end),
    },
    (payload, run) =>
      payload.bench === undefined
        ? body(port, payload, run)
        : benchRun(port, payload, payload.bench, run),
  );
};
