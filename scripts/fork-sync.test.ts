import { describe, expect, it } from "vite-plus/test";

import { compareTouchPoints } from "./fork-sync.ts";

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
