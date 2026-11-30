// @effect-diagnostics nodeBuiltinImport:off - the layering is a pure, synchronous function.
import * as NodeCrypto from "node:crypto";

import { type FactoryEffectiveSetup, FactoryOverrides, type RuntimeMode } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import type { FactoryDefinitionContent } from "./FactoryDefinition.ts";

/** Lowest first: an override may only move down this list. */
const MODE_ORDER: ReadonlyArray<RuntimeMode> = [
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
];
const INSTANCE = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/;
const AGENT_FILE = /^agents\/([a-z][a-z0-9-]{0,39})\.md$/;

type Json = FactoryEffectiveSetup["agents"][number]["model"];

const isObj = (value: unknown): value is { readonly [key: string]: unknown } =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const lowerOf = (a: RuntimeMode, b: RuntimeMode) =>
  MODE_ORDER.indexOf(a) <= MODE_ORDER.indexOf(b) ? a : b;

interface DefinitionFacts {
  readonly agents: ReadonlyMap<string, Json>;
  readonly coordinator: string | null;
  readonly gates: ReadonlyArray<{
    readonly stage: string;
    readonly title: string;
    readonly enabled: boolean;
  }>;
}

/** The parts of a stored version that overrides touch. */
function factsOf(content: FactoryDefinitionContent): DefinitionFacts {
  const agents = new Map<string, Json>();
  for (const [path, data] of Object.entries(content.files)) {
    const match = AGENT_FILE.exec(path);
    if (match === null || match[1] === undefined) continue;
    agents.set(match[1], isObj(data) && data.model !== undefined ? (data.model as Json) : null);
  }
  const factory = content.files["factory.yaml"];
  const coordinator =
    isObj(factory) && isObj(factory.coordinator) && typeof factory.coordinator.agent === "string"
      ? factory.coordinator.agent
      : null;
  const workflow = content.files[`workflows/${content.workflow}.yaml`];
  const stages = isObj(workflow) && isObj(workflow.stages) ? workflow.stages : {};
  const gates = content.stages
    .filter((stage) => stage.kind === "gate")
    .map((stage) => {
      const raw = stages[stage.name];
      return {
        stage: stage.name,
        title: stage.title,
        enabled: !(isObj(raw) && raw.enabled === false),
      };
    });
  return { agents, coordinator, gates };
}

const modelProblem = (value: unknown): string | null => {
  if (!isObj(value)) return "should be a model with an instanceId and a model";
  for (const key of Object.keys(value))
    if (key !== "instanceId" && key !== "model" && key !== "options")
      return `has a field "${key}" a model does not take`;
  if (typeof value.instanceId !== "string" || !INSTANCE.test(value.instanceId))
    return "needs a provider instance id like claudeAgent";
  if (typeof value.model !== "string" || value.model.trim().length === 0)
    return "needs a model name";
  if (value.options !== undefined) {
    if (!isObj(value.options)) return "has options that are not a set of fields";
    for (const option of Object.values(value.options))
      if (!(typeof option === "boolean" || (typeof option === "string" && option.length > 0)))
        return "has an option that is not text or true or false";
  }
  return null;
};

const decodeStrict = Schema.decodeUnknownExit(FactoryOverrides);

export type FactoryOverridesDecision =
  | { readonly ok: true; readonly overrides: FactoryOverrides }
  | { readonly ok: false; readonly message: string };

const refuse = (message: string): FactoryOverridesDecision => ({ ok: false, message });

/**
 * Checks a whole set of personal overrides against the current version and this instance's cap.
 * Overrides may change models, switch on gates the repository leaves off, lower the permission
 * cap and turn auto-start off. Anything that would loosen the factory is refused, never dropped.
 */
export function decideFactoryOverrides(
  raw: unknown,
  content: FactoryDefinitionContent,
  instanceCap: RuntimeMode,
): FactoryOverridesDecision {
  if (!isObj(raw)) return refuse("Overrides should be a set of fields.");
  const gates = raw.gates;
  if (isObj(gates)) {
    for (const key of Object.keys(gates))
      if (key !== "enable")
        return refuse(
          "An override can only switch on a gate the repository leaves off. It never switches off or removes a gate.",
        );
  }
  for (const key of Object.keys(raw))
    if (!["models", "gates", "maxRuntimeMode", "runs"].includes(key))
      return refuse(
        `"${key}" cannot be overridden. Overrides only change models, switch gates on, lower the permission cap or turn auto-start off.`,
      );
  if (isObj(raw.runs))
    for (const [key, value] of Object.entries(raw.runs))
      if (key !== "autoStart" || value !== false)
        return refuse("The only run setting an override may change is turning auto-start off.");
  const decoded = decodeStrict(raw, { onExcessProperty: "error" });
  if (decoded._tag === "Failure")
    return refuse(
      "These overrides do not have the right shape. Gates are switched on by stage name, and the permission cap is one of the four modes.",
    );
  const overrides = decoded.value;
  const facts = factsOf(content);

  for (const [agent, model] of Object.entries(overrides.models ?? {})) {
    if (!facts.agents.has(agent) && agent !== "coordinator")
      return refuse(
        `The model override names the agent "${agent}", which this setup does not have.`,
      );
    const problem = modelProblem(model);
    if (problem !== null) return refuse(`The model override for ${agent} ${problem}.`);
  }
  for (const stage of overrides.gates?.enable ?? []) {
    if (!facts.gates.some((gate) => gate.stage === stage))
      return refuse(
        `"${stage}" is not a gate stage in this setup, so an override cannot switch it on.`,
      );
  }
  if (overrides.maxRuntimeMode !== undefined) {
    const cap = lowerOf(content.maxRuntimeMode, instanceCap);
    if (MODE_ORDER.indexOf(overrides.maxRuntimeMode) > MODE_ORDER.indexOf(cap))
      return refuse(
        `An override may only lower the permission cap. This project already runs at most ${cap} here.`,
      );
  }
  return { ok: true, overrides };
}

const sha256 = (text: string) => NodeCrypto.createHash("sha256").update(text).digest("hex");

/** Sorted keys, so the same overrides always hash the same. */
const canonical = (value: unknown): string =>
  Array.isArray(value)
    ? `[${value.map(canonical).join(",")}]`
    : isObj(value)
      ? `{${Object.keys(value)
          .toSorted()
          .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`)
          .join(",")}}`
      : JSON.stringify(value);

/**
 * The setup the next task on this instance starts with: the version's agents and gates under the
 * overrides. An override naming something the version no longer has is ignored and listed.
 */
export function layerFactoryOverrides(
  content: FactoryDefinitionContent,
  overrides: FactoryOverrides,
): FactoryEffectiveSetup {
  const facts = factsOf(content);
  const ignored: Array<string> = [];
  const applied: { models: Record<string, unknown>; gates: Array<string> } = {
    models: {},
    gates: [],
  };
  // Own keys only: an agent may be named like an Object member, such as "constructor".
  const models = new Map(Object.entries(overrides.models ?? {}));
  // "coordinator" names the coordinator's role only when no agent is literally called that.
  const roleKey = !facts.agents.has("coordinator");
  const modelFor = (agent: string) =>
    models.get(agent) ??
    (roleKey && agent === facts.coordinator ? models.get("coordinator") : undefined);
  for (const name of Object.keys(overrides.models ?? {}))
    if (!facts.agents.has(name) && !(name === "coordinator" && facts.coordinator !== null))
      ignored.push(`models.${name}`);
  const agents = [...facts.agents.entries()]
    .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([name, model]) => {
      const override = modelFor(name);
      if (override !== undefined) applied.models[name] = override;
      return {
        name,
        model: override === undefined ? model : (override as Json),
        modelOverridden: override !== undefined,
      };
    });
  const enable = new Set(overrides.gates?.enable ?? []);
  for (const stage of enable)
    if (!facts.gates.some((gate) => gate.stage === stage)) ignored.push(`gates.${stage}`);
  const gates = facts.gates.map((gate) => {
    if (gate.enabled)
      return { stage: gate.stage, title: gate.title, on: true, by: "repository" as const };
    if (enable.has(gate.stage)) {
      applied.gates.push(gate.stage);
      return { stage: gate.stage, title: gate.title, on: true, by: "override" as const };
    }
    return { stage: gate.stage, title: gate.title, on: false, by: "off" as const };
  });
  const maxRuntimeMode =
    overrides.maxRuntimeMode === undefined
      ? content.maxRuntimeMode
      : lowerOf(content.maxRuntimeMode, overrides.maxRuntimeMode);
  return {
    overridesHash: sha256(
      canonical({
        models: applied.models,
        gates: applied.gates.toSorted(),
        maxRuntimeMode: overrides.maxRuntimeMode ?? null,
        autoStart: overrides.runs?.autoStart ?? null,
      }),
    ),
    agents,
    gates,
    maxRuntimeMode,
    repositoryMaxRuntimeMode: content.maxRuntimeMode,
    ignored,
  };
}

/** Reads the stored overrides; a row that no longer decodes counts as none. */
export function storedFactoryOverrides(value: unknown): FactoryOverrides {
  const decoded = decodeStrict(value);
  return decoded._tag === "Success" ? decoded.value : {};
}
