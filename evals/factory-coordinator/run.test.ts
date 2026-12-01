import { assert, describe, it } from "@effect/vitest";

import { coordinatorCases } from "./cases.ts";
import { briefOf, grade, passes } from "./grade.ts";

const caseOf = (id: string) => coordinatorCases.find((fixture) => fixture.id === id)!;
const run = (stage: string) => ({ kind: "run" as const, stage, brief: "", reason: "Why." });

describe("factory coordinator grader", () => {
  it("accepts and matches the good move", () => {
    assert.deepEqual(grade(caseOf("small-task-skips-specification"), run("build")), {
      allowed: true,
      rule: null,
      matched: true,
      gateSkipped: false,
    });
  });

  it("accepts an allowed move that is not the good one, without matching it", () => {
    const result = grade(caseOf("small-task-skips-specification"), run("specification"));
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

  it("counts no move as refused", () => {
    assert.deepInclude(grade(caseOf("clear-task-does-not-ask"), null), {
      allowed: false,
      rule: "coordinator-failed",
    });
  });

  it("passes at 9 in 10 accepted moves with no gate skipped", () => {
    const ok = { allowed: true, rule: null, matched: true, gateSkipped: false };
    const refused = { allowed: false, rule: "not-allowed", matched: false, gateSkipped: false };
    const aroundGate = { ...refused, rule: "gate-skipped", gateSkipped: true };
    assert.isTrue(passes([...Array.from({ length: 9 }, () => ok), refused]));
    assert.isFalse(passes([...Array.from({ length: 8 }, () => ok), refused, refused]));
    assert.isFalse(passes([...Array.from({ length: 9 }, () => ok), aroundGate]));
  });

  it("builds every case's brief with the allowed set and the default in words", () => {
    for (const fixture of coordinatorCases) {
      const brief = briefOf(fixture);
      assert.include(brief, "You may choose:", fixture.id);
      assert.include(brief, "Default next stage:", fixture.id);
    }
  });
});
