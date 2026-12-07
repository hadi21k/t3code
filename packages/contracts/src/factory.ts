import * as Rpc from "effect/rpc/Rpc";
import * as Schema from "effect/Schema";

import { EnvironmentAuthorizationError } from "./auth.ts";
import { ChatAttachment, PROVIDER_SEND_TURN_MAX_ATTACHMENTS } from "./chatAttachment.ts";
import {
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
  TrimmedString,
} from "./baseSchemas.ts";
import { FactoryTools } from "./factoryTools.ts";
import { RuntimeMode } from "./providerPolicy.ts";
import { PullRequestCheckStatus } from "./pullRequest.ts";

export const FACTORY_WS_METHODS = {
  boardSubscribe: "factory.board.subscribe",
  taskSubscribe: "factory.task.subscribe",
  taskCreate: "factory.task.create",
  taskUpdate: "factory.task.update",
  taskMove: "factory.task.move",
  taskArchive: "factory.task.archive",
  definitionRead: "factory.definition.read",
  definitionSave: "factory.definition.save",
  definitionStarter: "factory.definition.starter",
  definitionHistory: "factory.definition.history",
  definitionVersion: "factory.definition.version",
  definitionRestore: "factory.definition.restore",
  definitionImport: "factory.definition.import",
  knowledgeUpdate: "factory.knowledge.update",
  projectEnable: "factory.project.enable",
  projectUpdate: "factory.project.update",
  taskCancel: "factory.task.cancel",
  taskResume: "factory.task.resume",
  taskChanges: "factory.task.changes",
  approvalAnswer: "factory.approval.answer",
  reports: "factory.reports",
  benchOptions: "factory.bench.options",
  benchList: "factory.bench.list",
  benchDetail: "factory.bench.detail",
  benchStart: "factory.bench.start",
  benchCancel: "factory.bench.cancel",
  objectiveCommand: "factory.objective.command",
} as const;

/** A brand keeps a task id from being passed where a run id is meant. */
export const FactoryTaskId = TrimmedNonEmptyString.pipe(Schema.brand("FactoryTaskId"));
export type FactoryTaskId = typeof FactoryTaskId.Type;
/** Chosen by the client once per user action; a retry of the same action reuses it. */
export const FactoryRequestId = TrimmedNonEmptyString.check(Schema.isMaxLength(64)).pipe(
  Schema.brand("FactoryRequestId"),
);
export type FactoryRequestId = typeof FactoryRequestId.Type;
/** A definition name: stages, agents, checks, gates, skills. */
export const FactoryName = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,39}$/));

export const FactoryPriority = Schema.Literals(["urgent", "high", "normal", "low"]);
export type FactoryPriority = typeof FactoryPriority.Type;

/** The six fixed columns. Only Backlog and Ready are stored; the rest come from the run. */
export const FactoryColumn = Schema.Literals([
  "backlog",
  "ready",
  "working",
  "needs-you",
  "in-review",
  "done",
]);
export type FactoryColumn = typeof FactoryColumn.Type;

export type FactoryMoveDecision =
  | { readonly kind: "same" }
  | { readonly kind: "allowed"; readonly to: "backlog" | "ready" }
  | { readonly kind: "refused"; readonly refusal: "moves-on-its-own" | "only-backlog-or-ready" };

/**
 * The board's drag rule, checked by the client before sending and by the server again: a card
 * goes from Backlog to Ready and back; the factory moves it after that.
 */
export function factoryMoveDecision(from: FactoryColumn, to: FactoryColumn): FactoryMoveDecision {
  if (from === to) return { kind: "same" };
  if (from === "backlog" && to === "ready") return { kind: "allowed", to };
  if (from === "ready" && to === "backlog") return { kind: "allowed", to };
  if (from === "backlog" || from === "ready")
    return { kind: "refused", refusal: "only-backlog-or-ready" };
  return { kind: "refused", refusal: "moves-on-its-own" };
}

export const FactoryCriterion = Schema.Struct({
  /** `AC1`, `AC2`, ... Given at creation and never renumbered. */
  id: Schema.String.check(Schema.isPattern(/^AC[1-9][0-9]{0,2}$/)),
  text: TrimmedNonEmptyString.check(Schema.isMaxLength(500)),
});
export type FactoryCriterion = typeof FactoryCriterion.Type;

/** The latest verdict on a criterion; `todo` before any stage judged it. */
export const FactoryVerdict = Schema.Literals(["pass", "fail", "not-verified", "pending", "todo"]);
export type FactoryVerdict = typeof FactoryVerdict.Type;

/** Why only the owner can answer: a sign-in or secret, an unwritten business rule, an action others see. */
export const FACTORY_OWNER_REASONS = ["sign-in", "business-rule", "visible-action"] as const;
export const FactoryOwnerReason = Schema.Literals(FACTORY_OWNER_REASONS);
export type FactoryOwnerReason = typeof FactoryOwnerReason.Type;

/**
 * Why a task stopped for the owner (D39). The first four and a stage the owner stopped are the
 * owner's own; a spent retry budget and a machine that kept failing are the factory's failures.
 */
export const FACTORY_STOP_REASONS = [
  ...FACTORY_OWNER_REASONS,
  "gate",
  "owner-stopped",
  "retries-spent",
  "machine-failed",
] as const;
export const FactoryStopReason = Schema.Literals(FACTORY_STOP_REASONS);
export type FactoryStopReason = typeof FactoryStopReason.Type;
export const FACTORY_OWNER_ONLY_STOP_REASONS: ReadonlyArray<FactoryStopReason> = [
  ...FACTORY_OWNER_REASONS,
  "gate",
  "owner-stopped",
];

/** What kind of change a task is (D41): it decides what the verifier runs before the change. */
const FACTORY_TASK_TYPES = ["bug", "feature", "refactor", "docs", "config"] as const;
export const FactoryTaskType = Schema.Literals(FACTORY_TASK_TYPES);
export type FactoryTaskType = typeof FactoryTaskType.Type;

const FACTORY_RISKS = ["low", "medium", "high"] as const;
export const FactoryRisk = Schema.Literals(FACTORY_RISKS);
export type FactoryRisk = typeof FactoryRisk.Type;

/** The task's type and initial risk with the reason given, and who set the type. */
export const FactoryTaskClass = Schema.Struct({
  type: FactoryTaskType,
  risk: Schema.NullOr(FactoryRisk),
  reason: Schema.String,
  by: Schema.Literals(["agent", "owner"]),
});
export type FactoryTaskClass = typeof FactoryTaskClass.Type;

/** What a piece of evidence is (D41); a project's evidence policy names these. */
export const FACTORY_EVIDENCE_KINDS = [
  "recording",
  "screenshot",
  "trace",
  "log",
  "request",
  "query",
  "test-report",
  "command-output",
  "proof",
] as const;
export const FactoryEvidenceKind = Schema.Literals(FACTORY_EVIDENCE_KINDS);
export type FactoryEvidenceKind = typeof FactoryEvidenceKind.Type;

/** One piece of evidence as the task page shows it, valid only for its commit. */
export const FactoryEvidence = Schema.Struct({
  id: Schema.String,
  stage: Schema.String,
  /** The verifier's run before the change or after it. */
  phase: Schema.Literals(["before", "after"]),
  commit: Schema.NullOr(Schema.String),
  /** `check` is the verifier's saved check itself. */
  kind: Schema.Literals([...FACTORY_EVIDENCE_KINDS, "check"]),
  /** Where the server keeps the file, for an asset link; null for a verdict with no file. */
  path: Schema.NullOr(Schema.String),
  name: Schema.NullOr(Schema.String),
  criterion: Schema.NullOr(Schema.String),
  verdict: Schema.NullOr(Schema.Literals(["pass", "fail", "not-verified"])),
  method: Schema.NullOr(Schema.String),
  note: Schema.NullOr(Schema.String),
  /** A later commit came after it, so it no longer proves anything. */
  stale: Schema.Boolean,
  /** The verifier's thread, which a file link is asked under. */
  threadId: Schema.NullOr(Schema.String),
  at: Schema.String,
});
export type FactoryEvidence = typeof FactoryEvidence.Type;

/** What a review finding is about (D42), a closed list so the record can be counted. */
export const FACTORY_FINDING_CATEGORIES = [
  "correctness",
  "tests",
  "security",
  "performance",
  "conventions",
  "design",
  "docs",
  "other",
] as const;
export const FactoryFindingCategory = Schema.Literals(FACTORY_FINDING_CATEGORIES);
export type FactoryFindingCategory = typeof FactoryFindingCategory.Type;

/** A defect the reviewer found in the change, where it is and how to fix it (D42). */
export const FactoryReviewFinding = Schema.Struct({
  severity: FactoryRisk,
  category: FactoryFindingCategory,
  file: Schema.NullOr(Schema.String),
  line: Schema.NullOr(Schema.Int),
  text: Schema.String,
  fix: Schema.String,
});
export type FactoryReviewFinding = typeof FactoryReviewFinding.Type;

/** How the run itself went wrong, whatever the code looks like (D42). */
export const FACTORY_PROCESS_FINDING_KINDS = [
  "task-misunderstood",
  "code-not-read",
  "bug-not-reproduced",
  "tests-not-run",
  "evidence-mismatch",
  "evidence-stale",
  "other",
] as const;
export const FactoryProcessFindingKind = Schema.Literals(FACTORY_PROCESS_FINDING_KINDS);
export type FactoryProcessFindingKind = typeof FactoryProcessFindingKind.Type;

export const FactoryProcessFinding = Schema.Struct({
  kind: FactoryProcessFindingKind,
  /** The title of the stage it is about, when it is about one. */
  stage: Schema.NullOr(Schema.String),
  text: Schema.String,
});
export type FactoryProcessFinding = typeof FactoryProcessFinding.Type;

/** Evidence the review needed and did not find, named honestly (D42). */
export const FactoryMissingEvidence = Schema.Struct({
  criterion: Schema.NullOr(Schema.String),
  what: Schema.String,
});
export type FactoryMissingEvidence = typeof FactoryMissingEvidence.Type;

/**
 * Where a review sent the work, by the cause it found (D42): nowhere, back to the builder for a
 * defect, back to the verifier for missing evidence, or on with criteria left not verified once
 * the verifier's tries were spent.
 */
export const FactoryReviewRoute = Schema.Literals(["pass", "builder", "verifier", "not-verified"]);
export type FactoryReviewRoute = typeof FactoryReviewRoute.Type;

/** The latest review of the whole run, as the task page shows it (D42). */
export const FactoryReview = Schema.Struct({
  /** The commit the review looked at. */
  commit: Schema.NullOr(Schema.String),
  route: FactoryReviewRoute,
  summary: Schema.String,
  risk: FactoryRisk,
  reasons: Schema.Array(Schema.String),
  /** The task's risk when the review started, which chose its model. */
  taskRisk: Schema.NullOr(FactoryRisk),
  /** The model's id and effort the review ran on, when known. */
  model: Schema.NullOr(Schema.String),
  effort: Schema.NullOr(Schema.String),
  criteria: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      verdict: Schema.Literals(["pass", "fail", "not-verified"]),
      evidence: Schema.String,
    }),
  ),
  findings: Schema.Array(FactoryReviewFinding),
  process: Schema.Array(FactoryProcessFinding),
  missing: Schema.Array(FactoryMissingEvidence),
  /** A later commit came after it. */
  stale: Schema.Boolean,
  threadId: Schema.NullOr(Schema.String),
  at: Schema.String,
});
export type FactoryReview = typeof FactoryReview.Type;

/**
 * Who merges a project's pull requests (D48): 1 the owner, 2 the owner after the factory's
 * readiness report, 3 the factory itself when every condition holds. Every project starts at 1.
 */
export const FactoryMergeLevel = Schema.Literals([1, 2, 3]);
export type FactoryMergeLevel = typeof FactoryMergeLevel.Type;

/** The conditions a factory merge needs, in the order the readiness report lists them. */
const FACTORY_MERGE_CONDITIONS = [
  "ci",
  "proof",
  "evidence",
  "findings",
  "risk",
  "protection",
] as const;
export const FactoryMergeCondition = Schema.Literals(FACTORY_MERGE_CONDITIONS);
export type FactoryMergeCondition = typeof FactoryMergeCondition.Type;

/** Why a condition is not met, as a code clients put in words. */
const FACTORY_MERGE_CAUSES = [
  "ci-failed",
  "ci-changed",
  "ci-running",
  "ci-none",
  "proof-stale",
  "review-missing",
  "review-not-passed",
  "evidence-missing",
  "high-finding",
  "risk-unrated",
  "risk-not-allowed",
  "protection-blocked",
  "protection-conflict",
  "protection-behind",
  "protection-draft",
  "protection-unknown",
  "head-moved",
] as const;
export const FactoryMergeCause = Schema.Literals(FACTORY_MERGE_CAUSES);
export type FactoryMergeCause = typeof FactoryMergeCause.Type;

/** One condition as it stood: met, not met, or not settled yet (CI still running). */
export const FactoryMergeCheck = Schema.Struct({
  condition: FactoryMergeCondition,
  state: Schema.Literals(["met", "unmet", "waiting"]),
  cause: Schema.NullOr(FactoryMergeCause),
  /** Names behind the cause: failing CI checks, stages without proof, missing evidence. */
  names: Schema.Array(Schema.String),
});
export type FactoryMergeCheck = typeof FactoryMergeCheck.Type;

/** The factory's readiness report on its pull request's head commit (D48). */
export const FactoryMergeReadiness = Schema.Struct({
  level: FactoryMergeLevel,
  /** The risk classes the project lets the factory merge on its own. */
  allowed: Schema.Array(FactoryRisk),
  /** The reviewer's rating the risk condition was judged on; null before a review. */
  risk: Schema.NullOr(FactoryRisk),
  /** The head commit the conditions were checked on; a merge is pinned to it. */
  commit: Schema.NullOr(Schema.String),
  checks: Schema.Array(FactoryMergeCheck),
  /** Every condition met. */
  ready: Schema.Boolean,
  at: Schema.String,
});
export type FactoryMergeReadiness = typeof FactoryMergeReadiness.Type;

/** The task's merge as it stands: who merged, how the base branch took it, any revert. */
export const FactoryMergeState = Schema.Struct({
  readiness: Schema.NullOr(FactoryMergeReadiness),
  merged: Schema.NullOr(
    Schema.Struct({
      by: Schema.Literals(["factory", "owner"]),
      commit: Schema.NullOr(Schema.String),
    }),
  ),
  /** How the base branch did after the merge; null while not merged or not watched. */
  after: Schema.NullOr(Schema.Literals(["watching", "healthy", "broken", "unknown"])),
  /** Why the watch could not tell, when `after` is unknown. Absent from older servers. */
  unsure: Schema.optionalKey(
    Schema.NullOr(Schema.Literals(["ci-unread", "ci-running", "checks-unrun", "stopped"])),
  ),
  /** Why the base branch broke: its CI failed, or the project's checks failed on it. */
  broke: Schema.NullOr(
    Schema.Struct({ cause: Schema.Literals(["ci", "checks"]), names: Schema.Array(Schema.String) }),
  ),
  revert: Schema.NullOr(
    Schema.Struct({
      number: PositiveInt,
      url: Schema.String,
      /** Merged by the factory after its own merge broke the base; proposed after the owner's. */
      merged: Schema.Boolean,
    }),
  ),
});
export type FactoryMergeState = typeof FactoryMergeState.Type;

/** A project's merge record over a window (D48), so the owner can judge raising its level. */
export const FactoryMergeRecord = Schema.Struct({
  /** Pull requests the owner merged or closed while the factory reported on them. */
  decided: NonNegativeInt,
  /** Of those, how many the owner decided as the report said: merged when ready, closed when not. */
  matched: NonNegativeInt,
  /** Merges the factory made itself. */
  factoryMerges: NonNegativeInt,
  ownerMerges: NonNegativeInt,
  /** Merges after which the base branch's CI or the project's checks failed. */
  brokeAfter: NonNegativeInt,
  /** Reverts the factory merged or proposed. */
  reverts: NonNegativeInt,
  /** The reviewer's rating of each merged or closed pull request against how it ended. */
  risks: Schema.Array(
    Schema.Struct({
      risk: FactoryRisk,
      merged: NonNegativeInt,
      brokeAfter: NonNegativeInt,
      closed: NonNegativeInt,
    }),
  ),
});
export type FactoryMergeRecord = typeof FactoryMergeRecord.Type;

/** A judgement call an agent made on its own and recorded instead of asking (D39). */
export const FactoryDecision = Schema.Struct({
  stage: Schema.String,
  text: Schema.String,
});
export type FactoryDecision = typeof FactoryDecision.Type;

/** A check command that already fails on the task's base commit (D39). */
export const FactoryPreExistingCheck = Schema.Struct({
  name: Schema.String,
  baseCommit: Schema.String,
  tail: Schema.String,
  /** The Backlog task made to fix it, as `SF-12`. */
  followUp: Schema.NullOr(Schema.String),
});
export type FactoryPreExistingCheck = typeof FactoryPreExistingCheck.Type;

/** Stops that reached the owner, per finished task, over the board's window (D39). */
export const FactoryOwnerStops = Schema.Struct({
  days: PositiveInt,
  finishedTasks: NonNegativeInt,
  stops: NonNegativeInt,
  reasons: Schema.Array(Schema.Struct({ reason: FactoryStopReason, count: PositiveInt })),
});
export type FactoryOwnerStops = typeof FactoryOwnerStops.Type;

/** What a recorded wait waited on (D40): the owner, a run slot, the pull request, the machine. */
export const FACTORY_WAIT_KINDS = ["owner", "queue", "pull-request", "machine"] as const;
export const FactoryWaitKind = Schema.Literals(FACTORY_WAIT_KINDS);
export type FactoryWaitKind = typeof FactoryWaitKind.Type;

/** Why the machine cut a stage short and it was retried on its own (D39, D40). */
export const FACTORY_RETRY_CAUSES = ["died", "not-started", "cancelled"] as const;
export const FactoryRetryCause = Schema.Literals(FACTORY_RETRY_CAUSES);
export type FactoryRetryCause = typeof FactoryRetryCause.Type;

/** How a task's run ended short of its pull request, for the board's failure report. */
export const FACTORY_FAILURE_REASONS = [
  ...FACTORY_STOP_REASONS,
  "rejected",
  "pr-closed",
  "cancelled",
  /** The verifier's run before the change ended the task (D41). */
  "cannot-reproduce",
  "wrong-premise",
  /** The run stopped itself for a reason of the workflow, such as no stage to go to next. */
  "other",
] as const;
export const FactoryFailureReason = Schema.Literals(FACTORY_FAILURE_REASONS);
export type FactoryFailureReason = typeof FactoryFailureReason.Type;

/** The run record's stage key for coordinator turns; no stage name can take it. */
export const FACTORY_COORDINATOR_STAGE = "@coordinator";

/** The windows the reports read, as the Usage page offers them: the past 24 hours to 90 days. */
export const FACTORY_REPORT_DAYS = [1, 7, 30, 90] as const;
export type FactoryReportDays = (typeof FACTORY_REPORT_DAYS)[number];

export const FactoryReportsInput = Schema.Struct({
  projectId: ProjectId,
  /** Days back from now; 30 when left out. */
  days: Schema.optional(Schema.Literals(FACTORY_REPORT_DAYS)),
});
export type FactoryReportsInput = typeof FactoryReportsInput.Type;

/** The board's reports over its window, read from the run record (D40). */
export const FactoryReports = Schema.Struct({
  days: PositiveInt,
  /** Task runs that ended in the window; every figure below is over them. */
  runs: NonNegativeInt,
  time: Schema.Struct({
    stages: Schema.Array(
      Schema.Struct({
        stage: Schema.String,
        /** The stage's title in the project's setup; for FACTORY_COORDINATOR_STAGE, its key (clients name it). */
        title: Schema.String,
        ms: NonNegativeInt,
        count: NonNegativeInt,
      }),
    ),
    waits: Schema.Array(
      Schema.Struct({ kind: FactoryWaitKind, ms: NonNegativeInt, count: NonNegativeInt }),
    ),
  }),
  cost: Schema.Struct({
    usd: Schema.Finite,
    /** Stage runs whose cost Claude has not written yet; their tokens are counted. */
    pending: NonNegativeInt,
    tokens: NonNegativeInt,
    stages: Schema.Array(
      Schema.Struct({
        stage: Schema.String,
        title: Schema.String,
        usd: Schema.Finite,
        tokens: NonNegativeInt,
      }),
    ),
    models: Schema.Array(Schema.Struct({ model: Schema.String, usd: Schema.Finite })),
  }),
  failures: Schema.Array(Schema.Struct({ reason: FactoryFailureReason, count: PositiveInt })),
  /** Task runs that needed no send-back and no stop for the owner. */
  firstPass: NonNegativeInt,
  /** The volume that holds the instance's data; null where it cannot be read. */
  disk: Schema.NullOr(Schema.Struct({ freeBytes: Schema.Finite, totalBytes: Schema.Finite })),
  /** The project's merge record in the window (D48). Absent from older servers. */
  merges: Schema.optionalKey(FactoryMergeRecord),
});
export type FactoryReports = typeof FactoryReports.Type;

/** Why a task waits in Needs you, or is marked failed. */
export const FactoryAttentionKind = Schema.Literals([
  "gate",
  "budget",
  "question",
  "commands",
  "paused",
  "permission",
  "run-missing",
  "rejected",
  "pr-closed",
  /** The verifier could not reproduce the bug before any fix (D41). */
  "cannot-reproduce",
  /** The verifier found the feature's check passing before the change (D41). */
  "wrong-premise",
]);

export const FactoryAttention = Schema.Struct({
  kind: FactoryAttentionKind,
  /** Short plain-words title, written by the server in English. */
  title: Schema.String,
  detail: Schema.String,
  question: Schema.NullOr(Schema.String),
  canResume: Schema.Boolean,
  canCancel: Schema.Boolean,
  /** Why the task stopped for the owner. Absent from older servers. */
  reason: Schema.optionalKey(FactoryStopReason),
});
export type FactoryAttention = typeof FactoryAttention.Type;

export const FactoryPullRequestSummary = Schema.Struct({
  number: PositiveInt,
  url: Schema.String,
  state: Schema.Literals(["open", "closed", "merged"]),
  checks: Schema.Literals(["passing", "failing", "pending", "none"]),
});

/** A brand keeps an objective id from being passed where a task id is meant. */
export const FactoryObjectiveId = TrimmedNonEmptyString.pipe(Schema.brand("FactoryObjectiveId"));
export type FactoryObjectiveId = typeof FactoryObjectiveId.Type;

/** Where a task stands in its objective (D47). */
export const FactoryCardObjective = Schema.Struct({
  objectiveId: FactoryObjectiveId,
  /** The milestone's place in the objective, from 0. */
  milestone: NonNegativeInt,
  /** Tasks whose pull requests merge before this one becomes Ready. */
  blockedBy: Schema.Array(FactoryTaskId),
});
export type FactoryCardObjective = typeof FactoryCardObjective.Type;

/** One card: everything the board draws and nothing it does not. */
export const FactoryCard = Schema.Struct({
  taskId: FactoryTaskId,
  projectId: ProjectId,
  number: PositiveInt,
  /** Prefix and number, as `SF-12`. */
  key: Schema.String,
  title: Schema.String,
  priority: FactoryPriority,
  labels: Schema.Array(Schema.String),
  column: FactoryColumn,
  /** "Build · try 2", "Waiting for your approval"; null before a run. */
  stageLabel: Schema.NullOr(Schema.String),
  /** In Ready: how many Ready tasks of this instance start before this one; null elsewhere. */
  queuePosition: Schema.NullOr(NonNegativeInt),
  attention: Schema.NullOr(FactoryAttention),
  failed: Schema.Boolean,
  criteria: Schema.Struct({ passed: NonNegativeInt, total: NonNegativeInt }),
  pullRequest: Schema.NullOr(FactoryPullRequestSummary),
  waitingUntil: Schema.NullOr(IsoDateTime),
  /** What `factory.task.move` and `update` take as `expectedRevision`. */
  revision: NonNegativeInt,
  updatedAt: IsoDateTime,
  /** Present on a task of an objective. Absent from older servers. */
  objective: Schema.optionalKey(FactoryCardObjective),
});
export type FactoryCard = typeof FactoryCard.Type;

/**
 * An objective's life (D47): the Planner breaks it down, the owner approves the breakdown, its
 * tasks run, it stops at each milestone for the owner's review, and it ends done or stopped.
 */
export const FactoryObjectiveState = Schema.Literals([
  "planning",
  "breakdown",
  "running",
  "milestone-review",
  "done",
  "stopped",
]);
export type FactoryObjectiveState = typeof FactoryObjectiveState.Type;

const ObjectiveText = TrimmedNonEmptyString.check(Schema.isMaxLength(500));
const ObjectiveCriteria = Schema.Array(ObjectiveText).check(Schema.isMaxLength(30));
/** A breakdown task's handle inside its draft, as `t1`; tasks name their blockers by it. */
export const FactoryBreakdownRef = Schema.String.check(Schema.isPattern(/^t[1-9][0-9]{0,2}$/));

/** One task of a breakdown before it is approved: one pull request's worth of work. */
export const FactoryBreakdownTask = Schema.Struct({
  ref: FactoryBreakdownRef,
  title: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  description: TrimmedString.check(Schema.isMaxLength(20_000)),
  criteria: ObjectiveCriteria,
  blockedBy: Schema.Array(FactoryBreakdownRef).check(Schema.isMaxLength(30)),
  milestone: NonNegativeInt,
});
export type FactoryBreakdownTask = typeof FactoryBreakdownTask.Type;

export const FACTORY_BREAKDOWN_MAX_TASKS = 30;
export const FACTORY_MAX_MILESTONES = 10;

export const FactoryMilestone = Schema.Struct({
  title: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
  /** Waiting on an earlier one, working, waiting for the owner's review, or reviewed. */
  state: Schema.Literals(["waiting", "working", "review", "passed"]),
});
export type FactoryMilestone = typeof FactoryMilestone.Type;

/** What one finished task of a milestone shows in its review: the demo and its evidence. */
export const FactoryMilestoneDemoTask = Schema.Struct({
  taskId: FactoryTaskId,
  number: PositiveInt,
  key: Schema.String,
  title: Schema.String,
  /** Written once by the engine when the task's pull request merged. */
  summary: Schema.String,
  pullRequest: Schema.NullOr(Schema.Struct({ number: PositiveInt, url: Schema.String })),
  criteria: Schema.Array(
    Schema.Struct({ id: Schema.String, text: Schema.String, verdict: FactoryVerdict }),
  ),
  /** What the verifier kept for the task's last commit: its kind and the criterion it proves. */
  evidence: Schema.Array(
    Schema.Struct({ kind: FactoryEvidenceKind, criterion: Schema.NullOr(Schema.String) }),
  ),
});
export type FactoryMilestoneDemoTask = typeof FactoryMilestoneDemoTask.Type;

export const FactoryObjective = Schema.Struct({
  objectiveId: FactoryObjectiveId,
  projectId: ProjectId,
  number: PositiveInt,
  title: Schema.String,
  goal: Schema.String,
  criteria: Schema.Array(Schema.String),
  state: FactoryObjectiveState,
  /** The project's checkpoints as they stand now; the owner relaxes them in the setup. */
  checkpoints: Schema.Struct({ approveBreakdown: Schema.Boolean, milestoneReview: Schema.Boolean }),
  milestones: Schema.Array(FactoryMilestone),
  /** The breakdown waiting for approval; empty once its tasks exist. */
  breakdown: Schema.Array(FactoryBreakdownTask),
  /** Why the Planner left no breakdown, in plain words; null when it did or is still at work. */
  planFailure: Schema.NullOr(Schema.String),
  /** The owner's last note to the Planner. */
  note: Schema.NullOr(Schema.String),
  /** The milestone waiting for its review, with its demo. */
  review: Schema.NullOr(
    Schema.Struct({ milestone: NonNegativeInt, tasks: Schema.Array(FactoryMilestoneDemoTask) }),
  ),
  /** Judgement calls its tasks' agents recorded (D39), oldest first. */
  decisions: Schema.Array(
    Schema.Struct({ taskKey: Schema.String, stage: Schema.String, text: Schema.String }),
  ),
  baseBranch: Schema.String,
  revision: NonNegativeInt,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type FactoryObjective = typeof FactoryObjective.Type;

export const FactoryDefinitionProblem = Schema.Struct({
  severity: Schema.Literals(["error", "warning"]),
  /** Stable code a client may translate, as `unknown-stage`. */
  code: Schema.String,
  /** One plain-words sentence, written by the server in English. */
  message: Schema.String,
  file: Schema.optionalKey(Schema.String),
  path: Schema.optionalKey(Schema.String),
  line: Schema.optionalKey(PositiveInt),
});
export type FactoryDefinitionProblem = typeof FactoryDefinitionProblem.Type;

/** One distinct setup content; a task pins its hash. */
export const FactoryDefinitionVersion = Schema.Struct({
  hash: Schema.String,
  ordinal: PositiveInt,
  createdAt: IsoDateTime,
});
export type FactoryDefinitionVersion = typeof FactoryDefinitionVersion.Type;

/**
 * One time a version became current, in the setup's history: imported once from the project's
 * `.factory/` folder (or, when it could not be, kept from the version its tasks last ran with), a
 * starter, a save, a return to an earlier version, or an imported file.
 */
export const FactorySetupHistoryEntry = Schema.Struct({
  number: PositiveInt,
  version: FactoryDefinitionVersion,
  kind: Schema.Literals(["import", "kept", "starter", "save", "restore", "file"]),
  actor: Schema.Literals(["owner", "factory"]),
  /** The entry whose version a return brought back. */
  restoredFrom: Schema.NullOr(PositiveInt),
  at: IsoDateTime,
});
export type FactorySetupHistoryEntry = typeof FactorySetupHistoryEntry.Type;

/** The project's factory as the board header and setup banner need it. */
export const FactoryProjectState = Schema.Struct({
  projectId: ProjectId,
  title: Schema.String,
  taskPrefix: Schema.String,
  enabled: Schema.Boolean,
  definition: Schema.Struct({
    current: Schema.NullOr(FactoryDefinitionVersion),
    /** Why there is no current version yet: no setup, or a `.factory/` folder that can't import. */
    problems: Schema.Array(FactoryDefinitionProblem),
    /** When the problems last changed, or a version last became current. */
    checkedAt: Schema.NullOr(IsoDateTime),
  }),
  runs: Schema.Struct({
    autoStart: Schema.Boolean,
    backlogToReady: Schema.Boolean,
    running: NonNegativeInt,
  }),
  /** The cap this instance grants this project's stages. */
  permissionCap: RuntimeMode,
  /** The highest mode the definition asks for; may exceed the cap. */
  permissionRequested: RuntimeMode,
  instance: Schema.Struct({
    sealed: Schema.Boolean,
    maxConcurrentRuns: PositiveInt,
    running: NonNegativeInt,
  }),
  /** Owner stops per finished task in the last days. Absent from older servers. */
  ownerStops: Schema.optionalKey(FactoryOwnerStops),
  revision: NonNegativeInt,
});
export type FactoryProjectState = typeof FactoryProjectState.Type;

export class FactoryRequestError extends Schema.TaggedError<FactoryRequestError>()(
  "FactoryRequestError",
  {
    reason: Schema.Literals([
      "factory-disabled",
      "project-not-enabled",
      // The project's factory was turned off on this instance; its tasks are kept.
      "project-off",
      "not-found",
      "invalid-input",
      "stale",
      "move-refused",
      "setup-problem",
      "request-reused",
      // The definition folder changed on disk since the client read it.
      "save-conflict",
    ]),
    message: Schema.String,
    taskId: Schema.optionalKey(FactoryTaskId),
    refusal: Schema.optionalKey(
      Schema.Literals([
        "moves-on-its-own",
        "only-backlog-or-ready",
        "locked-while-running",
        "archived",
      ]),
    ),
  },
) {}

export const FactoryError = Schema.Union([FactoryRequestError, EnvironmentAuthorizationError]);

export const FactoryBoardCounts = Schema.Struct({
  backlog: NonNegativeInt,
  ready: NonNegativeInt,
  working: NonNegativeInt,
  needsYou: NonNegativeInt,
  inReview: NonNegativeInt,
  done: NonNegativeInt,
});
export type FactoryBoardCounts = typeof FactoryBoardCounts.Type;

export const FactoryBoardSubscribeInput = Schema.Struct({
  projectId: ProjectId,
  /** The last sequence this client applied; omit for a fresh snapshot. */
  afterSequence: Schema.optionalKey(NonNegativeInt),
});
export type FactoryBoardSubscribeInput = typeof FactoryBoardSubscribeInput.Type;

export const FactoryBoardStreamItem = Schema.Union([
  /** Everything the board shows as of `snapshotSequence`. Replaces what the client holds. */
  Schema.Struct({
    kind: Schema.Literal("snapshot"),
    snapshotSequence: NonNegativeInt,
    project: FactoryProjectState,
    cards: Schema.Array(FactoryCard),
    counts: FactoryBoardCounts,
    /** The project's objectives, newest first. Absent from older servers. */
    objectives: Schema.optionalKey(Schema.Array(FactoryObjective)),
  }),
  /** The snapshot or replay is complete; what follows is live. */
  Schema.Struct({ kind: Schema.Literal("synchronized") }),
  /** One task's card as it is now. Insert or replace by taskId. */
  Schema.Struct({
    kind: Schema.Literal("card.upserted"),
    sequence: NonNegativeInt,
    card: FactoryCard,
  }),
  Schema.Struct({
    kind: Schema.Literal("card.removed"),
    sequence: NonNegativeInt,
    taskId: FactoryTaskId,
  }),
  /** The project's header state. Carries no sequence: it is re-sent whole on every change. */
  Schema.Struct({
    kind: Schema.Literal("project.updated"),
    project: FactoryProjectState,
    /**
     * Every objective of the project as it is now, when they changed; absent when they did not.
     * Carried here rather than as an item of its own, so a client that predates them still reads
     * the stream.
     */
    objectives: Schema.optionalKey(Schema.Array(FactoryObjective)),
  }),
]);
export type FactoryBoardStreamItem = typeof FactoryBoardStreamItem.Type;

export const FactoryPipelineStep = Schema.Struct({
  stage: FactoryName,
  title: Schema.String,
  kind: Schema.Literals(["agent", "check", "gate", "pr"]),
  state: Schema.Literals(["done", "now", "gate", "skipped", "failed", "todo"]),
  iterations: NonNegativeInt,
});
export type FactoryPipelineStep = typeof FactoryPipelineStep.Type;

export const FactoryCriterionState = Schema.Struct({
  ...FactoryCriterion.fields,
  verdict: FactoryVerdict,
  evidence: Schema.NullOr(Schema.String),
  fromStage: Schema.NullOr(FactoryName),
});
export type FactoryCriterionState = typeof FactoryCriterionState.Type;

/** One finished stage of a run, as the task page lists it. Full output stays on the server. */
export const FactoryStageResult = Schema.Struct({
  resultId: PositiveInt,
  stage: Schema.String,
  title: Schema.String,
  kind: Schema.Literals(["agent", "check", "pr"]),
  iteration: PositiveInt,
  outcome: Schema.Literals(["pass", "fail", "blocked", "error"]),
  summary: Schema.String,
  /** The stage's agent thread, opened read-only from the activity tab. */
  threadId: Schema.NullOr(ThreadId),
  requestedRuntimeMode: Schema.NullOr(RuntimeMode),
  runtimeMode: Schema.NullOr(RuntimeMode),
  endedAt: IsoDateTime,
});
export type FactoryStageResult = typeof FactoryStageResult.Type;

export const FactoryAnswerDecision = Schema.Literals([
  "approve",
  "request-changes",
  "reject",
  "retry",
  "answer",
]);
export type FactoryAnswerDecision = typeof FactoryAnswerDecision.Type;

/** What the owner is asked in Needs you, and the answers it takes. */
export const FactoryOpenQuestion = Schema.Struct({
  name: Schema.String,
  kind: Schema.Literals(["gate", "budget", "question", "commands"]),
  title: Schema.String,
  choices: Schema.Array(
    Schema.Struct({ value: FactoryAnswerDecision, requireReason: Schema.Boolean }),
  ),
  /** The exact command text, for a commands approval. */
  commands: Schema.optionalKey(
    Schema.Array(Schema.Struct({ check: Schema.String, name: Schema.String, run: Schema.String })),
  ),
  ownerReason: Schema.optionalKey(FactoryOwnerReason),
  /** Why it reached the owner (D39). Absent from older servers. */
  reason: Schema.optionalKey(FactoryStopReason),
  askedAt: IsoDateTime,
});
export type FactoryOpenQuestion = typeof FactoryOpenQuestion.Type;

/** One address a task's agents and checks reached, per stage (D49). */
export const FactoryOutboundAddress = Schema.Struct({
  /** The stage's name; the check's name for a check. */
  stage: Schema.String,
  kind: Schema.Literals(["agent", "coordinator", "fixer", "check", "baseline"]),
  host: Schema.String,
  port: PositiveInt,
  firstAt: IsoDateTime,
  lastAt: IsoDateTime,
  /** Connections made, refused ones included. */
  count: PositiveInt,
  /** Connections the allow-list refused. */
  blocked: NonNegativeInt,
});
export type FactoryOutboundAddress = typeof FactoryOutboundAddress.Type;

export const FactoryTaskDetail = Schema.Struct({
  card: FactoryCard,
  description: Schema.String,
  /** The task's files. Absent from older servers. */
  attachments: Schema.optionalKey(Schema.Array(ChatAttachment)),
  criteria: Schema.Array(FactoryCriterionState),
  pipeline: Schema.Array(FactoryPipelineStep),
  repository: Schema.String,
  baseBranch: Schema.String,
  branch: Schema.NullOr(Schema.String),
  extraGates: Schema.Array(FactoryName),
  definition: Schema.NullOr(FactoryDefinitionVersion),
  attempt: NonNegativeInt,
  runId: Schema.NullOr(Schema.String),
  createdAt: IsoDateTime,
  startedAt: Schema.NullOr(IsoDateTime),
  finishedAt: Schema.NullOr(IsoDateTime),
  archived: Schema.Boolean,
  /** Every stage result of the task's runs, oldest first. Absent from older servers. */
  stages: Schema.optionalKey(Schema.Array(FactoryStageResult)),
  /** The question the run waits on the owner for, if any. */
  question: Schema.optionalKey(Schema.NullOr(FactoryOpenQuestion)),
  /** What the agents decided on their own in the current attempt. Absent from older servers. */
  decisions: Schema.optionalKey(Schema.Array(FactoryDecision)),
  /** Checks that already failed on the base commit. Absent from older servers. */
  preExistingChecks: Schema.optionalKey(Schema.Array(FactoryPreExistingCheck)),
  /** Every address the task reached from its container, across its runs. Absent from older servers. */
  outbound: Schema.optionalKey(Schema.Array(FactoryOutboundAddress)),
  /** The task's type and initial risk (D41); null before a stage or the owner set it. */
  taskClass: Schema.optionalKey(Schema.NullOr(FactoryTaskClass)),
  /** Every piece of evidence across the task's runs, oldest first. Absent from older servers. */
  evidence: Schema.optionalKey(Schema.Array(FactoryEvidence)),
  /** The latest review of the whole run (D42); null before one. Absent from older servers. */
  review: Schema.optionalKey(Schema.NullOr(FactoryReview)),
  /** The pull request's readiness and merge (D48); null at level 1. Absent from older servers. */
  merge: Schema.optionalKey(Schema.NullOr(FactoryMergeState)),
});
export type FactoryTaskDetail = typeof FactoryTaskDetail.Type;

export const FactoryTimelineEntry = Schema.Struct({
  sequence: NonNegativeInt,
  at: IsoDateTime,
  kind: Schema.String,
  actor: Schema.Literals(["owner", "factory", "coordinator", "agent", "engine"]),
  tone: Schema.Literals(["muted", "info", "ok", "warn", "err"]),
  /** One line, written by the server in English. */
  text: Schema.String,
  link: Schema.NullOr(
    Schema.Struct({
      threadId: Schema.optionalKey(ThreadId),
      url: Schema.optionalKey(Schema.String),
    }),
  ),
  data: Schema.Json,
});
export type FactoryTimelineEntry = typeof FactoryTimelineEntry.Type;

export const FactoryTaskSubscribeInput = Schema.Struct({
  projectId: ProjectId,
  /** By number, as the URL carries it. */
  number: PositiveInt,
  afterSequence: Schema.optionalKey(NonNegativeInt),
});
export type FactoryTaskSubscribeInput = typeof FactoryTaskSubscribeInput.Type;

export const FactoryTaskStreamItem = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("snapshot"),
    snapshotSequence: NonNegativeInt,
    task: FactoryTaskDetail,
    timeline: Schema.Array(FactoryTimelineEntry),
  }),
  Schema.Struct({ kind: Schema.Literal("synchronized") }),
  Schema.Struct({
    kind: Schema.Literal("timeline.appended"),
    sequence: NonNegativeInt,
    entry: FactoryTimelineEntry,
  }),
  /** The task as it is now. Replaces the detail; never a partial patch. */
  Schema.Struct({
    kind: Schema.Literal("task.updated"),
    sequence: NonNegativeInt,
    task: FactoryTaskDetail,
  }),
]);
export type FactoryTaskStreamItem = typeof FactoryTaskStreamItem.Type;

export const FactoryCommand = <F extends Schema.Struct.Fields>(fields: F) =>
  Schema.Struct({ requestId: FactoryRequestId, ...fields });
const Command = FactoryCommand;

export const FactoryCommandAck = Schema.Struct({
  /** The event this command wrote; the stream delivers it with this sequence. */
  sequence: NonNegativeInt,
  /** True when this requestId had already been applied and this is its first answer again. */
  replayed: Schema.Boolean,
});
export type FactoryCommandAck = typeof FactoryCommandAck.Type;

const TaskTitle = TrimmedNonEmptyString.check(Schema.isMaxLength(200));
const TaskDescription = TrimmedString.check(Schema.isMaxLength(20_000));
const TaskLabels = Schema.Array(TrimmedNonEmptyString.check(Schema.isMaxLength(40))).check(
  Schema.isMaxLength(10),
);
/** Uploaded as chat attachments are, under chat's own limits (`getProviderAttachmentLimitError`). */
const TaskAttachments = Schema.Array(ChatAttachment).check(
  Schema.isMaxLength(PROVIDER_SEND_TURN_MAX_ATTACHMENTS),
);

export const FactoryTaskCreateInput = Command({
  projectId: ProjectId,
  title: TaskTitle,
  description: Schema.optionalKey(TaskDescription),
  /** In order; ids AC1.. are given by the server. */
  acceptanceCriteria: Schema.optionalKey(
    Schema.Array(TrimmedNonEmptyString.check(Schema.isMaxLength(500))).check(
      Schema.isMaxLength(30),
    ),
  ),
  priority: Schema.optionalKey(FactoryPriority),
  labels: Schema.optionalKey(TaskLabels),
  /** Uploaded files; the server keeps them for the task. */
  attachments: Schema.optionalKey(TaskAttachments),
  /** Defaults from the project's checkout. */
  baseBranch: Schema.optionalKey(TrimmedNonEmptyString),
});
export type FactoryTaskCreateInput = typeof FactoryTaskCreateInput.Type;

export const FactoryTaskCreateResult = Schema.Struct({
  ...FactoryCommandAck.fields,
  taskId: FactoryTaskId,
  number: PositiveInt,
  key: Schema.String,
  column: Schema.Literals(["backlog", "ready"]),
});
export type FactoryTaskCreateResult = typeof FactoryTaskCreateResult.Type;

const ObjectiveTarget = { objectiveId: FactoryObjectiveId, expectedRevision: NonNegativeInt };
const OwnerNote = TrimmedNonEmptyString.check(Schema.isMaxLength(4000));

/** Every change the owner makes to an objective, by `action` (D47). */
export const FactoryObjectiveCommandInput = Schema.Union([
  Command({
    action: Schema.Literal("create"),
    projectId: ProjectId,
    title: TaskTitle,
    goal: TrimmedNonEmptyString.check(Schema.isMaxLength(20_000)),
    criteria: ObjectiveCriteria,
    /** Defaults from the project's checkout. */
    baseBranch: Schema.optionalKey(TrimmedNonEmptyString),
  }),
  /** The breakdown as the owner edited it, while it waits for approval. */
  Command({
    action: Schema.Literal("edit"),
    ...ObjectiveTarget,
    milestones: Schema.Array(TrimmedNonEmptyString.check(Schema.isMaxLength(120))).check(
      Schema.isMaxLength(FACTORY_MAX_MILESTONES),
    ),
    breakdown: Schema.Array(FactoryBreakdownTask).check(
      Schema.isMaxLength(FACTORY_BREAKDOWN_MAX_TASKS),
    ),
  }),
  Command({ action: Schema.Literal("approve"), ...ObjectiveTarget }),
  /** The Planner breaks the work down again with the owner's note. */
  Command({ action: Schema.Literal("plan-again"), ...ObjectiveTarget, note: OwnerNote }),
  /** At a milestone's review: carry on with the next milestone. */
  Command({ action: Schema.Literal("go-on"), ...ObjectiveTarget }),
  /** At a milestone's review: the Planner breaks the work left down again with the note. */
  Command({ action: Schema.Literal("adjust"), ...ObjectiveTarget, note: OwnerNote }),
  /** Ends the objective; tasks not started are archived, running ones finish on their own. */
  Command({ action: Schema.Literal("stop"), ...ObjectiveTarget }),
]);
export type FactoryObjectiveCommandInput = typeof FactoryObjectiveCommandInput.Type;

export const FactoryObjectiveCommandResult = Schema.Struct({
  objectiveId: FactoryObjectiveId,
  number: PositiveInt,
  revision: NonNegativeInt,
});
export type FactoryObjectiveCommandResult = typeof FactoryObjectiveCommandResult.Type;

export const FactoryTaskUpdateInput = Command({
  taskId: FactoryTaskId,
  expectedRevision: NonNegativeInt,
  patch: Schema.Struct({
    title: Schema.optionalKey(TaskTitle),
    description: Schema.optionalKey(TaskDescription),
    /** The whole list. Keep an id to keep a criterion; omit it for a new one. */
    acceptanceCriteria: Schema.optionalKey(
      Schema.Array(
        Schema.Struct({
          id: Schema.optionalKey(FactoryCriterion.fields.id),
          text: FactoryCriterion.fields.text,
        }),
      ).check(Schema.isMaxLength(30)),
    ),
    priority: Schema.optionalKey(FactoryPriority),
    labels: Schema.optionalKey(TaskLabels),
    /** The whole list: kept files by their id, new uploads by theirs. */
    attachments: Schema.optionalKey(TaskAttachments),
    baseBranch: Schema.optionalKey(TrimmedNonEmptyString),
    /** The owner's type for the task (D41), which no stage replaces; allowed while it runs. */
    taskType: Schema.optionalKey(FactoryTaskType),
  }),
});
export type FactoryTaskUpdateInput = typeof FactoryTaskUpdateInput.Type;

export const FactoryTaskUpdateResult = Schema.Struct({
  ...FactoryCommandAck.fields,
  revision: NonNegativeInt,
});

export const FactoryTaskMoveInput = Command({
  taskId: FactoryTaskId,
  expectedRevision: NonNegativeInt,
  to: FactoryColumn,
});
export type FactoryTaskMoveInput = typeof FactoryTaskMoveInput.Type;

export const FactoryTaskMoveResult = Schema.Struct({
  ...FactoryCommandAck.fields,
  column: FactoryColumn,
  revision: NonNegativeInt,
  /** True when the move to Ready also started the run. Always false until runs exist. */
  started: Schema.Boolean,
});
export type FactoryTaskMoveResult = typeof FactoryTaskMoveResult.Type;

/** Hides a task from the board, from Backlog or Done; its page stays readable by number. */
export const FactoryTaskArchiveInput = Command({ taskId: FactoryTaskId });
export type FactoryTaskArchiveInput = typeof FactoryTaskArchiveInput.Type;

/** Stops a running task and returns it to Backlog; refused once its pull request is open. */
export const FactoryTaskCancelInput = Command({ taskId: FactoryTaskId });
export type FactoryTaskCancelInput = typeof FactoryTaskCancelInput.Type;

/** Goes on after a stop: a paused stage again, a spent budget once more, or a lost run anew. */
export const FactoryTaskResumeInput = Command({ taskId: FactoryTaskId });
export type FactoryTaskResumeInput = typeof FactoryTaskResumeInput.Type;

/** The owner's answer to the question a run waits on. The only way a gate passes. */
export const FactoryApprovalAnswerInput = Command({
  taskId: FactoryTaskId,
  question: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  decision: FactoryAnswerDecision,
  /** Required for request-changes, reject and a written answer. */
  comment: Schema.optionalKey(TrimmedString.check(Schema.isMaxLength(4_000))),
});
export type FactoryApprovalAnswerInput = typeof FactoryApprovalAnswerInput.Type;

export const FactoryTaskChangesInput = Schema.Struct({
  projectId: ProjectId,
  number: PositiveInt,
});
export type FactoryTaskChangesInput = typeof FactoryTaskChangesInput.Type;

/** The task branch against its base, and its pull request with checks, read on request. */
export const FactoryTaskChangesResult = Schema.Struct({
  branch: Schema.NullOr(Schema.String),
  baseBranch: Schema.String,
  files: Schema.Array(
    Schema.Struct({ path: Schema.String, additions: NonNegativeInt, deletions: NonNegativeInt }),
  ),
  patch: Schema.String,
  truncated: Schema.Boolean,
  /** The task's worktree while it exists, for T3 Code's diff panel. Absent from older servers. */
  worktreePath: Schema.optionalKey(Schema.NullOr(Schema.String)),
  pullRequest: Schema.NullOr(
    Schema.Struct({
      number: PositiveInt,
      url: Schema.String,
      /** `owner/name` on its forge, for T3 Code's pull request panel. Absent from older servers. */
      repository: Schema.optionalKey(Schema.String),
      host: Schema.optionalKey(Schema.String),
      title: Schema.String,
      state: Schema.Literals(["open", "closed", "merged"]),
      checks: Schema.Array(Schema.Struct({ name: Schema.String, status: PullRequestCheckStatus })),
    }),
  ),
});
export type FactoryTaskChangesResult = typeof FactoryTaskChangesResult.Type;

/**
 * Personal overrides: kept on this instance, layered over `.factory/` when a task starts. They
 * may change models and only make the factory stricter; they never remove a gate.
 */
export const FactoryOverrides = Schema.Struct({
  /** Agent name to model, as an agent file's `model`. */
  models: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
  /** Gate stages the repository leaves off, switched on for every task here. */
  gates: Schema.optionalKey(Schema.Struct({ enable: Schema.Array(FactoryName) })),
  maxRuntimeMode: Schema.optionalKey(RuntimeMode),
  runs: Schema.optionalKey(Schema.Struct({ autoStart: Schema.optionalKey(Schema.Literal(false)) })),
});
export type FactoryOverrides = typeof FactoryOverrides.Type;

export const FactoryProjectUpdateInput = Command({
  projectId: ProjectId,
  expectedRevision: NonNegativeInt,
  patch: Schema.Struct({
    /** Off hides the project's board on this instance; tasks and history are kept. */
    enabled: Schema.optionalKey(Schema.Boolean),
    /**
     * The whole set, replacing the last one. Sent loose and decoded strictly by the server, so a
     * field that would loosen the factory (say, switching a gate off) is refused, not dropped.
     */
    overrides: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
  }),
});
export type FactoryProjectUpdateInput = typeof FactoryProjectUpdateInput.Type;

export const FactoryDefinitionReadInput = Schema.Struct({ projectId: ProjectId });

export const FactoryDefinitionFile = Schema.Struct({
  /** Relative to the definition folder, forward slashes: `workflows/default.yaml`. */
  path: Schema.String,
  content: Schema.String,
});
export type FactoryDefinitionFile = typeof FactoryDefinitionFile.Type;

/** What the next task on this instance starts with: the current version under the overrides. */
export const FactoryEffectiveSetup = Schema.Struct({
  /** Over the applied overrides only, so a task can say which changed its run. */
  overridesHash: Schema.String,
  agents: Schema.Array(
    Schema.Struct({
      name: FactoryName,
      /** The agent file's model, or the override's; null uses the project default. */
      model: Schema.NullOr(Schema.Json),
      modelOverridden: Schema.Boolean,
    }),
  ),
  gates: Schema.Array(
    Schema.Struct({
      stage: FactoryName,
      title: Schema.String,
      on: Schema.Boolean,
      /** `repository`: on in the project's setup, so no override can switch it off. */
      by: Schema.Literals(["repository", "override", "off"]),
    }),
  ),
  /** The lowest of what the definition asks for and the override's cap. */
  maxRuntimeMode: RuntimeMode,
  /** What the definition asks for, before any override; an override may only go below it. */
  repositoryMaxRuntimeMode: RuntimeMode,
  /** Overrides naming an agent or gate the current version no longer has; they do nothing. */
  ignored: Schema.Array(Schema.String),
});
export type FactoryEffectiveSetup = typeof FactoryEffectiveSetup.Type;

/** The setup as the application stores it: the current version's files. */
/** A knowledge entry's topic: short, and how a later entry on the same subject replaces it. */
export const FactoryKnowledgeTopic = TrimmedNonEmptyString.check(Schema.isMaxLength(80));
/** A knowledge entry's text: one short fact the next agent needs. */
export const FactoryKnowledgeText = TrimmedNonEmptyString.check(Schema.isMaxLength(600));

/** Where a knowledge entry came from (D55). */
export const FactoryKnowledgeSource = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("agent"),
    /** The task's key, such as FAC-12, and the stage's title, as people see them. */
    task: Schema.String,
    stage: Schema.String,
  }),
  Schema.Struct({ kind: Schema.Literal("owner") }),
  Schema.Struct({ kind: Schema.Literal("import") }),
]);
export type FactoryKnowledgeSource = typeof FactoryKnowledgeSource.Type;

/** One entry of a project's knowledge, as Settings shows it. */
export const FactoryKnowledgeEntry = Schema.Struct({
  id: TrimmedNonEmptyString,
  topic: FactoryKnowledgeTopic,
  text: FactoryKnowledgeText,
  source: FactoryKnowledgeSource,
  updatedAt: Schema.String,
  /** How many stages have received it. */
  uses: NonNegativeInt,
});
export type FactoryKnowledgeEntry = typeof FactoryKnowledgeEntry.Type;

/** A knowledge entry as an exported setup carries it. */
export const FactoryKnowledgeExport = Schema.Struct({
  topic: FactoryKnowledgeTopic,
  text: FactoryKnowledgeText,
});
export type FactoryKnowledgeExport = typeof FactoryKnowledgeExport.Type;

/** As many entries as a project keeps; the prompt carries fewer in full (D55). */
export const MAX_FACTORY_KNOWLEDGE = 200;

export const FactoryDefinitionReadResult = Schema.Struct({
  files: Schema.Array(FactoryDefinitionFile),
  /** Hash of the files as read; a write sends it back, so a setup changed meanwhile is kept. */
  setupHash: Schema.String,
  /** Null until the project has a setup. */
  current: Schema.NullOr(FactoryDefinitionVersion),
  problems: Schema.Array(FactoryDefinitionProblem),
  /** This instance's overrides and the project revision `factory.project.update` expects. */
  overrides: FactoryOverrides,
  revision: NonNegativeInt,
  /** Null until the project has a setup. */
  effective: Schema.NullOr(FactoryEffectiveSetup),
  /**
   * The project's last starter draft (D55): drafting, done, or failed before it stored a setup,
   * with the checks the project named that failed on its base branch.
   */
  starter: Schema.optionalKey(
    Schema.Struct({
      state: Schema.Literals(["drafting", "approval", "done", "failed"]),
      startedAt: Schema.String,
      failed: Schema.Array(
        Schema.Struct({
          name: Schema.String,
          source: Schema.String,
          /** False when it could not run on the instance at all. */
          ran: Schema.optionalKey(Schema.Boolean),
          /** Left out untried: its command is longer than a check holds. */
          tooLong: Schema.optionalKey(Schema.Boolean),
        }),
      ),
      /** While `approval`: the exact commands it will run once on the base branch. */
      commands: Schema.optionalKey(
        Schema.Array(
          Schema.Struct({
            name: Schema.String,
            run: Schema.String,
            /** Runs instead when `run` fails: the same command in its tool's image. */
            fallback: Schema.optionalKey(Schema.String),
            source: Schema.String,
          }),
        ),
      ),
    }),
  ),
  /** What this project's agents keep for the agents after them (D55). Absent from older servers. */
  knowledge: Schema.optionalKey(Schema.Array(FactoryKnowledgeEntry)),
});
export type FactoryDefinitionReadResult = typeof FactoryDefinitionReadResult.Type;

const MAX_SAVE_CHANGES = 200;
/** As many files as a setup may hold. */
const MAX_SETUP_FILES = 400;

export const FactoryDefinitionSaveInput = Command({
  projectId: ProjectId,
  /** `setupHash` from the read this edit started from. */
  baseSetupHash: Schema.String,
  /** Files to change; `content: null` removes the file. Paths are relative, forward slashes. */
  changes: Schema.Array(
    Schema.Struct({ path: Schema.String, content: Schema.NullOr(Schema.String) }),
  ).check(Schema.isMaxLength(MAX_SAVE_CHANGES)),
});
export type FactoryDefinitionSaveInput = typeof FactoryDefinitionSaveInput.Type;

export const FactoryDefinitionSaveResult = Schema.Struct({
  ...FactoryCommandAck.fields,
  /** False when the setup after the changes is invalid; nothing was stored. */
  written: Schema.Boolean,
  problems: Schema.Array(FactoryDefinitionProblem),
  current: Schema.NullOr(FactoryDefinitionVersion),
  setupHash: Schema.String,
  /**
   * A starter being drafted from the project's own files (D55): nothing is written yet, and the
   * setup appears once every drafted check has been tried.
   */
  drafting: Schema.optionalKey(Schema.Boolean),
});
export type FactoryDefinitionSaveResult = typeof FactoryDefinitionSaveResult.Type;

/** Stores a starter setup for a project that has none; refused once it has one. */
export const FactoryDefinitionStarterInput = Command({
  projectId: ProjectId,
  /**
   * The owner's answer to a draft waiting to try its commands (ADR 0014): try them, or store the
   * setup without trying them. Absent, a new draft starts.
   */
  answer: Schema.optionalKey(Schema.Literals(["approve", "skip"])),
});
export type FactoryDefinitionStarterInput = typeof FactoryDefinitionStarterInput.Type;

export const FactoryDefinitionHistoryInput = Schema.Struct({ projectId: ProjectId });
export const FactoryDefinitionHistoryResult = Schema.Struct({
  /** Newest first; the first entry is the current version. */
  entries: Schema.Array(FactorySetupHistoryEntry),
});
export type FactoryDefinitionHistoryResult = typeof FactoryDefinitionHistoryResult.Type;

export const FactoryDefinitionVersionInput = Schema.Struct({
  projectId: ProjectId,
  number: PositiveInt,
});
export type FactoryDefinitionVersionInput = typeof FactoryDefinitionVersionInput.Type;
/** One history entry's files, and the entry's before it, for its diff. */
export const FactoryDefinitionVersionResult = Schema.Struct({
  entry: FactorySetupHistoryEntry,
  files: Schema.Array(FactoryDefinitionFile),
  /** Empty for the first entry. */
  previousFiles: Schema.Array(FactoryDefinitionFile),
});
export type FactoryDefinitionVersionResult = typeof FactoryDefinitionVersionResult.Type;

/** Makes an earlier entry's version current again, as a new entry. */
export const FactoryDefinitionRestoreInput = Command({
  projectId: ProjectId,
  number: PositiveInt,
  baseSetupHash: Schema.String,
});
export type FactoryDefinitionRestoreInput = typeof FactoryDefinitionRestoreInput.Type;

/** Replaces the whole setup with the files of an exported setup, checked as any save is. */
export const FactoryDefinitionImportInput = Command({
  projectId: ProjectId,
  /** `setupHash` of the read it replaces; the empty setup's hash when there is none. */
  baseSetupHash: Schema.String,
  files: Schema.Array(FactoryDefinitionFile).check(Schema.isMaxLength(MAX_SETUP_FILES)),
  /** The exported setup's knowledge, merged into the project's by topic. */
  knowledge: Schema.optionalKey(
    Schema.Array(FactoryKnowledgeExport).check(Schema.isMaxLength(MAX_FACTORY_KNOWLEDGE)),
  ),
});
export type FactoryDefinitionImportInput = typeof FactoryDefinitionImportInput.Type;

/** A whole setup as one file, for backup and for moving it to another project or instance. */
export const FactorySetupExport = Schema.Struct({
  kind: Schema.Literal("t3code-factory-setup"),
  formatVersion: Schema.Literal(1),
  files: Schema.Array(FactoryDefinitionFile).check(Schema.isMaxLength(MAX_SETUP_FILES)),
  /** The project's knowledge (D55); absent in files exported before it. */
  knowledge: Schema.optionalKey(
    Schema.Array(FactoryKnowledgeExport).check(Schema.isMaxLength(MAX_FACTORY_KNOWLEDGE)),
  ),
  /** The project's Tool Room (D56), every key's value left out. */
  tools: Schema.optionalKey(FactoryTools),
});
export type FactorySetupExport = typeof FactorySetupExport.Type;

/** The owner adds, changes or removes one knowledge entry (D55). */
export const FactoryKnowledgeUpdateInput = Command({
  projectId: ProjectId,
  change: Schema.Union([
    Schema.Struct({
      kind: Schema.Literal("save"),
      /** Null adds an entry; an entry with the same topic is replaced rather than repeated. */
      id: Schema.NullOr(TrimmedNonEmptyString),
      topic: FactoryKnowledgeTopic,
      text: FactoryKnowledgeText,
    }),
    Schema.Struct({ kind: Schema.Literal("remove"), id: TrimmedNonEmptyString }),
  ]),
});
export type FactoryKnowledgeUpdateInput = typeof FactoryKnowledgeUpdateInput.Type;

export const FactoryKnowledgeUpdateResult = Schema.Struct({
  entries: Schema.Array(FactoryKnowledgeEntry),
});
export type FactoryKnowledgeUpdateResult = typeof FactoryKnowledgeUpdateResult.Type;

export const FactoryTaskPrefix = Schema.String.check(Schema.isPattern(/^[A-Z][A-Z0-9]{0,7}$/));

export const FactoryProjectEnableInput = Command({
  projectId: ProjectId,
  taskPrefix: Schema.optionalKey(FactoryTaskPrefix),
});
export type FactoryProjectEnableInput = typeof FactoryProjectEnableInput.Type;

export const FactoryBoardSubscribeRpc = Rpc.make(FACTORY_WS_METHODS.boardSubscribe, {
  payload: FactoryBoardSubscribeInput,
  success: FactoryBoardStreamItem,
  error: FactoryError,
  stream: true,
});

export const FactoryTaskSubscribeRpc = Rpc.make(FACTORY_WS_METHODS.taskSubscribe, {
  payload: FactoryTaskSubscribeInput,
  success: FactoryTaskStreamItem,
  error: FactoryError,
  stream: true,
});

export const FactoryTaskCreateRpc = Rpc.make(FACTORY_WS_METHODS.taskCreate, {
  payload: FactoryTaskCreateInput,
  success: FactoryTaskCreateResult,
  error: FactoryError,
});

export const FactoryTaskUpdateRpc = Rpc.make(FACTORY_WS_METHODS.taskUpdate, {
  payload: FactoryTaskUpdateInput,
  success: FactoryTaskUpdateResult,
  error: FactoryError,
});

export const FactoryTaskMoveRpc = Rpc.make(FACTORY_WS_METHODS.taskMove, {
  payload: FactoryTaskMoveInput,
  success: FactoryTaskMoveResult,
  error: FactoryError,
});

export const FactoryTaskArchiveRpc = Rpc.make(FACTORY_WS_METHODS.taskArchive, {
  payload: FactoryTaskArchiveInput,
  success: FactoryCommandAck,
  error: FactoryError,
});

export const FactoryTaskCancelRpc = Rpc.make(FACTORY_WS_METHODS.taskCancel, {
  payload: FactoryTaskCancelInput,
  success: FactoryCommandAck,
  error: FactoryError,
});

export const FactoryTaskResumeRpc = Rpc.make(FACTORY_WS_METHODS.taskResume, {
  payload: FactoryTaskResumeInput,
  success: FactoryCommandAck,
  error: FactoryError,
});

export const FactoryApprovalAnswerRpc = Rpc.make(FACTORY_WS_METHODS.approvalAnswer, {
  payload: FactoryApprovalAnswerInput,
  success: FactoryCommandAck,
  error: FactoryError,
});

export const FactoryTaskChangesRpc = Rpc.make(FACTORY_WS_METHODS.taskChanges, {
  payload: FactoryTaskChangesInput,
  success: FactoryTaskChangesResult,
  error: FactoryError,
});

export const FactoryProjectUpdateRpc = Rpc.make(FACTORY_WS_METHODS.projectUpdate, {
  payload: FactoryProjectUpdateInput,
  success: FactoryCommandAck,
  error: FactoryError,
});

export const FactoryDefinitionReadRpc = Rpc.make(FACTORY_WS_METHODS.definitionRead, {
  payload: FactoryDefinitionReadInput,
  success: FactoryDefinitionReadResult,
  error: FactoryError,
});

export const FactoryDefinitionSaveRpc = Rpc.make(FACTORY_WS_METHODS.definitionSave, {
  payload: FactoryDefinitionSaveInput,
  success: FactoryDefinitionSaveResult,
  error: FactoryError,
});

export const FactoryDefinitionStarterRpc = Rpc.make(FACTORY_WS_METHODS.definitionStarter, {
  payload: FactoryDefinitionStarterInput,
  success: FactoryDefinitionSaveResult,
  error: FactoryError,
});

export const FactoryDefinitionHistoryRpc = Rpc.make(FACTORY_WS_METHODS.definitionHistory, {
  payload: FactoryDefinitionHistoryInput,
  success: FactoryDefinitionHistoryResult,
  error: FactoryError,
});

export const FactoryDefinitionVersionRpc = Rpc.make(FACTORY_WS_METHODS.definitionVersion, {
  payload: FactoryDefinitionVersionInput,
  success: FactoryDefinitionVersionResult,
  error: FactoryError,
});

export const FactoryDefinitionRestoreRpc = Rpc.make(FACTORY_WS_METHODS.definitionRestore, {
  payload: FactoryDefinitionRestoreInput,
  success: FactoryDefinitionSaveResult,
  error: FactoryError,
});

export const FactoryDefinitionImportRpc = Rpc.make(FACTORY_WS_METHODS.definitionImport, {
  payload: FactoryDefinitionImportInput,
  success: FactoryDefinitionSaveResult,
  error: FactoryError,
});

export const FactoryKnowledgeUpdateRpc = Rpc.make(FACTORY_WS_METHODS.knowledgeUpdate, {
  payload: FactoryKnowledgeUpdateInput,
  success: FactoryKnowledgeUpdateResult,
  error: FactoryError,
});

export const FactoryProjectEnableRpc = Rpc.make(FACTORY_WS_METHODS.projectEnable, {
  payload: FactoryProjectEnableInput,
  success: FactoryCommandAck,
  error: FactoryError,
});

export const FactoryObjectiveCommandRpc = Rpc.make(FACTORY_WS_METHODS.objectiveCommand, {
  payload: FactoryObjectiveCommandInput,
  success: FactoryObjectiveCommandResult,
  error: FactoryError,
});

export const FactoryReportsRpc = Rpc.make(FACTORY_WS_METHODS.reports, {
  payload: FactoryReportsInput,
  success: FactoryReports,
  error: FactoryError,
});
