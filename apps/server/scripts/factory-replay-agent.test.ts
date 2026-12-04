import { assert, describe, it } from "@effect/vitest";

import { fixerBrief, verifierBrief } from "../src/factory/run/brief.ts";
import { coordinatorBrief } from "../src/factory/run/coordinator.ts";
import { freezeDefinition } from "../src/factory/run/frozen.ts";
import {
  isCoordinatorBrief,
  isFixerBrief,
  scriptedFix,
  scriptedMove,
  scriptedResult,
  scriptedVerification,
  stageTitleOf,
  t3McpTarget,
} from "./factory-replay-agent.ts";

const encoder = new TextEncoder();
const coordinatorDefinition = freezeDefinition(
  Object.entries({
    "factory.yaml": "format: 1\nworkflow: default\ncoordinator:\n  agent: worker\n",
    "workflows/default.yaml":
      "start: specification\nstages:\n  specification:\n    kind: agent\n    title: Specification\n    agent: worker\n    optional: true\n    next: [build]\n  build:\n    kind: agent\n    title: Build\n    agent: worker\n    next: [pr]\n  pr:\n    kind: pr\n    title: Pull request\n    next: [build]\n",
    "agents/worker.md": "---\ndescription: Works.\n---\n\nWork.\n",
  }).map(([path, text]) => ({ path, bytes: encoder.encode(text) })),
);

/** The server's own coordinator brief at the start of a run, with `description` as the task. */
const coordinatorTurn = (description: string, results = false) =>
  coordinatorBrief({
    definition: coordinatorDefinition,
    setup: { key: "SF-1", title: "Export", description, criteria: [] },
    event: { kind: "started" },
    results: results
      ? [
          {
            stage: "build",
            kind: "agent",
            iteration: 1,
            outcome: "pass",
            summary: "Done.",
            findings: [],
            criteria: [],
            question: null,
            threadId: null,
            requestedRuntimeMode: null,
            runtimeMode: null,
            output: null,
          },
        ]
      : [],
    answers: [],
    refused: [],
    allowed: [
      { stage: "specification", skipped: [] },
      { stage: "build", skipped: ["specification"] },
    ],
    fallback: "specification",
  });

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

  it.each([
    ["takes the default next stage", "Add a button.", false, ["run", "specification"]],
    ["skips on request", "Fix a typo. [replay:skip]", false, ["run", "build"]],
    ["asks on request", "[replay:question:Which currency?]", false, ["ask", null]],
    [
      "asks only on the first decision",
      "[replay:question:Which currency?]",
      true,
      ["run", "specification"],
    ],
    [
      "names a stage that does not exist on request",
      "[replay:wrong-move]",
      false,
      ["run", "replay-unknown-stage"],
    ],
  ] as const)("coordinator turn: %s", (_label, description, later, [kind, stage]) => {
    const text = coordinatorTurn(description, later);
    assert.isTrue(isCoordinatorBrief(text));
    const move = scriptedMove(text);
    assert.equal(move.kind, kind);
    assert.equal(move.stage, stage);
  });

  it("tells a stage brief from a coordinator brief", () => {
    assert.isFalse(isCoordinatorBrief(brief("Build")));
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

  it("answers a fixer brief from the task's tags, running the fix command", () => {
    const brief = fixerBrief({
      setup: {
        key: "SF-1",
        title: "Orders",
        description: "[replay:fix:docker start db]",
      } as Parameters<typeof fixerBrief>[0]["setup"],
      stage: { title: "Checks", kind: "check" },
      failures: [],
      instanceNote: null,
    });
    assert.isTrue(isFixerBrief(brief));
    const ran: Array<string> = [];
    const fixed = scriptedFix(brief, (command) => {
      ran.push(command);
      return true;
    });
    assert.deepEqual(ran, ["docker start db"]);
    assert.equal(fixed.outcome, "fixed");
    assert.equal(scriptedFix(brief, () => false).outcome, "failed");
    assert.equal(
      scriptedFix("You are the fixer. [replay:owner]", () => true).ownerReason,
      "sign-in",
    );
    assert.isFalse(isFixerBrief("You are the Build stage of this task."));
  });

  it("answers a verifier brief with a file per criterion, failing before the change", () => {
    const briefOf = (phase: "before" | "after", description: string) =>
      verifierBrief({
        definition: coordinatorDefinition,
        setup: {
          key: "SF-1",
          title: "Orders",
          description,
          criteria: [{ id: "AC1", text: "Totals add up." }],
          context: [],
        } as unknown as Parameters<typeof verifierBrief>[0]["setup"],
        stage: coordinatorDefinition.stages[0]!,
        phase,
        type: null,
        commit: "abc123",
        folder: "/evidence/run-1",
        savedCheck: null,
        sendBack: null,
        instanceNote: null,
        knowledge: null,
        ownerGate: true,
        learns: false,
      });
    const written: Array<string> = [];
    const write = (path: string) => void written.push(path);
    const before = scriptedVerification(briefOf("before", "[replay:type:bug]"), write);
    const after = scriptedVerification(briefOf("after", ""), write);
    const works = scriptedVerification(briefOf("before", "[replay:already-works]"), write);
    assert.deepEqual(
      [before.criteria[0]?.verdict, after.criteria[0]?.verdict, works.criteria[0]?.verdict],
      ["fail", "pass", "pass"],
    );
    assert.equal(before.classification?.type, "bug");
    assert.deepEqual(written, Array(3).fill("/evidence/run-1/ac1.txt"));
    assert.equal(before.evidence[0]?.criterion, "AC1");
  });
});

describe("a stage unsure what to do (D39)", () => {
  it("asks with no owner-only reason, then decides once told the question is not the owner's", () => {
    const brief = "Task: [replay:unsure:Build]\n\nYou are the Build stage of this task.";
    const asked = scriptedResult(brief);
    assert.equal(asked.outcome, "blocked");
    assert.isUndefined(asked.ownerReason);
    const told = scriptedResult(
      `${brief}\n\n## Sent back\n\nYou asked: which way?\n\nThis is not the owner's to answer. Decide it yourself.`,
    );
    assert.equal(told.outcome, "pass");
    assert.deepStrictEqual(told.decisions, [
      "Replay decision: took the reading that fits the task.",
    ]);
    assert.equal(
      scriptedResult("[replay:blocked] You are the Build stage").ownerReason,
      "business-rule",
    );
  });
});
