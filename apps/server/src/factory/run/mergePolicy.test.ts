import { assert, describe, it } from "@effect/vitest";

import type { MergePolicy, PullRequestStanding } from "./FactoryStepPort.ts";
import {
  isCiDefinition,
  type MergeEvidence,
  mergeReadinessOf,
  mergeRecordOf,
  readinessSectionOf,
} from "./mergePolicy.ts";
import { mergeStateOf } from "./runView.ts";

const LEVEL_3_LOW: MergePolicy = { level: 3, allowRisks: ["low"] };

const STANDING: PullRequestStanding = {
  state: "open",
  head: "c2",
  ci: { state: "passed", names: [] },
  protection: "allowed",
  mergeCommit: null,
  at: "2026-12-01T10:00:00.000Z",
};

const EVIDENCE: MergeEvidence = {
  pushed: "c2",
  unproven: [],
  review: { commit: "c2", route: "pass", risk: "low", findings: [], missing: [] },
  verdicts: [
    { id: "AC1", verdict: "pass" },
    { id: "AC2", verdict: "pass" },
  ],
  criteria: ["AC1", "AC2"],
};

/** The one condition not met, with its cause; every other condition must be met. */
const onlyUnmet = (readiness: ReturnType<typeof mergeReadinessOf>) => {
  const open = readiness.checks.filter((check) => check.state !== "met");
  assert.strictEqual(readiness.ready, false);
  assert.strictEqual(open.length, 1, JSON.stringify(open));
  return open[0]!;
};

describe("mergeReadinessOf", () => {
  it("is ready when every condition holds, listing the six in order", () => {
    const readiness = mergeReadinessOf(LEVEL_3_LOW, STANDING, EVIDENCE);
    assert.strictEqual(readiness.ready, true);
    assert.strictEqual(readiness.commit, "c2");
    assert.deepStrictEqual(
      readiness.checks.map((check) => check.condition),
      ["ci", "proof", "evidence", "findings", "risk", "protection"],
    );
  });

  it("blocks on CI that failed, is still running, or never ran on the head", () => {
    const failed = onlyUnmet(
      mergeReadinessOf(
        LEVEL_3_LOW,
        { ...STANDING, ci: { state: "failed", names: ["tests"] } },
        EVIDENCE,
      ),
    );
    assert.deepStrictEqual(
      [failed.condition, failed.state, failed.cause, failed.names],
      ["ci", "unmet", "ci-failed", ["tests"]],
    );
    const running = onlyUnmet(
      mergeReadinessOf(
        LEVEL_3_LOW,
        { ...STANDING, ci: { state: "running", names: ["e2e"] } },
        EVIDENCE,
      ),
    );
    assert.deepStrictEqual([running.state, running.cause], ["waiting", "ci-running"]);
    const none = onlyUnmet(
      mergeReadinessOf(LEVEL_3_LOW, { ...STANDING, ci: { state: "none", names: [] } }, EVIDENCE),
    );
    assert.deepStrictEqual([none.condition, none.cause], ["ci", "ci-none"]);
  });

  it("blocks a change that rewrites its own CI, however green that CI is", () => {
    const changed = onlyUnmet(
      mergeReadinessOf(
        LEVEL_3_LOW,
        { ...STANDING, ciFiles: [".github/workflows/test.yml"] },
        EVIDENCE,
      ),
    );
    assert.deepStrictEqual(
      [changed.condition, changed.cause, changed.names],
      ["ci", "ci-changed", [".github/workflows/test.yml"]],
    );
    assert.deepStrictEqual(
      [
        ".github/workflows/ci.yml",
        ".github/actions/setup/action.yml",
        ".gitlab-ci.yml",
        ".circleci/config.yml",
        "Jenkinsfile",
        ".travis.yml",
        "appveyor.yml",
        "action.yml",
        "src/workflows/ci.ts",
        "docs/.github/workflows/x.yml",
      ].map(isCiDefinition),
      [true, true, true, true, true, true, true, true, false, false],
    );
  });

  it("blocks when checks, verification or review did not pass on that exact commit", () => {
    const stale = onlyUnmet(
      mergeReadinessOf(LEVEL_3_LOW, STANDING, { ...EVIDENCE, unproven: ["Verify"] }),
    );
    assert.deepStrictEqual(
      [stale.condition, stale.cause, stale.names],
      ["proof", "proof-stale", ["Verify"]],
    );
    const older = onlyUnmet(
      mergeReadinessOf(LEVEL_3_LOW, STANDING, {
        ...EVIDENCE,
        review: { ...EVIDENCE.review!, commit: "c1" },
      }),
    );
    assert.deepStrictEqual([older.condition, older.cause], ["proof", "proof-stale"]);
    const sentBack = onlyUnmet(
      mergeReadinessOf(LEVEL_3_LOW, STANDING, {
        ...EVIDENCE,
        review: { ...EVIDENCE.review!, route: "builder" },
      }),
    );
    assert.deepStrictEqual([sentBack.condition, sentBack.cause], ["proof", "review-not-passed"]);
    // Someone else pushed to the branch: nothing the factory proved covers that head.
    const moved = onlyUnmet(
      mergeReadinessOf(
        LEVEL_3_LOW,
        { ...STANDING, head: "c9" },
        {
          ...EVIDENCE,
          review: { ...EVIDENCE.review!, commit: "c9" },
        },
      ),
    );
    assert.deepStrictEqual([moved.condition, moved.cause], ["proof", "head-moved"]);
  });

  it("blocks when evidence is missing for the policy or a criterion is not proven", () => {
    const missing = onlyUnmet(
      mergeReadinessOf(LEVEL_3_LOW, STANDING, {
        ...EVIDENCE,
        review: { ...EVIDENCE.review!, missing: ["AC2: a recording of the cart page"] },
      }),
    );
    assert.deepStrictEqual(
      [missing.condition, missing.cause, missing.names],
      ["evidence", "evidence-missing", ["AC2: a recording of the cart page"]],
    );
    const unproven = onlyUnmet(
      mergeReadinessOf(LEVEL_3_LOW, STANDING, {
        ...EVIDENCE,
        verdicts: [
          { id: "AC1", verdict: "pass" },
          { id: "AC2", verdict: "not-verified" },
        ],
      }),
    );
    assert.deepStrictEqual([unproven.condition, unproven.names], ["evidence", ["AC2"]]);
    // No verifier ran after the change: no criterion has a verdict, so none is proven.
    const noVerifier = onlyUnmet(
      mergeReadinessOf(LEVEL_3_LOW, STANDING, { ...EVIDENCE, verdicts: [] }),
    );
    assert.deepStrictEqual([noVerifier.condition, noVerifier.names], ["evidence", ["AC1", "AC2"]]);
  });

  it("blocks on a high-severity finding, and not on a lower one", () => {
    const finding = (severity: "low" | "medium" | "high") => ({
      severity,
      category: "correctness" as const,
      file: "cart.js",
      line: 3,
      text: `Tax rounds the wrong way (${severity})`,
      fix: "Round half up",
    });
    const high = onlyUnmet(
      mergeReadinessOf(LEVEL_3_LOW, STANDING, {
        ...EVIDENCE,
        review: { ...EVIDENCE.review!, findings: [finding("medium"), finding("high")] },
      }),
    );
    assert.deepStrictEqual(
      [high.condition, high.cause, high.names],
      ["findings", "high-finding", ["Tax rounds the wrong way (high)"]],
    );
    assert.strictEqual(
      mergeReadinessOf(LEVEL_3_LOW, STANDING, {
        ...EVIDENCE,
        review: { ...EVIDENCE.review!, findings: [finding("medium")] },
      }).ready,
      true,
    );
  });

  it("at level 3 blocks a risk class the project does not allow, and none is allowed by default", () => {
    const medium = onlyUnmet(
      mergeReadinessOf(LEVEL_3_LOW, STANDING, {
        ...EVIDENCE,
        review: { ...EVIDENCE.review!, risk: "medium" },
      }),
    );
    assert.deepStrictEqual(
      [medium.condition, medium.cause, medium.names],
      ["risk", "risk-not-allowed", ["medium"]],
    );
    const noneAllowed = onlyUnmet(
      mergeReadinessOf({ level: 3, allowRisks: [] }, STANDING, EVIDENCE),
    );
    assert.deepStrictEqual(
      [noneAllowed.condition, noneAllowed.cause],
      ["risk", "risk-not-allowed"],
    );
  });

  it("at level 2 reports the risk without needing an allowed class, since the owner merges", () => {
    const readiness = mergeReadinessOf({ level: 2, allowRisks: [] }, STANDING, {
      ...EVIDENCE,
      review: { ...EVIDENCE.review!, risk: "high" },
    });
    assert.strictEqual(readiness.ready, true);
    assert.strictEqual(readiness.risk, "high");
  });

  it("blocks when the repository's own branch rules do not allow the merge", () => {
    for (const [protection, cause] of [
      ["blocked", "protection-blocked"],
      ["conflict", "protection-conflict"],
      ["behind", "protection-behind"],
      ["draft", "protection-draft"],
      ["unknown", "protection-unknown"],
    ] as const) {
      const check = onlyUnmet(mergeReadinessOf(LEVEL_3_LOW, { ...STANDING, protection }, EVIDENCE));
      assert.deepStrictEqual([check.condition, check.cause], ["protection", cause]);
    }
  });

  it("with no review at all, nothing the review vouches for is met", () => {
    const readiness = mergeReadinessOf(LEVEL_3_LOW, STANDING, { ...EVIDENCE, review: null });
    assert.strictEqual(readiness.ready, false);
    assert.deepStrictEqual(
      readiness.checks.filter((check) => check.state !== "met").map((check) => check.cause),
      ["review-missing", "review-missing", "review-missing", "risk-unrated"],
    );
  });
});

describe("readinessSectionOf", () => {
  it("writes the report for the pull request in plain words, one row per condition", () => {
    const text = readinessSectionOf(
      mergeReadinessOf(
        LEVEL_3_LOW,
        { ...STANDING, ci: { state: "failed", names: ["tests"] } },
        EVIDENCE,
      ),
    ).join("\n");
    assert.include(text, "## Readiness to merge");
    assert.include(
      text,
      "| The repository's CI passed on the head commit | Not met (CI failed: tests) |",
    );
    assert.include(text, "| The reviewer's risk rating: low | Met |");
    assert.include(text, "Checked on `c2`.");
  });
});

describe("mergeRecordOf", () => {
  it("counts how the owner's decisions matched the report, merges, breaks, reverts and risks", () => {
    const record = mergeRecordOf([
      // Ready, and the owner merged it: a match.
      { taskId: "a", kind: "pr.merged", data: { level: 2, by: "owner", ready: true, risk: "low" } },
      // Not ready, and the owner merged it anyway: not a match.
      {
        taskId: "b",
        kind: "pr.merged",
        data: { level: 2, by: "owner", ready: false, risk: "medium" },
      },
      // Not ready, and the owner closed it: a match.
      { taskId: "c", kind: "pr.closed", data: { level: 2, ready: false, risk: "high" } },
      {
        taskId: "d",
        kind: "pr.merged",
        data: { level: 3, by: "factory", ready: true, risk: "low" },
      },
      { taskId: "d", kind: "merge.watched", data: { after: "broken", cause: "ci" } },
      { taskId: "d", kind: "merge.reverted", data: { merged: true } },
      // Level 1 has no report: not counted.
      { taskId: "e", kind: "pr.merged", data: { level: 1, by: "owner" } },
      { taskId: "f", kind: "pr.closed", data: {} },
    ]);
    assert.deepStrictEqual(record, {
      decided: 3,
      matched: 2,
      factoryMerges: 1,
      ownerMerges: 2,
      brokeAfter: 1,
      reverts: 1,
      risks: [
        { risk: "low", merged: 2, brokeAfter: 1, closed: 0 },
        { risk: "medium", merged: 1, brokeAfter: 0, closed: 0 },
        { risk: "high", merged: 0, brokeAfter: 0, closed: 1 },
      ],
    });
  });
});

describe("mergeStateOf", () => {
  it("reads the latest report, who merged, the base after it and the revert from the run", () => {
    const report = mergeReadinessOf(LEVEL_3_LOW, STANDING, EVIDENCE);
    assert.deepStrictEqual(
      mergeStateOf([
        { kind: "merge.readiness", data: { number: 7, ...report } },
        { kind: "pr.merged", data: { level: 3, by: "factory", commit: "m7" } },
        { kind: "merge.watching", data: {} },
        { kind: "merge.watched", data: { after: "broken", cause: "checks", names: ["tests"] } },
        {
          kind: "merge.reverted",
          data: { revert: 8, url: "https://forge.invalid/pull/8", merged: true },
        },
      ]),
      {
        readiness: report,
        merged: { by: "factory", commit: "m7" },
        after: "broken",
        unsure: null,
        broke: { cause: "checks", names: ["tests"] },
        revert: { number: 8, url: "https://forge.invalid/pull/8", merged: true },
      },
    );
  });

  it("says a watch stopped after the merge ended, not that it still watches", () => {
    const state = mergeStateOf([
      { kind: "pr.merged", data: { level: 3, by: "factory", commit: "m7" } },
      { kind: "merge.watching", data: {} },
      { kind: "merge.watched", data: { after: "unknown", unsure: "stopped" } },
    ]);
    assert.deepInclude(state, { after: "unknown", unsure: "stopped" });
  });

  it("is null at level 1, where the run never reports on readiness", () => {
    assert.isNull(mergeStateOf([{ kind: "pr.merged", data: { level: 1, by: "owner" } }]));
  });
});
