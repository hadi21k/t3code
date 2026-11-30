import { assert, describe, it } from "@effect/vitest";

import { scriptedResult, stageTitleOf, t3McpTarget } from "./factory-replay-agent.ts";

const brief = (stage: string, extra = "") =>
  `## Task SF-1: Export\n\nAcceptance criteria:\n- AC1: downloads\n- AC2: names the file\n${extra}\n## Your result\n\nYou are the ${stage} stage of this task.`;

describe("factory replay agent", () => {
  it.each([
    ["passes with a verdict per criterion", brief("Build"), "pass", ["pass", "pass"]],
    [
      "fails the stage the marker names",
      brief("Review", "[replay:fail:review]"),
      "fail",
      ["fail", "fail"],
    ],
    [
      "passes a stage the marker does not name",
      brief("Build", "[replay:fail:review]"),
      "pass",
      ["pass", "pass"],
    ],
    [
      "asks when blocked",
      brief("Build", "[replay:blocked]"),
      "blocked",
      ["not-verified", "not-verified"],
    ],
  ] as const)("%s", (_label, text, outcome, verdicts) => {
    const result = scriptedResult(text);
    assert.equal(result.outcome, outcome);
    assert.deepEqual(
      result.criteria.map((criterion) => criterion.verdict),
      [...verdicts],
    );
    assert.equal(result.question !== null, outcome === "blocked");
  });

  it("reads the stage title and T3's MCP endpoint", () => {
    assert.equal(stageTitleOf(brief("Pull request")), "Pull request");
    assert.deepEqual(
      t3McpTarget([
        { name: "docs", url: "http://x" },
        {
          name: "t3-code",
          url: "http://t3/mcp",
          headers: [{ name: "authorization", value: "Bearer a" }],
        },
      ]),
      { url: "http://t3/mcp", headers: { authorization: "Bearer a" } },
    );
  });
});
