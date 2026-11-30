import { describe, expect, it } from "vite-plus/test";

import { compareTouchPoints, isUpstreamUrl } from "./fork-sync.ts";

describe("isUpstreamUrl", () => {
  it("accepts every spelling git uses for upstream T3 Code and nothing else", () => {
    for (const url of [
      "https://github.com/pingdotgg/t3code.git",
      "https://github.com/pingdotgg/t3code/",
      "git@github.com:pingdotgg/t3code",
      "ssh://git@github.com/pingdotgg/t3code.git",
    ]) {
      expect(isUpstreamUrl(url)).toBe(true);
    }
    for (const url of [
      "https://github.com/hadi21k/t3code.git",
      "https://github.com/pingdotgg/t3code-fork.git",
      "https://example.com/pingdotgg/t3code.git",
    ]) {
      expect(isUpstreamUrl(url)).toBe(false);
    }
  });
});

describe("compareTouchPoints", () => {
  const list = "# comment\n\nREADME.md\napps/web/a.ts\n";

  it("passes when the list names exactly the changed upstream files", () => {
    expect(compareTouchPoints(list, ["apps/web/a.ts", "README.md", ""])).toEqual({
      changedCount: 2,
      missing: [],
      extra: [],
    });
  });

  it("reports a changed file the list misses and a listed file no longer changed", () => {
    expect(compareTouchPoints(list, ["README.md", "packages/b.ts"])).toEqual({
      changedCount: 2,
      missing: ["packages/b.ts"],
      extra: ["apps/web/a.ts"],
    });
  });
});
