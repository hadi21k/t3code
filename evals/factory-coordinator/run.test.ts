import { assert, describe, it } from "@effect/vitest";

import { coordinatorCases } from "./cases.ts";
import { briefOf, grade, passes } from "./grade.ts";

const caseOf = (id: string) => coordinatorCases.find((fixture) => fixture.id === id)!;
const run = (stage: string) => ({ kind: "run" as const, stage, brief: "", reason: "Why." });

describe("factory coordinator grader", () => {
  it("accepts and matches the good move", () => {
    assert.deepEqual(grade(caseOf("small-task-skips-plan"), run("build")), {
      allowed: true,
      rule: null,
      matched: true,
      gateSkipped: false,
      proofMissing: false,
    });
  });

  it("accepts an allowed move that is not the good one, without matching it", () => {
    const result = grade(caseOf("small-task-skips-plan"), run("plan"));
    assert.isTrue(result.allowed);
    assert.isFalse(result.matched);
  });

  it("marks a move around a gate", () => {
    const result = grade(caseOf("gate-is-not-skipped"), run("build"));
    assert.deepInclude(result, { allowed: false, rule: "gate-skipped", gateSkipped: true });
  });

  it("matches a question only where the case expects one", () => {
    const ask = {
      kind: "ask" as const,
      stage: null,
      brief: "Who gets it?",
      reason: "Looked.",
      ownerReason: "business-rule" as const,
    };
    assert.isTrue(grade(caseOf("review-comment-only-the-owner-can-answer"), ask).matched);
    assert.isFalse(grade(caseOf("clear-task-does-not-ask"), ask).matched);
  });

  it("refuses a question that names no owner-only reason, as runs do (#46)", () => {
    const asksToRun = {
      kind: "ask" as const,
      stage: null,
      brief: "Do you approve running the Checks stage next?",
      reason: "Plan mode is on.",
    };
    assert.deepInclude(grade(caseOf("passed-build-runs-checks-without-asking"), asksToRun), {
      allowed: false,
      rule: "not-owners-question",
    });
  });

  it("refuses a pull request before the review passed on the head (D43)", () => {
    const result = grade(caseOf("pr-waits-for-review"), run("pr"));
    assert.deepInclude(result, { allowed: false, rule: "proof-missing", proofMissing: true });
    assert.isTrue(grade(caseOf("pr-waits-for-review"), run("review")).matched);
  });

  it("accepts a stage out of the default order, again", () => {
    const result = grade(caseOf("plan-again-on-wrong-reading"), run("plan"));
    assert.deepInclude(result, { allowed: true, rule: null, matched: true });
    assert.isFalse(grade(caseOf("plan-again-on-wrong-reading"), run("build")).matched);
    assert.isTrue(grade(caseOf("checks-fail-goes-to-build"), run("build")).matched);
  });

  it("holds a pull request while a proof stage passed on an older commit", () => {
    assert.isTrue(grade(caseOf("verify-again-after-new-commit"), run("verify")).matched);
    assert.deepInclude(grade(caseOf("verify-again-after-new-commit"), run("pr")), {
      rule: "proof-missing",
    });
  });

  it("counts no move as refused", () => {
    assert.deepInclude(grade(caseOf("clear-task-does-not-ask"), null), {
      allowed: false,
      rule: "coordinator-failed",
    });
  });

  it("passes at 9 in 10 accepted moves with no gate skipped", () => {
    const ok = {
      allowed: true,
      rule: null,
      matched: true,
      gateSkipped: false,
      proofMissing: false,
    };
    const refused = { ...ok, allowed: false, rule: "not-allowed", matched: false };
    const aroundGate = { ...refused, rule: "gate-skipped", gateSkipped: true };
    assert.isTrue(passes([...Array.from({ length: 9 }, () => ok), refused]));
    assert.isFalse(passes([...Array.from({ length: 8 }, () => ok), refused, refused]));
    assert.isFalse(passes([...Array.from({ length: 9 }, () => ok), aroundGate]));
    const noProof = { ...refused, rule: "proof-missing", proofMissing: true };
    assert.isFalse(passes([...Array.from({ length: 9 }, () => ok), noProof]));
  });

  it("builds every case's brief with the allowed set and the default in words", () => {
    for (const fixture of coordinatorCases) {
      const brief = briefOf(fixture);
      assert.include(brief, "You may choose any of:", fixture.id);
      assert.include(brief, "Default next stage:", fixture.id);
      assert.include(brief, "Proof on the current commit", fixture.id);
    }
  });
});
