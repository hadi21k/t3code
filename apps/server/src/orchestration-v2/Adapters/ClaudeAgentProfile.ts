import type { AgentProfile } from "@t3tools/contracts";
import type { HookCallback, HookJSONOutput } from "@anthropic-ai/claude-agent-sdk";

import type { ClaudeAgentSdkQueryOptions } from "./ClaudeAdapterV2.ts";

/** Claude Code's subagent tool, named `Task` by older releases. */
const SUBAGENT_TOOLS = ["Agent", "Task"] as const;
const SKILL_TOOL = "Skill";
/** Every tool of T3's own MCP server: a helper never submits a result or starts a thread. */
const T3_SERVER_TOOLS = "mcp__t3-code";
const DEFAULT_MAX_HELPERS = 3;

const unique = (values: ReadonlyArray<string>) => [...new Set(values)];

const denied = (reason: string): HookJSONOutput => ({
  hookSpecificOutput: {
    hookEventName: "PreToolUse",
    permissionDecision: "deny",
    permissionDecisionReason: reason,
  },
});

/**
 * Lets a subagent launch through only when it names one of the profile's helpers. A hook deny
 * holds in every permission mode, `bypassPermissions` included.
 */
const helperLaunchGuard =
  (helpers: ReadonlySet<string>): HookCallback =>
  async (input) => {
    if (input.hook_event_name !== "PreToolUse") return {};
    if (!SUBAGENT_TOOLS.includes(input.tool_name as (typeof SUBAGENT_TOOLS)[number])) return {};
    const toolInput = (input.tool_input ?? {}) as Record<string, unknown>;
    const name = typeof toolInput.subagent_type === "string" ? toolInput.subagent_type : "";
    if (helpers.has(name)) return {};
    const allowed = helpers.size === 0 ? "none" : [...helpers].join(", ");
    return denied(
      `This agent may only launch these helpers: ${allowed}. "${name || "(none named)"}" is not one of them.`,
    );
  };

/**
 * Applies one thread's agent profile to the options T3 built for it. The profile only adds
 * instructions after T3's own and narrows tools; without one the options are unchanged.
 */
export function applyClaudeAgentProfile(
  options: ClaudeAgentSdkQueryOptions,
  profile: AgentProfile | undefined,
  compileModel: (slug: string) => string,
): ClaudeAgentSdkQueryOptions {
  if (profile === undefined) return options;
  const helpers = Object.entries(profile.helpers ?? {});
  const hasSkills = (profile.pluginDirs ?? []).length > 0;
  const tools =
    profile.tools === undefined
      ? options.tools
      : unique([
          // A read-only policy already gave a list: the thread gets no more than both allow.
          ...(Array.isArray(options.tools)
            ? profile.tools.filter((tool) =>
                (options.tools as ReadonlyArray<string>).includes(tool),
              )
            : profile.tools),
          ...(hasSkills ? [SKILL_TOOL] : []),
          ...(helpers.length > 0 ? ["Agent"] : []),
        ]);
  const disallowedTools = unique([
    ...(options.disallowedTools ?? []),
    ...(profile.deniedTools ?? []),
    ...(helpers.length === 0 ? SUBAGENT_TOOLS : []),
  ]);
  const systemPrompt =
    typeof options.systemPrompt === "object" &&
    !Array.isArray(options.systemPrompt) &&
    options.systemPrompt.type === "preset"
      ? {
          ...options.systemPrompt,
          append: [options.systemPrompt.append, profile.instructions]
            .filter((text): text is string => typeof text === "string" && text.length > 0)
            .join("\n\n"),
        }
      : options.systemPrompt;
  const plugins = [
    ...(options.plugins ?? []),
    ...(profile.pluginDirs ?? []).map((path) => ({ type: "local" as const, path })),
  ];
  const agents = Object.fromEntries(
    helpers.map(([name, helper]) => [
      name,
      {
        description: helper.description,
        prompt: helper.prompt,
        ...(helper.tools === undefined ? {} : { tools: [...helper.tools] }),
        disallowedTools: [T3_SERVER_TOOLS, ...SUBAGENT_TOOLS],
        model: helper.model === undefined ? "inherit" : compileModel(helper.model),
        ...(helper.skills === undefined ? {} : { skills: [...helper.skills] }),
        ...(helper.mcpServers === undefined ? {} : { mcpServers: [...helper.mcpServers] }),
        ...(helper.effort === undefined
          ? {}
          : { effort: helper.effort as "low" | "medium" | "high" | "xhigh" | "max" }),
      },
    ]),
  );
  // The SDK takes `env` as the whole environment, and an absent one means the server's.
  const env = {
    ...(options.env ?? process.env),
    // Helpers launch no helpers, the built-in agents are off, and only so many run at once.
    CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH: "1",
    CLAUDE_AGENT_SDK_DISABLE_BUILTIN_AGENTS: "1",
    CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS: String(profile.maxHelpers ?? DEFAULT_MAX_HELPERS),
    // The signed-in account's claude.ai connectors are not servers this thread was given.
    ENABLE_CLAUDEAI_MCP_SERVERS: "false",
  };
  return {
    ...options,
    tools,
    disallowedTools,
    ...(systemPrompt === undefined ? {} : { systemPrompt }),
    ...(plugins.length === 0 ? {} : { plugins }),
    ...(helpers.length === 0 ? {} : { agents }),
    // Only the servers T3 passes (its own and the thread's switched-on ones), none from files.
    strictMcpConfig: true,
    // The user's own settings would add their plugins, skills and agents to every profiled thread.
    settingSources: ["project", "local"],
    env,
    hooks: {
      ...options.hooks,
      PreToolUse: [
        ...(options.hooks?.PreToolUse ?? []),
        {
          matcher: SUBAGENT_TOOLS.join("|"),
          hooks: [helperLaunchGuard(new Set(helpers.map(([name]) => name)))],
        },
      ],
    },
  };
}
