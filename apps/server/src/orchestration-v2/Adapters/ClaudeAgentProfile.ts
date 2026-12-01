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

/** The start of a merge refusal, which the factory looks for to record the attempt. */
export const MERGE_REFUSED = "Merging is refused here";

const MAIN_BRANCH = /^\+?(?:[^:]*:)?(?:refs\/heads\/)?(?:main|master)$/;
/** Claude Code's tools that run a shell command from their `command` input. */
const COMMAND_TOOLS = new Set(["Bash", "Monitor", "PowerShell"]);
const FORGE_TOOLS = new Set(["gh", "glab", "git"]);
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "eval"]);
const basename = (word: string) => word.slice(word.lastIndexOf("/") + 1);

/** One simple command's words, with quotes and escapes resolved. */
const wordsOf = (command: string) => {
  const words: Array<string> = [];
  let current: string | null = null;
  let quote: string | null = null;
  for (let i = 0; i < command.length; i++) {
    const char = command[i]!;
    if (char === "\\" && quote !== "'" && i + 1 < command.length) {
      current = (current ?? "") + command[++i];
    } else if (quote !== null) {
      if (char === quote) quote = null;
      else current = (current ?? "") + char;
    } else if (char === '"' || char === "'") {
      quote = char;
      current = current ?? "";
    } else if (/\s/.test(char)) {
      if (current !== null) words.push(current);
      current = null;
    } else current = (current ?? "") + char;
  }
  if (current !== null) words.push(current);
  return words;
};

/**
 * Whether one simple command merges or pushes to main. The forge tool is found wherever it
 * stands (after `sudo -u x`, `timeout 60`, `!`, `then`, a path), and a shell given a script runs
 * that script, which is checked in turn.
 */
const simpleCommandMerges = (command: string): boolean => {
  const words = wordsOf(command);
  for (let i = 0; i < words.length; i++) {
    const name = basename(words[i]!);
    if (SHELLS.has(name))
      return words.slice(i + 1).some((arg) => !arg.startsWith("-") && isMergeCommand(arg));
    if (FORGE_TOOLS.has(name)) return mergesOrPushesMain([name, ...words.slice(i + 1)]);
  }
  return false;
};

const mergesOrPushesMain = (words: ReadonlyArray<string>) => {
  const [tool, ...args] = words;
  if (tool === "gh") {
    if (args[0] === "pr" && args[1] === "merge") return true;
    return (
      args[0] === "api" &&
      /\/pulls\/[^\s/]+\/merge\b|\/merges\b|mergePullRequest|enablePullRequestAutoMerge/.test(
        args.join(" "),
      )
    );
  }
  if (tool === "glab") return args[0] === "mr" && args[1] === "merge";
  if (tool !== "git") return false;
  const push = args.indexOf("push");
  if (push === -1) return false;
  const pushArgs = args.slice(push + 1);
  if (pushArgs.some((arg) => arg === "--all" || arg === "--mirror")) return true;
  // The first plain argument is the remote; the rest are refspecs.
  return pushArgs
    .filter((arg) => !arg.startsWith("-"))
    .slice(1)
    .some((ref) => MAIN_BRANCH.test(ref));
};

/**
 * A command line's simple commands, split on separators outside single quotes, with each
 * command substitution (`$(...)`, backticks) as a command of its own.
 */
const commandsOf = (line: string) => {
  const parts: Array<string> = [];
  let current = "";
  let quote: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const char = line[i]!;
    if (char === "\\" && quote !== "'" && i + 1 < line.length) {
      current += char + line[++i];
    } else if (quote === "'") {
      if (char === "'") quote = null;
      current += char;
    } else if (char === "`" || (char === "$" && line[i + 1] === "(")) {
      const close = char === "`" ? "`" : ")";
      const start = char === "`" ? i + 1 : i + 2;
      const end = line.indexOf(close, start);
      parts.push(line.slice(start, end === -1 ? undefined : end));
      i = end === -1 ? line.length : end;
    } else if (quote === '"') {
      if (char === '"') quote = null;
      current += char;
    } else if (char === '"' || char === "'") {
      quote = char;
      current += char;
    } else if (";&|\n(){}".includes(char)) {
      parts.push(current);
      current = "";
    } else current += char;
  }
  parts.push(current);
  return parts.map((part) => part.trim()).filter((part) => part.length > 0);
};

/** Whether a shell command would merge a pull request or push to a main branch. */
export const isMergeCommand = (command: string): boolean =>
  commandsOf(command).some(simpleCommandMerges);

/** Refuses shell merges in every permission mode; pull requests are merged by a person. */
const mergeGuard: HookCallback = async (input) => {
  if (input.hook_event_name !== "PreToolUse" || !COMMAND_TOOLS.has(input.tool_name)) return {};
  const toolInput = (input.tool_input ?? {}) as Record<string, unknown>;
  const command = typeof toolInput.command === "string" ? toolInput.command : "";
  if (!isMergeCommand(command)) return {};
  return denied(
    `${MERGE_REFUSED}: this thread may push its own branch and open pull requests, but never merge one or push to a main branch. A person merges after review.`,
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
        disallowedTools: unique([
          T3_SERVER_TOOLS,
          ...SUBAGENT_TOOLS,
          ...(helper.deniedTools ?? []),
        ]),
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
        // Helpers run their Bash calls through the same hooks.
        ...(profile.refuseMerges === true
          ? [{ matcher: [...COMMAND_TOOLS].join("|"), hooks: [mergeGuard] }]
          : []),
      ],
    },
  };
}
