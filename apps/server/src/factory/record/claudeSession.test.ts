import { describe, expect, it } from "@effect/vitest";

import { sessionUsageOf } from "./claudeSession.ts";

const line = (value: unknown) => JSON.stringify(value);

/** An assistant row as Claude Code writes one per content block, repeating the message's usage. */
const assistant = (
  at: string,
  id: string,
  usage: { input: number; write: number; read: number; output: number; thinking?: number },
  content: ReadonlyArray<unknown>,
  model = "claude-haiku-5-5",
) =>
  content.map((block) =>
    line({
      type: "assistant",
      timestamp: at,
      requestId: `req_${id}`,
      message: {
        id,
        model,
        content: [block],
        usage: {
          input_tokens: usage.input,
          cache_creation_input_tokens: usage.write,
          cache_read_input_tokens: usage.read,
          output_tokens: usage.output,
          output_tokens_details: { thinking_tokens: usage.thinking ?? 0 },
        },
      },
    }),
  );

const toolResult = (at: string, id: string, isError: boolean) =>
  line({
    type: "user",
    timestamp: at,
    message: {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: id, is_error: isError }],
    },
  });

const costState = (
  total: number,
  tokens: { input: number; write: number; read: number; output: number; thinking: number },
) =>
  line({
    type: "cost-state",
    totalCostUSD: total,
    modelUsage: {
      "claude-haiku-5-5": {
        inputTokens: tokens.input,
        cacheCreationInputTokens: tokens.write,
        cacheReadInputTokens: tokens.read,
        outputTokens: tokens.output,
        thinkingTokens: tokens.thinking,
        costUSD: total,
      },
    },
  });

const window = (start: string, end: string) => ({
  startMs: Date.parse(start),
  endMs: Date.parse(end),
});

// Two turns of one session: Claude's process stopped after each and wrote its running totals.
// The totals count a side request the transcript does not show (input 5, output 3).
const twoTurns = [
  line({ type: "user", timestamp: "2026-12-03T10:00:00.000Z", message: { content: "Build" } }),
  ...assistant(
    "2026-12-03T10:00:01.000Z",
    "msg_1",
    { input: 2, write: 1000, read: 0, output: 50, thinking: 10 },
    [
      { type: "thinking", thinking: "" },
      { type: "tool_use", id: "toolu_a", name: "Bash" },
    ],
  ),
  toolResult("2026-12-03T10:00:03.500Z", "toolu_a", false),
  ...assistant(
    "2026-12-03T10:00:04.000Z",
    "msg_2",
    { input: 1, write: 10, read: 1000, output: 20 },
    [{ type: "tool_use", id: "toolu_b", name: "Edit" }],
  ),
  toolResult("2026-12-03T10:00:04.250Z", "toolu_b", true),
  costState(0.0021, { input: 8, write: 1010, read: 1000, output: 73, thinking: 10 }),
  line({ type: "user", timestamp: "2026-12-03T10:05:00.000Z", message: { content: "Fix" } }),
  ...assistant(
    "2026-12-03T10:05:01.000Z",
    "msg_3",
    { input: 1, write: 0, read: 1010, output: 30 },
    [{ type: "text", text: "Done" }],
  ),
  costState(0.0025, { input: 9, write: 1010, read: 2010, output: 103, thinking: 10 }),
].join("\n");

describe("sessionUsageOf", () => {
  it("gives a turn that had its process to itself Claude's own totals and cost", () => {
    const usage = sessionUsageOf(
      [{ agent: "main", text: twoTurns }],
      window("2026-12-03T10:00:00.000Z", "2026-12-03T10:00:05.000Z"),
    );
    expect(usage.model).toBe("claude-haiku-5-5");
    expect(usage.tokens).toEqual({
      input: 8,
      cacheWrite: 1010,
      cacheRead: 1000,
      output: 73,
      thinking: 10,
    });
    expect(usage.costUsd).toBeCloseTo(0.0021, 10);
    expect(usage.toolCalls).toEqual([
      {
        id: "toolu_a",
        tool: "Bash",
        agent: "main",
        startedAt: "2026-12-03T10:00:01.000Z",
        durationMs: 2500,
        failed: false,
      },
      {
        id: "toolu_b",
        tool: "Edit",
        agent: "main",
        startedAt: "2026-12-03T10:00:04.000Z",
        durationMs: 250,
        failed: true,
      },
    ]);
  });

  it("gives a later turn the growth of the running totals, not the totals", () => {
    const usage = sessionUsageOf(
      [{ agent: "main", text: twoTurns }],
      window("2026-12-03T10:04:59.000Z", "2026-12-03T10:06:00.000Z"),
    );
    expect(usage.tokens).toEqual({
      input: 1,
      cacheWrite: 0,
      cacheRead: 1010,
      output: 30,
      thinking: 0,
    });
    expect(usage.costUsd).toBeCloseTo(0.0004, 10);
    expect(usage.toolCalls).toEqual([]);
  });

  it("counts the transcript's messages once each while Claude has not written its cost", () => {
    const live = twoTurns
      .split("\n")
      .filter((row) => !row.includes('"cost-state"'))
      .join("\n");
    const usage = sessionUsageOf(
      [{ agent: "main", text: live }],
      window("2026-12-03T10:00:00.000Z", "2026-12-03T10:00:05.000Z"),
    );
    expect(usage.costUsd).toBeNull();
    expect(usage.tokens).toEqual({
      input: 3,
      cacheWrite: 1010,
      cacheRead: 1000,
      output: 70,
      thinking: 10,
    });
  });

  it("splits a process shared by two turns by each one's share of the work", () => {
    const shared = [
      ...assistant(
        "2026-12-03T10:00:01.000Z",
        "msg_1",
        { input: 100, write: 0, read: 0, output: 0 },
        [{ type: "text", text: "a" }],
      ),
      ...assistant(
        "2026-12-03T10:00:09.000Z",
        "msg_2",
        { input: 300, write: 0, read: 0, output: 0 },
        [{ type: "text", text: "b" }],
      ),
      costState(0.004, { input: 400, write: 0, read: 0, output: 0, thinking: 0 }),
    ].join("\n");
    const first = sessionUsageOf(
      [{ agent: "main", text: shared }],
      window("2026-12-03T10:00:00.000Z", "2026-12-03T10:00:05.000Z"),
    );
    expect(first.tokens.input).toBe(100);
    expect(first.costUsd).toBeCloseTo(0.001, 10);
  });

  it("keeps a later turn's helper messages out of an earlier process past one that only failed", () => {
    const failedOnly = [
      ...assistant(
        "2026-12-03T10:00:01.000Z",
        "msg_a",
        { input: 100, write: 0, read: 0, output: 0 },
        [{ type: "text", text: "a" }],
      ),
      costState(0.001, { input: 100, write: 0, read: 0, output: 0, thinking: 0 }),
      // A process that only hit an API error writes a synthetic message, which is no usage.
      ...assistant(
        "2026-12-03T10:02:00.000Z",
        "msg_err",
        { input: 0, write: 0, read: 0, output: 0 },
        [{ type: "text", text: "API Error" }],
        "<synthetic>",
      ),
      costState(0.001, { input: 100, write: 0, read: 0, output: 0, thinking: 0 }),
      ...assistant(
        "2026-12-03T10:05:00.000Z",
        "msg_b",
        { input: 50, write: 0, read: 0, output: 0 },
        [{ type: "text", text: "b" }],
      ),
    ].join("\n");
    const helper = assistant(
      "2026-12-03T10:05:02.000Z",
      "msg_h",
      { input: 30, write: 0, read: 0, output: 0 },
      [{ type: "text", text: "h" }],
    ).join("\n");
    const first = sessionUsageOf(
      [
        { agent: "main", text: failedOnly },
        { agent: "h1", text: helper },
      ],
      window("2026-12-03T10:00:00.000Z", "2026-12-03T10:01:00.000Z"),
    );
    expect(first.costUsd).toBeCloseTo(0.001, 10);
    expect(first.tokens.input).toBe(100);
  });

  it("counts a helper agent's messages and tool calls in the turn they ran in", () => {
    const helper = [
      ...assistant(
        "2026-12-03T10:00:02.000Z",
        "msg_h",
        { input: 4, write: 0, read: 0, output: 6 },
        [{ type: "tool_use", id: "toolu_h", name: "Grep" }],
      ),
      toolResult("2026-12-03T10:00:02.100Z", "toolu_h", false),
    ].join("\n");
    const usage = sessionUsageOf(
      [
        { agent: "main", text: twoTurns.split("\n").slice(0, -1).join("\n") },
        { agent: "a1b2", text: helper },
      ],
      window("2026-12-03T10:00:00.000Z", "2026-12-03T10:00:05.000Z"),
    );
    expect(usage.toolCalls.map((call) => [call.agent, call.tool, call.durationMs])).toEqual([
      ["main", "Bash", 2500],
      ["main", "Edit", 250],
      ["a1b2", "Grep", 100],
    ]);
  });
});
