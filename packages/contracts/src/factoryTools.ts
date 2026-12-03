import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { McpServerName, McpServerTransport, McpServerVariable } from "./agentTools.ts";

/**
 * A project's Tool Room tool (D46, D56), kept in that project's settings overrides with its keys
 * in the secret store under the project's name. An MCP tool carries its own server, which only
 * the project's factory stages get; a command-line tool or internal API carries its variables.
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

/**
 * Field checks stay out of the schema on purpose: a settings file that breaks one (written by
 * hand or by an older build) still loads, since a refused file resets every setting. A tool that
 * breaks a rule (`factoryToolProblem`) is shown as such and given to no stage.
 */
export const FactoryTool = Schema.Struct({
  kind: FactoryToolKind,
  /** One line on what it does: the stage's note shows it, the full schema loads on search. */
  description: Schema.String,
  /** It can change something (a ticket, a row, a deploy): only the agents in `grantedTo` get it. */
  changes: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /** It reaches production, which agents only read (D46): such a tool never changes anything. */
  production: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /** The systems it reaches, as people name them ("GitHub", "Grafana"). */
  systems: Schema.Array(Schema.String).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  /** The project's agents a tool that can change things is granted to. */
  grantedTo: Schema.Array(Schema.String).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  /** An MCP tool: its server, with its keys as the transport's variables. */
  transport: Schema.optionalKey(McpServerTransport),
  /** A command-line tool: the command agents run. */
  command: Schema.optionalKey(Schema.String),
  /** An internal API: its base address. */
  url: Schema.optionalKey(Schema.String),
  /** A command or API's environment variables; a sensitive one lives in the secret store. */
  env: Schema.Array(McpServerVariable).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
});
export type FactoryTool = typeof FactoryTool.Type;

/** A project's room, keyed by tool name. */
export const FactoryTools = Schema.Record(McpServerName, FactoryTool);
export type FactoryTools = typeof FactoryTools.Type;

/** The variables that carry a tool's keys: its server's for an MCP tool, else its own. */
export function factoryToolVariables(tool: FactoryTool): ReadonlyArray<McpServerVariable> {
  if (tool.kind !== "mcp") return tool.env;
  const transport = tool.transport;
  return transport === undefined
    ? []
    : transport.type === "stdio"
      ? transport.env
      : transport.headers;
}

/** Why no stage may get this tool, in English for logs and the record; null when it may. */
export function factoryToolProblem(tool: FactoryTool): string | null {
  if (
    tool.description.trim().length === 0 ||
    tool.description.length > FACTORY_TOOL_DESCRIPTION_MAX_CHARS
  )
    return `Say in at most ${FACTORY_TOOL_DESCRIPTION_MAX_CHARS} characters what the tool does.`;
  if (
    tool.systems.length > FACTORY_TOOL_SYSTEMS_MAX ||
    tool.systems.some((system) => system.trim().length === 0 || system.length > 60)
  )
    return `Name at most ${FACTORY_TOOL_SYSTEMS_MAX} systems, each under 60 characters.`;
  if (tool.production && tool.changes)
    return "A tool that reaches production only reads: a change to production is the owner's.";
  if (tool.kind === "mcp" && tool.transport === undefined) return "An MCP tool needs its server.";
  if (tool.kind === "command" && (tool.command ?? "").trim() === "")
    return "A command-line tool needs its command.";
  if (tool.kind === "api" && (tool.url ?? "").trim() === "")
    return "An internal API needs its address.";
  const address = tool.url ?? (tool.transport?.type === "http" ? tool.transport.url : undefined);
  // The address shows in every agent's note, so a sign-in in it would leak.
  if (address !== undefined && /^[a-z][a-z0-9+.-]*:\/\/[^/]*@/i.test(address))
    return "An address carries no sign-in: put keys in the tool's variables.";
  // Only granted agents get its secret key; without one nothing keeps the others out.
  if (tool.kind !== "mcp" && tool.changes && !tool.env.some((variable) => variable.sensitive))
    return "A command-line tool or internal API that can change things needs a secret key.";
  if (
    tool.kind !== "mcp" &&
    tool.env.some((variable) => factoryToolVariableProblem(variable.name) !== null)
  )
    return "A key's name uses letters, digits and underscores, and none the agent's own process uses.";
  return null;
}
