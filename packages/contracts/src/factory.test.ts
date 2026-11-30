import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  type FactoryColumn,
  factoryMoveDecision,
  FactoryTaskCreateInput,
  FactoryTaskMoveInput,
} from "./factory.ts";

const decodes = (schema: Schema.Top, value: unknown) =>
  Exit.isSuccess(Schema.decodeUnknownExit(schema as Schema.Codec<unknown, unknown>)(value));

describe("factory payloads", () => {
  it.each([
    [
      "a task with a title",
      FactoryTaskCreateInput,
      { requestId: "r", projectId: "p", title: "Export" },
      true,
    ],
    [
      "a task with no title",
      FactoryTaskCreateInput,
      { requestId: "r", projectId: "p", title: "  " },
      false,
    ],
    [
      "a task with too many criteria",
      FactoryTaskCreateInput,
      { requestId: "r", projectId: "p", title: "T", acceptanceCriteria: Array(31).fill("c") },
      false,
    ],
    [
      "a move to a column",
      FactoryTaskMoveInput,
      { requestId: "r", taskId: "t", expectedRevision: 0, to: "ready" },
      true,
    ],
    [
      "a move to an unknown column",
      FactoryTaskMoveInput,
      { requestId: "r", taskId: "t", expectedRevision: 0, to: "deploy" },
      false,
    ],
  ] as const)("decodes %s: %s", (_case, schema, value, ok) => {
    expect(decodes(schema, value)).toBe(ok);
  });
});

describe("factoryMoveDecision", () => {
  it.each<[FactoryColumn, FactoryColumn, ReturnType<typeof factoryMoveDecision>]>([
    ["backlog", "ready", { kind: "allowed", to: "ready" }],
    ["ready", "backlog", { kind: "allowed", to: "backlog" }],
    ["backlog", "backlog", { kind: "same" }],
    ["backlog", "done", { kind: "refused", refusal: "only-backlog-or-ready" }],
    ["ready", "working", { kind: "refused", refusal: "only-backlog-or-ready" }],
    ["working", "done", { kind: "refused", refusal: "moves-on-its-own" }],
    ["needs-you", "backlog", { kind: "refused", refusal: "moves-on-its-own" }],
    ["done", "ready", { kind: "refused", refusal: "moves-on-its-own" }],
  ])("%s to %s", (from, to, decision) => {
    expect(factoryMoveDecision(from, to)).toEqual(decision);
  });
});
