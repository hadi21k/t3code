import type {
  FactoryBenchAttempt,
  FactoryBenchCase,
  FactoryBenchFigure,
  FactoryBenchMeasure,
  FactoryBenchRow,
  FactoryBenchStatus,
} from "@t3tools/contracts";
import { formatTokens, formatUsd } from "@t3tools/shared/usageFormat";
import { msg } from "gt-react";

export interface FactoryBenchSearch {
  readonly env?: string;
  /** The benchmark shown; the list when absent. */
  readonly bench?: string;
}

export function readFactoryBenchSearch(raw: Record<string, unknown>): FactoryBenchSearch {
  return {
    ...(typeof raw.env === "string" && raw.env.length > 0 ? { env: raw.env.slice(0, 200) } : {}),
    ...(typeof raw.bench === "string" && raw.bench.length > 0
      ? { bench: raw.bench.slice(0, 64) }
      : {}),
  };
}

export const BENCH_MEASURE_WORDS: Record<FactoryBenchMeasure, string> = {
  solved: msg("Solved", { $context: "share of benchmark runs whose saved checks all passed" }),
  verdict: msg("Passed the independent review"),
  regressions: msg("Checks broken by the change"),
  minutes: msg("Time to finish"),
  waitMinutes: msg("Time waiting"),
  costUsd: msg("Cost"),
  tokens: msg("Tokens"),
  ownerStops: msg("Stops for you"),
  autonomous: msg("Finished on its own"),
  sendBacks: msg("Sent back by its own review"),
  verifierAgreed: msg("Its own checks agreed with the grade"),
  reviewerAgreed: msg("Its own review agreed with the grade"),
};

/** The comparison's measures in the groups a reader takes in at once. */
export const BENCH_GROUPS: ReadonlyArray<{
  readonly id: string;
  readonly title: string;
  readonly measures: ReadonlyArray<FactoryBenchMeasure>;
}> = [
  {
    id: "outcome",
    title: msg("Outcome", { $context: "a group of benchmark measures" }),
    measures: ["solved", "verdict", "regressions", "ownerStops", "autonomous"],
  },
  {
    id: "effort",
    title: msg("Effort", { $context: "a group of benchmark measures" }),
    measures: ["minutes", "waitMinutes", "sendBacks"],
  },
  {
    id: "cost",
    title: msg("Cost", { $context: "a group of benchmark measures" }),
    measures: ["costUsd", "tokens"],
  },
  {
    id: "grading",
    title: msg("How well its own checks judged the work"),
    measures: ["verifierAgreed", "reviewerAgreed"],
  },
];

export const BENCH_RESULT_WORDS: Record<FactoryBenchRow["result"], string> = {
  better: msg("Better", { $context: "a benchmark result: the candidate did better" }),
  worse: msg("Worse", { $context: "a benchmark result: the candidate did worse" }),
  unclear: msg("No clear winner"),
  "no-data": msg("Not measured", { $context: "a benchmark measure with no figure" }),
};

export const BENCH_STATUS_WORDS: Record<FactoryBenchStatus, string> = {
  running: msg("Running", { $context: "a benchmark's state" }),
  finished: msg("Finished", { $context: "a benchmark's state" }),
  capped: msg("Stopped at its cap", { $context: "a benchmark's state" }),
  cancelled: msg("Cancelled", { $context: "a benchmark's state" }),
  failed: msg("Failed", { $context: "a benchmark's state" }),
};

export const BENCH_ATTEMPT_WORDS: Record<FactoryBenchAttempt["status"], string> = {
  waiting: msg("Waiting", { $context: "a benchmark run not started yet" }),
  running: msg("Running", { $context: "a benchmark run in progress" }),
  graded: msg("Graded", { $context: "a benchmark run the reference reviewer has graded" }),
  failed: msg("Could not run", { $context: "a benchmark run that failed to start or finish" }),
  skipped: msg("Not run", { $context: "a benchmark run left out" }),
};

export const BENCH_UNAVAILABLE_WORDS: Record<
  NonNullable<FactoryBenchCase["unavailable"]>,
  string
> = {
  "no-base": msg("The commit it started from is not known, so it cannot run again."),
  "no-test-agent": msg("Runs only on a server set up for test runs."),
};

/** Measures that are a share of runs. */
const PERCENT_MEASURES: ReadonlySet<FactoryBenchMeasure> = new Set([
  "solved",
  "verdict",
  "autonomous",
  "verifierAgreed",
  "reviewerAgreed",
]);

/** One figure as the table shows it: a share, a duration, dollars, tokens or a count. */
function formatBenchValue(
  measure: FactoryBenchMeasure,
  value: number,
  locale: string,
  duration: (ms: number) => string,
): string {
  if (PERCENT_MEASURES.has(measure)) {
    return new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 0 }).format(
      value,
    );
  }
  if (measure === "costUsd") return formatUsd(value, locale);
  if (measure === "tokens") return formatTokens(Math.round(value));
  if (measure === "minutes" || measure === "waitMinutes") return duration(value * 60_000);
  return new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }).format(value);
}

/** A side's figure and its spread (null when every repeat gave the same), or null without one. */
export function benchFigureText(
  measure: FactoryBenchMeasure,
  figure: FactoryBenchFigure | null,
  locale: string,
  duration: (ms: number) => string,
): { readonly mean: string; readonly low: string; readonly high: string } | null {
  if (figure === null) return null;
  const text = (value: number) => formatBenchValue(measure, value, locale, duration);
  return { mean: text(figure.mean), low: text(figure.low), high: text(figure.high) };
}
