import { assert, describe, it } from "@effect/vitest";

import { type BenchMeasures, compare, figureOf, type MeasuredAttempt } from "./compare.ts";

const blank: BenchMeasures = {
  solved: null,
  verdict: null,
  regressions: null,
  minutes: null,
  waitMinutes: null,
  costUsd: null,
  tokens: null,
  ownerStops: null,
  autonomous: null,
  sendBacks: null,
  verifierAgreed: null,
  reviewerAgreed: null,
};

const runs = (
  values: ReadonlyArray<ReadonlyArray<Partial<BenchMeasures>>>,
): ReadonlyArray<MeasuredAttempt> =>
  values.flatMap((repeat, index) =>
    repeat.map((measures) => ({ repeat: index + 1, measures: { ...blank, ...measures } })),
  );

const rowOf = (
  rows: ReturnType<typeof compare>,
  measure: keyof BenchMeasures,
): ReturnType<typeof compare>[number] => rows.find((row) => row.measure === measure)!;

describe("benchmark comparison", () => {
  it("takes each repeat as a pass over the cases: the mean of repeats and their spread", () => {
    const figure = figureOf(
      runs([[{ solved: 1 }, { solved: 0 }], [{ solved: 1 }, { solved: 1 }], [{ solved: 0 }]]),
      "solved",
    );
    assert.deepStrictEqual(figure, { mean: 0.5, low: 0, high: 1, repeats: 3 });
  });

  it('reads "no clear winner" when the spreads overlap, however the means differ', () => {
    const rows = compare(
      runs([[{ costUsd: 1 }], [{ costUsd: 3 }], [{ costUsd: 2 }]]),
      runs([[{ costUsd: 2.5 }], [{ costUsd: 1.5 }], [{ costUsd: 1.8 }]]),
    );
    assert.equal(rowOf(rows, "costUsd").result, "unclear");
  });

  it("names a winner only when the spreads are apart, by the measure's direction", () => {
    const rows = compare(
      runs([
        [{ solved: 0.5, costUsd: 1 }],
        [{ solved: 0.5, costUsd: 1.1 }],
        [{ solved: 0, costUsd: 0.9 }],
      ]),
      runs([
        [{ solved: 1, costUsd: 2 }],
        [{ solved: 1, costUsd: 2.2 }],
        [{ solved: 1, costUsd: 2.1 }],
      ]),
    );
    assert.equal(rowOf(rows, "solved").result, "better");
    assert.equal(rowOf(rows, "costUsd").result, "worse");
  });

  it("decides nothing on one repeat, and says when a side has no figure", () => {
    const rows = compare(runs([[{ minutes: 10 }]]), runs([[{ minutes: 2 }]]));
    assert.equal(rowOf(rows, "minutes").result, "unclear");
    assert.equal(rowOf(rows, "verdict").result, "no-data");
  });
});
