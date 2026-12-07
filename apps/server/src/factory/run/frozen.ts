import type { FactoryEffectiveSetup, RuntimeMode } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { parse as parseYaml } from "yaml";

import { checkFactoryDefinition, type FactoryFile } from "../FactoryDefinition.ts";
import type { RunOverrides } from "./FactoryStepPort.ts";

/** A model as `.factory/` names it, with options in T3's `{ id, value }` form. */
export interface FrozenModel {
  readonly instanceId: string;
  readonly model: string;
  readonly options?: ReadonlyArray<{ readonly id: string; readonly value: string | boolean }>;
}

export interface FrozenAgent {
  readonly name: string;
  readonly description: string;
  readonly model: FrozenModel | null;
  readonly runtimeMode: RuntimeMode | null;
  readonly interactionMode: "default" | "plan";
  readonly timeout: string | null;
  /** Only these built-in tools, in files written before D37; null is every tool. */
  readonly tools: ReadonlyArray<string> | null;
  /** Built-in tools taken away. Absent in definitions frozen before it. */
  readonly disallowedTools?: ReadonlyArray<string>;
  readonly skills: ReadonlyArray<string>;
  readonly mcpServers: ReadonlyArray<string>;
  readonly canLaunch: ReadonlyArray<string>;
  readonly instructions: string;
}

export interface FrozenCommand {
  readonly name: string;
  readonly run: string;
  readonly cwd: string | null;
  readonly timeout: string | null;
  readonly required: boolean;
  readonly env: { readonly [name: string]: string };
}

export type GateChoice = "approve" | "request-changes" | "reject";

export interface FrozenStage {
  readonly name: string;
  readonly kind: "agent" | "check" | "gate" | "pr";
  readonly title: string;
  readonly next: ReadonlyArray<string>;
  readonly optional: boolean;
  readonly onFail: string | null;
  readonly retries: number;
  /** When to run or skip it, for the coordinator. Absent in definitions frozen before it. */
  readonly guidance?: string | null;
  // Agent stages read the fields up to `timeout`, check stages `check`, gates up to `onChanges`,
  // pull request stages the last two; the others keep their defaults.
  readonly agent: string | null;
  readonly inputs: ReadonlyArray<string>;
  readonly criteria: "required" | "optional";
  readonly session: "continue" | "new";
  readonly interactionMode: "plan" | null;
  readonly timeout: string | null;
  readonly check: string | null;
  readonly enabled: boolean;
  readonly choices: ReadonlyArray<GateChoice>;
  readonly requireReason: ReadonlyArray<GateChoice>;
  readonly shows: ReadonlyArray<string>;
  readonly onChanges: string | null;
  readonly draft: boolean;
  readonly watch: boolean;
  /** A verifier stage's run (D41). Absent in definitions frozen before it. */
  readonly verify?: "before" | "after" | null;
  /** The review of the whole run (D42). Absent in definitions frozen before it. */
  readonly review?: boolean;
}

/** The review's model for each risk of the task (D42); a risk left out keeps the agent's. */
export interface ReviewModels {
  readonly low?: FrozenModel;
  readonly medium?: FrozenModel;
  readonly high?: FrozenModel;
}

/** One rule of a project's evidence policy (D41). */
export interface EvidenceRule {
  readonly name: string;
  readonly when: string;
  readonly needs: ReadonlyArray<string>;
}

/** A definition version as one run sees it for its whole life. Plain JSON, so it journals. */
export interface FrozenDefinition {
  readonly hash: string;
  readonly commandsHash: string;
  readonly workflow: string;
  readonly start: string;
  readonly maxIterations: number;
  readonly maxRuntimeMode: RuntimeMode;
  /** No mode was asked for: a stage takes what the instance allows, and is not shown capped. */
  readonly maxRuntimeModeUnset?: boolean;
  readonly coordinatorAgent: string;
  readonly context: ReadonlyArray<string>;
  readonly defaults: {
    readonly model: FrozenModel | null;
    readonly timeout: string;
    readonly tools: ReadonlyArray<string> | null;
    readonly disallowedTools?: ReadonlyArray<string>;
    readonly skills: ReadonlyArray<string>;
    readonly mcpServers: ReadonlyArray<string>;
  };
  /** In the workflow file's order. */
  readonly stages: ReadonlyArray<FrozenStage>;
  readonly agents: { readonly [name: string]: FrozenAgent };
  readonly checks: { readonly [name: string]: ReadonlyArray<FrozenCommand> };
  /** The project's evidence policy. Absent in definitions frozen before it. */
  readonly evidence?: ReadonlyArray<EvidenceRule>;
  /** Absent in definitions frozen before it, and when the project sets none. */
  readonly reviewModels?: ReviewModels;
}

type Obj = { readonly [key: string]: unknown };
const isObj = (value: unknown): value is Obj =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const strings = (value: unknown): ReadonlyArray<string> =>
  Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
const stringOr = <A>(value: unknown, fallback: A): string | A =>
  typeof value === "string" ? value : fallback;

const FRONT_MATTER = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n([\s\S]*))?$/;
const decoder = new TextDecoder();

const modelOf = (value: unknown): FrozenModel | null => {
  if (!isObj(value) || typeof value.instanceId !== "string" || typeof value.model !== "string") {
    return null;
  }
  const options = isObj(value.options)
    ? Object.entries(value.options)
        .filter(
          (entry): entry is [string, string | boolean] =>
            typeof entry[1] === "string" || typeof entry[1] === "boolean",
        )
        .map(([id, optionValue]) => ({ id, value: optionValue }))
    : [];
  return {
    instanceId: value.instanceId,
    model: value.model,
    ...(options.length === 0 ? {} : { options }),
  };
};

export class FrozenDefinitionError extends Schema.TaggedError<FrozenDefinitionError>()(
  "FrozenDefinitionError",
  { detail: Schema.String },
) {
  override get message(): string {
    return `The setup is not valid: ${this.detail}`;
  }
}

/**
 * Reads the files of a valid version into what a run needs: every stage with its defaults
 * applied, every agent with its instructions, every check's commands. Throws on an invalid
 * version, which a pinned hash never is.
 */
export function freezeDefinition(files: ReadonlyArray<FactoryFile>): FrozenDefinition {
  const check = checkFactoryDefinition(files);
  if (!check.valid || check.content === null) {
    throw new FrozenDefinitionError({
      detail: check.problems.find((p) => p.severity === "error")?.message ?? "unknown problem",
    });
  }
  const text = (path: string) => {
    const file = files.find((candidate) => candidate.path === path);
    return file === undefined ? "" : decoder.decode(file.bytes);
  };
  const factory = (parseYaml(text("factory.yaml")) ?? {}) as Obj;
  const defaults = isObj(factory.defaults) ? factory.defaults : {};
  const coordinator = isObj(factory.coordinator) ? factory.coordinator : {};
  const permissions = isObj(factory.permissions) ? factory.permissions : {};
  const workflow = (parseYaml(text(`workflows/${check.content.workflow}.yaml`)) ?? {}) as Obj;
  const limits = isObj(workflow.limits) ? workflow.limits : {};
  const retriesDefault = typeof limits.retries === "number" ? limits.retries : 3;
  const stagesObj = isObj(workflow.stages) ? workflow.stages : {};

  const agents: Record<string, FrozenAgent> = {};
  const checks: Record<string, ReadonlyArray<FrozenCommand>> = {};
  for (const file of files) {
    const parts = file.path.split("/");
    if (parts.length !== 2) continue;
    const [top, base = ""] = parts;
    if (top === "agents" && base.endsWith(".md")) {
      const match = FRONT_MATTER.exec(decoder.decode(file.bytes));
      if (match === null) continue;
      const front = (parseYaml(match[1] ?? "") ?? {}) as Obj;
      const name = base.slice(0, -3);
      agents[name] = {
        name,
        description: stringOr(front.description, ""),
        model: modelOf(front.model),
        runtimeMode: stringOr(front.runtimeMode, null) as RuntimeMode | null,
        interactionMode: front.interactionMode === "plan" ? "plan" : "default",
        timeout: stringOr(front.timeout, null),
        tools: Array.isArray(front.tools) ? strings(front.tools) : null,
        disallowedTools: strings(front.disallowedTools),
        skills: strings(front.skills),
        mcpServers: strings(front.mcpServers),
        canLaunch: strings(front.canLaunch),
        instructions: (match[2] ?? "").trim(),
      };
    }
    if (top === "checks" && base.endsWith(".yaml")) {
      const data = (parseYaml(decoder.decode(file.bytes)) ?? {}) as Obj;
      checks[base.slice(0, -5)] = (Array.isArray(data.commands) ? data.commands : [])
        .filter(isObj)
        .map((command) => ({
          name: stringOr(command.name, "command"),
          run: stringOr(command.run, ""),
          cwd: stringOr(command.cwd, null),
          timeout: stringOr(command.timeout, null),
          required: command.required !== false,
          env: isObj(command.env)
            ? Object.fromEntries(
                Object.entries(command.env).filter(
                  (entry): entry is [string, string] => typeof entry[1] === "string",
                ),
              )
            : {},
        }));
    }
  }

  const stages: Array<FrozenStage> = Object.entries(stagesObj).map(([name, raw]) => {
    const stage = isObj(raw) ? raw : {};
    const kind = (stage.kind ?? "agent") as FrozenStage["kind"];
    const choices = (
      Array.isArray(stage.choices)
        ? strings(stage.choices)
        : ["approve", "request-changes", "reject"]
    ) as ReadonlyArray<GateChoice>;
    return {
      name,
      kind,
      title: stringOr(stage.title, name),
      next: strings(stage.next),
      optional: stage.optional === true,
      onFail: stringOr(stage.onFail, null),
      retries: typeof stage.retries === "number" ? stage.retries : retriesDefault,
      guidance: stringOr(stage.guidance, null),
      agent: stringOr(stage.agent, null),
      inputs: strings(stage.inputs),
      criteria: stage.criteria === "required" ? "required" : "optional",
      session: stage.session === "new" ? "new" : "continue",
      interactionMode: stage.interactionMode === "plan" ? "plan" : null,
      timeout: stringOr(stage.timeout, null),
      check: stringOr(stage.check, null),
      enabled: stage.enabled !== false,
      choices,
      requireReason: (Array.isArray(stage.requireReason)
        ? strings(stage.requireReason)
        : choices.filter((choice) => choice !== "approve")) as ReadonlyArray<GateChoice>,
      shows: strings(stage.shows),
      onChanges: stringOr(stage.onChanges, null),
      draft: stage.draft === true,
      watch: stage.watch !== false,
      verify: stage.verify === "before" || stage.verify === "after" ? stage.verify : null,
      review: stage.review === true,
    };
  });
  const reviewSection = isObj(factory.review) ? factory.review : {};
  const byRisk = isObj(reviewSection.models) ? reviewSection.models : {};
  const reviewModels: ReviewModels = Object.fromEntries(
    (["low", "medium", "high"] as const).flatMap((risk) => {
      const model = modelOf(byRisk[risk]);
      return model === null ? [] : [[risk, model]];
    }),
  );
  const evidenceFile = (parseYaml(text("evidence.yaml")) ?? {}) as Obj;
  const evidence: ReadonlyArray<EvidenceRule> = (
    Array.isArray(evidenceFile.rules) ? evidenceFile.rules : []
  )
    .filter(isObj)
    .map((rule) => ({
      name: stringOr(rule.name, "rule"),
      when: stringOr(rule.when, ""),
      needs: strings(rule.needs),
    }));

  return {
    hash: check.hash,
    commandsHash: check.commandsHash,
    workflow: check.content.workflow,
    start: stringOr(workflow.start, stages[0]?.name ?? ""),
    maxIterations: typeof limits.maxIterations === "number" ? limits.maxIterations : 30,
    // Unset asks for full access (D37); the instance's cap decides what a stage gets (D25).
    maxRuntimeMode: stringOr(permissions.maxRuntimeMode, "full-access") as RuntimeMode,
    maxRuntimeModeUnset: typeof permissions.maxRuntimeMode !== "string",
    coordinatorAgent: stringOr(coordinator.agent, ""),
    context: strings(factory.context),
    defaults: {
      model: modelOf(defaults.model),
      timeout: stringOr(defaults.timeout, "2 hours"),
      tools: Array.isArray(defaults.tools) ? strings(defaults.tools) : null,
      disallowedTools: strings(defaults.disallowedTools),
      skills: strings(defaults.skills),
      mcpServers: strings(defaults.mcpServers),
    },
    stages,
    agents,
    checks,
    evidence,
    ...(Object.keys(reviewModels).length === 0 ? {} : { reviewModels }),
  };
}

/** What a run keeps of the effective setup (`layerFactoryOverrides`) at its start. */
export function runOverridesOf(effective: FactoryEffectiveSetup): RunOverrides {
  return {
    models: Object.fromEntries(
      effective.agents
        .filter((agent) => agent.modelOverridden && agent.model !== null)
        .map((agent) => [agent.name, agent.model as Schema.Json]),
    ),
    gates: effective.gates.filter((gate) => gate.by === "override").map((gate) => gate.stage),
    maxRuntimeMode: effective.maxRuntimeMode,
  };
}

/**
 * The frozen definition with the instance's overrides of the run's start applied: models
 * replaced, gates switched on, the permission cap lowered. Overrides only ever tighten (D20);
 * a benchmark's candidate may also replace an agent's instructions (D44).
 */
export function applyRunOverrides(
  definition: FrozenDefinition,
  overrides: RunOverrides | undefined,
): FrozenDefinition {
  if (overrides === undefined) return definition;
  const agents = Object.fromEntries(
    Object.entries(definition.agents).map(([name, agent]) => {
      const model = overrides.models[name];
      const replaced = model === undefined ? null : modelOf(model);
      const instructions = overrides.instructions?.[name];
      return [
        name,
        {
          ...agent,
          ...(replaced === null ? {} : { model: replaced }),
          ...(instructions === undefined ? {} : { instructions }),
        },
      ];
    }),
  );
  // The owner's own model for a reviewer wins over the project's choice by risk.
  const reviewerOverridden = definition.stages.some(
    (stage) =>
      stage.review === true && stage.agent !== null && overrides.models[stage.agent] !== undefined,
  );
  const { reviewModels: _byRisk, ...rest } = definition;
  return {
    ...(reviewerOverridden ? rest : definition),
    agents,
    maxRuntimeMode: overrides.maxRuntimeMode,
    stages: definition.stages.map((stage) =>
      stage.kind === "gate" && overrides.gates.includes(stage.name)
        ? { ...stage, enabled: true }
        : stage,
    ),
  };
}

export const stageOf = (definition: FrozenDefinition, name: string): FrozenStage | undefined =>
  definition.stages.find((stage) => stage.name === name);

/** Files keyed by path as stored at task start: text as is, other bytes in base64. */
export type StoredFiles = { readonly [path: string]: { readonly base64: string } };

export const storeFiles = (files: ReadonlyArray<FactoryFile>): StoredFiles =>
  Object.fromEntries(
    files.map((file) => [file.path, { base64: Buffer.from(file.bytes).toString("base64") }]),
  );

export const filesOf = (stored: StoredFiles): ReadonlyArray<FactoryFile> =>
  Object.entries(stored).map(([path, { base64 }]) => ({
    path,
    bytes: new Uint8Array(Buffer.from(base64, "base64")),
  }));
