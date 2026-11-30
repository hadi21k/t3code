import { describe, expect, it } from "@effect/vitest";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import { AgentProfile } from "./agentTools.ts";

const decode = Schema.decodeUnknownExit(AgentProfile);

describe("AgentProfile", () => {
  it("decodes a full profile", () => {
    const profile = {
      instructions: "Review the branch.",
      tools: ["Read", "Grep"],
      deniedTools: ["mcp__t3-code__pull_request_merge"],
      pluginDirs: ["/home/factory/plugins/abc/reviewer"],
      helpers: {
        researcher: {
          description: "Finds prior art",
          prompt: "Search the repository.",
          tools: ["Read"],
          model: "claude-haiku-4-5",
          mcpServers: ["docs"],
        },
      },
      maxHelpers: 3,
    };
    expect(Exit.isSuccess(decode(profile))).toBe(true);
  });

  it.each([
    ["instructions over the limit", { instructions: "x".repeat(100_001) }],
    ["a helper with no description", { instructions: "", helpers: { a: { prompt: "p" } } }],
    ["no helpers allowed at once", { instructions: "", maxHelpers: 0 }],
    [
      "T3's own server on a helper",
      {
        instructions: "",
        helpers: { a: { description: "d", prompt: "p", mcpServers: ["t3-code"] } },
      },
    ],
  ])("refuses %s", (_label, profile) => {
    expect(Exit.isFailure(decode(profile))).toBe(true);
  });
});
