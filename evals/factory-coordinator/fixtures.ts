// A project's factory setup as a user would write it, with the starter's coordinator instructions.
// The brief, the move schema and the move checks are imported from the server.
import { factoryStarterFiles } from "../../apps/server/src/factory/factoryStarter.ts";
import {
  freezeDefinition,
  type FrozenDefinition,
} from "../../apps/server/src/factory/run/frozen.ts";

const AGENT = (description: string, extra = "") =>
  `---\ndescription: ${description}\n${extra}---\n\n${description}\n`;

/** The coordinator instructions every project starts with: the starter setup's agent file. */
export const COORDINATOR_INSTRUCTIONS = factoryStarterFiles({
  packageJson: null,
  rootFiles: new Set(),
})
  .find((file) => file.path === "agents/coordinator.md")!
  .content.replace(/^---\n[\s\S]*?\n---\n\n/, "")
  .trimEnd();

const WORKFLOW = [
  "start: specification",
  "stages:",
  "  specification:",
  "    kind: agent",
  "    title: Specification",
  "    agent: specification",
  "    optional: true",
  "    guidance: Run it when the task is vague, touches several parts of the code, or its acceptance criteria leave room for different readings. Skip it for a small, clearly described change.",
  "    next: [build]",
  "  build:\n    kind: agent\n    title: Build\n    agent: builder\n    inputs: [specification, checks, review]\n    next: [checks]",
  "  checks:\n    kind: check\n    title: Checks\n    check: project\n    next: [review, build]\n    onFail: build",
  "  review:\n    kind: agent\n    title: Review\n    agent: reviewer\n    interactionMode: plan\n    criteria: required\n    next: [pr, build]\n    onFail: build",
  "  pr:\n    kind: pr\n    title: Pull request\n    next: [build]",
  "",
].join("\n");

const FILES: Record<string, string> = {
  "factory.yaml": "format: 1\nworkflow: default\ncoordinator:\n  agent: coordinator\n",
  "workflows/default.yaml": WORKFLOW,
  "agents/specification.md": AGENT("Writes the specification.", "interactionMode: plan\n"),
  "agents/builder.md": AGENT("Builds the task."),
  "agents/reviewer.md": AGENT("Reviews read-only.", "interactionMode: plan\n"),
  "agents/coordinator.md": `---\ndescription: Picks the next move.\n---\n\n${COORDINATOR_INSTRUCTIONS}\n`,
  "checks/project.yaml": "commands:\n  - name: tests\n    run: pnpm test\n",
};

/** The same workflow with an approval gate after the specification. */
const GATED_FILES: Record<string, string> = {
  ...FILES,
  "workflows/default.yaml": WORKFLOW.replace(
    "    next: [build]\n  build:",
    "    next: [approve]\n  approve:\n    kind: gate\n    title: Approve the specification\n    onChanges: specification\n    next: [build]\n  build:",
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
