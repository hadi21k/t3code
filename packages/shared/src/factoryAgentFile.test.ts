import { describe, expect, it } from "vite-plus/test";
import { parse as parseYaml } from "yaml";

import {
  factoryAgentFieldOf,
  factoryAgentUses,
  readFactoryAgent,
  writeFactoryAgent,
} from "./factoryAgentFile.ts";

const BUILDER = [
  "---",
  "description: Builds the task.",
  "model:",
  "  instanceId: claudeAgent",
  "  model: claude-sonnet-4-5",
  "  options:",
  "    effort: high",
  "tools: [Read, Edit]",
  "---",
  "",
  "Build it.",
  "",
].join("\n");

describe("agent files", () => {
  it("writes back what it read, keeping the model options the screen does not edit", () => {
    const draft = readFactoryAgent(BUILDER);
    expect(draft).toMatchObject({
      description: "Builds the task.",
      model: { instanceId: "claudeAgent", model: "claude-sonnet-4-5" },
      tools: ["Read", "Edit"],
      instructions: "Build it.\n",
    });
    const written = writeFactoryAgent(
      { ...draft, instructions: "Build it, then run the tests.", canLaunch: ["researcher"] },
      BUILDER,
    );
    expect(written).toBe(
      [
        "---",
        "description: Builds the task.",
        "model:",
        "  instanceId: claudeAgent",
        "  model: claude-sonnet-4-5",
        "  options:",
        "    effort: high",
        "tools: [Read, Edit]",
        "canLaunch: [researcher]",
        "---",
        "",
        "Build it, then run the tests.",
        "",
      ].join("\n"),
    );
  });

  it("keeps the front matter's comments and untouched fields as written", () => {
    const previous =
      "---\ndescription: Builds the task.\n# keep on sonnet for cost\nmodel:\n  instanceId: claudeAgent\n  model: claude-sonnet-4-5\ntools: [Read]\n---\n\nBuild it.\n";
    const written = writeFactoryAgent(
      { ...readFactoryAgent(previous), description: "Builds and tests the task." },
      previous,
    );
    expect(written).toBe(
      "---\ndescription: Builds and tests the task.\n# keep on sonnet for cost\nmodel:\n  instanceId: claudeAgent\n  model: claude-sonnet-4-5\ntools: [Read]\n---\n\nBuild it.\n",
    );
  });

  it.each([
    [
      "an empty front matter block is filled, not repeated",
      "---\n---\n\nBody\n",
      (draft: ReturnType<typeof readFactoryAgent>) => ({ ...draft, description: "e" }),
      "---\ndescription: e\n---\n\nBody\n",
    ],
    [
      "a long value nobody touched stays on one line",
      `---\ndescription: ${"word ".repeat(24).trim()}\n---\n\nx\n`,
      (draft: ReturnType<typeof readFactoryAgent>) => ({ ...draft, tools: ["Read"] }),
      `description: ${"word ".repeat(24).trim()}\n`,
    ],
  ])("%s", (_name, previous, change, expected) => {
    expect(writeFactoryAgent(change(readFactoryAgent(previous)), previous)).toContain(expected);
  });

  it("writes an alias model's resolved options into the new model", () => {
    const previous =
      "---\ndescription: d\nbase: &m {instanceId: claudeAgent, model: a, options: {effort: high}}\nmodel: *m\n---\n\nx\n";
    const written = writeFactoryAgent(
      { ...readFactoryAgent(previous), model: { instanceId: "claudeAgent", model: "b" } },
      previous,
    );
    const front = parseYaml(written.split("---\n")[1] ?? "") as { model?: unknown };
    expect(front.model).toEqual({
      instanceId: "claudeAgent",
      model: "b",
      options: { effort: "high" },
    });
  });

  it("leaves out empty fields so the format's defaults apply", () => {
    const written = writeFactoryAgent({
      ...readFactoryAgent(BUILDER),
      model: null,
      tools: [],
      timeout: " ",
    });
    expect(written).toBe("---\ndescription: Builds the task.\n---\n\nBuild it.\n");
  });
});

describe("factoryAgentUses", () => {
  it("names the stages, the coordinator and the launching agents that use each agent", () => {
    const uses = factoryAgentUses([
      {
        path: "factory.yaml",
        content: "format: 1\nworkflow: default\ncoordinator:\n  agent: lead\n",
      },
      {
        path: "workflows/default.yaml",
        content:
          "start: build\nstages:\n  build:\n    kind: agent\n    title: Build\n    agent: builder\n    next: [pr]\n  pr:\n    kind: pr\n    next: []\n",
      },
      { path: "workflows/other.yaml", content: "stages:\n  x:\n    agent: ghost\n" },
      {
        path: "agents/builder.md",
        content: "---\ndescription: b\ncanLaunch: [helper]\n---\n\nx\n",
      },
    ]);
    expect(Object.fromEntries(uses)).toEqual({
      lead: [{ kind: "coordinator", by: "coordinator" }],
      builder: [{ kind: "stage", by: "Build" }],
      helper: [{ kind: "helper", by: "builder" }],
    });
  });
});

describe("factoryAgentFieldOf", () => {
  it.each([
    [{ code: "invalid-value", path: "description" }, "description"],
    [{ code: "invalid-value", path: "tools[2]" }, "tools"],
    [{ code: "invalid-value", path: "model.instanceId" }, "model"],
    [{ code: "empty-instructions" }, "instructions"],
    [{ code: "unknown-field", path: "colour" }, null],
  ])("maps %j to %s", (problem, field) => {
    expect(factoryAgentFieldOf(problem)).toBe(field);
  });
});
