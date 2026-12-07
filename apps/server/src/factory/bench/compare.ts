/**
 * The comparison of two sides of a benchmark (D44). Each repeat is a whole pass over the cases, so
 * a side's figure is the mean of its repeats and its spread the lowest and highest repeat. A
 * difference only counts when the spreads do not overlap; otherwise it is "no clear winner".
 */

import {
  FACTORY_BENCH_MEASURES,
  type FactoryBenchFigure,
  type FactoryBenchMeasure,
  type FactoryBenchRow,
} from "@t3tools/contracts";

/** One graded run's figures; null where it has none (a stop case has no verdict). */
export type BenchMeasures = { readonly [M in FactoryBenchMeasure]: number | null };

export interface MeasuredAttempt {
  readonly repeat: number;
  readonly measures: BenchMeasures;
}

/** Where more is better; for the rest, less is. */
const HIGHER_IS_BETTER: ReadonlySet<FactoryBenchMeasure> = new Set([
  "solved",
  "verdict",
  "autonomous",
  "verifierAgreed",
  "reviewerAgreed",
]);

/** A spread needs at least this many repeats on each side before it decides anything. */
const MIN_REPEATS = 2;

const mean = (values: ReadonlyArray<number>) =>
  values.reduce((sum, value) => sum + value, 0) / values.length;

/** A side's figure for one measure, or null when no run of it has the measure. */
export const figureOf = (
  attempts: ReadonlyArray<MeasuredAttempt>,
  measure: FactoryBenchMeasure,
): FactoryBenchFigure | null => {
  const byRepeat = new Map<number, Array<number>>();
  for (const attempt of attempts) {
    const value = attempt.measures[measure];
    if (value === null || !Number.isFinite(value)) continue;
    byRepeat.set(attempt.repeat, [...(byRepeat.get(attempt.repeat) ?? []), value]);
  }
  if (byRepeat.size === 0) return null;
  const repeats = [...byRepeat.values()].map(mean);
  return {
    mean: mean(repeats),
    low: Math.min(...repeats),
    high: Math.max(...repeats),
    repeats: repeats.length,
  };
};

/** Which side did better on one measure, when the spreads say so. */
const resultOf = (
  measure: FactoryBenchMeasure,
  baseline: FactoryBenchFigure | null,
  candidate: FactoryBenchFigure | null,
): FactoryBenchRow["result"] => {
  if (baseline === null || candidate === null) return "no-data";
  if (baseline.repeats < MIN_REPEATS || candidate.repeats < MIN_REPEATS) return "unclear";
  const overlap = candidate.low <= baseline.high && baseline.low <= candidate.high;
  if (overlap) return "unclear";
  const higher = candidate.low > baseline.high;
  return higher === HIGHER_IS_BETTER.has(measure) ? "better" : "worse";
};

export const compare = (
  baseline: ReadonlyArray<MeasuredAttempt>,
  candidate: ReadonlyArray<MeasuredAttempt>,
): ReadonlyArray<FactoryBenchRow> =>
  FACTORY_BENCH_MEASURES.map((measure) => {
    const base = figureOf(baseline, measure);
    const next = figureOf(candidate, measure);
    return { measure, baseline: base, candidate: next, result: resultOf(measure, base, next) };
  });
