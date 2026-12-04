import * as Rpc from "effect/rpc/Rpc";
import * as Schema from "effect/Schema";

import { IsoDateTime, NonNegativeInt, PositiveInt, ProjectId } from "./baseSchemas.ts";
import {
  FACTORY_WS_METHODS,
  FactoryCommand,
  FactoryCommandAck,
  FactoryError,
  FactoryRisk,
  FactoryTaskType,
} from "./factory.ts";
import { RuntimeMode } from "./providerPolicy.ts";

/** How many times each case runs under each side: enough to see the spread (D44). */
export const FACTORY_BENCH_REPEATS = 3;

export const FactoryBenchCaseKind = Schema.Literals(["task", "stop"]);
export type FactoryBenchCaseKind = typeof FactoryBenchCaseKind.Type;

/** A finished task kept to run again, or a stop the factory must handle on its own (D44). */
export const FactoryBenchCase = Schema.Struct({
  caseId: Schema.String,
  kind: FactoryBenchCaseKind,
  title: Schema.String,
  /** The task it came from, as the board names it; null for a stop case. */
  taskKey: Schema.NullOr(Schema.String),
  taskType: Schema.NullOr(FactoryTaskType),
  risk: Schema.NullOr(FactoryRisk),
  criteria: NonNegativeInt,
  savedChecks: NonNegativeInt,
  /** The setup version that first solved it. */
  solvedVersion: Schema.NullOr(PositiveInt),
  /** False when this instance cannot run it, with the reason in `unavailable`. */
  unavailable: Schema.NullOr(Schema.Literals(["no-base", "no-test-agent"])),
});
export type FactoryBenchCase = typeof FactoryBenchCase.Type;

export const FactoryBenchModel = Schema.Struct({
  instanceId: Schema.String,
  model: Schema.String,
  effort: Schema.optional(Schema.String),
});
export type FactoryBenchModel = typeof FactoryBenchModel.Type;

/** What a candidate changes from the setup it starts from, per agent. */
export const FactoryBenchAgentChange = Schema.Struct({
  model: Schema.optional(FactoryBenchModel),
  instructions: Schema.optional(Schema.String.check(Schema.isMaxLength(100_000))),
});
export type FactoryBenchAgentChange = typeof FactoryBenchAgentChange.Type;

/**
 * The setup a benchmark compares with production: a version of the setup's history (the
 * production version when null) with changes to its agents and the highest permission.
 */
export const FactoryBenchCandidate = Schema.Struct({
  version: Schema.NullOr(PositiveInt),
  agents: Schema.Record(Schema.String, FactoryBenchAgentChange),
  maxRuntimeMode: Schema.optional(RuntimeMode),
});
export type FactoryBenchCandidate = typeof FactoryBenchCandidate.Type;

/** A usage cap in US dollars: above zero. */
const FactoryBenchCap = Schema.Finite.check(Schema.isGreaterThan(0));

export const FactoryBenchSettings = Schema.Struct({
  nightly: Schema.Boolean,
  /** The fixed sample the nightly run takes; empty takes the three newest task cases. */
  nightlyCases: Schema.Array(Schema.String),
  /** Usage caps in US dollars at API prices, as the run record counts cost (D40). */
  nightCapUsd: Schema.NullOr(FactoryBenchCap),
  candidateCapUsd: Schema.NullOr(FactoryBenchCap),
});
export type FactoryBenchSettings = typeof FactoryBenchSettings.Type;

export const FactoryBenchOptionsInput = Schema.Struct({ projectId: ProjectId });

/** What the owner picks from to start a benchmark. */
export const FactoryBenchOptions = Schema.Struct({
  cases: Schema.Array(FactoryBenchCase),
  productionVersion: Schema.NullOr(PositiveInt),
  versions: Schema.Array(Schema.Struct({ number: PositiveInt, createdAt: IsoDateTime })),
  agents: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      description: Schema.String,
      model: Schema.NullOr(FactoryBenchModel),
      instructions: Schema.String,
    }),
  ),
});
export type FactoryBenchOptions = typeof FactoryBenchOptions.Type;

export const FactoryBenchStatus = Schema.Literals([
  "running",
  "finished",
  "capped",
  "cancelled",
  "failed",
]);
export type FactoryBenchStatus = typeof FactoryBenchStatus.Type;

/** One thing a candidate changes from production. */
export const FactoryBenchChange = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("version"), version: PositiveInt }),
  Schema.Struct({
    kind: Schema.Literal("model"),
    agent: Schema.String,
    model: Schema.String,
    effort: Schema.NullOr(Schema.String),
  }),
  Schema.Struct({ kind: Schema.Literal("instructions"), agent: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("mode"), mode: RuntimeMode }),
]);
export type FactoryBenchChange = typeof FactoryBenchChange.Type;

export const FactoryBenchSummary = Schema.Struct({
  benchId: Schema.String,
  kind: Schema.Literals(["candidate", "nightly"]),
  status: FactoryBenchStatus,
  /** What the candidate changes, as the owner chose it. */
  changes: Schema.Array(FactoryBenchChange),
  productionVersion: Schema.NullOr(PositiveInt),
  cases: NonNegativeInt,
  attempts: Schema.Struct({ done: NonNegativeInt, total: NonNegativeInt }),
  spentUsd: Schema.Finite,
  capUsd: Schema.NullOr(Schema.Finite),
  createdAt: IsoDateTime,
  endedAt: Schema.NullOr(IsoDateTime),
});
export type FactoryBenchSummary = typeof FactoryBenchSummary.Type;

export const FactoryBenchListInput = Schema.Struct({ projectId: ProjectId });

/** Spending against the caps, shown on the board. */
export const FactoryBenchUsage = Schema.Struct({
  night: Schema.Struct({ spentUsd: Schema.Finite, capUsd: Schema.NullOr(Schema.Finite) }),
  candidates: Schema.Struct({
    running: NonNegativeInt,
    spentUsd: Schema.Finite,
    capUsd: Schema.NullOr(Schema.Finite),
  }),
});
export type FactoryBenchUsage = typeof FactoryBenchUsage.Type;

export const FactoryBenchList = Schema.Struct({
  benches: Schema.Array(FactoryBenchSummary),
  settings: FactoryBenchSettings,
  usage: FactoryBenchUsage,
});
export type FactoryBenchList = typeof FactoryBenchList.Type;

export const FACTORY_BENCH_MEASURES = [
  "solved",
  "verdict",
  "regressions",
  "minutes",
  "waitMinutes",
  "costUsd",
  "tokens",
  "ownerStops",
  "autonomous",
  "sendBacks",
  "verifierAgreed",
  "reviewerAgreed",
] as const;
export const FactoryBenchMeasure = Schema.Literals(FACTORY_BENCH_MEASURES);
export type FactoryBenchMeasure = typeof FactoryBenchMeasure.Type;

/** One side's figure: the mean over its repeats, and the lowest and highest repeat. */
export const FactoryBenchFigure = Schema.Struct({
  mean: Schema.Finite,
  low: Schema.Finite,
  high: Schema.Finite,
  repeats: NonNegativeInt,
});
export type FactoryBenchFigure = typeof FactoryBenchFigure.Type;

export const FactoryBenchRow = Schema.Struct({
  measure: FactoryBenchMeasure,
  baseline: Schema.NullOr(FactoryBenchFigure),
  candidate: Schema.NullOr(FactoryBenchFigure),
  /** Which side did better; `unclear` when the spreads overlap or a side has too few repeats. */
  result: Schema.Literals(["better", "worse", "unclear", "no-data"]),
});
export type FactoryBenchRow = typeof FactoryBenchRow.Type;

export const FactoryBenchAttempt = Schema.Struct({
  caseId: Schema.String,
  caseTitle: Schema.String,
  side: Schema.Literals(["production", "candidate"]),
  repeat: PositiveInt,
  status: Schema.Literals(["waiting", "running", "graded", "failed", "skipped"]),
  /** Why it failed or was skipped, in words people read. */
  reason: Schema.NullOr(
    Schema.Literals(["cap", "cancelled", "no-base", "start-failed", "error", "paused"]),
  ),
  solved: Schema.NullOr(Schema.Boolean),
  verdict: Schema.NullOr(Schema.Literals(["pass", "fail"])),
  regressions: Schema.NullOr(NonNegativeInt),
  ownerStops: Schema.NullOr(NonNegativeInt),
  reachedPullRequest: Schema.NullOr(Schema.Boolean),
  costUsd: Schema.NullOr(Schema.Finite),
  /** The reference reviewer's summary. */
  summary: Schema.NullOr(Schema.String),
});
export type FactoryBenchAttempt = typeof FactoryBenchAttempt.Type;

export const FactoryBenchDetailInput = Schema.Struct({
  projectId: ProjectId,
  benchId: Schema.String,
});

export const FactoryBenchDetail = Schema.Struct({
  summary: FactoryBenchSummary,
  /** What the baseline is: production in this benchmark, or the last nightly run before it. */
  baseline: Schema.Literals(["production", "last-night", "none"]),
  reference: Schema.Struct({ model: Schema.String, version: PositiveInt }),
  rows: Schema.Array(FactoryBenchRow),
  attempts: Schema.Array(FactoryBenchAttempt),
  /** Runs whose cost Claude has not written yet; the cost and the cap catch up when it does. */
  pendingCost: NonNegativeInt,
});
export type FactoryBenchDetail = typeof FactoryBenchDetail.Type;

export const FactoryBenchStartInput = FactoryCommand({
  projectId: ProjectId,
  candidate: FactoryBenchCandidate,
  cases: Schema.Array(Schema.String).check(Schema.isMinLength(1)),
  /** Null takes the project's cap per benchmark; a cap above that one is lowered to it. */
  capUsd: Schema.NullOr(FactoryBenchCap),
});
export type FactoryBenchStartInput = typeof FactoryBenchStartInput.Type;

export const FactoryBenchStartResult = Schema.Struct({
  ...FactoryCommandAck.fields,
  benchId: Schema.String,
});

export const FactoryBenchCancelInput = FactoryCommand({
  projectId: ProjectId,
  benchId: Schema.String,
});

export const FactoryBenchSettingsInput = FactoryCommand({
  projectId: ProjectId,
  settings: FactoryBenchSettings,
});

export const FactoryBenchOptionsRpc = Rpc.make(FACTORY_WS_METHODS.benchOptions, {
  payload: FactoryBenchOptionsInput,
  success: FactoryBenchOptions,
  error: FactoryError,
});

export const FactoryBenchListRpc = Rpc.make(FACTORY_WS_METHODS.benchList, {
  payload: FactoryBenchListInput,
  success: FactoryBenchList,
  error: FactoryError,
});

export const FactoryBenchDetailRpc = Rpc.make(FACTORY_WS_METHODS.benchDetail, {
  payload: FactoryBenchDetailInput,
  success: FactoryBenchDetail,
  error: FactoryError,
});

export const FactoryBenchStartRpc = Rpc.make(FACTORY_WS_METHODS.benchStart, {
  payload: FactoryBenchStartInput,
  success: FactoryBenchStartResult,
  error: FactoryError,
});

export const FactoryBenchCancelRpc = Rpc.make(FACTORY_WS_METHODS.benchCancel, {
  payload: FactoryBenchCancelInput,
  success: FactoryCommandAck,
  error: FactoryError,
});

export const FactoryBenchSettingsRpc = Rpc.make(FACTORY_WS_METHODS.benchSettings, {
  payload: FactoryBenchSettingsInput,
  success: FactoryCommandAck,
  error: FactoryError,
});
