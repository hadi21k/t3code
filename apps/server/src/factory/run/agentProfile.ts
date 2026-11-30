import type { AgentProfile, AgentProfileHelper, RuntimeMode } from "@t3tools/contracts";

import { lowerMode } from "./factoryTask.ts";
import type { FrozenAgent, FrozenDefinition, FrozenStage } from "./frozen.ts";
import type { StageLaunch } from "./FactoryStepPort.ts";

/** Helpers at once in one stage, fixed in format 1 (factory-format 5.4). */
const MAX_HELPERS = 3;

const unique = (values: ReadonlyArray<string>) => [...new Set(values)];

/** The skills a thread of this agent gets: the shared set first, then its own. */
export const skillsOf = (definition: FrozenDefinition, agent: FrozenAgent) =>
  unique([...definition.defaults.skills, ...agent.skills]);

/** The MCP servers a thread of this agent gets: the shared set first, then its own. */
export const serversOf = (definition: FrozenDefinition, agent: FrozenAgent) =>
  unique([...definition.defaults.mcpServers, ...agent.mcpServers]);

/** Every skill the plugin folder of this agent's thread holds: its own and its helpers'. */
export const pluginSkillsOf = (definition: FrozenDefinition, agent: FrozenAgent) =>
  unique([
    ...skillsOf(definition, agent),
    ...agent.canLaunch.flatMap((name) => {
      const helper = definition.agents[name];
      return helper === undefined ? [] : helper.skills;
    }),
  ]);

const effortOf = (agent: FrozenAgent) => {
  const effort = agent.model?.options?.find((option) => option.id === "effort")?.value;
  return typeof effort === "string" ? effort : undefined;
};

const helperOf = (definition: FrozenDefinition, helper: FrozenAgent): AgentProfileHelper => {
  const effort = effortOf(helper);
  const tools = helper.tools ?? definition.defaults.tools;
  return {
    description: helper.description,
    prompt: helper.instructions,
    ...(tools === null ? {} : { tools: [...tools] }),
    ...(helper.model === null ? {} : { model: helper.model.model }),
    ...(effort === undefined ? {} : { effort }),
    ...(helper.skills.length === 0 ? {} : { skills: helper.skills.map((s) => `factory:${s}`) }),
    ...(helper.mcpServers.length === 0 ? {} : { mcpServers: [...helper.mcpServers] }),
  };
};

/** A coordinator turn as a stage: its agent, read-only, 15 minutes unless the agent says less. */
export const coordinatorStageOf = (definition: FrozenDefinition): FrozenStage => {
  const agent = definition.agents[definition.coordinatorAgent];
  return {
    name: "coordinator",
    kind: "agent",
    title: "Coordinator",
    next: [],
    optional: false,
    onFail: null,
    retries: 0,
    agent: definition.coordinatorAgent,
    inputs: [],
    criteria: "optional",
    session: "new",
    interactionMode: "plan",
    timeout: agent?.timeout ?? "15 minutes",
    check: null,
    enabled: true,
    choices: [],
    requireReason: [],
    shows: [],
    onChanges: null,
    draft: false,
    watch: false,
  };
};

export interface InstanceFacts {
  /** The highest mode this instance grants a factory stage (D25). */
  readonly cap: RuntimeMode;
  /** Every MCP server this instance defines, for the instance or the project. */
  readonly mcpServers: ReadonlyArray<string>;
  /** Whether a provider instance applies agent profiles; `null` names the project default. */
  readonly supportsProfiles: (instanceId: string | null) => boolean;
  /** T3 tools no factory thread may call, as Claude names them. */
  readonly deniedTools: ReadonlyArray<string>;
}

/**
 * How one agent stage's new thread starts (tech-spec 5.7): the agent's instructions, tools,
 * skills, helpers and exactly its MCP servers, at the lower of what it asked for and the cap.
 * The coordinator role gets no servers and no helpers whatever its file says.
 */
export function stageLaunchOf(input: {
  readonly definition: FrozenDefinition;
  readonly stage: FrozenStage;
  readonly instance: InstanceFacts;
  /** The thread's plugin folder, when the agent or its helpers have skills. */
  readonly pluginDir: string | null;
  readonly role?: "stage" | "coordinator";
}): StageLaunch {
  const { definition, stage, instance } = input;
  const coordinator = input.role === "coordinator";
  const agent = definition.agents[stage.agent ?? ""];
  const requested = definition.maxRuntimeMode;
  if (agent === undefined) {
    return {
      blocked: `The stage ${stage.title} names an agent this setup does not have.`,
      model: null,
      requestedRuntimeMode: requested,
      runtimeMode: lowerMode(requested, instance.cap),
      interactionMode: "plan",
      timeout: definition.defaults.timeout,
      agentProfile: { instructions: "" },
      toolOverrides: {},
    };
  }
  const model = agent.model ?? definition.defaults.model;
  const asked = agent.runtimeMode ?? definition.maxRuntimeMode;
  const servers = coordinator ? [] : serversOf(definition, agent);
  const missing = servers.filter((server) => !instance.mcpServers.includes(server));
  const helpers = coordinator
    ? []
    : agent.canLaunch.flatMap((name) => {
        const helper = definition.agents[name];
        return helper === undefined ? [] : [[name, helperOf(definition, helper)] as const];
      });
  const tools = agent.tools ?? definition.defaults.tools;
  const agentProfile: AgentProfile = {
    instructions: agent.instructions,
    ...(tools === null ? {} : { tools: [...tools] }),
    deniedTools: [...instance.deniedTools],
    ...(input.pluginDir === null ? {} : { pluginDirs: [input.pluginDir] }),
    ...(helpers.length === 0
      ? {}
      : { helpers: Object.fromEntries(helpers), maxHelpers: MAX_HELPERS }),
  };
  const blocked = !instance.supportsProfiles(model?.instanceId ?? null)
    ? `The agent ${agent.name} needs a provider that supports agent profiles (Claude).`
    : missing.length > 0
      ? `The agent ${agent.name} needs the MCP server ${missing.join(", ")}, which this instance does not define.`
      : null;
  return {
    blocked,
    model,
    requestedRuntimeMode: asked,
    runtimeMode: lowerMode(asked, instance.cap),
    interactionMode:
      coordinator || stage.interactionMode === "plan" || agent.interactionMode === "plan"
        ? "plan"
        : "default",
    timeout: stage.timeout ?? agent.timeout ?? definition.defaults.timeout,
    agentProfile,
    toolOverrides: {
      mcpServers: Object.fromEntries(
        instance.mcpServers.map((server) => [server, servers.includes(server)]),
      ),
    },
  };
}
