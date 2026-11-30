import { assert, describe, it } from "@effect/vitest";

import { TOOL_CALL } from "../../mcp/McpToolExposure.ts";
import { AttachmentToolkit } from "../../mcp/toolkits/attachment/tools.ts";
import { DeviceToolkit } from "../../mcp/toolkits/device/tools.ts";
import { EnvironmentToolkit } from "../../mcp/toolkits/environment/tools.ts";
import { FeedbackToolkit } from "../../mcp/toolkits/feedback/tools.ts";
import { HtmlToolkit } from "../../mcp/toolkits/html/tools.ts";
import { IssuesToolkit } from "../../mcp/toolkits/issues/tools.ts";
import { MessageToolkit } from "../../mcp/toolkits/message/tools.ts";
import { OrchestratorToolkit } from "../../mcp/toolkits/orchestrator/tools.ts";
import { PreviewToolkit } from "../../mcp/toolkits/preview/tools.ts";
import { PreviewControlsToolkit } from "../../mcp/toolkits/previewControls/tools.ts";
import { ProjectToolkit } from "../../mcp/toolkits/project/tools.ts";
import { PullRequestsToolkit } from "../../mcp/toolkits/pullRequests/tools.ts";
import { ThemeToolkit } from "../../mcp/toolkits/theme/tools.ts";
import { ThreadToolkit } from "../../mcp/toolkits/thread/tools.ts";
import { ToolSearchToolkit } from "../../mcp/toolkits/toolSearch/tools.ts";
import { WorkflowToolkit } from "../../mcp/toolkits/workflow/tools.ts";
import { WorktreeToolkit } from "../../mcp/toolkits/worktree/tools.ts";
import {
  FACTORY_ALLOWED_T3_TOOLS,
  FACTORY_DENIED_T3_TOOLS,
  factoryDeniedToolNames,
} from "./t3ToolPolicy.ts";

const toolkits = [
  AttachmentToolkit,
  DeviceToolkit,
  EnvironmentToolkit,
  FeedbackToolkit,
  HtmlToolkit,
  IssuesToolkit,
  MessageToolkit,
  OrchestratorToolkit,
  PreviewToolkit,
  PreviewControlsToolkit,
  ProjectToolkit,
  PullRequestsToolkit,
  ThemeToolkit,
  ThreadToolkit,
  ToolSearchToolkit,
  WorkflowToolkit,
  WorktreeToolkit,
];

const allT3Tools = [...new Set([...toolkits.flatMap((t) => Object.keys(t.tools)), TOOL_CALL])];

describe("factory T3 tool policy", () => {
  it("classifies every T3 tool as allowed or denied", () => {
    const unclassified = allT3Tools.filter(
      (name) => !FACTORY_ALLOWED_T3_TOOLS.has(name) && !FACTORY_DENIED_T3_TOOLS.has(name),
    );
    assert.deepStrictEqual(
      unclassified,
      [],
      `T3 tools missing from t3ToolPolicy.ts: ${unclassified.join(", ")}`,
    );
  });

  it("lists no tool T3 does not have", () => {
    const stale = [...FACTORY_ALLOWED_T3_TOOLS, ...FACTORY_DENIED_T3_TOOLS].filter(
      (name) => !allT3Tools.includes(name),
    );
    assert.deepStrictEqual(stale, []);
  });

  it("never lists a tool in both sets", () => {
    const both = [...FACTORY_ALLOWED_T3_TOOLS].filter((name) => FACTORY_DENIED_T3_TOOLS.has(name));
    assert.deepStrictEqual(both, []);
  });

  it.each([
    ["pull_request_merge", false],
    ["delegate_task", false],
    ["create_threads", false],
    ["t3_thread_launch", false],
    ["t3_submit_output", true],
  ])("%s is allowed: %s", (name, allowed) => {
    assert.strictEqual(FACTORY_ALLOWED_T3_TOOLS.has(name), allowed);
    assert.strictEqual(FACTORY_DENIED_T3_TOOLS.has(name), !allowed);
  });

  it("names denied tools the way Claude does, sorted", () => {
    const names = factoryDeniedToolNames();
    assert.strictEqual(names.length, FACTORY_DENIED_T3_TOOLS.size);
    assert.include(names, "mcp__t3-code__pull_request_merge");
    assert.deepStrictEqual(names, names.toSorted());
  });
});
