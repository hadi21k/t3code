// A project's factory setup as a user would write it, with the starter's Foreman instructions.
// The brief, the move schema and the move checks are imported from the server.
import { factoryStarterFiles } from "../../apps/server/src/factory/factoryStarter.ts";
import {
  freezeDefinition,
  type FrozenDefinition,
} from "../../apps/server/src/factory/run/frozen.ts";

const AGENT = (description: string, extra = "") =>
  `---\ndescription: ${description}\n${extra}---\n\n${description}\n`;

/** The Foreman instructions every project starts with: the starter setup's agent file. */
export const FOREMAN_INSTRUCTIONS = factoryStarterFiles({
  packageJson: null,
  rootFiles: new Set(),
})
  .find((file) => file.path === "agents/foreman.md")!
  .content.replace(/^---\n[\s\S]*?\n---\n\n/, "")
  .trimEnd();

const WORKFLOW = [
  "start: plan",
  "stages:",
  "  plan:",
  "    kind: agent",
  "    title: Plan",
  "    agent: planner",
  "    optional: true",
  "    guidance: Run it when the task is vague, touches several parts of the code, or its acceptance criteria leave room for different readings, and again when the work turns out to rest on a wrong reading. Skip it for a small, clearly described change.",
  "    next: [build]",
  "  build:\n    kind: agent\n    title: Build\n    agent: builder\n    inputs: [plan, checks, verify, review]\n    next: [checks]",
  "  checks:\n    kind: check\n    title: Checks\n    check: project\n    next: [verify, build]\n    onFail: build",
  "  verify:\n    kind: agent\n    title: Verify\n    agent: verifier\n    verify: after\n    criteria: required\n    next: [review, build]\n    onFail: build",
  "  review:\n    kind: agent\n    title: Review\n    agent: reviewer\n    review: true\n    criteria: required\n    next: [pr, build]\n    onFail: build",
  "  pr:\n    kind: pr\n    title: Pull request\n    next: [build]",
  "",
].join("\n");

const FILES: Record<string, string> = {
  "factory.yaml": "format: 1\nworkflow: default\ncoordinator:\n  agent: foreman\n",
  "workflows/default.yaml": WORKFLOW,
  "agents/planner.md": AGENT("Plans the task.", "interactionMode: plan\n"),
  "agents/builder.md": AGENT("Builds the task."),
  "agents/verifier.md": AGENT("Checks each criterion on the commit."),
  "agents/reviewer.md": AGENT("Reviews the whole run, read-only."),
  "agents/foreman.md": `---\ndescription: Picks the next stage.\n---\n\n${FOREMAN_INSTRUCTIONS}\n`,
  "checks/project.yaml": "commands:\n  - name: tests\n    run: pnpm test\n",
};

/** The same workflow with an approval gate after the plan. */
const GATED_FILES: Record<string, string> = {
  ...FILES,
  "workflows/default.yaml": WORKFLOW.replace(
    "    next: [build]\n  build:",
    "    next: [approve]\n  approve:\n    kind: gate\n    title: Approve the plan\n    onChanges: plan\n    next: [build]\n  build:",
  ),
};

const freeze = (files: Record<string, string>) =>
  freezeDefinition(
    Object.entries(files).map(([path, text]) => ({ path, bytes: new TextEncoder().encode(text) })),
  );

export const WORKFLOWS: Record<"default" | "gated", FrozenDefinition> = {
  default: freeze(FILES),
  gated: freeze(GATED_FILES),
};
