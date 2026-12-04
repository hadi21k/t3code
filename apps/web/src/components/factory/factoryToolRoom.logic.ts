import {
  type FactoryTool,
  type FactoryToolKind,
  type FactoryTools,
  factoryToolProblem,
  factoryToolVariableProblem,
  factoryToolVariables,
  type McpServerTransport,
  type McpServerVariable,
  mcpServerTransportSummary,
} from "@t3tools/contracts";
import { msg } from "gt-react";

/** One row of a project's Tool Room. */
export interface FactoryRoomRow {
  readonly name: string;
  readonly tool: FactoryTool;
  /** It breaks a rule (written by hand or by an older build), so no stage gets it. */
  readonly unusable: boolean;
  /** Sensitive keys with no value stored, as after an import. */
  readonly keysToSet: ReadonlyArray<string>;
}

/** Keys a tool names that hold no value: sensitive, not stored, nothing typed. */
const factoryToolKeysToSet = (tool: FactoryTool): ReadonlyArray<string> =>
  factoryToolVariables(tool)
    .filter((variable) => variable.sensitive && !variable.valueRedacted && variable.value === "")
    .map((variable) => variable.name);

export function factoryRoomRows(room: FactoryTools | undefined): ReadonlyArray<FactoryRoomRow> {
  return Object.entries(room ?? {})
    .map(([name, tool]) => ({
      name,
      tool,
      unusable: factoryToolProblem(tool) !== null,
      keysToSet: factoryToolKeysToSet(tool),
    }))
    .toSorted((left, right) => left.name.localeCompare(right.name));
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
  /** Stored with a value (false after an import, until one is typed). */
  readonly stored: boolean;
}

export interface FactoryToolDraft {
  readonly kind: FactoryToolKind;
  readonly name: string;
  readonly description: string;
  readonly changes: boolean;
  readonly production: boolean;
  /** The systems it reaches, separated by commas. */
  readonly systems: string;
  /** The command, the address, or an MCP server's command line or address. */
  readonly target: string;
  readonly keys: ReadonlyArray<FactoryToolKeyDraft>;
  readonly grantedTo: ReadonlyArray<string>;
  /** The tool being changed; null adds one. */
  readonly editing: string | null;
  /** An MCP tool's server as stored, kept as it is unless `target` changes. */
  readonly server: McpServerTransport | null;
  readonly storedTarget: string;
}

let nextKeyId = 0;
export const newFactoryToolKey = (variable?: McpServerVariable): FactoryToolKeyDraft => ({
  id: `key-${(nextKeyId += 1)}`,
  name: variable?.name ?? "",
  value: "",
  storedAs: variable === undefined ? null : variable.name,
  plainValue: variable === undefined || variable.sensitive ? null : variable.value,
  stored: variable !== undefined && (!variable.sensitive || variable.valueRedacted === true),
});

export function factoryToolDraftOf(
  name: string | null,
  tool: FactoryTool | null,
): FactoryToolDraft {
  const target =
    tool?.kind === "mcp" && tool.transport !== undefined
      ? mcpServerTransportSummary(tool.transport)
      : (tool?.command ?? tool?.url ?? "");
  return {
    kind: tool?.kind ?? "mcp",
    name: name ?? "",
    description: tool?.description ?? "",
    changes: tool?.changes ?? false,
    production: tool?.production ?? false,
    systems: (tool?.systems ?? []).join(", "),
    target,
    keys: tool === null ? [] : factoryToolVariables(tool).map(newFactoryToolKey),
    grantedTo: tool?.grantedTo ?? [],
    editing: tool === null ? null : name,
    server: tool?.kind === "mcp" ? (tool.transport ?? null) : null,
    storedTarget: target,
  };
}

const TOOL_NAME = /^[a-z][a-z0-9_-]*$/;
const HEADER_NAME = /^[A-Za-z_][A-Za-z0-9_-]*$/;
const HTTP = /^https?:\/\//;

/** What stops the draft from saving, as a message to resolve; null when it can be saved. */
export function factoryToolDraftProblem(
  draft: FactoryToolDraft,
  room: FactoryTools | undefined,
  /** T3 Code's own MCP servers for the project, which a room tool may not shadow. */
  serverNames: ReadonlyArray<string> = [],
): string | null {
  const name = draft.name.trim();
  if (!TOOL_NAME.test(name) || name.length > 48)
    return msg("Name it with lowercase letters, digits, hyphens and underscores.");
  if (name === "t3-code" || name === "t3-code-direct")
    return msg("That name belongs to T3 Code's own server.");
  if (draft.editing === null && room?.[name] !== undefined)
    return msg("The Tool Room already has a tool with that name.");
  if (serverNames.includes(name))
    return msg("T3 Code already runs an MCP server with that name. Name the tool differently.");
  if (draft.description.trim() === "") return msg("Say in one line what it does.");
  const target = draft.target.trim();
  if (target === "")
    return draft.kind === "api"
      ? msg("Give the API's address.")
      : draft.kind === "command"
        ? msg("Give the command agents run.")
        : msg("Give the command that starts the server, or its address.");
  if (draft.kind === "api" && !HTTP.test(target))
    return msg("The address starts with http:// or https://.");
  // The address shows in every agent's note, so a sign-in in it would leak.
  if (/^https?:\/\/[^/\s]*@/i.test(target))
    return msg("Leave the sign-in out of the address and add it as a key.");
  if (draft.description.trim().length > 200) return msg("Keep what it does under 200 characters.");
  const systems = systemsOf(draft.systems);
  if (systems.length > 10 || systems.some((system) => system.length > 60))
    return msg("Name at most 10 systems, each under 60 characters.");
  if (draft.kind !== "mcp" && target.length > (draft.kind === "api" ? 500 : 200))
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
  const taken = Object.entries(room ?? {}).flatMap(([other, tool]) =>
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
    // A key never stored (as after an import) stays empty until a value is typed.
    if (!key.stored) return { name, value: "", sensitive: true };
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

/** The tool a draft saves; its keys go to the secret store when the settings are saved. */
export function factoryToolOf(draft: FactoryToolDraft): FactoryTool {
  const name = draft.name.trim();
  const target = draft.target.trim();
  const keys = variablesOf(draft.keys, name);
  const [command = "", ...args] = splitCommandLine(target);
  const changes = draft.production ? false : draft.changes;
  return {
    kind: draft.kind,
    description: draft.description.trim(),
    changes,
    production: draft.production,
    systems: systemsOf(draft.systems),
    grantedTo: changes ? draft.grantedTo : [],
    ...(draft.kind === "mcp"
      ? {
          transport:
            // An unchanged command line keeps its arguments as stored, spaces included.
            draft.server !== null && target === draft.storedTarget.trim()
              ? draft.server.type === "stdio"
                ? { ...draft.server, env: keys }
                : { ...draft.server, headers: keys }
              : HTTP.test(target)
                ? { type: "http" as const, url: target, headers: keys }
                : { type: "stdio" as const, command, args, env: keys },
        }
      : {}),
    ...(draft.kind === "command" ? { command: target } : {}),
    ...(draft.kind === "api" ? { url: target } : {}),
    env: draft.kind === "mcp" ? [] : keys,
  };
}

/** The project's room with one tool set, or removed (null). */
export function factoryRoomWith(
  room: FactoryTools | undefined,
  name: string,
  tool: FactoryTool | null,
): FactoryTools {
  const { [name]: _replaced, ...others } = room ?? {};
  return tool === null ? others : { ...others, [name]: tool };
}

export interface FactoryRoomImport {
  readonly room: FactoryTools;
  /** Imported tools left out, with why, as messages to resolve. */
  readonly refused: ReadonlyArray<{ readonly name: string; readonly problem: string }>;
  /** `tool KEY` for every key the import leaves for the owner to set. */
  readonly keysToSet: ReadonlyArray<string>;
}

// Settings expand `${NAME}` from the host's environment, which a shared file must not reach.
const REFERENCE = /\$\{/;

/**
 * A setup file's tools added to the room, each held to the dialog's rules. A tool the room
 * already has keeps the keys it stores under the same names; any other key waits to be set.
 */
export function factoryRoomImport(
  room: FactoryTools | undefined,
  imported: FactoryTools,
  serverNames: ReadonlyArray<string> = [],
): FactoryRoomImport {
  let next: FactoryTools = room ?? {};
  const refused: Array<{ readonly name: string; readonly problem: string }> = [];
  const keysToSet: Array<string> = [];
  for (const [name, tool] of Object.entries(imported).toSorted(([a], [b]) => a.localeCompare(b))) {
    const existing = room?.[name];
    const stored = new Set(
      existing === undefined
        ? []
        : factoryToolVariables(existing)
            .filter((variable) => variable.sensitive && variable.valueRedacted === true)
            .map((variable) => variable.name),
    );
    const keep = (variable: McpServerVariable): McpServerVariable =>
      variable.sensitive && stored.has(variable.name)
        ? { name: variable.name, value: "", sensitive: true, valueRedacted: true }
        : variable;
    const merged: FactoryTool = {
      ...tool,
      env: tool.env.map(keep),
      ...(tool.transport === undefined
        ? {}
        : {
            transport:
              tool.transport.type === "stdio"
                ? { ...tool.transport, env: tool.transport.env.map(keep) }
                : { ...tool.transport, headers: tool.transport.headers.map(keep) },
          }),
    };
    const draft = {
      ...factoryToolDraftOf(name, merged),
      editing: existing === undefined ? null : name,
    };
    const problem = REFERENCE.test(JSON.stringify(merged))
      ? msg("It names a variable of this server's own environment, which a setup file may not.")
      : factoryToolDraftProblem(draft, next, serverNames);
    if (problem !== null) {
      refused.push({ name, problem });
      continue;
    }
    next = factoryRoomWith(next, name, merged);
    keysToSet.push(...factoryToolKeysToSet(merged).map((key) => `${name} ${key}`));
  }
  return { room: next, refused, keysToSet };
}
