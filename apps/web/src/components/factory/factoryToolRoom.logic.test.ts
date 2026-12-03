import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  factoryRoomRows,
  factoryToolDraftOf,
  factoryToolDraftProblem,
  factoryToolPatch,
} from "./factoryToolRoom.logic";

const settings: ServerSettings = {
  ...DEFAULT_SERVER_SETTINGS,
  mcpServers: {
    github: {
      enabled: true,
      transport: { type: "http", url: "https://example.test/mcp", headers: [] },
    },
    wiki: { enabled: false, transport: { type: "stdio", command: "wiki", args: [], env: [] } },
  },
  factoryTools: {
    wiki: {
      kind: "mcp",
      description: "Searches the wiki.",
      changes: false,
      production: false,
      systems: [],
      env: [],
    },
    gone: {
      kind: "mcp",
      description: "Gone.",
      changes: false,
      production: false,
      systems: [],
      env: [],
    },
    deploy: {
      kind: "command",
      description: "Deploys.",
      changes: true,
      production: false,
      systems: [],
      command: "kubectl",
      env: [{ name: "KUBE_TOKEN", value: "", sensitive: true, valueRedacted: true }],
    },
  },
};

describe("the Tool Room", () => {
  it("lists described tools, then the servers nobody described, and flags a tool whose server is gone", () => {
    expect(
      factoryRoomRows(settings).map((row) => [row.name, row.tool !== null, row.serverMissing]),
    ).toEqual([
      ["deploy", true, false],
      ["gone", true, true],
      ["wiki", true, false],
      ["github", false, false],
    ]);
  });

  it("adds a new MCP tool with T3 Code's server, off in ordinary chats, its keys in the server", () => {
    const draft = {
      ...factoryToolDraftOf(null, null, false),
      name: "tracker",
      description: "Creates tickets.",
      changes: true,
      target: "npx tracker-mcp --stdio",
      keys: [{ id: "k", name: "TRACKER_TOKEN", value: "secret", storedAs: null, plainValue: null }],
    };
    expect(factoryToolDraftProblem(draft, settings)).toBeNull();
    expect(factoryToolPatch(draft)).toEqual({
      factoryTools: {
        tracker: {
          kind: "mcp",
          description: "Creates tickets.",
          changes: true,
          production: false,
          systems: [],
          env: [],
        },
      },
      mcpServers: {
        tracker: {
          enabled: false,
          transport: {
            type: "stdio",
            command: "npx",
            args: ["tracker-mcp", "--stdio"],
            env: [{ name: "TRACKER_TOKEN", value: "secret", sensitive: true }],
          },
        },
      },
    });
  });

  it("keeps a stored key, moves a renamed one, and never lets a production tool change things", () => {
    const draft = factoryToolDraftOf("deploy", settings.factoryTools.deploy!, false);
    const renamed = {
      ...draft,
      production: true,
      keys: [{ ...draft.keys[0]!, name: "KUBE_READ_TOKEN" }],
    };
    expect(factoryToolPatch(renamed).factoryTools?.deploy).toMatchObject({
      changes: false,
      production: true,
      command: "kubectl",
      env: [
        {
          name: "KUBE_READ_TOKEN",
          value: "",
          sensitive: true,
          valueRedacted: true,
          storedAs: { server: "deploy", variable: "KUBE_TOKEN" },
        },
      ],
    });
    expect(factoryToolPatch(draft).mcpServers).toBeUndefined();
    // A plain variable written by hand keeps its value through an edit.
    const withPlain = factoryToolDraftOf(
      "deploy",
      {
        ...settings.factoryTools.deploy!,
        env: [{ name: "KUBE_CONTEXT", value: "staging", sensitive: false }],
      },
      false,
    );
    expect(factoryToolPatch(withPlain).factoryTools?.deploy?.env).toEqual([
      { name: "KUBE_CONTEXT", value: "staging", sensitive: false },
    ]);
  });

  it.each([
    ["a name taken by a server nobody described", { name: "github" }, "Describe it instead"],
    ["T3 Code's own server name", { name: "t3-code" }, "T3 Code's own server"],
    [
      "an API without an address scheme",
      { kind: "api" as const, target: "status.local" },
      "http://",
    ],
    [
      "a sign-in inside the address",
      { kind: "api" as const, target: "https://user:token@status.example.test" },
      "Leave the sign-in out",
    ],
    [
      "a command that can change things with no key",
      { kind: "command" as const, target: "kubectl", changes: true },
      "needs a secret key",
    ],
    [
      "an API that can change things with only a plain variable",
      {
        kind: "api" as const,
        changes: true,
        keys: [{ id: "k", name: "REGION", value: "", storedAs: "REGION", plainValue: "eu" }],
      },
      "needs a secret key",
    ],
    [
      "a key another tool already uses",
      {
        kind: "command" as const,
        target: "kubectl",
        keys: [{ id: "k", name: "KUBE_TOKEN", value: "x", storedAs: null, plainValue: null }],
      },
      "already uses the key KUBE_TOKEN",
    ],
    [
      "a key the agent's own process uses",
      {
        kind: "command" as const,
        target: "kubectl",
        keys: [
          { id: "k", name: "ANTHROPIC_API_KEY", value: "x", storedAs: null, plainValue: null },
        ],
      },
      "agent's own process",
    ],
    [
      "a hyphen in a command's key",
      {
        kind: "command" as const,
        target: "kubectl",
        keys: [{ id: "k", name: "API-TOKEN", value: "x", storedAs: null, plainValue: null }],
      },
      "letters, digits and underscores",
    ],
    [
      "a new key with no value",
      { keys: [{ id: "k", name: "TOKEN", value: "", storedAs: null, plainValue: null }] },
      "each new key",
    ],
  ])("refuses %s", (_label, change, message) => {
    const draft = {
      ...factoryToolDraftOf(null, null, false),
      name: "status",
      description: "Reads status.",
      target: "https://status.example.test",
      ...change,
    };
    expect(factoryToolDraftProblem(draft, settings)).toContain(message);
  });
});
