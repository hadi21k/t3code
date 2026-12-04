import {
  type FactoryBoardStreamItem,
  type FactoryCard,
  type FactoryProjectState,
  FactoryTaskId,
  ProjectId,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { applyFactoryBoardItem, type FactoryBoardState } from "./factory.ts";

const project = {
  projectId: ProjectId.make("shop"),
  title: "shop",
  taskPrefix: "SH",
  enabled: true,
  definition: { current: null, problems: [], checkedAt: null },
  runs: { autoStart: true, backlogToReady: false, running: 0 },
  permissionCap: "auto",
  permissionRequested: "auto",
  instance: { sealed: false, maxConcurrentRuns: 1, running: 0 },
  revision: 0,
} satisfies FactoryProjectState;

const card = (number: number, column: FactoryCard["column"] = "backlog"): FactoryCard => ({
  taskId: FactoryTaskId.make(`task-${number}`),
  projectId: project.projectId,
  number,
  key: `SH-${number}`,
  title: `Task ${number}`,
  priority: "normal",
  labels: [],
  column,
  stageLabel: null,
  queuePosition: null,
  attention: null,
  failed: false,
  criteria: { passed: 0, total: 0 },
  pullRequest: null,
  waitingUntil: null,
  revision: 0,
  updatedAt: "2026-01-01T00:00:00.000Z",
});

const fold = (items: ReadonlyArray<FactoryBoardStreamItem>) =>
  items.reduce<FactoryBoardState | undefined>(applyFactoryBoardItem, undefined);
const view = (state: FactoryBoardState | undefined) => ({
  cards: state?.cards.map((entry) => `${entry.key}:${entry.column}`),
  lastSequence: state?.lastSequence,
  live: state?.live,
});
const snapshot = (cards: ReadonlyArray<FactoryCard>, sequence: number): FactoryBoardStreamItem => ({
  kind: "snapshot",
  snapshotSequence: sequence,
  project,
  cards,
  counts: { backlog: cards.length, ready: 0, working: 0, needsYou: 0, inReview: 0, done: 0 },
});

describe("applyFactoryBoardItem", () => {
  it.each<[string, ReadonlyArray<FactoryBoardStreamItem>, ReturnType<typeof view>]>([
    [
      "a snapshot replaces the board, newest first, and stays not live until synchronized",
      [snapshot([card(1), card(2)], 5)],
      { cards: ["SH-2:backlog", "SH-1:backlog"], lastSequence: 5, live: false },
    ],
    [
      "synchronized makes it live",
      [snapshot([card(1)], 5), { kind: "synchronized" }],
      { cards: ["SH-1:backlog"], lastSequence: 5, live: true },
    ],
    [
      "a new card lands on top",
      [snapshot([card(1)], 5), { kind: "card.upserted", sequence: 6, card: card(2) }],
      { cards: ["SH-2:backlog", "SH-1:backlog"], lastSequence: 6, live: false },
    ],
    [
      "a moved card replaces the one held",
      [snapshot([card(1)], 5), { kind: "card.upserted", sequence: 6, card: card(1, "ready") }],
      { cards: ["SH-1:ready"], lastSequence: 6, live: false },
    ],
    [
      "an item at or below the cursor is already shown",
      [snapshot([card(1, "ready")], 6), { kind: "card.upserted", sequence: 6, card: card(1) }],
      { cards: ["SH-1:ready"], lastSequence: 6, live: false },
    ],
    [
      "a removed card leaves",
      [
        snapshot([card(1), card(2)], 5),
        { kind: "card.removed", sequence: 7, taskId: FactoryTaskId.make("task-1") },
      ],
      { cards: ["SH-2:backlog"], lastSequence: 7, live: false },
    ],
    [
      "items before any snapshot are dropped",
      [{ kind: "card.upserted", sequence: 1, card: card(1) }, { kind: "synchronized" }],
      { cards: undefined, lastSequence: undefined, live: undefined },
    ],
  ])("%s", (_case, items, expected) => {
    expect(view(fold(items))).toEqual(expected);
  });
});

describe("objectives on the board", () => {
  const objective = (title: string) =>
    ({
      objectiveId: "objective-1",
      projectId: project.projectId,
      number: 1,
      title,
      goal: "Goal",
      criteria: [],
      state: "running",
      checkpoints: { approveBreakdown: true, milestoneReview: true },
      milestones: [],
      breakdown: [],
      planFailure: null,
      note: null,
      review: null,
      decisions: [],
      baseBranch: "main",
      revision: 1,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    }) as unknown as NonNullable<FactoryBoardState["objectives"]>[number];

  it("come with the snapshot, are replaced when the header carries them, and kept when not", () => {
    const state = fold([
      { ...snapshot([], 1), objectives: [objective("First")] } as FactoryBoardStreamItem,
      { kind: "project.updated", project, objectives: [objective("Renamed")] },
      { kind: "project.updated", project },
    ]);
    expect(state?.objectives.map((entry) => entry.title)).toEqual(["Renamed"]);
  });

  it("are empty from a server that sends none", () => {
    expect(fold([snapshot([], 1)])?.objectives).toEqual([]);
  });
});
