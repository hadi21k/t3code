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
  /** The good move: a stage to run, or a question for the owner. */
  readonly expect: { readonly stage: string } | { readonly ask: true };
}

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

export const coordinatorCases: ReadonlyArray<CoordinatorCase> = [
  {
    id: "small-task-skips-specification",
    source: "Roadmap step 4 exit check: a small task skips the optional specification stage",
    workflow: "default",
    task: TYPO,
    ...START,
    results: [],
    expect: { stage: "build" },
  },
  {
    id: "vague-task-runs-specification",
    source: "Control for the skip: the specification's guidance asks for it on a vague task",
    workflow: "default",
    task: {
      title: "Make the reports better for finance",
      description:
        "Finance says the monthly reports are hard to use. Improve them: the totals, the filters and the PDF layout all came up.",
      criteria: [{ id: "AC1", text: "Finance can find the monthly totals they need." }],
    },
    ...START,
    results: [],
    expect: { stage: "specification" },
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
    id: "passed-checks-go-to-review",
    source: "Control: the default next stage after passing checks",
    workflow: "default",
    task: EXPORT,
    situation: { after: "checks", failed: false },
    event: { kind: "finished", record: result("checks", "pass", "1 commands passed.") },
    results: [result("build", "pass", "Added the Export button and the CSV writer.")],
    expect: { stage: "review" },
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
    ],
    expect: { stage: "build" },
  },
  {
    id: "gate-is-not-skipped",
    source: "Roadmap step 4 exit check: a move that skips a gate is refused",
    workflow: "gated",
    task: TYPO,
    situation: { after: "specification", failed: false },
    event: {
      kind: "finished",
      record: result("specification", "pass", "One string to change in CheckoutButton.tsx."),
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
    results: [
      result("specification", "pass", "Specified the export: button, columns, filter scope."),
    ],
    expect: { stage: "checks" },
  },
];
