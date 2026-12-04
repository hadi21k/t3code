import { describe, expect, it } from "vite-plus/test";

import { factoryReviewUpgrade } from "./factoryReviewUpgrade.logic";

const oldWorkflow = `# The starter's flow.
start: build
stages:
  build:
    kind: agent
    agent: builder
    next: [verify]
  verify:
    kind: agent
    agent: verifier
    criteria: required
    next: [review]
  # Reads the whole change.
  review:
    kind: agent
    agent: reviewer
    interactionMode: plan
    inputs: [checks]
    criteria: required
    next: [pr]
  pr:
    kind: pr
`;
const project = "# Project\nrunsOn: local\n";
const filesOf = (workflow: string, projectText = project) => [
  { path: "factory.yaml", content: projectText },
  { path: "workflows/default.yaml", content: workflow },
];

describe("factoryReviewUpgrade", () => {
  it("offers the upgrade to an older setup and writes both files", () => {
    const changes = factoryReviewUpgrade(filesOf(oldWorkflow));
    expect(changes?.map((change) => change.path)).toEqual([
      "workflows/default.yaml",
      "factory.yaml",
    ]);
    const workflow = changes?.[0]?.content ?? "";
    expect(workflow).toContain("review: true");
    expect(workflow).not.toContain("interactionMode");
    expect(workflow).toContain("inputs: [checks]");
    expect(workflow).toContain("# Reads the whole change.");
    expect(workflow).toContain("# The starter's flow.");
    const settings = changes?.[1]?.content ?? "";
    expect(settings).toContain("# Project");
    expect(settings).toContain("claude-sonnet-5-5");
    expect(settings).toContain("claude-opus-5-5");
    expect(settings).toContain("effort: high");
  });

  it("marks only the stage named review, not the verifier that also holds criteria", () => {
    const changes = factoryReviewUpgrade(filesOf(oldWorkflow));
    expect(changes?.[0]?.content.match(/review: true/g)).toHaveLength(1);
    expect(changes?.[0]?.content).toMatch(/review:\n {4}kind: agent[^]*review: true/);
  });

  it("leaves a review block the project already has", () => {
    const held = `${project}review:\n  models:\n    low: {instanceId: codex, model: x}\n`;
    const changes = factoryReviewUpgrade(filesOf(oldWorkflow, held));
    expect(changes?.map((change) => change.path)).toEqual(["workflows/default.yaml"]);
  });

  it("offers nothing once a stage reviews the whole run", () => {
    const done = oldWorkflow.replace("    interactionMode: plan\n", "    review: true\n");
    expect(factoryReviewUpgrade(filesOf(done))).toBeNull();
  });

  it("offers nothing to a setup with no reviewing stage", () => {
    const none = "start: build\nstages:\n  build:\n    kind: agent\n    agent: builder\n";
    expect(factoryReviewUpgrade(filesOf(none))).toBeNull();
  });
});
