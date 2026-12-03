import * as DateTime from "effect/DateTime";

import { CLAUDE_SYNTHETIC_MODEL } from "../../provider/Drivers/claudeUsage.ts";

/** Tokens by kind, as the run record keeps them (D40). Thinking is part of output. */
export interface TokensByKind {
  readonly input: number;
  readonly cacheWrite: number;
  readonly cacheRead: number;
  readonly output: number;
  readonly thinking: number;
}

export interface SessionToolCall {
  readonly id: string;
  readonly tool: string;
  /** `main`, or the helper agent that made the call. */
  readonly agent: string;
  readonly startedAt: string;
  readonly durationMs: number | null;
  readonly failed: boolean | null;
}

/** What one turn's window of a Claude session cost and did. */
export interface SessionUsage {
  readonly model: string | null;
  readonly tokens: TokensByKind;
  /** Claude's own `costUSD` for the window; null until Claude has written it. */
  readonly costUsd: number | null;
  readonly toolCalls: ReadonlyArray<SessionToolCall>;
}

export interface SessionFile {
  /** `main` for the session itself, or a helper agent's id. */
  readonly agent: string;
  readonly text: string;
}

interface Message {
  readonly id: string;
  readonly atMs: number;
  readonly model: string;
  readonly tokens: TokensByKind;
}

interface CostState {
  readonly totalUsd: number;
  readonly tokens: TokensByKind;
}

/** Messages between two cost rows: one Claude process's work, which its cost row covers. */
interface Segment {
  readonly messages: Array<Message>;
  cost: CostState | null;
}

const ZERO: TokensByKind = { input: 0, cacheWrite: 0, cacheRead: 0, output: 0, thinking: 0 };

const objectOf = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

const count = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;

const add = (a: TokensByKind, b: TokensByKind): TokensByKind => ({
  input: a.input + b.input,
  cacheWrite: a.cacheWrite + b.cacheWrite,
  cacheRead: a.cacheRead + b.cacheRead,
  output: a.output + b.output,
  thinking: a.thinking + b.thinking,
});

const subtract = (a: TokensByKind, b: TokensByKind): TokensByKind => ({
  input: Math.max(0, a.input - b.input),
  cacheWrite: Math.max(0, a.cacheWrite - b.cacheWrite),
  cacheRead: Math.max(0, a.cacheRead - b.cacheRead),
  output: Math.max(0, a.output - b.output),
  thinking: Math.max(0, a.thinking - b.thinking),
});

/**
 * A message's share of what its process cost, by Anthropic's price ratios between token kinds,
 * which hold across its models. Only used to split one process's cost between turns.
 */
const weightOf = (tokens: TokensByKind) =>
  tokens.input + tokens.cacheWrite * 1.25 + tokens.cacheRead * 0.1 + tokens.output * 5;

const parseLines = (text: string): ReadonlyArray<Record<string, unknown>> =>
  text.split("\n").flatMap((line) => {
    if (line.trim().length === 0) return [];
    try {
      const row = objectOf(JSON.parse(line));
      return row === null ? [] : [row];
    } catch {
      return [];
    }
  });

const atMsOf = (row: Record<string, unknown>) =>
  typeof row["timestamp"] === "string" ? Date.parse(row["timestamp"]) : Number.NaN;

/** Claude repeats a message's usage on every content block; each id counts once, at its largest. */
const messagesOf = (rows: ReadonlyArray<Record<string, unknown>>) => {
  const byId = new Map<string, Message>();
  const order: Array<{ readonly index: number; readonly id: string }> = [];
  for (const [index, row] of rows.entries()) {
    if (row["type"] !== "assistant") continue;
    const message = objectOf(row["message"]);
    const usage = objectOf(message?.["usage"]);
    const model = typeof message?.["model"] === "string" ? message["model"] : "";
    if (message === null || usage === null || model === "" || model === CLAUDE_SYNTHETIC_MODEL)
      continue;
    const atMs = atMsOf(row);
    if (Number.isNaN(atMs)) continue;
    const id =
      typeof message["id"] === "string"
        ? message["id"]
        : typeof row["uuid"] === "string"
          ? row["uuid"]
          : `${index}`;
    const tokens: TokensByKind = {
      input: count(usage["input_tokens"]),
      cacheWrite: count(usage["cache_creation_input_tokens"]),
      cacheRead: count(usage["cache_read_input_tokens"]),
      output: count(usage["output_tokens"]),
      thinking: count(objectOf(usage["output_tokens_details"])?.["thinking_tokens"]),
    };
    const seen = byId.get(id);
    if (seen === undefined) order.push({ index, id });
    byId.set(id, {
      id,
      atMs: seen?.atMs ?? atMs,
      model,
      tokens:
        seen === undefined
          ? tokens
          : {
              input: Math.max(seen.tokens.input, tokens.input),
              cacheWrite: Math.max(seen.tokens.cacheWrite, tokens.cacheWrite),
              cacheRead: Math.max(seen.tokens.cacheRead, tokens.cacheRead),
              output: Math.max(seen.tokens.output, tokens.output),
              thinking: Math.max(seen.tokens.thinking, tokens.thinking),
            },
    });
  }
  return { byId, order };
};

/** Claude's running totals for the session, written when its process ends (`cost-state`). */
const costStateOf = (row: Record<string, unknown>): CostState | null => {
  if (row["type"] !== "cost-state") return null;
  const total = row["totalCostUSD"];
  if (typeof total !== "number" || !Number.isFinite(total)) return null;
  let tokens = ZERO;
  for (const usage of Object.values(objectOf(row["modelUsage"]) ?? {})) {
    const model = objectOf(usage);
    if (model === null) continue;
    tokens = add(tokens, {
      input: count(model["inputTokens"]),
      cacheWrite: count(model["cacheCreationInputTokens"]),
      cacheRead: count(model["cacheReadInputTokens"]),
      output: count(model["outputTokens"]),
      thinking: count(model["thinkingTokens"]),
    });
  }
  return { totalUsd: total, tokens };
};

const toolCallsOf = (
  agent: string,
  rows: ReadonlyArray<Record<string, unknown>>,
  inWindow: (atMs: number) => boolean,
): ReadonlyArray<SessionToolCall> => {
  const results = new Map<string, { readonly atMs: number; readonly failed: boolean }>();
  for (const row of rows) {
    if (row["type"] !== "user") continue;
    const content = objectOf(row["message"])?.["content"];
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      const result = objectOf(block);
      if (result?.["type"] !== "tool_result" || typeof result["tool_use_id"] !== "string") continue;
      results.set(result["tool_use_id"], {
        atMs: atMsOf(row),
        failed: result["is_error"] === true,
      });
    }
  }
  const calls: Array<SessionToolCall> = [];
  const seen = new Set<string>();
  for (const row of rows) {
    if (row["type"] !== "assistant") continue;
    const atMs = atMsOf(row);
    if (Number.isNaN(atMs) || !inWindow(atMs)) continue;
    const content = objectOf(row["message"])?.["content"];
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      const use = objectOf(block);
      if (use?.["type"] !== "tool_use" || typeof use["id"] !== "string") continue;
      if (seen.has(use["id"])) continue;
      seen.add(use["id"]);
      const result = results.get(use["id"]);
      calls.push({
        id: use["id"],
        tool: typeof use["name"] === "string" ? use["name"] : "unknown",
        agent,
        startedAt: DateTime.formatIso(DateTime.makeUnsafe(atMs)),
        durationMs:
          result === undefined || Number.isNaN(result.atMs)
            ? null
            : Math.max(0, result.atMs - atMs),
        failed: result === undefined ? null : result.failed,
      });
    }
  }
  return calls;
};

/**
 * One turn's share of a Claude session: its messages between `startMs` and `endMs`, the session's
 * helper agents' messages in that time, and its part of what Claude wrote it cost. A process that
 * ran only this turn gives the turn Claude's own totals; one shared with other turns is split by
 * each message's share of the work.
 */
export function sessionUsageOf(
  files: ReadonlyArray<SessionFile>,
  window: { readonly startMs: number; readonly endMs: number },
): SessionUsage {
  const inWindow = (atMs: number) => atMs >= window.startMs && atMs <= window.endMs;
  const main = files.find((file) => file.agent === "main");
  const mainRows = main === undefined ? [] : parseLines(main.text);

  const segments: Array<Segment> = [{ messages: [], cost: null }];
  const { byId } = messagesOf(mainRows);
  const placed = new Set<string>();
  for (const row of mainRows) {
    const cost = costStateOf(row);
    if (cost !== null) {
      const current = segments.at(-1);
      if (current !== undefined) current.cost = cost;
      segments.push({ messages: [], cost: null });
      continue;
    }
    const id = objectOf(row["message"])?.["id"];
    if (row["type"] !== "assistant" || typeof id !== "string" || placed.has(id)) continue;
    const message = byId.get(id);
    if (message === undefined) continue;
    placed.add(id);
    segments.at(-1)?.messages.push(message);
  }

  // Helper agents' messages join the segment their time falls in.
  const helpers = files.filter((file) => file.agent !== "main");
  const helperRows = helpers.map((file) => ({ agent: file.agent, rows: parseLines(file.text) }));
  // Where each process's time ends: the next process that wrote a message. A process with none
  // (one that only failed) sets no boundary of its own.
  const ends: Array<number> = [];
  let after = Number.POSITIVE_INFINITY;
  for (let i = segments.length - 1; i >= 0; i--) {
    ends[i] = after;
    after = Math.min(after, segments[i]?.messages[0]?.atMs ?? Number.POSITIVE_INFINITY);
  }
  for (const helper of helperRows) {
    for (const message of messagesOf(helper.rows).byId.values()) {
      let index = segments.length - 1;
      for (let i = 0; i < segments.length; i++) {
        if ((segments[i]?.messages.length ?? 0) === 0) continue;
        if (message.atMs < (ends[i] ?? Number.POSITIVE_INFINITY)) {
          index = i;
          break;
        }
      }
      segments[index]?.messages.push(message);
    }
  }

  let tokens = ZERO;
  let costUsd: number | null = 0;
  let previous: CostState | null = null;
  const modelOutput = new Map<string, number>();
  for (const segment of segments) {
    const mine = segment.messages.filter((message) => inWindow(message.atMs));
    const all = segment.messages;
    for (const message of mine) {
      modelOutput.set(
        message.model,
        (modelOutput.get(message.model) ?? 0) + message.tokens.output + 1,
      );
    }
    if (mine.length > 0) {
      const whole = mine.length === all.length && segment.cost !== null;
      tokens = add(
        tokens,
        whole && segment.cost !== null
          ? subtract(segment.cost.tokens, previous?.tokens ?? ZERO)
          : mine.reduce((sum, message) => add(sum, message.tokens), ZERO),
      );
      if (segment.cost === null) {
        costUsd = null;
      } else if (costUsd !== null) {
        const spent = Math.max(0, segment.cost.totalUsd - (previous?.totalUsd ?? 0));
        const total = all.reduce((sum, message) => sum + weightOf(message.tokens), 0);
        const part = mine.reduce((sum, message) => sum + weightOf(message.tokens), 0);
        costUsd += whole || total === 0 ? spent : (spent * part) / total;
      }
    }
    if (segment.cost !== null) previous = segment.cost;
  }

  const model =
    [...modelOutput.entries()].sort((a, b) => b[1] - a[1]).map(([name]) => name)[0] ?? null;
  return {
    model,
    tokens,
    costUsd: model === null ? 0 : costUsd,
    toolCalls: [
      ...toolCallsOf("main", mainRows, inWindow),
      ...helperRows.flatMap((helper) => toolCallsOf(helper.agent, helper.rows, inWindow)),
    ],
  };
}
