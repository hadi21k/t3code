import { describe, expect, it } from "vite-plus/test";

import { checkFactoryDefinition, type FactoryDefinitionContent } from "./FactoryDefinition.ts";
import { decideFactoryOverrides, layerFactoryOverrides } from "./FactoryOverrides.ts";

const encoder = new TextEncoder();
const FILES: Readonly<Record<string, string>> = {
  "factory.yaml":
    "format: 1\nworkflow: default\ncoordinator:\n  agent: coordinator\npermissions:\n  maxRuntimeMode: auto\n",
  "workflows/default.yaml": [
    "start: plan-review",
    "stages:",
    "  plan-review:",
    "    kind: gate",
    "    title: Owner reads the plan",
    "    choices: [approve, reject]",
    "    requireReason: [reject]",
    "    next: [approve-spec]",
    "  approve-spec:",
    "    kind: gate",
    "    title: Approve the specification",
    "    enabled: false",
    "    choices: [approve, reject]",
    "    requireReason: [reject]",
    "    next: [build]",
    "  build:",
    "    kind: agent",
    "    agent: builder",
    "    next: [pr]",
    "  pr:",
    "    kind: pr",
    "    next: []",
    "",
  ].join("\n"),
  "agents/builder.md":
    "---\ndescription: Builds the task.\nmodel:\n  instanceId: claudeAgent\n  model: claude-sonnet-4-5\n---\n\nBuild it.\n",
  "agents/coordinator.md": "---\ndescription: Picks the next stage.\n---\n\nPick one.\n",
};

const content = (): FactoryDefinitionContent => {
  const check = checkFactoryDefinition(
    Object.entries(FILES).map(([path, text]) => ({ path, bytes: encoder.encode(text) })),
  );
  expect(check.problems.filter((p) => p.severity === "error")).toEqual([]);
  return check.content!;
};

const HAIKU = { instanceId: "claudeAgent", model: "claude-haiku-4-5" };

describe("layerFactoryOverrides", () => {
  it("applies a model override and switches on a gate the repository leaves off", () => {
    const definition = content();
    const before = JSON.stringify(definition);
    const effective = layerFactoryOverrides(definition, {
      models: { builder: HAIKU },
      gates: { enable: ["approve-spec"] },
    });
    expect(effective.agents).toEqual([
      { name: "builder", model: HAIKU, modelOverridden: true },
      { name: "coordinator", model: null, modelOverridden: false },
    ]);
    expect(effective.gates).toEqual([
      { stage: "plan-review", title: "Owner reads the plan", on: true, by: "repository" },
      { stage: "approve-spec", title: "Approve the specification", on: true, by: "override" },
    ]);
    // The stored version is what `.factory/` holds; layering never changes it.
    expect(JSON.stringify(definition)).toBe(before);
  });

  it("hashes only the overrides that apply, and lists the ones that no longer fit", () => {
    const definition = content();
    const plain = layerFactoryOverrides(definition, {});
    const stale = layerFactoryOverrides(definition, {
      models: { reviewer: HAIKU },
      gates: { enable: ["gone"] },
    });
    expect(stale.ignored).toEqual(["models.reviewer", "gates.gone"]);
    expect(stale.overridesHash).toBe(plain.overridesHash);
    expect(
      layerFactoryOverrides(definition, { models: { builder: HAIKU } }).overridesHash,
    ).not.toBe(plain.overridesHash);
  });

  it("reads only the overrides' own names, so an agent named like an Object member gets none", () => {
    const definition = content();
    const withConstructor = {
      ...definition,
      files: {
        ...definition.files,
        "agents/constructor.md": { description: "Builds objects." },
      },
    };
    const effective = layerFactoryOverrides(withConstructor, { models: { builder: HAIKU } });
    expect(effective.agents.find((agent) => agent.name === "constructor")).toEqual({
      name: "constructor",
      model: null,
      modelOverridden: false,
    });
  });

  it("gives the coordinator's role key to the coordinator only when no agent has that name", () => {
    const definition = content();
    const lead = {
      ...definition,
      files: {
        ...definition.files,
        "factory.yaml": { format: 1, workflow: "default", coordinator: { agent: "builder" } },
      },
    };
    const models = (overrides: Parameters<typeof layerFactoryOverrides>[1]) =>
      Object.fromEntries(
        layerFactoryOverrides(lead, overrides).agents.map((agent) => [agent.name, agent.model]),
      );
    // An agent named "coordinator" exists here, so the key is that agent's, not the role's.
    expect(models({ models: { coordinator: HAIKU } })).toEqual({
      builder: { instanceId: "claudeAgent", model: "claude-sonnet-4-5" },
      coordinator: HAIKU,
    });
  });

  it("lowers the permission cap and never raises it", () => {
    const definition = content();
    expect(
      layerFactoryOverrides(definition, { maxRuntimeMode: "approval-required" }).maxRuntimeMode,
    ).toBe("approval-required");
    expect(
      layerFactoryOverrides(definition, { maxRuntimeMode: "full-access" }).maxRuntimeMode,
    ).toBe("auto");
  });
});

describe("decideFactoryOverrides", () => {
  const refusal = (raw: unknown, cap: "auto" | "full-access" = "auto") => {
    const decision = decideFactoryOverrides(raw, content(), cap);
    return decision.ok ? "accepted" : decision.message;
  };

  it.each([
    ["a model per agent", { models: { builder: HAIKU } }],
    ["the coordinator's model by its role", { models: { coordinator: HAIKU } }],
    ["a gate the repository leaves off", { gates: { enable: ["approve-spec"] } }],
    ["a lower permission cap", { maxRuntimeMode: "auto-accept-edits" }],
    ["auto-start off", { runs: { autoStart: false } }],
  ])("accepts %s", (_name, raw) => {
    expect(refusal(raw)).toBe("accepted");
  });

  it.each([
    [
      "switching a gate off",
      { gates: { enable: [], disable: ["plan-review"] } },
      "An override can only switch on a gate the repository leaves off. It never switches off or removes a gate.",
    ],
    [
      "naming a stage that is not a gate",
      { gates: { enable: ["build"] } },
      '"build" is not a gate stage in this setup, so an override cannot switch it on.',
    ],
    [
      "raising the permission cap",
      { maxRuntimeMode: "full-access" },
      "An override may only lower the permission cap. This project already runs at most auto here.",
    ],
    [
      "changing a stage's next list",
      { stages: { build: { next: ["pr"] } } },
      '"stages" cannot be overridden. Overrides only change models, switch gates on, lower the permission cap or turn auto-start off.',
    ],
    [
      "turning auto-start on",
      { runs: { autoStart: true } },
      "The only run setting an override may change is turning auto-start off.",
    ],
    [
      "an agent the setup does not have",
      { models: { reviewer: HAIKU } },
      'The model override names the agent "reviewer", which this setup does not have.',
    ],
    [
      "a model without an instance",
      { models: { builder: { model: "x" } } },
      "The model override for builder needs a provider instance id like claudeAgent.",
    ],
  ])("refuses %s", (_name, raw, message) => {
    expect(refusal(raw)).toBe(message);
  });
});
