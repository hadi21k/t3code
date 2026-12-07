import type {
  AgentProfile,
  AgentProfileHelper,
  FactoryRisk,
  RuntimeMode,
} from "@t3tools/contracts";

import { lowerMode } from "./factoryTask.ts";
import {
  type FrozenAgent,
  type FrozenDefinition,
  type FrozenModel,
  type FrozenStage,
  stageOf,
} from "./frozen.ts";
import type { StageLaunch } from "./FactoryStepPort.ts";
import { type ProjectRoom, stageToolsOf, toolNoteOf, withheldToolRules } from "./toolRoom.ts";

const NO_ROOM: ProjectRoom = { tools: [], unusable: [] };

/** Helpers at once in one stage, fixed in format 1 (factory-format 5.4). */
const MAX_HELPERS = 3;
/** Claude Code's tool that asks the user to approve leaving plan mode. */
const UNATTENDED_DENIED = ["ExitPlanMode"];
/** Everything that changes files or runs commands, kept as a second fence. */
const COORDINATOR_DENIED = [
  "Edit",
  "Write",
  "MultiEdit",
  "NotebookEdit",
  "Bash",
  "Monitor",
  "PowerShell",
];
/** ToolSearch loads deferred MCP tools, its result tool among them; it reads nothing itself. */
const COORDINATOR_TOOLS = ["Read", "Glob", "Grep", "ToolSearch"];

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

/** Built-in tools taken from this agent's thread: the shared removals, then its own (D37). */
const removedToolsOf = (definition: FrozenDefinition, agent: FrozenAgent) =>
  unique([...(definition.defaults.disallowedTools ?? []), ...(agent.disallowedTools ?? [])]);

const helperOf = (definition: FrozenDefinition, helper: FrozenAgent): AgentProfileHelper => {
  const effort = effortOf(helper);
  const tools = helper.tools ?? definition.defaults.tools;
  const removed = removedToolsOf(definition, helper);
  return {
    description: helper.description,
    prompt: helper.instructions,
    ...(tools === null ? {} : { tools: [...tools] }),
    ...(removed.length === 0 ? {} : { deniedTools: removed }),
    ...(helper.model === null ? {} : { model: helper.model.model }),
    ...(effort === undefined ? {} : { effort }),
    ...(helper.skills.length === 0 ? {} : { skills: helper.skills.map((s) => `factory:${s}`) }),
    ...(helper.mcpServers.length === 0 ? {} : { mcpServers: [...helper.mcpServers] }),
  };
};

/** A coordinator turn as a stage: its agent, read-only, its agent's timeout or 15 minutes. */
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

/** The agent a fixer turn runs as: a `fixer` agent when the setup has one, else the stage's own. */
const fixerAgentOf = (definition: FrozenDefinition, failed: FrozenStage): string | null => {
  if (definition.agents.fixer !== undefined) return "fixer";
  const back = failed.onFail === null ? undefined : stageOf(definition, failed.onFail);
  const candidates = [failed.agent, back?.agent ?? null].filter(
    (name): name is string => name !== null && definition.agents[name] !== undefined,
  );
  // A read-only agent could not fix anything.
  return (
    candidates.find((name) => definition.agents[name]?.interactionMode !== "plan") ??
    definition.stages.find(
      (stage) =>
        stage.kind === "agent" &&
        stage.agent !== null &&
        stage.interactionMode !== "plan" &&
        definition.agents[stage.agent]?.interactionMode === "default",
    )?.agent ??
    null
  );
};

/** A fixer turn as a stage: one that may change the environment and the work (D37). */
export const fixerStageOf = (definition: FrozenDefinition, failed: FrozenStage): FrozenStage => {
  const agent = fixerAgentOf(definition, failed);
  return {
    ...coordinatorStageOf(definition),
    name: "fixer",
    title: "Fixer",
    agent,
    interactionMode: null,
    timeout: (agent === null ? undefined : definition.agents[agent]?.timeout) ?? "1 hour",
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
  /** The project's own Tool Room (D56); absent reads as empty. */
  readonly room?: ProjectRoom;
}

/**
 * A review stage's model for the task's risk (D42): the project's choice for that risk, else the
 * agent's own. A task not rated yet is reviewed as high risk.
 */
export const reviewModelOf = (
  definition: FrozenDefinition,
  stage: FrozenStage,
  risk: FactoryRisk | null | undefined,
): FrozenModel | null =>
  stage.review === true ? (definition.reviewModels?.[risk ?? "high"] ?? null) : null;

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
  readonly role?: "stage" | "coordinator" | "fixer";
  /** The task's risk when the stage starts, which picks a review stage's model (D42). */
  readonly risk?: FactoryRisk | null;
  /** A benchmark's run: nothing it does may leave the instance (D44). */
  readonly local?: boolean;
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
  const reviews = !coordinator && input.role !== "fixer" && stage.review === true;
  const model =
    (reviews ? reviewModelOf(definition, stage, input.risk) : null) ??
    agent.model ??
    definition.defaults.model;
  const asked =
    agent.runtimeMode ??
    (definition.maxRuntimeModeUnset === true
      ? lowerMode(definition.maxRuntimeMode, instance.cap)
      : definition.maxRuntimeMode);
  // The coordinator gets no room tool, as it gets no server.
  const roomTools = stageToolsOf(coordinator ? null : agent.name, instance.room ?? NO_ROOM);
  const servers = coordinator ? [] : serversOf(definition, agent);
  // The project's room tools the thread's sessions resolve, from its own project only.
  const givenTools = roomTools.given.map((tool) => tool.name);
  // A room tool the agent lists is the project's own, given or withheld by its grants.
  const roomNames = new Set([
    ...(instance.room ?? NO_ROOM).tools.map((tool) => tool.name),
    ...(instance.room ?? NO_ROOM).unusable,
  ]);
  const missing = servers.filter(
    (server) => !instance.mcpServers.includes(server) && !roomNames.has(server),
  );
  const helpers = coordinator
    ? []
    : agent.canLaunch.flatMap((name) => {
        const helper = definition.agents[name];
        return helper === undefined ? [] : [[name, helperOf(definition, helper)] as const];
      });
  // The coordinator only reads, through an allow-list: a list of removals would miss a tool
  // that runs commands under another name (Monitor, PowerShell).
  const tools = coordinator ? COORDINATOR_TOOLS : (agent.tools ?? definition.defaults.tools);
  const agentProfile: AgentProfile = {
    instructions: agent.instructions,
    ...(tools === null ? {} : { tools: [...tools] }),
    deniedTools: unique([
      ...instance.deniedTools,
      ...removedToolsOf(definition, agent),
      ...withheldToolRules(roomTools),
      // Nobody is there to approve leaving plan mode, so no factory thread may ask (#46).
      ...UNATTENDED_DENIED,
      // The coordinator is read-only through its tools, not Claude's plan mode, whose rules
      // tell it to wait for approval before anything runs.
      ...(coordinator ? COORDINATOR_DENIED : []),
    ]),
    // No stage merges, in any mode (D22, D37).
    refuseMerges: true,
    ...(input.local === true ? { refusePublish: true } : {}),
    // The review may run anything and change nothing (D42).
    ...(reviews ? { refuseWrites: true } : {}),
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
      !coordinator && (stage.interactionMode === "plan" || agent.interactionMode === "plan")
        ? "plan"
        : "default",
    timeout: stage.timeout ?? agent.timeout ?? definition.defaults.timeout,
    agentProfile,
    toolOverrides: {
      mcpServers: Object.fromEntries(
        instance.mcpServers.map((server) => [server, servers.includes(server)]),
      ),
      ...(givenTools.length === 0 ? {} : { factoryTools: givenTools }),
    },
    ...(coordinator ? {} : { toolNote: toolNoteOf(roomTools) }),
  };
}
