import { type FactoryCard, FactoryObjectiveId, FactoryTaskId, ProjectId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { waitsOnOf } from "./factoryObjective.logic";

const card = (
  number: number,
  fields: Partial<FactoryCard> & { readonly blockedBy?: ReadonlyArray<number> } = {},
): FactoryCard => ({
  taskId: FactoryTaskId.make(`task-${number}`),
  projectId: ProjectId.make("shop"),
  number,
  key: `SH-${number}`,
  title: `Task ${number}`,
  priority: "normal",
  labels: [],
  column: "backlog",
  stageLabel: null,
  queuePosition: null,
  attention: null,
  failed: false,
  criteria: { passed: 0, total: 0 },
  pullRequest: null,
  waitingUntil: null,
  revision: 0,
  updatedAt: "2026-01-01T00:00:00.000Z",
  objective: {
    objectiveId: FactoryObjectiveId.make("objective-1"),
    milestone: 0,
    blockedBy: (fields.blockedBy ?? []).map((n) => FactoryTaskId.make(`task-${n}`)),
  },
  ...fields,
});

const mergedCard = (number: number) =>
  card(number, {
    column: "done",
    pullRequest: { number, url: "https://example.test", state: "merged", checks: "passing" },
  });

describe("waitsOnOf", () => {
  it("names the blockers on the board not merged yet", () => {
    const waiting = card(3, { blockedBy: [1, 2] });
    expect(waitsOnOf(waiting, [card(1), mergedCard(2), waiting])).toEqual({
      keys: ["SH-1"],
      archived: false,
    });
  });

  it("says when a blocker was archived, so the task will not start until the objective is adjusted", () => {
    const waiting = card(3, { blockedBy: [1, 2] });
    expect(waitsOnOf(waiting, [mergedCard(2), waiting])).toEqual({ keys: [], archived: true });
  });

  it("says nothing of archived blockers once the task has started", () => {
    const working = card(3, { blockedBy: [1], column: "working" });
    expect(waitsOnOf(working, [working]).archived).toBe(false);
  });
});
