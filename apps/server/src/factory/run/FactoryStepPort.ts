import {
  type AgentProfile,
  type ChatAttachment,
  type FactoryEvidenceKind,
  type FactoryMissingEvidence,
  type FactoryProcessFinding,
  type FactoryReviewFinding,
  type FactoryReviewRoute,
  type FactoryRisk,
  type FactoryTaskClass,
  type FactoryTaskType,
  RuntimeMode,
  type ThreadToolOverrides,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { FrozenDefinition, FrozenModel } from "./frozen.ts";

export class FactoryStepError extends Schema.TaggedError<FactoryStepError>()("FactoryStepError", {
  operation: Schema.String,
  detail: Schema.String,
}) {
  override get message(): string {
    return `The factory could not ${this.operation}: ${this.detail}`;
  }
}

/** The instance's personal overrides as they stood when the task started (D20). */
export const RunOverrides = Schema.Struct({
  /** Agent name to model, in an agent file's `model` form. */
  models: Schema.Record(Schema.String, Schema.Json),
  /** Gates the repository leaves off and this instance switches on. */
  gates: Schema.Array(Schema.String),
  maxRuntimeMode: RuntimeMode,
  /** Agent name to the instructions a benchmark's candidate gives it in place of its own (D44). */
  instructions: Schema.optional(Schema.Record(Schema.String, Schema.String)),
});
export type RunOverrides = typeof RunOverrides.Type;

/**
 * A benchmark's run of a case (D44): it pushes nothing and opens no pull request, it ends where
 * it would reach the owner, and the reference reviewer grades it against the case's saved checks.
 */
export const BenchRun = Schema.Struct({
  attemptId: Schema.String,
  caseId: Schema.String,
  /** The production setup the benchmark started with, whose checks find regressions for both sides. */
  gradeHash: Schema.String,
  /** A stop case (D39) is graded on its stops alone, so the reference does not run. */
  kind: Schema.Literals(["task", "stop"]),
});
export type BenchRun = typeof BenchRun.Type;

export const FactoryRunPayload = Schema.Struct({
  taskId: Schema.String,
  projectId: Schema.String,
  attempt: Schema.Number,
  definitionHash: Schema.String,
  /** Part of the payload, so the run keeps them however the instance's overrides change. */
  overrides: Schema.optional(RunOverrides),
  bench: Schema.optional(BenchRun),
});
export type FactoryRunPayload = typeof FactoryRunPayload.Type;

/** What a run reads once at its start and keeps: the task and this instance's limits. */
export interface RunSetup {
  readonly key: string;
  readonly number: number;
  readonly title: string;
  readonly description: string;
  readonly criteria: ReadonlyArray<{ readonly id: string; readonly text: string }>;
  readonly baseBranch: string;
  readonly branch: string;
  /** The highest mode any stage may run with on this instance (D12, D25). */
  readonly cap: RuntimeMode;
  readonly poolSize: number;
  /** Gates switched on beyond the workflow's own: the task's extra gates. */
  readonly enabledGates: ReadonlyArray<string>;
  readonly commandsApproved: boolean;
  /**
   * The instance is sealed (D12, D37): check commands run without the owner approving their text
   * and technical failures go to the fixer. Absent in setups journaled before version 3.
   */
  readonly sealed?: boolean;
  /** The task's files as it started. Absent in setups journaled before them. */
  readonly attachments?: ReadonlyArray<ChatAttachment>;
  readonly context: ReadonlyArray<{ readonly path: string; readonly text: string }>;
  /** How long a pull request is left between looks (D26). */
  readonly lookEvery: string;
  /** Who the task's commits are by (D39). Absent in setups journaled before it. */
  readonly commitIdentity?: CommitIdentity | null;
  /** The task's last pull request the factory merged and then reverted (D48), for the rework. */
  readonly reverted?: RevertedMerge | null;
}

/** How the base branch broke after a merge (D48). */
export interface RevertReason {
  readonly cause: "ci" | "checks";
  readonly names: ReadonlyArray<string>;
  /** The factory made the merge, so it merges the revert too; else the owner decides. */
  readonly by: "factory" | "owner";
}

/** A merge the factory reverted because the base branch broke after it. */
export interface RevertedMerge {
  readonly number: number;
  readonly cause: "ci" | "checks";
  readonly names: ReadonlyArray<string>;
}

export interface CommitIdentity {
  readonly name: string;
  readonly email: string;
}

/** How one agent stage's new thread starts, worked out from the frozen definition. */
export interface StageLaunch {
  /** Why the stage cannot start on this instance; the run stops for the owner. */
  readonly blocked: string | null;
  readonly model: FrozenModel | null;
  readonly requestedRuntimeMode: RuntimeMode;
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: "default" | "plan";
  readonly timeout: string;
  readonly agentProfile: AgentProfile;
  readonly toolOverrides: ThreadToolOverrides;
  /** What the instance offers this stage, read at launch (D37). Absent in older journals. */
  readonly instanceNote?: string | null;
  /**
   * The project's knowledge as the stage received it (D55), already shaped for its brief. Absent
   * in older journals and for the coordinator.
   */
  readonly knowledge?: string | null;
  /**
   * The objective's goal, decisions and finished tasks when the task belongs to one (D47), as
   * the stage received it. Absent in older journals and for a task of its own.
   */
  readonly objective?: string | null;
  /** The Tool Room's lines for that note: the project's tools, by name and one line (D46). */
  readonly toolNote?: string | null;
  /** The task's images for the stage's first message, as copies its thread claims. */
  readonly attachments?: ReadonlyArray<ChatAttachment>;
  /** Every task file by name and where it is stored, for the brief. */
  readonly files?: ReadonlyArray<{
    readonly name: string;
    readonly mimeType: string;
    readonly path: string;
  }>;
}

export interface CriterionVerdict {
  readonly id: string;
  readonly verdict: "pass" | "fail" | "not-verified";
  readonly evidence: string;
}

/** One stage's outcome as the run keeps it for later briefs and the task page. */
export interface StageRecord {
  readonly stage: string;
  readonly kind: "agent" | "check" | "pr";
  readonly iteration: number;
  readonly outcome: "pass" | "fail" | "blocked" | "error";
  readonly summary: string;
  readonly findings: ReadonlyArray<string>;
  readonly criteria: ReadonlyArray<CriterionVerdict>;
  readonly question: string | null;
  readonly threadId: string | null;
  readonly requestedRuntimeMode: RuntimeMode | null;
  readonly runtimeMode: RuntimeMode | null;
  readonly output: unknown;
}

export interface CheckCommandResult {
  readonly name: string;
  readonly required: boolean;
  readonly exitCode: number | null;
  readonly durationMs: number;
  readonly logPath: string;
  readonly tail: string;
}

export interface CheckRun {
  readonly outcome: "pass" | "fail";
  readonly commands: ReadonlyArray<CheckCommandResult>;
}

/** The project's checks as they ran on the commit the task started from (D39). */
export interface BaselineRun {
  readonly commit: string;
  readonly commands: ReadonlyArray<CheckCommandResult>;
}

export interface PullRequestOpened {
  readonly number: number;
  readonly url: string;
  readonly commit: string | null;
  /** False when nothing new was pushed. */
  readonly pushed: boolean;
}

export interface ReviewComment {
  readonly id: string;
  readonly author: string | null;
  readonly body: string;
  readonly path: string | null;
  readonly line: number | null;
  readonly url: string | null;
  /** When the forge says it was written. Absent in looks journaled before it. */
  readonly createdAt?: string;
}

export interface PullRequestLook {
  readonly state: "open" | "merged" | "closed";
  /** Comments not in the `seen` list it was given, from people with write access (D49). */
  readonly comments: ReadonlyArray<ReviewComment>;
  /**
   * New comments from people without write access to the repository: shown on the task, never
   * sent to an agent. Absent in looks recorded before D49.
   */
  readonly outside?: ReadonlyArray<ReviewComment>;
  /** The forge's own times for the pull request, for its waits (D40). Absent in older looks. */
  readonly times?: {
    readonly createdAt: string;
    readonly firstReviewAt: string | null;
    readonly mergedAt: string | null;
    readonly closedAt: string | null;
  };
}

/** The project's merge settings as its current setup holds them (D48). */
export interface MergePolicy {
  readonly level: 1 | 2 | 3;
  readonly allowRisks: ReadonlyArray<FactoryRisk>;
}

/** CI on one commit as the forge reports it; `none` when nothing ran or reported on it. */
export interface CiStanding {
  readonly state: "passed" | "failed" | "running" | "none";
  /** The checks that failed, or that still run. */
  readonly names: ReadonlyArray<string>;
}

/** The pull request as a merge needs it: its head, its CI and what the repository allows (D48). */
export interface PullRequestStanding {
  readonly state: "open" | "merged" | "closed";
  readonly head: string | null;
  readonly ci: CiStanding;
  /** Whether the repository's own rules let it merge now; `unknown` where the forge cannot say. */
  readonly protection: "allowed" | "blocked" | "conflict" | "behind" | "draft" | "unknown";
  /** The commit the merge made on the base branch, once merged. */
  readonly mergeCommit: string | null;
  /**
   * The files the pull request changes that define the repository's CI: a change that rewrites
   * its own CI cannot count that CI as passing. Absent in standings journaled before it.
   */
  readonly ciFiles?: ReadonlyArray<string>;
  /** When the forge was read, so a report journals the time it stood at. */
  readonly at: string;
}

/** A merge the forge made, or why it refused one. */
export type MergeOutcome =
  | { readonly merged: true; readonly commit: string | null }
  | {
      readonly merged: false;
      readonly detail: string;
      /** The forge accepted the merge into a queue or as auto-merge; it lands later. */
      readonly queued?: boolean;
    };

export interface ApprovalRecord {
  readonly decision: "approve" | "request-changes" | "reject" | "retry" | "answer" | "withdrawn";
  readonly comment: string | null;
  readonly by: string;
}

export interface FactoryEventWrite {
  readonly kind: string;
  readonly actor: "factory" | "coordinator" | "agent" | "engine" | "owner";
  readonly data: unknown;
}

export interface RunEnd {
  readonly id: string;
  readonly outcome: "completed" | "stopped" | "skipped" | "cancelled";
  readonly reason: string | undefined;
}

export interface WorktreeHead {
  readonly commit: string;
  readonly dirty: boolean;
  /** The first changes no commit holds, as git lists them. Absent in heads journaled before it. */
  readonly changes?: ReadonlyArray<string>;
}

/** A worktree's content by git's own hashes: the same content gives the same snapshot. */
export interface WorktreeSnapshot {
  readonly commit: string;
  /** The branch HEAD is on; null when detached. */
  readonly branch: string | null;
  /** The tree of every tracked file as it stands, committed or not. */
  readonly tree: string;
  /** A stash commit of the uncommitted changes, which no ref names; null when there are none. */
  readonly stash: string | null;
  /** Each untracked file with its content's blob; null past the number kept by content. */
  readonly untracked: ReadonlyArray<{ readonly path: string; readonly blob: string | null }>;
}

/** What a verifier run hands over to be kept as evidence (D41). */
export interface EvidenceInput {
  readonly stage: string;
  readonly agent: string | null;
  readonly phase: "before" | "after";
  readonly commit: string;
  readonly folder: string;
  readonly threadId: string | null;
  /** The saved check, kept with the evidence; null for a review, which saves none. */
  readonly check: string | null;
  readonly items: ReadonlyArray<{
    readonly file: string;
    readonly kind: FactoryEvidenceKind;
    readonly criterion: string | null;
    readonly note: string;
  }>;
  readonly verdicts: ReadonlyArray<{
    readonly id: string;
    readonly verdict: "pass" | "fail" | "not-verified";
    readonly method: string;
  }>;
}

/** A piece of evidence as kept: only files that exist are. */
export interface KeptEvidence {
  readonly criterion: string | null;
  readonly kind: FactoryEvidenceKind | "check";
  /** Where the data volume keeps it. */
  readonly path: string;
  readonly name: string;
}

/** The run as the record keeps it, for the reviewer and the Foreman (D40, D42, D43). */
export interface RunRecordSnapshot {
  readonly stages: ReadonlyArray<{
    readonly step: string;
    readonly stage: string;
    readonly kind: string;
    readonly iteration: number;
    readonly model: string | null;
    readonly startCommit: string | null;
    readonly endCommit: string | null;
    readonly durationMs: number | null;
    readonly outcome: string | null;
    /** Tool calls by tool: how many ran and how many failed. */
    readonly tools: ReadonlyArray<{
      readonly tool: string;
      readonly calls: number;
      readonly failed: number;
    }>;
  }>;
  readonly checks: ReadonlyArray<{
    readonly step: string;
    readonly name: string;
    readonly commit: string | null;
    readonly exitCode: number | null;
    readonly onBase: boolean;
    /** Where the full output is kept, for an agent that reads it. */
    readonly logPath: string | null;
  }>;
  readonly evidence: ReadonlyArray<{
    readonly stage: string;
    readonly phase: "before" | "after";
    readonly commit: string | null;
    readonly kind: string;
    readonly criterion: string | null;
    readonly verdict: string | null;
    readonly note: string | null;
    readonly path: string | null;
    readonly stale: boolean;
  }>;
  readonly waits: ReadonlyArray<{
    readonly kind: string;
    readonly cause: string | null;
    readonly step: string | null;
    readonly ms: number | null;
  }>;
}

/** The change against the base, as a reviewer reads it first (D42). */
export interface WorktreeDiff {
  /** The commit the task's branch started from. */
  readonly base: string;
  readonly stat: string;
  readonly patch: string;
  /** The patch was cut to fit a brief; the command in the brief shows all of it. */
  readonly truncated: boolean;
}

/** One review of the whole run as the record keeps it (D42). */
export interface ReviewRecordInput {
  readonly stage: string;
  readonly commit: string;
  readonly route: FactoryReviewRoute;
  readonly outcome: string;
  readonly summary: string;
  readonly risk: FactoryRisk;
  readonly reasons: ReadonlyArray<string>;
  readonly taskRisk: FactoryRisk | null;
  readonly model: string | null;
  readonly effort: string | null;
  readonly criteria: ReadonlyArray<{
    readonly id: string;
    readonly verdict: "pass" | "fail" | "not-verified";
    readonly evidence: string;
  }>;
  readonly findings: ReadonlyArray<FactoryReviewFinding>;
  readonly process: ReadonlyArray<FactoryProcessFinding>;
  readonly missing: ReadonlyArray<FactoryMissingEvidence>;
  readonly threadId: string | null;
}

type Op<A> = Effect.Effect<A, FactoryStepError>;

/**
 * What a run's steps may do. A step may only require the engine's own services, so every
 * operation here comes with its services already provided (tech-spec 2.1).
 */
export class FactoryStepPort extends Context.Service<
  FactoryStepPort,
  {
    readonly definition: (p: FactoryRunPayload) => Op<FrozenDefinition>;
    readonly setup: (p: FactoryRunPayload, runId: string) => Op<RunSetup>;
    /** Written once per `step` name of a run, however often the step runs. */
    readonly event: (
      p: FactoryRunPayload,
      runId: string,
      step: string,
      event: FactoryEventWrite,
    ) => Op<void>;
    /**
     * A stage's thread; with `coordinator` a coordinator turn's, whose `stage` is ignored; with
     * `fixer` the fixer turn for that failed stage.
     */
    readonly launch: (
      p: FactoryRunPayload,
      definition: FrozenDefinition,
      stage: string,
      setup: RunSetup,
      role?: "stage" | "coordinator" | "fixer",
      /** The task's risk, which picks a review stage's model (D42). */
      options?: { readonly risk?: FactoryRisk | null },
    ) => Op<StageLaunch>;
    /**
     * The task's worktree on its branch, made from the base branch the first time and found
     * again after that, so a retried or later stage works in the same folder.
     */
    readonly prepareWorktree: (p: FactoryRunPayload, setup: RunSetup) => Op<string>;
    /** Makes the worktree's commits by `identity`, or by a fallback when git has none (D39). */
    readonly identify: (worktree: string, identity: CommitIdentity | null) => Op<void>;
    /** Keeps what a stage or fixer saved for the project's next agents, with its source (D55). */
    readonly saveKnowledge: (
      p: FactoryRunPayload,
      runId: string,
      step: string,
      input: {
        readonly task: string;
        readonly stage: string;
        readonly entries: ReadonlyArray<{ readonly topic: string; readonly text: string }>;
      },
    ) => Op<void>;
    readonly recordStage: (
      p: FactoryRunPayload,
      runId: string,
      step: string,
      record: StageRecord,
    ) => Op<void>;
    readonly runChecks: (
      p: FactoryRunPayload,
      runId: string,
      step: string,
      worktree: string,
      check: string,
      definition: FrozenDefinition,
    ) => Op<CheckRun>;
    /**
     * The check's commands on the commit the worktree's branch started from, run once per
     * commit and command set and kept for later runs (D39).
     */
    readonly baselineChecks: (
      p: FactoryRunPayload,
      runId: string,
      worktree: string,
      check: string,
      definition: FrozenDefinition,
      baseBranch: string,
    ) => Op<BaselineRun>;
    /** The Backlog task that fixes a check failing on the base, made once; its key. */
    readonly followUp: (
      p: FactoryRunPayload,
      input: { readonly name: string; readonly baseCommit: string; readonly tail: string },
    ) => Op<string>;
    readonly approval: (runId: string, question: string) => Op<ApprovalRecord | null>;
    readonly openPullRequest: (
      p: FactoryRunPayload,
      runId: string,
      input: {
        readonly round: number;
        readonly worktree: string;
        readonly branch: string;
        readonly baseBranch: string;
        readonly title: string;
        readonly body: string;
        readonly draft: boolean;
      },
    ) => Op<PullRequestOpened>;
    readonly lookPullRequest: (
      p: FactoryRunPayload,
      pullRequest: PullRequestOpened,
      seen: ReadonlyArray<string>,
    ) => Op<PullRequestLook>;
    readonly runEnded: (p: FactoryRunPayload, end: RunEnd) => Op<void>;
    /**
     * Puts the next processes of `stage` in the task's own container (D49), started again when it
     * was stopped; false when the instance runs tasks on the server itself. Not a step: it runs
     * again on every replay, so a restarted server finds the container before the stage resumes.
     */
    readonly isolate: (
      p: FactoryRunPayload,
      runId: string,
      stage: string,
      kind: "agent" | "coordinator" | "fixer",
      worktree: string,
      setup: RunSetup,
    ) => Op<boolean>;
    /** Stops the task's container while the task waits on someone; its files stay. */
    readonly pause: (p: FactoryRunPayload) => Effect.Effect<void>;
    /** The task's type and risk as they stand now: the owner's, else a stage's (D41). */
    readonly taskClass: (p: FactoryRunPayload) => Op<FactoryTaskClass | null>;
    /** Keeps a stage's classification unless the task has a type already; the class that stands. */
    readonly classify: (
      p: FactoryRunPayload,
      runId: string,
      step: string,
      input: {
        readonly stage: string;
        readonly type: FactoryTaskType;
        readonly risk: FactoryRisk;
        readonly reason: string;
      },
    ) => Op<FactoryTaskClass>;
    /** The worktree's head commit, and whether it holds changes not committed yet. */
    readonly head: (p: FactoryRunPayload, worktree: string) => Op<WorktreeHead>;
    /** Commits what the agents left uncommitted, by the task's commit identity; the new head. */
    readonly commitWork: (p: FactoryRunPayload, worktree: string, message: string) => Op<string>;
    /** An empty folder of the task's own, outside its worktree, for one verifier run's files. */
    readonly evidenceFolder: (p: FactoryRunPayload, runId: string, step: string) => Op<string>;
    /** Keeps a verifier run's files on the data volume with one record each (D41). */
    readonly keepEvidence: (
      p: FactoryRunPayload,
      runId: string,
      step: string,
      input: EvidenceInput,
    ) => Op<ReadonlyArray<KeptEvidence>>;
    /** Marks the task's evidence from any other commit stale; how many records it marked. */
    readonly markStale: (p: FactoryRunPayload, runId: string, commit: string) => Op<number>;
    /** Writes the pull request's body again, with its images uploaded where the forge allows. */
    readonly describePullRequest: (
      p: FactoryRunPayload,
      pullRequest: PullRequestOpened,
      body: string,
      images: ReadonlyArray<{ readonly path: string; readonly name: string }>,
    ) => Op<void>;
    /** What the run record holds so far for this run (D40). */
    readonly runRecord: (p: FactoryRunPayload, runId: string) => Op<RunRecordSnapshot>;
    /** The change against the base branch, committed or not, with its patch cut to `limit`. */
    readonly diff: (
      p: FactoryRunPayload,
      worktree: string,
      baseBranch: string,
      limit: number,
    ) => Op<WorktreeDiff>;
    /** The worktree's content as it stands, to compare and return to after a review (D42). */
    readonly snapshot: (p: FactoryRunPayload, worktree: string) => Op<WorktreeSnapshot>;
    /**
     * Puts the worktree back to `snapshot` after a stage that may not change it did (D42): its
     * branch, commit, uncommitted changes and untracked files as they were.
     */
    readonly restore: (
      p: FactoryRunPayload,
      worktree: string,
      snapshot: WorktreeSnapshot,
    ) => Op<void>;
    /** A benchmark case's saved checks, read only for the reference reviewer's brief (D44). */
    readonly benchKey: (caseId: string) => Op<ReadonlyArray<string>>;
    /** Ties a benchmark's run to its task and its attempt, as a started task's run is tied. */
    readonly benchAttached: (p: FactoryRunPayload, runId: string) => Op<void>;
    /** Keeps one review of the whole run with its risk rating (D42). */
    readonly recordReview: (
      p: FactoryRunPayload,
      runId: string,
      step: string,
      review: ReviewRecordInput,
    ) => Op<void>;
    /**
     * The project's merge settings from its setup in use now, not the version the task pinned,
     * so a level the owner lowers holds for every open pull request at once (D48).
     */
    readonly mergePolicy: (p: FactoryRunPayload) => Op<MergePolicy>;
    /** The pull request's head, its CI on that head and whether the repository lets it merge. */
    readonly standing: (
      p: FactoryRunPayload,
      pullRequest: PullRequestOpened,
    ) => Op<PullRequestStanding>;
    /**
     * Merges the pull request by the repository's usual method, refused unless its head is still
     * `commit` (null for a revert, which has no proof of its own). The engine's step, never a tool.
     */
    readonly merge: (
      p: FactoryRunPayload,
      pullRequest: PullRequestOpened,
      commit: string | null,
    ) => Op<MergeOutcome>;
    /** CI on a commit of the base branch, after a merge (D48). */
    readonly baseCi: (
      p: FactoryRunPayload,
      pullRequest: PullRequestOpened,
      commit: string,
    ) => Op<CiStanding>;
    /** The check's commands on a commit of the base branch, after a merge put it there (D48). */
    readonly checksAt: (
      p: FactoryRunPayload,
      runId: string,
      worktree: string,
      check: string,
      definition: FrozenDefinition,
      baseBranch: string,
      commit: string,
    ) => Op<BaselineRun>;
    /** Opens the pull request that reverts a merged one, saying why; it is not merged here. */
    readonly revert: (
      p: FactoryRunPayload,
      pullRequest: PullRequestOpened,
      why: RevertReason,
    ) => Op<PullRequestOpened>;
  }
>()("t3/factory/run/FactoryStepPort") {}
