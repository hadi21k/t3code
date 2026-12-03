import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { McpServerName, McpServerVariable } from "./agentTools.ts";

/**
 * A factory Tool Room tool (D46). An MCP tool describes T3 Code's server of the same name, whose
 * command and keys stay in `mcpServers`; a command-line tool or internal API brings its own
 * variables, kept in the secret store like a server's.
 */
export const FactoryToolKind = Schema.Literals(["mcp", "command", "api"]);
export type FactoryToolKind = typeof FactoryToolKind.Type;

const FACTORY_TOOL_DESCRIPTION_MAX_CHARS = 200;
const FACTORY_TOOL_SYSTEMS_MAX = 10;

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** The agent's own process reads these, so a tool's key may not take one. */
const RESERVED_ENV =
  /^(PATH|HOME|SHELL|USER|TMPDIR|ENV|BASH_ENV|ENABLE_TOOL_SEARCH|NO_PROXY|ALL_PROXY|HTTPS?_PROXY|(NODE|LD|DYLD|GIT|MCP|DISABLE|CLAUDE|ANTHROPIC|T3CODE)_.*)$/i;

/** Why a command or API tool's variable name cannot be used, or null. */
export function factoryToolVariableProblem(name: string): "invalid" | "reserved" | null {
  return !ENV_NAME.test(name) ? "invalid" : RESERVED_ENV.test(name) ? "reserved" : null;
}

export const FactoryTool = Schema.Struct({
  kind: FactoryToolKind,
  /** One line on what it does: the stage's note shows it, the full schema loads on search. */
  description: Schema.String,
  /** It can change something (a ticket, a row, a deploy): only granted roles get it. */
  changes: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /** It reaches production, which agents only read (D46): such a tool never changes anything. */
  production: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /** The systems it reaches, as people name them ("GitHub", "Grafana"). */
  systems: Schema.Array(Schema.String).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  /** A command-line tool: the command agents run. */
  command: Schema.optionalKey(Schema.String),
  /** An internal API: its base address. */
  url: Schema.optionalKey(Schema.String),
  /** A command or API's environment variables; a sensitive one lives in the secret store. */
  env: Schema.Array(McpServerVariable).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
});
export type FactoryTool = typeof FactoryTool.Type;

/**
 * A tool as a save may write it. Only saves are held to these rules: a settings file that breaks
 * one (written by hand or by an older build) still loads, since a refused file resets them all.
 */
export const FactoryToolSave = FactoryTool.check(
  Schema.makeFilter((tool) =>
    tool.description.trim().length === 0 ||
    tool.description.length > FACTORY_TOOL_DESCRIPTION_MAX_CHARS
      ? `Say in at most ${FACTORY_TOOL_DESCRIPTION_MAX_CHARS} characters what the tool does.`
      : tool.systems.length > FACTORY_TOOL_SYSTEMS_MAX ||
          tool.systems.some((system) => system.trim().length === 0 || system.length > 60)
        ? `Name at most ${FACTORY_TOOL_SYSTEMS_MAX} systems, each under 60 characters.`
        : (tool.command?.length ?? 0) > 200 || (tool.url?.length ?? 0) > 500
          ? "The command or address is too long."
          : tool.production && tool.changes
            ? "A tool that reaches production only reads: a change to production is the owner's."
            : tool.kind === "command" && (tool.command ?? "").trim() === ""
              ? "A command-line tool needs its command."
              : tool.kind === "api" && (tool.url ?? "").trim() === ""
                ? "An internal API needs its address."
                : tool.url !== undefined && /^[a-z][a-z0-9+.-]*:\/\/[^/]*@/i.test(tool.url)
                  ? "An address carries no sign-in: put keys in the tool's variables."
                  : // Only granted agents get its secret key; without one nothing keeps the others out.
                    tool.kind !== "mcp" &&
                      tool.changes &&
                      !tool.env.some((variable) => variable.sensitive)
                    ? "A command-line tool or internal API that can change things needs a secret key."
                    : tool.kind !== "mcp" &&
                        tool.env.some(
                          (variable) => factoryToolVariableProblem(variable.name) !== null,
                        )
                      ? "A key's name uses letters, digits and underscores, and none the agent's own process uses."
                      : true,
  ),
);

/** The instance's room, keyed by tool name; an MCP tool's name is its server's. */
export const FactoryTools = Schema.Record(McpServerName, FactoryTool);
export type FactoryTools = typeof FactoryTools.Type;
