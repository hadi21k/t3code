import { assert, describe, it } from "@effect/vitest";

import { allowedMovesOf, checkMove, type CoordinatorMove, type Situation } from "./coordinator.ts";
import { freezeDefinition } from "./frozen.ts";

const encoder = new TextEncoder();
const AGENT = "---\ndescription: Works.\n---\n\nWork.\n";

/** Optional specification, a gate that is off, a gate that is on, and a send-back on failure. */
const definition = freezeDefinition(
  Object.entries({
    "factory.yaml": "format: 1\nworkflow: default\ncoordinator:\n  agent: worker\n",
    "workflows/default.yaml": [
      "start: specification",
      "stages:",
      "  specification:\n    kind: agent\n    title: Specification\n    agent: worker\n    optional: true\n    next: [build]",
      "  build:\n    kind: agent\n    title: Build\n    agent: worker\n    next: [preview]",
      "  preview:\n    kind: gate\n    title: Preview\n    enabled: false\n    onChanges: build\n    next: [checks]",
      "  checks:\n    kind: check\n    title: Checks\n    check: project\n    next: [review, build]\n    onFail: build",
      "  review:\n    kind: agent\n    title: Review\n    agent: worker\n    optional: true\n    next: [approve]",
      "  approve:\n    kind: gate\n    title: Approve\n    onChanges: build\n    next: [pr]",
      "  pr:\n    kind: pr\n    title: Pull request\n    next: [build]",
      "",
    ].join("\n"),
    "agents/worker.md": AGENT,
    "checks/project.yaml": "commands:\n  - name: tests\n    run: npm test\n",
  }).map(([path, text]) => ({ path, bytes: encoder.encode(text) })),
);

const run = (stage: string): CoordinatorMove => ({ kind: "run", stage, brief: "", reason: "Why." });

const check = (
  situation: Situation,
  move: CoordinatorMove | null,
  options: { gates?: ReadonlyArray<string>; spent?: ReadonlyArray<string> } = {},
) => {
  const gates = options.gates ?? [];
  const { allowed } = allowedMovesOf(definition, situation, gates);
  return checkMove({
    definition,
    situation,
    allowed,
    enabledGates: gates,
    move,
    failure: "no result after two corrections",
    budgetSpent: (stage) => (options.spent ?? []).includes(stage),
  });
};

const START: Situation = { after: null, failed: false };
const after = (stage: string, failed = false): Situation => ({ after: stage, failed });

describe("coordinator move checks", () => {
  it.each([
    ["the start stage at the start", START, run("specification"), "Run specification"],
    ["skipping an optional start stage", START, run("build"), "Run build skipped specification"],
    ["a stage in next", after("checks"), run("review"), "Run review"],
    ["onFail after a failed check", after("checks", true), run("build"), "Run build"],
    ["through a gate that is off", after("build"), run("checks"), "Run checks"],
    [
      "skipping an optional stage to a gate",
      after("checks"),
      run("approve"),
      "Run approve skipped review",
    ],
    ["a gate's next after it", after("approve"), run("pr"), "Run pr"],
    ["a stage not in next", after("build"), run("review"), "Refused not-allowed"],
    ["moving on after a failed check", after("checks", true), run("review"), "Refused not-allowed"],
    ["skipping a required stage", START, run("checks"), "Refused not-allowed"],
    ["skipping a gate that is on", after("review"), run("pr"), "Refused gate-skipped"],
    ["a stage the workflow lacks", after("build"), run("deploy"), "Refused unknown-stage"],
    ["no stage named", after("build"), { ...run(""), stage: null }, "Refused unknown-stage"],
    ["no valid move came back", after("build"), null, "Refused coordinator-failed"],
    [
      "a question",
      after("build"),
      { kind: "ask", stage: null, brief: "Which currency?", reason: "The task names none." },
      "Ask",
    ],
    [
      "a question with no reason",
      after("build"),
      { kind: "ask", stage: null, brief: "Which currency?", reason: " " },
      "Refused empty-question",
    ],
    [
      "an empty question",
      after("build"),
      { kind: "ask", stage: null, brief: "", reason: "Looked." },
      "Refused empty-question",
    ],
  ] as const)("%s", (_label, situation, move, expected) => {
    const result = check(situation, move);
    const got =
      result._tag === "Run"
        ? `Run ${result.stage}${result.skipped.length === 0 ? "" : ` skipped ${result.skipped.join(",")}`}`
        : result._tag === "Refused"
          ? `Refused ${result.rule}`
          : "Ask";
    assert.equal(got, expected);
  });

  it("after a failure, an optional fix stage cannot be skipped", () => {
    // Checks fail and go to Polish, which is optional: the pull request behind it is not open.
    const optionalFix = freezeDefinition(
      Object.entries({
        "factory.yaml": "format: 1\nworkflow: default\ncoordinator:\n  agent: worker\n",
        "workflows/default.yaml": [
          "start: build",
          "stages:",
          "  build:\n    kind: agent\n    title: Build\n    agent: worker\n    next: [checks]",
          "  checks:\n    kind: check\n    title: Checks\n    check: project\n    next: [polish, pr]\n    onFail: polish",
          "  polish:\n    kind: agent\n    title: Polish\n    agent: worker\n    optional: true\n    next: [pr]",
          "  pr:\n    kind: pr\n    title: Pull request\n    next: [build]",
          "",
        ].join("\n"),
        "agents/worker.md": AGENT,
        "checks/project.yaml": "commands:\n  - name: tests\n    run: npm test\n",
      }).map(([path, text]) => ({ path, bytes: encoder.encode(text) })),
    );
    assert.deepEqual(allowedMovesOf(optionalFix, { after: "checks", failed: true }, []).allowed, [
      { stage: "polish", skipped: [] },
    ]);
  });

  it("refuses a move into a stage whose retries are spent", () => {
    const result = check(after("checks", true), run("build"), { spent: ["build"] });
    assert.deepInclude(result, { _tag: "Refused", rule: "budget-spent" });
  });

  it("stops at a gate the task switched on, so the stage behind it cannot be chosen", () => {
    assert.deepInclude(check(after("build"), run("checks"), { gates: ["preview"] }), {
      _tag: "Refused",
      rule: "gate-skipped",
    });
    assert.deepInclude(check(after("build"), run("preview"), { gates: ["preview"] }), {
      _tag: "Run",
      stage: "preview",
    });
  });

  it.each([
    ["the start", START, "specification"],
    ["a passed stage: its first next", after("checks"), "review"],
    ["a failed stage: its onFail", after("checks", true), "build"],
    ["a next that is a gate that is off: the stage behind it", after("build"), "checks"],
  ] as const)("default next stage after %s", (_label, situation, fallback) => {
    assert.equal(allowedMovesOf(definition, situation, []).fallback, fallback);
  });
});
