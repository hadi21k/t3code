import { describe, expect, it } from "vite-plus/test";

import { benchFigureText, readFactoryBenchSearch } from "./factoryBench.logic";

const duration = (ms: number) => `${ms / 60_000}m`;

describe("factory benchmark page logic", () => {
  it("shows a share as a percent and a spread as its lowest and highest repeat", () => {
    expect(
      benchFigureText("solved", { mean: 0.5, low: 0, high: 1, repeats: 3 }, "en", duration),
    ).toEqual({ mean: "50%", low: "0%", high: "100%" });
    expect(
      benchFigureText("minutes", { mean: 2, low: 2, high: 2, repeats: 3 }, "en", duration),
    ).toEqual({ mean: "2m", low: "2m", high: "2m" });
    expect(benchFigureText("costUsd", null, "en", duration)).toBeNull();
  });

  it("keeps the environment and the benchmark from the address, bounded", () => {
    expect(readFactoryBenchSearch({ env: "host", bench: "b-1" })).toEqual({
      env: "host",
      bench: "b-1",
    });
    expect(readFactoryBenchSearch({ bench: "" })).toEqual({});
  });
});
