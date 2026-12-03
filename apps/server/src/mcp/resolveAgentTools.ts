import {
  type AgentToolsList,
  type AgentToolsMcpServer,
  type AgentToolsSkill,
  type FactoryTool,
  factoryToolProblem,
  mcpServerTransportSummary,
  mcpServerVariableRecord,
  type ProjectId,
  type ProviderInstanceId,
  type ResolvedMcpServer,
  type ServerProvider,
  type ServerSettings,
  type ThreadToolOverrides,
} from "@t3tools/contracts";
import { applyThreadToolOverrides, isSkillDisabled } from "@t3tools/shared/agentTools";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";

import type { McpProviderSessionTools } from "@t3tools/provider-core/server/mcpSession";

/**
 * A thread's tools from secret-materialized settings: project overrides, then
 * the thread's own, disabled servers dropped. The fingerprint covers the full
 * config (a rotated secret counts) and is only compared, never sent.
 */
export function resolveAgentTools(
  settings: ServerSettings,
  projectId: ProjectId | null,
  threadOverrides?: ThreadToolOverrides,
): McpProviderSessionTools {
  const effective = applyThreadToolOverrides(
    resolveProjectSettings(settings, projectId).settings,
    threadOverrides,
  );
  const room = roomToolsOf(settings, projectId, threadOverrides?.factoryTools ?? []);
  const roomServers = room.flatMap(([name, tool]) =>
    tool.kind === "mcp" && tool.transport !== undefined
      ? [{ name, transport: tool.transport }]
      : [],
  );
  const servers: ResolvedMcpServer[] = [
    ...Object.entries(effective.mcpServers)
      .filter(([name, server]) => server.enabled && !roomServers.some((own) => own.name === name))
      .map(([name, server]) => ({ name, transport: server.transport })),
    ...roomServers,
  ].toSorted((left, right) => left.name.localeCompare(right.name));
  const environment: Record<string, string> = {};
  for (const [, tool] of room) {
    if (tool.kind !== "mcp") Object.assign(environment, mcpServerVariableRecord(tool.env));
  }
  return agentTools(servers, effective.disabledSkills, environment);
}

/**
 * The room tools a thread was given, from its own project's room only (D56): a name another
 * project's room holds resolves to nothing here.
 */
function roomToolsOf(
  settings: ServerSettings,
  projectId: ProjectId | null,
  names: ReadonlyArray<string>,
): ReadonlyArray<readonly [string, FactoryTool]> {
  const room =
    projectId === null ? undefined : settings.projectSettingsOverrides[projectId]?.factoryTools;
  return [...new Set(names)].toSorted().flatMap((name) => {
    const tool = room?.[name];
    // A tool changed since launch into one that breaks a rule reaches no thread.
    return tool === undefined || factoryToolProblem(tool) !== null ? [] : [[name, tool] as const];
  });
}

/**
 * A thread's overrides as its sessions apply them. Room tools' keys go only to a thread the
 * server launched with an agent profile; a client-made thread, fork or copy never carries one.
 */
export function sessionToolOverridesOf(thread: {
  readonly toolOverrides?: ThreadToolOverrides | undefined;
  readonly agentProfile?: unknown;
}): ThreadToolOverrides | undefined {
  if (thread.agentProfile !== undefined || thread.toolOverrides?.factoryTools === undefined)
    return thread.toolOverrides;
  const { factoryTools: _ignored, ...switches } = thread.toolOverrides;
  return switches;
}

export function agentTools(
  servers: ReadonlyArray<ResolvedMcpServer>,
  skills: ReadonlyArray<string>,
  environment: Readonly<Record<string, string>> = {},
): McpProviderSessionTools {
  const disabledSkills = [...new Set(skills)].toSorted();
  const hasEnvironment = Object.keys(environment).length > 0;
  const fingerprint =
    servers.length === 0 && disabledSkills.length === 0 && !hasEnvironment
      ? ""
      : JSON.stringify({
          servers,
          disabledSkills,
          ...(hasEnvironment ? { environment } : {}),
        });
  return { servers, disabledSkills, ...(hasEnvironment ? { environment } : {}), fingerprint };
}

const byName = (left: { readonly name: string }, right: { readonly name: string }) =>
  left.name.localeCompare(right.name);

/**
 * What a thread's sessions get, for a client to show. Skills come from the
 * providers' own scans; one a provider's config already turns off is left out,
 * since T3 can only add "off" rules.
 */
export function listAgentTools(input: {
  readonly settings: ServerSettings;
  readonly projectId: ProjectId | null;
  readonly overrides: ThreadToolOverrides | undefined;
  readonly providers: ReadonlyArray<ServerProvider>;
  /** The folder the thread's agents work in; its scanned skills replace the machine's, as in the composer. */
  readonly cwd?: string | undefined;
}): AgentToolsList {
  const project = resolveProjectSettings(input.settings, input.projectId).settings;
  const effective = applyThreadToolOverrides(project, input.overrides);
  const projectEntries =
    input.projectId === null
      ? undefined
      : input.settings.projectSettingsOverrides[input.projectId]?.mcpServers;
  const mcpServers = Object.entries(project.mcpServers)
    .map(([name, server]): AgentToolsMcpServer => {
      const own = projectEntries !== undefined && Object.hasOwn(projectEntries, name);
      return {
        name,
        summary: mcpServerTransportSummary(server.transport),
        definedBy: own && projectEntries[name]!.transport !== undefined ? "project" : "settings",
        settingsEnabled: server.enabled,
        enabled: effective.mcpServers[name]!.enabled,
      };
    })
    .toSorted(byName);
  const skills = new Map<
    string,
    { name: string; description?: string; providers: ProviderInstanceId[] }
  >();
  for (const provider of input.providers) {
    const workspace = provider.workspaceSnapshots?.find((snapshot) => snapshot.cwd === input.cwd);
    for (const skill of workspace?.skills ?? provider.skills) {
      if (!skill.enabled) continue;
      const key = skill.name.toLowerCase();
      const entry = skills.get(key) ?? {
        name: skill.name,
        ...(skill.description === undefined ? {} : { description: skill.description }),
        providers: [],
      };
      if (!entry.providers.includes(provider.instanceId)) entry.providers.push(provider.instanceId);
      skills.set(key, entry);
    }
  }
  return {
    mcpServers,
    skills: [...skills.values()]
      .map((skill): AgentToolsSkill => ({
        ...skill,
        settingsEnabled: !isSkillDisabled(project.disabledSkills, skill.name),
        enabled: !isSkillDisabled(effective.disabledSkills, skill.name),
      }))
      .toSorted(byName),
  };
}
