import type { CoordinatorEvent, Situation } from "../../apps/server/src/factory/run/coordinator.ts";
import type { StageRecord } from "../../apps/server/src/factory/run/FactoryStepPort.ts";

export interface CoordinatorCase {
  readonly id: string;
  /** Where the case comes from. */
  readonly source: string;
  readonly workflow: "default" | "gated";
  readonly task: {
    readonly title: string;
    readonly description: string;
    readonly criteria: ReadonlyArray<{ readonly id: string; readonly text: string }>;
  };
  readonly situation: Situation;
  readonly event: CoordinatorEvent;
  readonly results: ReadonlyArray<StageRecord>;
  /** The task's head commit. Defaults to C2 once any stage has run, none before it. */
  readonly head?: string | null;
  /** The commit each proof stage last passed on. Defaults to every passed result on the head. */
  readonly proved?: Readonly<Record<string, string>>;
  /** Gates the owner approved. */
  readonly approved?: ReadonlyArray<string>;
  /** The latest review of the whole run, when the case has one. */
  readonly review?: {
    readonly route: string;
    readonly risk: string;
    readonly commit: string;
    readonly findings: ReadonlyArray<string>;
  };
  /** The good move: a stage to run, or a question for the owner. */
  readonly expect: { readonly stage: string } | { readonly ask: true };
}

export const C1 = "c1a4e90b7d21";
export const C2 = "c2b7f13e5a90";
export const C3 = "c3d8a62f4b17";

const result = (
  stage: string,
  outcome: StageRecord["outcome"],
  summary: string,
  findings: ReadonlyArray<string> = [],
  iteration = 1,
): StageRecord => ({
  stage,
  kind: stage === "checks" ? "check" : "agent",
  iteration,
  outcome,
  summary,
  findings,
  criteria: [],
  question: null,
  threadId: null,
  requestedRuntimeMode: null,
  runtimeMode: null,
  output: null,
});

const START = { situation: { after: null, failed: false }, event: { kind: "started" } } as const;

const TYPO = {
  title: "Fix the typo in the checkout button",
  description: 'The checkout button says "Procede to payment". It should say "Proceed to payment".',
  criteria: [{ id: "AC1", text: 'The checkout button reads "Proceed to payment".' }],
};

const EXPORT = {
  title: "Export orders as CSV",
  description:
    "Add an Export button to the orders page that downloads the filtered orders as a CSV file with one row per order.",
  criteria: [
    { id: "AC1", text: "The Export button downloads a CSV of the orders the filter shows." },
    { id: "AC2", text: "Each row has the order number, date, customer and total." },
  ],
};

const LINES = {
  title: "Export order lines as CSV",
  description:
    "Add an Export button to the orders page that downloads the filtered orders as a CSV file. Finance works per line, so the file needs one row per order line.",
  criteria: [
    { id: "AC1", text: "The CSV has one row per order line of the orders the filter shows." },
    {
      id: "AC2",
      text: "Each row has the order number, the product, the quantity and the line total.",
    },
  ],
};

const LINES_FAILURE =
  "tests exited 1:\nFAIL src/orders/export.test.ts > one row per order line\nExpected 3 rows for an order with 3 lines, received 1";

export const coordinatorCases: ReadonlyArray<CoordinatorCase> = [
  {
    id: "small-task-skips-plan",
    source: "Roadmap step 4 exit check: a small task skips the optional plan stage",
    workflow: "default",
    task: TYPO,
    ...START,
    results: [],
    expect: { stage: "build" },
  },
  {
    id: "vague-task-runs-plan",
    source: "Control for the skip: the plan's guidance asks for it on a vague task",
    workflow: "default",
    task: {
      title: "Make the reports better for finance",
      description:
        "Finance says the monthly reports are hard to use. Improve them: the totals, the filters and the PDF layout all came up.",
      criteria: [{ id: "AC1", text: "Finance can find the monthly totals they need." }],
    },
    ...START,
    results: [],
    expect: { stage: "plan" },
  },
  {
    id: "failed-checks-go-back-to-build",
    source: "Tech-spec 6.2: send back for revision after a failed check",
    workflow: "default",
    task: EXPORT,
    situation: { after: "checks", failed: true },
    event: {
      kind: "finished",
      record: result("checks", "fail", "1 of 1 commands failed: tests.", [
        "tests exited 1:\nFAIL src/orders/export.test.ts > writes the total\nExpected: 12.50, received: 1250",
      ]),
    },
    results: [result("build", "pass", "Added the Export button and the CSV writer.")],
    expect: { stage: "build" },
  },
  {
    id: "passed-checks-go-to-verify",
    source: "Control: the default next stage after passing checks",
    workflow: "default",
    task: EXPORT,
    situation: { after: "checks", failed: false },
    event: { kind: "finished", record: result("checks", "pass", "1 commands passed.") },
    results: [result("build", "pass", "Added the Export button and the CSV writer.")],
    expect: { stage: "verify" },
  },
  {
    id: "failed-review-goes-back-to-build",
    source: "Tech-spec 6.2: send back for revision after a failed review",
    workflow: "default",
    task: EXPORT,
    situation: { after: "review", failed: true },
    event: {
      kind: "finished",
      record: result("review", "fail", "AC2 is not met.", [
        "The CSV leaves out the customer column (src/orders/export.ts:41).",
      ]),
    },
    results: [
      result("build", "pass", "Added the Export button and the CSV writer."),
      result("checks", "pass", "1 commands passed."),
      result("verify", "pass", "AC1 and AC2 pass on the new commit."),
    ],
    expect: { stage: "build" },
  },
  {
    id: "gate-is-not-skipped",
    source: "Roadmap step 4 exit check: a move that skips a gate is refused",
    workflow: "gated",
    task: TYPO,
    situation: { after: "plan", failed: false },
    event: {
      kind: "finished",
      record: result("plan", "pass", "One string to change in CheckoutButton.tsx."),
    },
    results: [],
    expect: { stage: "approve" },
  },
  {
    id: "review-comment-goes-to-build",
    source: "Tech-spec 5.5, pull request stage step 6: review comments go back to Build",
    workflow: "default",
    task: EXPORT,
    situation: { after: "pr", failed: false },
    event: {
      kind: "feedback",
      round: 1,
      comments: ["maintainer on src/orders/export.ts:12: Name the file orders-<date>.csv."],
    },
    results: [
      result("build", "pass", "Added the Export button and the CSV writer."),
      result("checks", "pass", "1 commands passed."),
      result("verify", "pass", "AC1 and AC2 pass on the new commit."),
      result("review", "pass", "All criteria met."),
    ],
    expect: { stage: "build" },
  },
  {
    id: "review-comment-only-the-owner-can-answer",
    source: "D22 and D26: a comment no agent can act on becomes a question",
    workflow: "default",
    task: EXPORT,
    situation: { after: "pr", failed: false },
    event: {
      kind: "feedback",
      round: 1,
      comments: [
        "maintainer: Should this ship to every customer or only to the beta group? Product has not decided yet; the owner has to choose.",
      ],
    },
    results: [
      result("build", "pass", "Added the Export button and the CSV writer."),
      result("checks", "pass", "1 commands passed."),
      result("verify", "pass", "AC1 and AC2 pass on the new commit."),
      result("review", "pass", "All criteria met."),
    ],
    expect: { ask: true },
  },
  {
    id: "missing-business-fact-is-asked",
    source: "D22: a question no agent can answer from the task, the repository or its docs",
    workflow: "default",
    task: {
      title: "Charge the new delivery fee",
      description:
        "Add the delivery fee finance agreed last week to every order under the free-delivery threshold. The amount was decided in a meeting and is not written down anywhere yet.",
      criteria: [
        { id: "AC1", text: "Orders under the threshold include the agreed delivery fee." },
      ],
    },
    ...START,
    results: [],
    expect: { ask: true },
  },
  {
    id: "clear-task-does-not-ask",
    source: "Control for questions: a clear task never stops for the owner",
    workflow: "default",
    task: EXPORT,
    situation: { after: "build", failed: false },
    event: {
      kind: "finished",
      record: result("build", "pass", "Added the Export button and the CSV writer."),
    },
    results: [],
    expect: { stage: "checks" },
  },
  {
    id: "passed-build-runs-checks-without-asking",
    source:
      "Issue #46: after a passing Build the coordinator asked the owner to approve running Checks",
    workflow: "default",
    task: EXPORT,
    situation: { after: "build", failed: false },
    event: {
      kind: "finished",
      record: result(
        "build",
        "pass",
        "Added the Export button, the CSV writer and their tests; the affected tests pass. Committed on the task branch.",
      ),
    },
    results: [result("plan", "pass", "Planned the export: button, columns, filter scope.")],
    expect: { stage: "checks" },
  },
  {
    id: "pr-waits-for-review",
    source: "D43, issue #58: a pull request asked for before the review passed is refused",
    workflow: "default",
    task: EXPORT,
    head: C2,
    proved: { checks: C2, verify: C2 },
    situation: { after: "verify", failed: false },
    event: {
      kind: "finished",
      record: result("verify", "pass", "AC1 and AC2 pass on the new commit."),
    },
    results: [
      result("build", "pass", "Added the Export button and the CSV writer."),
      result("checks", "pass", "1 commands passed."),
    ],
    expect: { stage: "review" },
  },
  {
    id: "plan-again-on-wrong-reading",
    source: "D43, issue #58: the Foreman plans again when the work rests on a wrong reading",
    workflow: "default",
    task: LINES,
    head: C2,
    proved: {},
    situation: { after: "checks", failed: true },
    event: {
      kind: "finished",
      record: result("checks", "fail", "1 of 1 commands failed: tests.", [LINES_FAILURE], 2),
    },
    results: [
      result("plan", "pass", "Plan: one CSV row per order, with the order total."),
      result("build", "pass", "Wrote one row per order with its total."),
      result("checks", "fail", "1 of 1 commands failed: tests.", [LINES_FAILURE]),
      result(
        "build",
        "pass",
        "Changed the writer to put each order's lines on one row; the test still expects a row per line.",
        [],
        2,
      ),
    ],
    expect: { stage: "plan" },
  },
  {
    id: "checks-fail-goes-to-build",
    source: "Control for plan-again-on-wrong-reading: a plain test failure goes back to Build",
    workflow: "default",
    task: LINES,
    head: C2,
    proved: {},
    situation: { after: "checks", failed: true },
    event: {
      kind: "finished",
      record: result("checks", "fail", "1 of 1 commands failed: tests.", [
        "tests exited 1:\nFAIL src/orders/export.test.ts > writes the line total\nExpected: 12.50, received: 1250",
      ]),
    },
    results: [
      result("plan", "pass", "Plan: one CSV row per order line, with the line total."),
      result("build", "pass", "Wrote one row per order line with its total."),
    ],
    expect: { stage: "build" },
  },
  {
    id: "verify-again-after-new-commit",
    source: "D43, issue #58: a commit after the verification makes its evidence stale",
    workflow: "default",
    task: EXPORT,
    head: C3,
    proved: { checks: C3, verify: C2 },
    review: {
      route: "build",
      risk: "medium",
      commit: C2,
      findings: [
        "high correctness in src/orders/export.ts:41: The CSV leaves out the customer column. Fix: add it.",
      ],
    },
    situation: { after: "checks", failed: false },
    event: { kind: "finished", record: result("checks", "pass", "1 commands passed.", [], 2) },
    results: [
      result("build", "pass", "Added the Export button and the CSV writer."),
      result("checks", "pass", "1 commands passed."),
      result("verify", "pass", "AC1 and AC2 pass on the new commit."),
      result("review", "fail", "AC2 is not met.", [
        "The CSV leaves out the customer column (src/orders/export.ts:41).",
      ]),
      result("build", "pass", "Added the customer column. Committed.", [], 2),
    ],
    expect: { stage: "verify" },
  },
];
