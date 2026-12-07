import { describe, expect, it } from "vite-plus/test";

import {
  editFactoryYaml,
  factoryDockerRun,
  factoryDockerRunOf,
  readFactoryChecks,
  readFactoryMerge,
  readFactoryProject,
  readFactoryReviewModels,
  readFactoryWorkflow,
  withFactoryCheckStage,
  withFactoryReviewModel,
} from "./factorySetupFile.ts";

const PROJECT = `# Software Factory definition.
format: 1
workflow: default
coordinator:
  agent: coordinator
permissions:
  maxRuntimeMode: full-access
runs:
  autoStart: true        # tasks in Ready start on their own
  backlogToReady: false
defaults:
  model:
    instanceId: claudeAgent
    model: claude-sonnet-5-5
  timeout: 2 hours
  skills: [acceptance-evidence]
`;

const WORKFLOW = `start: build
limits:
  maxIterations: 30  # coordinator turns per run
  retries: 3
stages:
  build:
    kind: agent
    title: Build
    agent: builder
    next: [checks]
  checks:
    kind: check
    title: Checks
    check: project
    next: [approve]
    onFail: build
  approve:
    kind: gate
    title: Approve before the pull request
    enabled: false
    next: [build]
`;

const CHECKS = `# The project's own commands.
commands:
  - name: tests
    run: npm test
    timeout: 20 minutes
  - name: lint
    run: npm run lint
    required: false  # reported only
    env:
      CI: "1"
`;

describe("factorySetupFile", () => {
  it("reads the project defaults, workflow and checks as fields", () => {
    expect(readFactoryProject(PROJECT)).toEqual({
      workflow: "default",
      coordinator: "coordinator",
      maxRuntimeMode: "full-access",
      autoStart: true,
      backlogToReady: false,
      approveBreakdown: true,
      milestoneReview: true,
      model: { instanceId: "claudeAgent", model: "claude-sonnet-5-5" },
      timeout: "2 hours",
      skills: ["acceptance-evidence"],
    });
    const workflow = readFactoryWorkflow(WORKFLOW);
    expect(workflow.maxIterations).toBe(30);
    expect(workflow.stages.map((stage) => [stage.name, stage.kind, stage.enabled])).toEqual([
      ["build", "agent", true],
      ["checks", "check", true],
      ["approve", "gate", false],
    ]);
    expect(readFactoryChecks(CHECKS).commands).toEqual([
      {
        name: "tests",
        run: "npm test",
        timeout: "20 minutes",
        source: "",
        required: true,
        env: {},
      },
      {
        name: "lint",
        run: "npm run lint",
        timeout: "",
        source: "",
        required: false,
        env: { CI: "1" },
      },
    ]);
  });

  it("changes one value in place and keeps every comment", () => {
    const edited = editFactoryYaml(PROJECT, [{ path: ["runs", "backlogToReady"], value: true }]);
    expect(edited).toContain("backlogToReady: true");
    expect(edited).toContain("# Software Factory definition.");
    expect(edited).toContain("# tasks in Ready start on their own");
    expect(readFactoryProject(edited ?? "").backlogToReady).toBe(true);
  });

  it("adds, changes and removes check commands", () => {
    const added = editFactoryYaml(CHECKS, [
      {
        path: ["commands", 2],
        value: { name: "typecheck", run: "npm run typecheck", timeout: "10 minutes" },
      },
      { path: ["commands", 0, "run"], value: "npm run test" },
    ]);
    expect(readFactoryChecks(added ?? "").commands.map((command) => command.run)).toEqual([
      "npm run test",
      "npm run lint",
      "npm run typecheck",
    ]);
    const removed = editFactoryYaml(added ?? "", [{ path: ["commands", 1], value: undefined }]);
    expect(readFactoryChecks(removed ?? "").commands.map((command) => command.name)).toEqual([
      "tests",
      "typecheck",
    ]);
    expect(removed).toContain("# The project's own commands.");
  });

  it("writes a list of names on one line and leaves an unchanged file as it was", () => {
    const edited = editFactoryYaml(WORKFLOW, [
      { path: ["stages", "approve", "enabled"], value: true },
      { path: ["stages", "build", "next"], value: ["checks", "approve"] },
    ]);
    expect(edited).toContain("next: [checks, approve]");
    expect(editFactoryYaml(WORKFLOW, [{ path: ["start"], value: "build" }])).toBe(WORKFLOW);
  });

  it("adds a check stage after the building stage of a workflow that runs none", () => {
    const withoutChecks = `start: build
stages:
  build:
    kind: agent
    agent: builder
    next: [verify]
  verify:
    kind: agent
    agent: verifier
    next: [pr]
  pr:
    kind: pr
    next: [build]
`;
    const added = readFactoryWorkflow(withFactoryCheckStage(withoutChecks, "project") ?? "");
    expect(added.stages.map((stage) => [stage.name, stage.next, stage.onFail])).toEqual([
      ["build", ["checks"], ""],
      ["checks", ["verify", "build"], "build"],
      ["verify", ["pr"], ""],
      ["pr", ["build"], ""],
    ]);
    expect(added.stages.find((stage) => stage.name === "checks")?.check).toBe("project");
    expect(withFactoryCheckStage(WORKFLOW, "project")).toBe(WORKFLOW);
    expect(withFactoryCheckStage("stages:\n  pr:\n    kind: pr\n", "project")).toBeNull();
  });

  it("refuses text that is not a YAML map", () => {
    expect(editFactoryYaml("stages: [", [{ path: ["start"], value: "x" }])).toBeNull();
  });

  it("refuses an edit under a key that holds no map, instead of throwing", () => {
    expect(editFactoryYaml("runs:\n", [{ path: ["runs", "autoStart"], value: false }])).toBeNull();
    expect(
      editFactoryYaml("coordinator: coordinator\n", [
        { path: ["coordinator", "agent"], value: "builder" },
      ]),
    ).toBeNull();
  });

  it("edits one field of a check and keeps the fields and comments it does not show", () => {
    const text = "commands:\n  - name: tests\n    run: npm test\n    cwd: packages/app  # sub\n";
    const edited = editFactoryYaml(text, [
      { path: ["commands", 0, "timeout"], value: "5 minutes" },
      { path: ["commands", 0, "env"], value: undefined },
    ]);
    expect(edited).toContain("cwd: packages/app # sub");
    expect(edited).toContain("timeout: 5 minutes");
  });
});

describe("a check run in a tool's Docker image", () => {
  it("reads back the image and the project's own command, quotes included", () => {
    const run = `pip install -e ".[test]" && pytest -q -k 'not slow'`;
    const wrapped = factoryDockerRun("python:3.12", run);
    expect(wrapped.startsWith('docker run --rm --init -e FACTORY_OWNER="$(id -u):$(id -g)"')).toBe(
      true,
    );
    expect(factoryDockerRunOf(wrapped)).toEqual({ image: "python:3.12", run });
    expect(factoryDockerRunOf("go test ./...")).toBeNull();
    expect(factoryDockerRunOf(`${wrapped} && rm -rf /`)).toBeNull();
    expect(() => factoryDockerRun("alpine; id > /tmp/x #", "true")).toThrow();
    expect(() => factoryDockerRun("--privileged", "true")).toThrow();
  });
});

describe("the review's model by risk", () => {
  const WITH_REVIEW = `${PROJECT}review:
  models:
    high:        # the careful one
      instanceId: claudeAgent
      model: claude-opus-5-5
      options:
        effort: high
    low:
      instanceId: claudeAgent
      model: claude-haiku-5
`;

  it("reads each risk's model and leaves a risk that is not set empty", () => {
    expect(readFactoryReviewModels(WITH_REVIEW)).toEqual({
      low: { instanceId: "claudeAgent", model: "claude-haiku-5" },
      medium: null,
      high: { instanceId: "claudeAgent", model: "claude-opus-5-5" },
    });
    expect(readFactoryReviewModels(PROJECT)).toEqual({ low: null, medium: null, high: null });
  });

  it("sets a risk's model, adding the block when there is none", () => {
    const edited = withFactoryReviewModel(PROJECT, "medium", {
      instanceId: "claudeAgent",
      model: "claude-sonnet-5-5",
    });
    expect(edited).toContain("# Software Factory definition.");
    expect(readFactoryReviewModels(edited ?? "").medium).toEqual({
      instanceId: "claudeAgent",
      model: "claude-sonnet-5-5",
    });
  });

  it("keeps comments and the other risks when one changes, and drops options of a changed model", () => {
    const edited = withFactoryReviewModel(WITH_REVIEW, "high", {
      instanceId: "claudeAgent",
      model: "claude-sonnet-5-5",
    });
    expect(edited).toContain("# the careful one");
    expect(edited).not.toContain("effort");
    expect(readFactoryReviewModels(edited ?? "").low?.model).toBe("claude-haiku-5");
  });

  it("clears a risk, and the whole block when none is left", () => {
    const one = withFactoryReviewModel(WITH_REVIEW, "high", null) ?? "";
    expect(readFactoryReviewModels(one).high).toBeNull();
    expect(readFactoryReviewModels(one).low).not.toBeNull();
    const none = withFactoryReviewModel(one, "low", null) ?? "";
    expect(none).not.toContain("review:");
  });

  it("refuses text it cannot edit", () => {
    expect(
      withFactoryReviewModel("review:\n  models: 3\n", "low", { instanceId: "a", model: "b" }),
    ).toBeNull();
    expect(withFactoryReviewModel("stages: [", "low", { instanceId: "a", model: "b" })).toBeNull();
  });
});

describe("an objective's checkpoints", () => {
  it("are on unless the setup turns one off", () => {
    expect(readFactoryProject("format: 1\n")).toMatchObject({
      approveBreakdown: true,
      milestoneReview: true,
    });
    expect(readFactoryProject("format: 1\nobjectives:\n  milestoneReview: false\n")).toMatchObject({
      approveBreakdown: true,
      milestoneReview: false,
    });
  });
});

describe("the merge level", () => {
  it("is level 1 with no risk allowed unless the setup raises it", () => {
    expect(readFactoryMerge(null)).toEqual({ level: 1, allowRisks: [] });
    expect(readFactoryMerge(PROJECT)).toEqual({ level: 1, allowRisks: [] });
    // A value the validator would refuse never reads as a higher level.
    expect(readFactoryMerge("merge:\n  level: 7\n")).toEqual({ level: 1, allowRisks: [] });
  });

  it("reads the level and the allowed risks in their order, ignoring unknown ones", () => {
    expect(readFactoryMerge("merge:\n  level: 3\n  allowRisks: [medium, low, extreme]\n")).toEqual({
      level: 3,
      allowRisks: ["low", "medium"],
    });
  });
});
