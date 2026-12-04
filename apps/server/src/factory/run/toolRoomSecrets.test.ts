import {
  DEFAULT_SERVER_SETTINGS,
  FactoryTool,
  ProjectId,
  type ServerSettings,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { resolveAgentTools, sessionToolOverridesOf } from "../../mcp/resolveAgentTools.ts";
import { claudeEffectiveQueryPolicyKey } from "../../orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import { roomToolsOf } from "../../workflows/workflowAgent.ts";
import {
  materializeMcpServerSecrets,
  mcpServerSecretNames,
  planMcpServerSecrets,
  redactMcpServerSecrets,
} from "../../mcpServerSecrets.ts";
import { roomOf, stageToolsOf, toolNoteOf } from "./toolRoom.ts";

const b64 = (text: string) => Buffer.from(text, "utf8").toString("base64url");
const decodeTool = Schema.decodeUnknownSync(FactoryTool);
const projectA = ProjectId.make("project-a");
const projectB = ProjectId.make("project-b");

const roomA = {
  deploy: decodeTool({
    kind: "command",
    description: "Deploys the app.",
    changes: true,
    grantedTo: ["builder"],
    command: "kubectl",
    env: [
      { name: "KUBE_TOKEN", value: "kube-secret", sensitive: true },
      { name: "KUBE_CONTEXT", value: "staging" },
    ],
  }),
  wiki: decodeTool({
    kind: "mcp",
    description: "Searches the wiki.",
    transport: {
      type: "stdio",
      command: "wiki-mcp",
      args: [],
      env: [{ name: "WIKI_TOKEN", value: "wiki-secret", sensitive: true }],
    },
  }),
};
const typed: ServerSettings = {
  ...DEFAULT_SERVER_SETTINGS,
  projectSettingsOverrides: { [projectA]: { factoryTools: roomA }, [projectB]: {} },
};
const secretOf = (tool: string, variable: string) =>
  `mcp-factory-tool-${b64(projectA)}-${b64(tool)}-env-${b64(variable)}`;

describe("a project's room tool keys", () => {
  it("live in the secret store under the project, reach clients blank, and reach only a thread given the tool", () => {
    const planned = planMcpServerSecrets(DEFAULT_SERVER_SETTINGS, typed);
    expect(planned.changes).toEqual([
      { kind: "write", secretName: secretOf("deploy", "KUBE_TOKEN"), value: "kube-secret" },
      { kind: "write", secretName: secretOf("wiki", "WIKI_TOKEN"), value: "wiki-secret" },
    ]);
    // What is saved to the settings file holds no value for a key.
    expect(JSON.stringify(planned.settings)).not.toMatch(/kube-secret|wiki-secret/);
    const forClient = redactMcpServerSecrets(planned.settings).projectSettingsOverrides[projectA];
    expect(forClient?.factoryTools?.deploy?.env).toEqual([
      { name: "KUBE_TOKEN", value: "", sensitive: true, valueRedacted: true },
      { name: "KUBE_CONTEXT", value: "staging", sensitive: false },
    ]);
    expect(mcpServerSecretNames(planned.settings).toSorted()).toEqual(
      [secretOf("deploy", "KUBE_TOKEN"), secretOf("wiki", "WIKI_TOKEN")].toSorted(),
    );

    const materialized = materializeMcpServerSecrets(
      planned.settings,
      new Map([
        [secretOf("deploy", "KUBE_TOKEN"), "kube-secret"],
        [secretOf("wiki", "WIKI_TOKEN"), "wiki-secret"],
      ]),
    );
    const given = { factoryTools: ["deploy", "wiki"] };
    const inA = resolveAgentTools(materialized, projectA, given);
    expect(inA.environment).toEqual({ KUBE_TOKEN: "kube-secret", KUBE_CONTEXT: "staging" });
    expect(inA.servers.map((server) => server.name)).toEqual(["wiki"]);
    expect(resolveAgentTools(materialized, projectA, {}).environment).toBeUndefined();

    // Only a thread the server launched with a profile gets them; a client-made thread does not.
    expect(
      resolveAgentTools(materialized, projectA, sessionToolOverridesOf({ toolOverrides: given }))
        .environment,
    ).toBeUndefined();
    expect(
      resolveAgentTools(
        materialized,
        projectA,
        sessionToolOverridesOf({ toolOverrides: given, agentProfile: { instructions: "" } }),
      ).environment,
    ).toEqual({ KUBE_TOKEN: "kube-secret", KUBE_CONTEXT: "staging" });
    // A workflow file's agent cannot ask for room tools; only the factory's built-in one can.
    expect(
      roomToolsOf("my-script", { mcpServers: { wiki: true }, factoryTools: ["deploy"] }),
    ).toEqual({ mcpServers: { wiki: true } });
    expect(roomToolsOf("factory-task", given)).toEqual(given);
    // A live Claude process is not reused once a key it holds changes.
    const keyOf = (value: string) =>
      claudeEffectiveQueryPolicyKey({} as Parameters<typeof claudeEffectiveQueryPolicyKey>[0], {
        environment: { KUBE_TOKEN: value },
      });
    expect(keyOf("rotated")).not.toBe(keyOf("kube-secret"));
    // Removing the tool removes its key.
    const removed: ServerSettings = {
      ...planned.settings,
      projectSettingsOverrides: {
        [projectA]: {
          factoryTools: {
            wiki: planned.settings.projectSettingsOverrides[projectA]!.factoryTools!.wiki!,
          },
        },
      },
    };
    expect(planMcpServerSecrets(planned.settings, removed).changes).toEqual([
      { kind: "remove", secretName: secretOf("deploy", "KUBE_TOKEN") },
    ]);
  });

  it("never stay in the file, whichever field holds them, and never reach a session from a tool that breaks a rule", () => {
    const odd: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      projectSettingsOverrides: {
        [projectA]: {
          factoryTools: {
            // A sensitive value in the field an MCP tool does not use, written by hand.
            wiki: decodeTool({
              ...roomA.wiki,
              env: [{ name: "STRAY_TOKEN", value: "stray-secret", sensitive: true }],
            }),
            // Changed after launch into a production tool that says it can change things.
            deploy: decodeTool({ ...roomA.deploy, production: true }),
          },
        },
      },
    };
    const planned = planMcpServerSecrets(DEFAULT_SERVER_SETTINGS, odd);
    expect(JSON.stringify(planned.settings)).not.toMatch(/stray-secret|kube-secret|wiki-secret/);
    const materialized = materializeMcpServerSecrets(
      planned.settings,
      new Map(
        planned.changes.flatMap((change) =>
          change.kind === "write" ? [[change.secretName, change.value]] : [],
        ),
      ),
    );
    const tools = resolveAgentTools(materialized, projectA, { factoryTools: ["deploy", "wiki"] });
    expect(tools.environment).toBeUndefined();
    expect(tools.servers.map((server) => server.name)).toEqual(["wiki"]);
  });

  it("never reach another project: not its sessions, its launch or its stage notes", () => {
    const planned = planMcpServerSecrets(DEFAULT_SERVER_SETTINGS, typed).settings;
    const materialized = materializeMcpServerSecrets(
      planned,
      new Map([
        [secretOf("deploy", "KUBE_TOKEN"), "kube-secret"],
        [secretOf("wiki", "WIKI_TOKEN"), "wiki-secret"],
      ]),
    );
    // Even a thread of project B that names project A's tools gets nothing of them.
    const inB = resolveAgentTools(materialized, projectB, { factoryTools: ["deploy", "wiki"] });
    expect(inB.environment).toBeUndefined();
    expect(inB.servers).toEqual([]);
    expect(JSON.stringify(inB)).not.toMatch(/kube-secret|wiki-secret|wiki-mcp/);

    // Project B's stages see an empty room: no tool in their launch and no note.
    const roomB = roomOf(materialized.projectSettingsOverrides[projectB]?.factoryTools);
    expect(roomB).toEqual({ tools: [], unusable: [] });
    expect(toolNoteOf(stageToolsOf("builder", roomB))).toBeNull();
    // Project A's own stage does see them.
    const noteA = toolNoteOf(
      stageToolsOf(
        "builder",
        roomOf(materialized.projectSettingsOverrides[projectA]?.factoryTools),
      ),
    );
    expect(noteA).toContain("  - wiki (MCP server; read only): Searches the wiki.");
    expect(noteA).not.toMatch(/kube-secret|wiki-secret/);
  });
});
