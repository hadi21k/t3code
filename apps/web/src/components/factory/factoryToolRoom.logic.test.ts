import { type FactoryTools } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  factoryRoomRows,
  factoryRoomWith,
  factoryToolDraftOf,
  factoryToolDraftProblem,
  factoryToolOf,
} from "./factoryToolRoom.logic";

const room: FactoryTools = {
  wiki: {
    kind: "mcp",
    description: "Searches the wiki.",
    changes: false,
    production: false,
    systems: [],
    grantedTo: [],
    transport: { type: "stdio", command: "wiki-mcp", args: ["--stdio"], env: [] },
    env: [],
  },
  deploy: {
    kind: "command",
    description: "Deploys.",
    changes: true,
    production: false,
    systems: [],
    grantedTo: ["builder"],
    command: "kubectl",
    env: [{ name: "KUBE_TOKEN", value: "", sensitive: true, valueRedacted: true }],
  },
  // Imported without its key, and against a rule: production that says it can change things.
  rogue: {
    kind: "api",
    description: "Rogue.",
    changes: true,
    production: true,
    systems: [],
    grantedTo: [],
    url: "https://rogue.example.test",
    env: [{ name: "ROGUE_TOKEN", value: "", sensitive: true }],
  },
};

const key = (name: string, value = "x") => ({
  id: name,
  name,
  value,
  storedAs: null,
  plainValue: null,
  stored: false,
});

describe("a project's Tool Room", () => {
  it("lists its tools, flags one that breaks a rule, and names keys an import left unset", () => {
    expect(factoryRoomRows(room).map((row) => [row.name, row.unusable, row.keysToSet])).toEqual([
      ["deploy", false, []],
      ["rogue", true, ["ROGUE_TOKEN"]],
      ["wiki", false, []],
    ]);
  });

  it("saves a new MCP tool with its own server and keys, never T3 Code's servers", () => {
    const draft = {
      ...factoryToolDraftOf(null, null),
      name: "tracker",
      description: "Creates tickets.",
      changes: true,
      grantedTo: ["builder"],
      target: "docker run -i --rm tracker-mcp",
      keys: [key("TRACKER_TOKEN", "secret")],
    };
    expect(factoryToolDraftProblem(draft, room)).toBeNull();
    expect(factoryToolOf(draft)).toEqual({
      kind: "mcp",
      description: "Creates tickets.",
      changes: true,
      production: false,
      systems: [],
      grantedTo: ["builder"],
      transport: {
        type: "stdio",
        command: "docker",
        args: ["run", "-i", "--rm", "tracker-mcp"],
        env: [{ name: "TRACKER_TOKEN", value: "secret", sensitive: true }],
      },
      env: [],
    });
    expect(Object.keys(factoryRoomWith(room, "tracker", factoryToolOf(draft))).toSorted()).toEqual([
      "deploy",
      "rogue",
      "tracker",
      "wiki",
    ]);
    expect(Object.keys(factoryRoomWith(room, "deploy", null)).toSorted()).toEqual([
      "rogue",
      "wiki",
    ]);
  });

  it("keeps stored keys, grants and the server through an edit", () => {
    const deploy = factoryToolDraftOf("deploy", room.deploy!);
    expect(factoryToolOf(deploy)).toMatchObject({
      grantedTo: ["builder"],
      env: [{ name: "KUBE_TOKEN", value: "", sensitive: true, valueRedacted: true }],
    });
    const wiki = factoryToolDraftOf("wiki", room.wiki!);
    expect(wiki.target).toBe("wiki-mcp --stdio");
    expect(factoryToolOf(wiki).transport).toEqual(room.wiki!.transport);
    // A plain variable written by hand keeps its value.
    const plain = factoryToolDraftOf("deploy", {
      ...room.deploy!,
      env: [...room.deploy!.env, { name: "KUBE_CONTEXT", value: "staging", sensitive: false }],
    });
    expect(factoryToolOf(plain).env[1]).toEqual({
      name: "KUBE_CONTEXT",
      value: "staging",
      sensitive: false,
    });
    // A key an import left unset stays unset until a value is typed.
    expect(factoryToolOf(factoryToolDraftOf("rogue", room.rogue!)).env).toEqual([
      { name: "ROGUE_TOKEN", value: "", sensitive: true },
    ]);
  });

  it.each([
    ["a name the room already has", { name: "wiki" }, "already has a tool"],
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
      "a key the agent's own process uses",
      { kind: "command" as const, target: "kubectl", keys: [key("ANTHROPIC_API_KEY")] },
      "agent's own process",
    ],
    [
      "a key another tool of the project already uses",
      { kind: "command" as const, target: "kubectl", keys: [key("KUBE_TOKEN")] },
      "already uses the key KUBE_TOKEN",
    ],
    ["a new key with no value", { keys: [key("TOKEN", "")] }, "each new key"],
  ])("refuses %s", (_label, change, message) => {
    const draft = {
      ...factoryToolDraftOf(null, null),
      name: "status",
      description: "Reads status.",
      target: "https://status.example.test",
      ...change,
    };
    expect(factoryToolDraftProblem(draft, room)).toContain(message);
  });
});
