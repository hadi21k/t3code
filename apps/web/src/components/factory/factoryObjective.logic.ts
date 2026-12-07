import type {
  FactoryBreakdownTask,
  FactoryCard,
  FactoryMilestone,
  FactoryObjective,
  FactoryObjectiveState,
} from "@t3tools/contracts";
import { msg } from "gt-react";

/** How an objective's state reads on the board and its page, and its badge. */
export const OBJECTIVE_STATE: Record<
  FactoryObjectiveState,
  {
    readonly label: string;
    readonly variant: "success" | "info" | "warning" | "secondary" | "outline";
  }
> = {
  planning: {
    label: msg("Breaking down", { $context: "factory objective state" }),
    variant: "info",
  },
  breakdown: {
    label: msg("Breakdown to approve", { $context: "factory objective state" }),
    variant: "warning",
  },
  running: { label: msg("Working", { $context: "factory objective state" }), variant: "info" },
  "milestone-review": {
    label: msg("Milestone to review", { $context: "factory objective state" }),
    variant: "warning",
  },
  done: { label: msg("Done", { $context: "factory objective state" }), variant: "success" },
  stopped: { label: msg("Stopped", { $context: "factory objective state" }), variant: "secondary" },
};

export const MILESTONE_STATE: Record<
  FactoryMilestone["state"],
  {
    readonly label: string;
    readonly variant: "success" | "info" | "warning" | "outline";
  }
> = {
  waiting: {
    label: msg("Not started", { $context: "factory milestone state" }),
    variant: "outline",
  },
  working: { label: msg("Working", { $context: "factory milestone state" }), variant: "info" },
  review: { label: msg("To review", { $context: "factory milestone state" }), variant: "warning" },
  passed: { label: msg("Reviewed", { $context: "factory milestone state" }), variant: "success" },
};

/** The objective still moves on, so it can be stopped. */
export const objectiveActive = (objective: Pick<FactoryObjective, "state">) =>
  objective.state !== "done" && objective.state !== "stopped";

const merged = (card: FactoryCard) => card.pullRequest?.state === "merged";

/** The objective's tasks on the board, by milestone, then by number. */
export function objectiveCardsOf(
  objective: Pick<FactoryObjective, "objectiveId">,
  cards: ReadonlyArray<FactoryCard>,
): ReadonlyArray<FactoryCard> {
  return cards
    .filter((card) => card.objective?.objectiveId === objective.objectiveId)
    .toSorted(
      (a, b) =>
        (a.objective?.milestone ?? 0) - (b.objective?.milestone ?? 0) || a.number - b.number,
    );
}

/** How many of the objective's tasks merged, of all it has on the board. */
export function objectiveProgressOf(
  objective: Pick<FactoryObjective, "objectiveId">,
  cards: ReadonlyArray<FactoryCard>,
): { readonly merged: number; readonly total: number } {
  const own = objectiveCardsOf(objective, cards);
  return { merged: own.filter(merged).length, total: own.length };
}

export interface WaitsOn {
  /** The keys of the blockers on the board not merged yet. */
  readonly keys: ReadonlyArray<string>;
  /**
   * A blocker was archived (it is off the board): it never merges, so the task waits until the
   * owner adjusts the objective.
   */
  readonly archived: boolean;
}

/** What a task of an objective still waits on, while it has not started. */
export function waitsOnOf(card: FactoryCard, cards: ReadonlyArray<FactoryCard>): WaitsOn {
  const blockers = card.objective?.blockedBy ?? [];
  if (blockers.length === 0) return { keys: [], archived: false };
  const onBoard = cards.filter((other) => blockers.includes(other.taskId));
  return {
    keys: onBoard.filter((other) => !merged(other)).map((other) => other.key),
    archived: card.column === "backlog" && onBoard.length < blockers.length,
  };
}

/** The next free handle for a task added to a breakdown by hand. */
export function nextBreakdownRef(breakdown: ReadonlyArray<FactoryBreakdownTask>): string {
  const used = new Set(breakdown.map((task) => task.ref));
  for (let index = breakdown.length + 1; ; index++) {
    if (!used.has(`t${index}`)) return `t${index}`;
  }
}

/** The breakdown with one task added or replaced, by its handle. */
export function withBreakdownTask(
  breakdown: ReadonlyArray<FactoryBreakdownTask>,
  task: FactoryBreakdownTask,
): ReadonlyArray<FactoryBreakdownTask> {
  return breakdown.some((entry) => entry.ref === task.ref)
    ? breakdown.map((entry) => (entry.ref === task.ref ? task : entry))
    : [...breakdown, task];
}

/** The breakdown without one task; the tasks that waited on it no longer do. */
export function withoutBreakdownTask(
  breakdown: ReadonlyArray<FactoryBreakdownTask>,
  ref: string,
): ReadonlyArray<FactoryBreakdownTask> {
  return breakdown
    .filter((task) => task.ref !== ref)
    .map((task) =>
      task.blockedBy.includes(ref)
        ? { ...task, blockedBy: task.blockedBy.filter((blocker) => blocker !== ref) }
        : task,
    );
}

/**
 * The tasks a breakdown task may wait on: any other task of its milestone or an earlier one
 * that does not already wait on it, directly or through others.
 */
export function blockerChoicesOf(
  breakdown: ReadonlyArray<FactoryBreakdownTask>,
  ref: string | null,
  milestone: number,
): ReadonlyArray<FactoryBreakdownTask> {
  const waitsOnRef = (task: FactoryBreakdownTask, seen: Set<string>): boolean => {
    if (ref === null) return false;
    if (task.blockedBy.includes(ref)) return true;
    return task.blockedBy.some((blocker) => {
      if (seen.has(blocker)) return false;
      seen.add(blocker);
      const next = breakdown.find((entry) => entry.ref === blocker);
      return next !== undefined && waitsOnRef(next, seen);
    });
  };
  return breakdown.filter(
    (task) =>
      task.ref !== ref && task.milestone <= milestone && !waitsOnRef(task, new Set([task.ref])),
  );
}

/** The milestone a new task goes in: the last one, or a first one when there is none. */
export const lastMilestoneOf = (milestones: ReadonlyArray<unknown>) =>
  Math.max(0, milestones.length - 1);
