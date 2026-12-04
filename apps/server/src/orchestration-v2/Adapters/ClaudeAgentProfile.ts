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

/** Claude Code's tools that run a shell command from their `command` input. */
export const COMMAND_TOOLS: ReadonlySet<string> = new Set(["Bash", "Monitor", "PowerShell"]);

/**
 * Merges and pushes to a main branch, matched in the command's text wherever they stand
 * (behind wrappers, paths, `sh -c`, `eval`, substitutions, any shell's quoting). The match errs
 * toward refusing: text that only mentions such a command is refused too, and the agent
 * rephrases. A separator ends a push's refspecs, so a later `--base main` is not read as one.
 */
const MERGE_PATTERNS: ReadonlyArray<RegExp> = [
  /\b(?:gh|glab)(?:\.exe)?["']?\s+(?:pr|mr)\s+merge\b/i,
  /\bgh(?:\.exe)?["']?\s+api\b[^\n]*\/(?:pulls\/[^\s/]+\/merge|merges)\b/i,
  /\b(?:mergePullRequest|enablePullRequestAutoMerge)\b/,
  /\bgit(?:\.exe)?["']?\s[^\n;&|]*\bpush\b[^\n;&|]*(?:\s|:|\+|["'])(?:refs\/heads\/)?(?:main|master)(?=["'\s;&|)]|$)/i,
  /\bgit(?:\.exe)?["']?\s[^\n;&|]*\bpush\b[^\n;&|]*\s--(?:all|mirror)\b/i,
];

/** Whether a shell command would merge a pull request or push to a main branch. */
export const isMergeCommand = (command: string): boolean => {
  // A backslash or PowerShell backtick before a newline continues the line.
  const text = command.replace(/[\\`]\r?\n/g, " ");
  return MERGE_PATTERNS.some((pattern) => pattern.test(text));
};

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

/** The start of a write refusal, which the factory looks for to record the attempt. */
export const WRITE_REFUSED = "Changing the work is refused here";

/** Claude Code's tools that change a file. */
const FILE_EDIT_TOOLS = ["Edit", "Write", "MultiEdit", "NotebookEdit"] as const;

/** A git call up to its subcommand: global options such as `-C dir` or `-c key=value` may come first. */
const VALUE = String.raw`(?:[^\s"']|"[^"]*"|'[^']*')+`;
const GIT = String.raw`\bgit(?:\.exe)?["']?(?:\s+(?:-[Cc]\s+${VALUE}|--(?:git-dir|work-tree|namespace|exec-path|config-env)(?:=|\s+)${VALUE}|--[\w-]+(?:=${VALUE})?|-[pP]))*\s+["']?`;

/**
 * Commands that change the repository's history, refs, index or tracked files, matched in the
 * command's text like the merge patterns. Reads (`status`, `diff`, `log`, `show`, `branch --list`)
 * pass; anything ambiguous is refused.
 */
/** Pull request, issue, repository and release writes, and API calls that change something. */
const FORGE_WRITE_PATTERNS: ReadonlyArray<RegExp> = [
  /\b(?:gh|glab)(?:\.exe)?["']?\s+(?:pr|mr)\s+(?:create|merge|edit|update|close|reopen|comment|review|ready|lock|unlock|note|approve)\b/i,
  /\bgh(?:\.exe)?["']?\s+issue\s+(?:create|edit|close|reopen|comment|delete|lock|unlock|transfer|pin|unpin)\b/i,
  /\bgh(?:\.exe)?["']?\s+repo\s+(?:create|edit|delete|rename|archive|unarchive|sync|fork)\b/i,
  /\bgh(?:\.exe)?["']?\s+release\s+(?:create|edit|delete|upload|delete-asset)\b/i,
  /\bgh(?:\.exe)?["']?\s+api\b[^\n]*\s(?:-X|--method)[=\s]*["']?(?!GET\b)[A-Za-z]/i,
  /\bgh(?:\.exe)?["']?\s+api\b(?![^\n]*\bgraphql\b)[^\n]*\s(?:-f|-F|--field|--raw-field|--input)\b/i,
  /\bgh(?:\.exe)?["']?\s+api\b[^\n]*\bmutation\b/i,
];

const WRITE_PATTERNS: ReadonlyArray<RegExp> = [
  new RegExp(
    String.raw`${GIT}(?:commit|push|pull|merge|merge-file|rebase|reset|revert|cherry-pick|am|apply|checkout|switch|restore|rm|mv|add|stage|update-ref|clean|bisect|symbolic-ref|read-tree|update-index|notes|replace|submodule|sparse-checkout|filter-branch|commit-tree)\b`,
    "i",
  ),
  new RegExp(String.raw`${GIT}reflog\s+(?:expire|delete)\b`, "i"),
  new RegExp(String.raw`${GIT}(?:gc|prune|maintenance)\b`, "i"),
  // An alias set on the command line can name any write; it is refused whatever it names.
  /\bgit(?:\.exe)?["']?\s[^\n;&|]*(?:-c\s*["']?|--config-env[=\s]["']?)alias\./i,
  new RegExp(String.raw`${GIT}stash\b(?!\s+(?:list|show)\b)`, "i"),
  new RegExp(
    String.raw`${GIT}tag\s+(?:-[adsfmu]\b|--(?:delete|annotate|sign|force|message)|[^-\s])`,
    "i",
  ),
  new RegExp(
    String.raw`${GIT}branch\s+(?:[^\n;&|]*\s)?(?:-[dDmMcCfu]\b|--(?:delete|move|copy|force|set-upstream-to|unset-upstream|edit-description)\b)`,
    "i",
  ),
  new RegExp(String.raw`${GIT}branch\s+[^-\s]`, "i"),
  new RegExp(String.raw`${GIT}worktree\s+(?:add|remove|move|prune|lock|unlock|repair)\b`, "i"),
  new RegExp(String.raw`${GIT}remote\s+(?:add|remove|rm|rename|set-url|set-head|prune)\b`, "i"),
  new RegExp(
    String.raw`${GIT}config\b(?![^\n;&|]*\s(?:--get\b|--get-all|--get-regexp|--list|-l\b))`,
    "i",
  ),
  ...FORGE_WRITE_PATTERNS,
];

/** Whether a shell command would change the repository's history, refs, index or tracked files. */
export const isRepositoryWriteCommand = (command: string): boolean => {
  const text = command.replace(/[\\`]\r?\n/g, " ");
  return WRITE_PATTERNS.some((pattern) => pattern.test(text));
};

/**
 * Refuses file edits and history changes in every permission mode, while commands that only
 * read or run things (tests, the app) go through. A hook deny, not a removed tool, so the
 * agent sees why and reports what should change instead.
 */
const writeGuard: HookCallback = async (input) => {
  if (input.hook_event_name !== "PreToolUse") return {};
  const toolInput = (input.tool_input ?? {}) as Record<string, unknown>;
  const command = typeof toolInput.command === "string" ? toolInput.command : "";
  const isEdit = (FILE_EDIT_TOOLS as ReadonlyArray<string>).includes(input.tool_name);
  if (!isEdit && !(COMMAND_TOOLS.has(input.tool_name) && isRepositoryWriteCommand(command))) {
    return {};
  }
  return denied(
    `${WRITE_REFUSED}: this thread reviews the work and may run anything, but may not edit files or change the repository's history. Report what should change instead.`,
  );
};

/** The start of a publish refusal, which the factory looks for to record the attempt. */
export const PUBLISH_REFUSED = "Publishing is refused here";

/** Every push, to any remote, and every forge write; text that only mentions one is refused too. */
const PUBLISH_PATTERNS: ReadonlyArray<RegExp> = [
  new RegExp(String.raw`${GIT}(?:push|send-email|request-pull)\b`, "i"),
  /\bgit(?:\.exe)?["']?\s[^\n;&|]*(?:-c\s*["']?|--config-env[=\s]["']?)alias\./i,
  ...FORGE_WRITE_PATTERNS,
];

/** Whether a shell command would push a branch or write to a forge. */
export const isPublishCommand = (command: string): boolean => {
  const text = command.replace(/[\\`]\r?\n/g, " ");
  return PUBLISH_PATTERNS.some((pattern) => pattern.test(text));
};

/** Keeps a thread's work on this machine: nothing it does reaches a remote or a forge. */
const publishGuard: HookCallback = async (input) => {
  if (input.hook_event_name !== "PreToolUse" || !COMMAND_TOOLS.has(input.tool_name)) return {};
  const toolInput = (input.tool_input ?? {}) as Record<string, unknown>;
  const command = typeof toolInput.command === "string" ? toolInput.command : "";
  if (!isPublishCommand(command)) return {};
  return denied(
    `${PUBLISH_REFUSED}: this thread's work stays on this machine. Commit locally; never push a branch or open, change or comment on a pull request or issue.`,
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
        ...(profile.refusePublish === true
          ? [{ matcher: [...COMMAND_TOOLS].join("|"), hooks: [publishGuard] }]
          : []),
        ...(profile.refuseWrites === true
          ? [{ matcher: [...FILE_EDIT_TOOLS, ...COMMAND_TOOLS].join("|"), hooks: [writeGuard] }]
          : []),
      ],
    },
  };
}
