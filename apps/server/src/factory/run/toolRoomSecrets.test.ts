import { DEFAULT_SERVER_SETTINGS, FactoryTool, type ServerSettings } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { resolveAgentTools, sessionToolOverridesOf } from "../../mcp/resolveAgentTools.ts";
import { claudeEffectiveQueryPolicyKey } from "../../orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import { roomToolsOf } from "../../workflows/workflowAgent.ts";
import {
  materializeMcpServerSecrets,
  planMcpServerSecrets,
  redactMcpServerSecrets,
} from "../../mcpServerSecrets.ts";

const b64 = (text: string) => Buffer.from(text, "utf8").toString("base64url");
const decodeTool = Schema.decodeUnknownSync(FactoryTool);
const settingsWith = (deploy: unknown): ServerSettings => ({
  ...DEFAULT_SERVER_SETTINGS,
  factoryTools: { deploy: decodeTool(deploy) },
});

describe("a room tool's keys", () => {
  it("live in the secret store, reach clients blank, and reach only a thread given the tool", () => {
    const typed = settingsWith({
      kind: "command",
      description: "Deploys the app.",
      changes: true,
      command: "kubectl",
      env: [
        { name: "KUBE_TOKEN", value: "kube-secret", sensitive: true },
        { name: "KUBE_CONTEXT", value: "staging" },
      ],
    });
    const secretName = `mcp-factory-tool-${b64("deploy")}-env-${b64("KUBE_TOKEN")}`;

    const planned = planMcpServerSecrets(DEFAULT_SERVER_SETTINGS, typed);
    expect(planned.changes).toEqual([{ kind: "write", secretName, value: "kube-secret" }]);
    // What is saved to the settings file holds no value for the key.
    expect(JSON.stringify(planned.settings)).not.toContain("kube-secret");
    expect(redactMcpServerSecrets(planned.settings).factoryTools.deploy?.env).toEqual([
      { name: "KUBE_TOKEN", value: "", sensitive: true, valueRedacted: true },
      { name: "KUBE_CONTEXT", value: "staging", sensitive: false },
    ]);

    const materialized = materializeMcpServerSecrets(
      planned.settings,
      new Map([[secretName, "kube-secret"]]),
    );
    expect(resolveAgentTools(materialized, null, { factoryTools: ["deploy"] }).environment).toEqual(
      { KUBE_TOKEN: "kube-secret", KUBE_CONTEXT: "staging" },
    );
    expect(resolveAgentTools(materialized, null, {}).environment).toBeUndefined();
    // Only a thread the server launched with a profile gets them; a client-made thread does not.
    const asked = { factoryTools: ["deploy"] };
    expect(
      resolveAgentTools(materialized, null, sessionToolOverridesOf({ toolOverrides: asked }))
        .environment,
    ).toBeUndefined();
    expect(
      resolveAgentTools(
        materialized,
        null,
        sessionToolOverridesOf({ toolOverrides: asked, agentProfile: { instructions: "" } }),
      ).environment,
    ).toEqual({ KUBE_TOKEN: "kube-secret", KUBE_CONTEXT: "staging" });
    // A workflow file's agent cannot ask for room tools; only the factory's built-in one can.
    expect(
      roomToolsOf("my-script", { mcpServers: { wiki: true }, factoryTools: ["deploy"] }),
    ).toEqual({ mcpServers: { wiki: true } });
    expect(roomToolsOf("factory-task", asked)).toEqual(asked);
    // A live Claude process is not reused once a key it holds changes.
    const keyOf = (value: string) =>
      claudeEffectiveQueryPolicyKey({} as Parameters<typeof claudeEffectiveQueryPolicyKey>[0], {
        environment: { KUBE_TOKEN: value },
      });
    expect(keyOf("rotated")).not.toBe(keyOf("kube-secret"));
    // Removing the tool removes its key.
    expect(planMcpServerSecrets(planned.settings, DEFAULT_SERVER_SETTINGS).changes).toEqual([
      { kind: "remove", secretName },
    ]);
  });
});
