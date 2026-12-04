import { describe, expect, it } from "vite-plus/test";

import { benchFigureText, readBenchChange, readFactoryBenchSearch } from "./factoryBench.logic";

const duration = (ms: number) => `${ms / 60_000}m`;

describe("factory benchmark page logic", () => {
  it("reads each kind of candidate change, and nothing it does not know", () => {
    expect(readBenchChange("version:3")).toEqual({ kind: "version", version: 3 });
    expect(readBenchChange("model:builder:claude-haiku-5-5:low")).toEqual({
      kind: "model",
      agent: "builder",
      model: "claude-haiku-5-5",
      effort: "low",
    });
    expect(readBenchChange("model:builder:claude-haiku-5-5")).toEqual({
      kind: "model",
      agent: "builder",
      model: "claude-haiku-5-5",
      effort: null,
    });
    expect(readBenchChange("instructions:reviewer")).toEqual({
      kind: "instructions",
      agent: "reviewer",
    });
    expect(readBenchChange("version:x")).toBeNull();
    expect(readBenchChange("something:else")).toBeNull();
  });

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
