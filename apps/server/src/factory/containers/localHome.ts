/**
 * What a task whose work must stay on the instance (a benchmark's run, D44) gets from the
 * server's home and environment: enough to commit, and nothing a push or a forge call could
 * authenticate with. Its pull request goes to the server's in-memory forge instead.
 */

/** Git config sections kept: who commits and how git behaves, never `credential`, `url` or `http`. */
const KEPT_GIT_SECTIONS = new Set(["user", "safe", "core", "init", "advice", "color"]);

/** The server's `.gitconfig` with only the sections that cannot carry a sign-in. */
export const localGitConfig = (text: string): string => {
  const kept: Array<string> = [];
  let keep = false;
  for (const line of text.split("\n")) {
    if (/^\s*\[/.test(line)) {
      const header = /^\s*\[\s*([A-Za-z0-9-]+)(?:\s+"[^"\\]*")?\s*\]/.exec(line);
      keep = header !== null && KEPT_GIT_SECTIONS.has(header[1]!.toLowerCase());
    }
    // `include` and `includeIf` sections could pull credentials in from another file.
    if (keep) kept.push(line);
  }
  return kept.join("\n");
};

/** Claude's user file without the MCP servers it lists, whose settings may hold keys. */
export const localClaudeJson = (text: string): string => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return "{}\n";
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return "{}\n";
  const { mcpServers: _servers, projects, ...rest } = parsed as Record<string, unknown>;
  const cleanProjects =
    projects !== null && typeof projects === "object" && !Array.isArray(projects)
      ? Object.fromEntries(
          Object.entries(projects as Record<string, unknown>).map(([key, value]) => {
            if (value === null || typeof value !== "object" || Array.isArray(value)) {
              return [key, value];
            }
            const { mcpServers: _projectServers, ...project } = value as Record<string, unknown>;
            return [key, project];
          }),
        )
      : undefined;
  return `${JSON.stringify(
    { ...rest, ...(cleanProjects === undefined ? {} : { projects: cleanProjects }) },
    null,
    2,
  )}\n`;
};

/** Files of `.config/git` that only shape git's output, never sign it in. */
export const LOCAL_GIT_CONFIG_FILES = ["ignore", "attributes"];

/**
 * Environment names that sign in to a forge or carry git config, blanked for such a task whatever
 * the process holds. Claude's and cloud providers' own sign-ins are left alone: the agent needs them.
 */
const FORGE_NAME =
  /^(GH|GITHUB|GITLAB|GLAB|GITEA|BITBUCKET|HUB)_|^GIT_CONFIG_(KEY|VALUE)_|^GIT_CONFIG_PARAMETERS$|_PAT$|^OAUTH_TOKEN$|^SSH_AUTH_SOCK$|^GIT_CREDENTIAL/i;

/**
 * The environment such a task's process gets on top of its own: every forge sign-in name it holds
 * blanked, and git and ssh told never to prompt.
 */
export const localTaskEnv = (
  serverEnv: Readonly<Record<string, string | undefined>>,
): Readonly<Record<string, string>> => ({
  ...Object.fromEntries(
    Object.keys(serverEnv)
      .filter((name) => FORGE_NAME.test(name))
      .map((name) => [name, ""]),
  ),
  GH_TOKEN: "",
  GITHUB_TOKEN: "",
  GH_ENTERPRISE_TOKEN: "",
  GITLAB_TOKEN: "",
  GLAB_TOKEN: "",
  GIT_CONFIG_COUNT: "0",
  GH_CONFIG_DIR: "/nonexistent",
  GIT_TERMINAL_PROMPT: "0",
  GIT_ASKPASS: "/bin/false",
  SSH_ASKPASS: "/bin/false",
  GIT_SSH_COMMAND: "false",
  SSH_AUTH_SOCK: "",
});
