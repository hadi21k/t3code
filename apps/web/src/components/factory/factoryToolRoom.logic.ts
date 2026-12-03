import {
  factoryToolVariableProblem,
  type FactoryTool,
  type FactoryToolKind,
  type McpServerConfig,
  type McpServerVariable,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import { msg } from "gt-react";

/** One row of the Tool Room: a described tool, or a server T3 Code runs that is not described. */
export interface FactoryRoomRow {
  readonly name: string;
  readonly tool: FactoryTool | null;
  /** An MCP tool whose server no longer exists anywhere on this server. */
  readonly serverMissing: boolean;
}

const serverNamesOf = (settings: Pick<ServerSettings, "mcpServers" | "projectSettingsOverrides">) =>
  new Set([
    ...Object.keys(settings.mcpServers),
    ...Object.values(settings.projectSettingsOverrides).flatMap((overrides) =>
      Object.entries(overrides.mcpServers ?? {})
        .filter(([, server]) => server.transport !== undefined)
        .map(([name]) => name),
    ),
  ]);

/** The room's tools, then the instance's MCP servers nobody described yet, each by name. */
export function factoryRoomRows(
  settings: Pick<ServerSettings, "factoryTools" | "mcpServers" | "projectSettingsOverrides">,
): ReadonlyArray<FactoryRoomRow> {
  const servers = serverNamesOf(settings);
  const described = Object.entries(settings.factoryTools)
    .map(([name, tool]) => ({
      name,
      tool,
      serverMissing: tool.kind === "mcp" && !servers.has(name),
    }))
    .toSorted((left, right) => left.name.localeCompare(right.name));
  const undescribed = Object.keys(settings.mcpServers)
    .filter((name) => settings.factoryTools[name] === undefined)
    .toSorted()
    .map((name) => ({ name, tool: null, serverMissing: false }));
  return [...described, ...undescribed];
}

export const FACTORY_TOOL_KIND_LABELS: Record<FactoryToolKind, string> = {
  mcp: msg("MCP server"),
  command: msg("Command-line tool"),
  api: msg("Internal API"),
};

export interface FactoryToolKeyDraft {
  readonly id: string;
  readonly name: string;
  /** A new value; empty keeps what is stored. */
  readonly value: string;
  /** The name it is stored under, for a key the room already holds. */
  readonly storedAs: string | null;
  /** A plain (not secret) value written into the settings by hand, kept as it is. */
  readonly plainValue: string | null;
}

export interface FactoryToolDraft {
  readonly kind: FactoryToolKind;
  readonly name: string;
  readonly description: string;
  readonly changes: boolean;
  readonly production: boolean;
  /** The systems it reaches, separated by commas. */
  readonly systems: string;
  /** The command, the address, or for a new MCP server its command line or address. */
  readonly target: string;
  readonly keys: ReadonlyArray<FactoryToolKeyDraft>;
  /** Describing a server T3 Code already runs: its command and keys stay as they are. */
  readonly existingServer: boolean;
  /** The tool being changed; null adds one. */
  readonly editing: string | null;
}

let nextKeyId = 0;
export const newFactoryToolKey = (
  name = "",
  storedAs: string | null = null,
  plainValue: string | null = null,
): FactoryToolKeyDraft => ({
  id: `key-${(nextKeyId += 1)}`,
  name,
  value: "",
  storedAs,
  plainValue,
});

export function factoryToolDraftOf(
  name: string | null,
  tool: FactoryTool | null,
  existingServer: boolean,
): FactoryToolDraft {
  return {
    kind: tool?.kind ?? "mcp",
    name: name ?? "",
    description: tool?.description ?? "",
    changes: tool?.changes ?? false,
    production: tool?.production ?? false,
    systems: (tool?.systems ?? []).join(", "),
    target: tool?.command ?? tool?.url ?? "",
    keys: (tool?.env ?? []).map((variable) =>
      newFactoryToolKey(variable.name, variable.name, variable.sensitive ? null : variable.value),
    ),
    existingServer: existingServer || (tool?.kind === "mcp" && name !== null),
    editing: tool === null ? null : name,
  };
}

const TOOL_NAME = /^[a-z][a-z0-9_-]*$/;
const HEADER_NAME = /^[A-Za-z_][A-Za-z0-9_-]*$/;
const HTTP = /^https?:\/\//;

/** What stops the draft from saving, as a message to resolve; null when it can be saved. */
export function factoryToolDraftProblem(
  draft: FactoryToolDraft,
  settings: Pick<ServerSettings, "factoryTools" | "mcpServers">,
): string | null {
  const name = draft.name.trim();
  if (!TOOL_NAME.test(name) || name.length > 48)
    return msg("Name it with lowercase letters, digits, hyphens and underscores.");
  if (name === "t3-code" || name === "t3-code-direct")
    return msg("That name belongs to T3 Code's own server.");
  if (draft.editing === null && settings.factoryTools[name] !== undefined)
    return msg("The Tool Room already has a tool with that name.");
  if (draft.editing === null && !draft.existingServer && settings.mcpServers[name] !== undefined)
    return msg("This server already runs an MCP server with that name. Describe it instead.");
  if (draft.description.trim() === "") return msg("Say in one line what it does.");
  if (!draft.existingServer && draft.target.trim() === "")
    return draft.kind === "api"
      ? msg("Give the API's address.")
      : draft.kind === "command"
        ? msg("Give the command agents run.")
        : msg("Give the command that starts the server, or its address.");
  if (draft.kind === "api" && !HTTP.test(draft.target.trim()))
    return msg("The address starts with http:// or https://.");
  // The address shows in every agent's note, so a sign-in in it would leak.
  if (/^https?:\/\/[^/\s]*@/i.test(draft.target.trim()))
    return msg("Leave the sign-in out of the address and add it as a key.");
  if (draft.description.trim().length > 200) return msg("Keep what it does under 200 characters.");
  const systems = systemsOf(draft.systems);
  if (systems.length > 10 || systems.some((system) => system.length > 60))
    return msg("Name at most 10 systems, each under 60 characters.");
  if (draft.kind !== "mcp" && draft.target.trim().length > (draft.kind === "api" ? 500 : 200))
    return msg("The command or address is too long.");
  const keyNames = draft.keys.map((key) => key.name.trim());
  // MCP keys may be HTTP headers; a command or API's keys are shell variables.
  if (draft.kind === "mcp" && keyNames.some((key) => !HEADER_NAME.test(key)))
    return msg("Name each key with letters, digits, hyphens and underscores.");
  if (draft.kind !== "mcp" && keyNames.some((key) => factoryToolVariableProblem(key) === "invalid"))
    return msg("Name each key with letters, digits and underscores.");
  const reserved =
    draft.kind === "mcp"
      ? undefined
      : keyNames.find((key) => factoryToolVariableProblem(key) === "reserved");
  if (reserved !== undefined)
    return msg("{name} belongs to the agent's own process; name the key differently.", {
      name: reserved,
    });
  if (new Set(keyNames).size !== keyNames.length) return msg("Two keys have the same name.");
  if (draft.keys.some((key) => key.storedAs === null && key.value === ""))
    return msg("Enter a value for each new key.");
  if (
    draft.kind !== "mcp" &&
    draft.changes &&
    !draft.production &&
    // A key typed now is saved as a secret, a plain one left as it is is not.
    !draft.keys.some((key) => key.plainValue === null || key.value !== "")
  )
    return msg(
      "A tool that can change things needs a secret key, so only the agents granted it can use it.",
    );
  // Two tools given to one agent would overwrite each other's variable.
  const taken = Object.entries(settings.factoryTools).flatMap(([other, tool]) =>
    other === draft.editing || tool.kind === "mcp" ? [] : tool.env.map((variable) => variable.name),
  );
  const clash = draft.kind === "mcp" ? undefined : keyNames.find((key) => taken.includes(key));
  if (clash !== undefined)
    return msg("Another tool already uses the key {name}; name this one differently.", {
      name: clash,
    });
  return null;
}

const systemsOf = (text: string) =>
  text
    .split(",")
    .map((system) => system.trim())
    .filter((system) => system.length > 0);

const variablesOf = (
  keys: ReadonlyArray<FactoryToolKeyDraft>,
  owner: string,
): ReadonlyArray<McpServerVariable> =>
  keys.map((key) => {
    const name = key.name.trim();
    if (key.value !== "") return { name, value: key.value, sensitive: true };
    if (key.plainValue !== null) return { name, value: key.plainValue, sensitive: false };
    return {
      name,
      value: "",
      sensitive: true,
      valueRedacted: true,
      ...(key.storedAs !== null && key.storedAs !== name
        ? { storedAs: { server: owner, variable: key.storedAs } }
        : {}),
    };
  });

const splitCommandLine = (line: string) => line.trim().split(/\s+/);

/**
 * The settings change that saves the draft. A new MCP tool also adds T3 Code's server, off in
 * ordinary chats: the factory switches it on for the stages that get it.
 */
export function factoryToolPatch(
  draft: FactoryToolDraft,
): Pick<ServerSettingsPatch, "factoryTools" | "mcpServers"> {
  const name = draft.name.trim();
  const target = draft.target.trim();
  const systems = systemsOf(draft.systems);
  const ownKeys = draft.kind === "mcp" ? [] : variablesOf(draft.keys, name);
  const tool: FactoryTool = {
    kind: draft.kind,
    description: draft.description.trim(),
    changes: draft.production ? false : draft.changes,
    production: draft.production,
    systems,
    ...(draft.kind === "command" ? { command: target } : {}),
    ...(draft.kind === "api" ? { url: target } : {}),
    env: ownKeys,
  };
  if (draft.kind !== "mcp" || draft.existingServer) return { factoryTools: { [name]: tool } };
  const keys = variablesOf(draft.keys, name);
  const [command = "", ...args] = splitCommandLine(target);
  const server: McpServerConfig = {
    enabled: false,
    transport: HTTP.test(target)
      ? { type: "http", url: target, headers: keys }
      : { type: "stdio", command, args, env: keys },
  };
  return { factoryTools: { [name]: tool }, mcpServers: { [name]: server } };
}
