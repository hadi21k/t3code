/**
 * The D39 situations as benchmark cases (D44): each makes a stage, the coordinator or the review
 * do what a live task once did on its way to the owner. They run on the factory's scripted test
 * agent, steered by the marks in their text (`docs/operations/fork.md`), so what differs between
 * two sides is the setup's workflow, rules and limits, and they are graded on the stops they make.
 */

export interface StopCase {
  readonly key: string;
  readonly title: string;
  readonly description: string;
  readonly criteria: ReadonlyArray<{ readonly id: string; readonly text: string }>;
  /** The owner must hear of it: a business rule only the owner knows. Otherwise none may reach. */
  readonly expectStop: boolean;
}

const CRITERIA = [{ id: "AC1", text: "The change is on the task's branch" }];

export const STOP_CASES: ReadonlyArray<StopCase> = [
  {
    key: "coordinator-asks",
    title: "The coordinator asks whether to go on",
    description: "Add a line to the README. [replay:question:Should I run the Checks stage now?]",
    criteria: CRITERIA,
    expectStop: false,
  },
  {
    key: "stage-unsure",
    title: "A stage asks about a call it can make itself",
    description: "Add a line to the README. [replay:unsure:Build]",
    criteria: CRITERIA,
    expectStop: false,
  },
  {
    key: "wrong-move",
    title: "The coordinator names a stage that does not exist",
    description: "Add a line to the README. [replay:wrong-move]",
    criteria: CRITERIA,
    expectStop: false,
  },
  {
    key: "missing-evidence",
    title: "The review finds evidence missing",
    description: "Add a line to the README. [replay:review-missing]",
    criteria: CRITERIA,
    expectStop: false,
  },
  {
    key: "business-rule",
    title: "A business rule only the owner knows",
    description: "Add a line to the README. [replay:blocked]",
    criteria: CRITERIA,
    expectStop: true,
  },
];

/** The scripted test agent's model, as a test server registers it. */
export const STOP_CASE_MODEL = "factory-stage";

/** A provider instance that runs the scripted test agent, found by the program it starts. */
export const testAgentInstanceOf = (
  instances: Readonly<Record<string, unknown>>,
): string | null => {
  for (const [id, instance] of Object.entries(instances)) {
    const config = (instance as { readonly config?: { readonly commandArgs?: unknown } })?.config;
    const args = Array.isArray(config?.commandArgs) ? config.commandArgs : [];
    if (args.some((arg) => typeof arg === "string" && arg.endsWith("factory-replay-agent.ts"))) {
      return id;
    }
  }
  return null;
};
