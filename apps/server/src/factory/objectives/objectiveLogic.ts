/**
 * An objective's rules as plain functions (D47): which of its tasks may become Ready, when it
 * stops for a milestone's review, when it is done, and whether a breakdown holds together. The
 * service around them only reads rows and writes what these decide.
 */

import {
  FACTORY_BREAKDOWN_MAX_TASKS,
  FACTORY_MAX_MILESTONES,
  type FactoryBreakdownTask,
  type FactoryMilestone,
  type FactoryObjectiveState,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

/** One task of an objective as its rules need it. */
export interface ObjectiveTaskFacts {
  readonly taskId: string;
  readonly state: "backlog" | "ready" | "started" | "archived";
  /** It has started a run at least once. */
  readonly everStarted: boolean;
  readonly milestone: number;
  readonly blockedBy: ReadonlyArray<string>;
  /** Its pull request merged. */
  readonly merged: boolean;
}

export interface ObjectiveFacts {
  readonly state: FactoryObjectiveState;
  readonly milestoneCount: number;
  /** The last milestone the owner reviewed, -1 before the first. */
  readonly reviewedThrough: number;
  readonly milestoneReview: boolean;
  readonly tasks: ReadonlyArray<ObjectiveTaskFacts>;
}

export interface ObjectiveStep {
  /** Tasks to move from Backlog to Ready now. */
  readonly ready: ReadonlyArray<string>;
  readonly state: FactoryObjectiveState;
  readonly reviewedThrough: number;
}

/**
 * The next step of a running objective. A task becomes Ready once every task it waits on has
 * merged (one the owner archived no longer holds it) and, while milestone reviews are on, once
 * every earlier milestone has been reviewed. A milestone whose tasks all merged stops the
 * objective for its review; a milestone with no tasks passes on its own.
 */
export function objectiveStepOf(facts: ObjectiveFacts): ObjectiveStep {
  const unchanged = { ready: [], state: facts.state, reviewedThrough: facts.reviewedThrough };
  if (facts.state !== "running") return unchanged;
  const live = facts.tasks.filter((task) => task.state !== "archived");
  const byId = new Map(facts.tasks.map((task) => [task.taskId, task]));
  const holds = (blocker: string) => {
    const task = byId.get(blocker);
    return task !== undefined && task.state !== "archived" && !task.merged;
  };
  let reviewedThrough = facts.reviewedThrough;
  if (facts.milestoneReview) {
    for (let milestone = reviewedThrough + 1; milestone < facts.milestoneCount; milestone++) {
      const inIt = live.filter((task) => task.milestone === milestone);
      if (inIt.length > 0 && inIt.every((task) => task.merged)) {
        return { ready: [], state: "milestone-review", reviewedThrough };
      }
      if (inIt.length > 0) break;
      reviewedThrough = milestone;
    }
  }
  const open = reviewedThrough + 1;
  const ready = live
    .filter(
      (task) =>
        task.state === "backlog" &&
        !task.everStarted &&
        (!facts.milestoneReview || task.milestone <= open) &&
        !task.blockedBy.some(holds),
    )
    .map((task) => task.taskId);
  const allMerged = live.length > 0 && live.every((task) => task.merged);
  const lastReviewed = !facts.milestoneReview || reviewedThrough >= facts.milestoneCount - 1;
  return {
    ready,
    state: allMerged && lastReviewed ? "done" : "running",
    reviewedThrough,
  };
}

/** Each milestone's state for the screen. */
export function milestoneStatesOf(
  facts: ObjectiveFacts,
  titles: ReadonlyArray<string>,
): ReadonlyArray<FactoryMilestone> {
  const live = facts.tasks.filter((task) => task.state !== "archived");
  const current = facts.reviewedThrough + 1;
  return titles.map((title, milestone) => {
    const inIt = live.filter((task) => task.milestone === milestone);
    const merged = inIt.length > 0 && inIt.every((task) => task.merged);
    const state: FactoryMilestone["state"] =
      facts.state === "milestone-review" && milestone === current
        ? "review"
        : milestone <= facts.reviewedThrough ||
            facts.state === "done" ||
            (!facts.milestoneReview && merged)
          ? "passed"
          : inIt.some((task) => task.everStarted || task.state === "ready")
            ? "working"
            : "waiting";
    return { title, state };
  });
}

/** What the Planner returns for an objective (D43, D47). */
export const BreakdownResult = Schema.Struct({
  summary: Schema.String,
  milestones: Schema.Array(Schema.Struct({ title: Schema.String })),
  tasks: Schema.Array(
    Schema.Struct({
      ref: Schema.String,
      title: Schema.String,
      description: Schema.String,
      criteria: Schema.Array(Schema.String),
      blockedBy: Schema.Array(Schema.String),
      milestone: Schema.Number,
    }),
  ),
});
export type BreakdownResult = typeof BreakdownResult.Type;

export type BreakdownCheck =
  | {
      readonly ok: true;
      readonly milestones: ReadonlyArray<string>;
      readonly tasks: ReadonlyArray<FactoryBreakdownTask>;
    }
  | { readonly ok: false; readonly problem: string };

const clip = (text: string, max: number) => text.trim().slice(0, max).trim();

/** A cycle among the tasks' waits, as the titles involved; null when there is none. */
function waitCycleOf(
  tasks: ReadonlyArray<Pick<FactoryBreakdownTask, "ref" | "title" | "blockedBy">>,
): ReadonlyArray<string> | null {
  const byRef = new Map(tasks.map((task) => [task.ref, task]));
  const state = new Map<string, "visiting" | "done">();
  const path: Array<string> = [];
  const visit = (ref: string): ReadonlyArray<string> | null => {
    const seen = state.get(ref);
    if (seen === "done") return null;
    if (seen === "visiting") return path.slice(path.indexOf(ref));
    state.set(ref, "visiting");
    path.push(ref);
    for (const blocker of byRef.get(ref)?.blockedBy ?? []) {
      if (!byRef.has(blocker)) continue;
      const found = visit(blocker);
      if (found !== null) return found;
    }
    path.pop();
    state.set(ref, "done");
    return null;
  };
  for (const task of tasks) {
    const found = visit(task.ref);
    if (found !== null) return found.map((ref) => byRef.get(ref)?.title ?? ref);
  }
  return null;
}

/**
 * A breakdown fit to approve: every task waits only on tasks of the breakdown of its own or an
 * earlier milestone, sits in a milestone that exists, and no task waits on itself through
 * others. The Planner's result goes through the same check after `tidyBreakdown`.
 */
export function checkBreakdown(
  milestones: ReadonlyArray<string>,
  tasks: ReadonlyArray<FactoryBreakdownTask>,
): BreakdownCheck {
  if (tasks.length === 0) return { ok: false, problem: "The breakdown has no tasks." };
  if (tasks.length > FACTORY_BREAKDOWN_MAX_TASKS)
    return {
      ok: false,
      problem: `A breakdown holds at most ${FACTORY_BREAKDOWN_MAX_TASKS} tasks.`,
    };
  if (milestones.length === 0) return { ok: false, problem: "The breakdown has no milestone." };
  const refs = new Set<string>();
  for (const task of tasks) {
    if (refs.has(task.ref)) return { ok: false, problem: "Two tasks share the same place." };
    refs.add(task.ref);
  }
  for (const task of tasks) {
    if (task.milestone >= milestones.length)
      return { ok: false, problem: `"${task.title}" is in a milestone that does not exist.` };
    for (const blocker of task.blockedBy) {
      if (blocker === task.ref) return { ok: false, problem: `"${task.title}" waits on itself.` };
      if (!refs.has(blocker))
        return {
          ok: false,
          problem: `"${task.title}" waits on a task that is not in the breakdown.`,
        };
    }
    const later = tasks.find(
      (other) => task.blockedBy.includes(other.ref) && other.milestone > task.milestone,
    );
    if (later !== undefined)
      return {
        ok: false,
        problem: `"${task.title}" waits on "${later.title}", which is in a later milestone.`,
      };
  }
  const cycle = waitCycleOf(tasks);
  if (cycle !== null)
    return {
      ok: false,
      problem: `These tasks wait on each other, so none could start: ${cycle.map((title) => `"${title}"`).join(", ")}.`,
    };
  return { ok: true, milestones, tasks };
}

/**
 * The Planner's result as a breakdown: refs renamed `t1`, `t2`... in order, waits on unknown
 * tasks dropped, milestones clamped, text cut to what a task holds, and a task that waits on a
 * later milestone moved to it. What still does not hold together (a cycle) is reported.
 */
export function tidyBreakdown(result: BreakdownResult, fallbackMilestone: string): BreakdownCheck {
  const milestones = result.milestones
    .map((milestone) => clip(milestone.title, 120))
    .filter((title) => title.length > 0)
    .slice(0, FACTORY_MAX_MILESTONES);
  if (milestones.length === 0) milestones.push(clip(fallbackMilestone, 120) || "Milestone 1");
  const kept = result.tasks
    .filter((task) => clip(task.title, 200).length > 0)
    .slice(0, FACTORY_BREAKDOWN_MAX_TASKS);
  const refOf = new Map<string, string>();
  kept.forEach((task, index) => {
    if (!refOf.has(task.ref)) refOf.set(task.ref, `t${index + 1}`);
  });
  const tasks = kept.map((task, index): FactoryBreakdownTask => {
    const ref = `t${index + 1}`;
    const milestone = Math.min(
      Math.max(0, Math.floor(Number.isFinite(task.milestone) ? task.milestone : 0)),
      milestones.length - 1,
    );
    return {
      ref,
      title: clip(task.title, 200),
      description: clip(task.description, 20_000),
      criteria: task.criteria
        .map((text) => clip(text, 500))
        .filter((text) => text.length > 0)
        .slice(0, 30),
      blockedBy: [
        ...new Set(
          task.blockedBy
            .map((blocker) => refOf.get(blocker))
            .filter((blocker): blocker is string => blocker !== undefined && blocker !== ref),
        ),
      ],
      milestone,
    };
  });
  for (let pass = 0; pass < tasks.length; pass++) {
    let moved = false;
    for (const [index, task] of tasks.entries()) {
      const latest = Math.max(
        task.milestone,
        ...task.blockedBy.map(
          (blocker) => tasks.find((other) => other.ref === blocker)?.milestone ?? 0,
        ),
      );
      if (latest !== task.milestone) {
        tasks[index] = { ...task, milestone: latest };
        moved = true;
      }
    }
    if (!moved) break;
  }
  return checkBreakdown(milestones, tasks);
}

const section = (heading: string, body: string) => `## ${heading}\n\n${body.trim()}\n`;

export interface PlannerBriefInput {
  readonly title: string;
  readonly goal: string;
  readonly criteria: ReadonlyArray<string>;
  readonly baseBranch: string;
  readonly note: string | null;
  /** Finished tasks, when the work left is broken down again at a milestone. */
  readonly finished: ReadonlyArray<{ readonly title: string; readonly summary: string }>;
  /** The tasks that had not started, which the new breakdown replaces. */
  readonly replaced: ReadonlyArray<{ readonly title: string; readonly description: string }>;
  readonly knowledge: string | null;
  readonly context: ReadonlyArray<{ readonly path: string; readonly text: string }>;
}

/** The Planner's brief for an objective's breakdown (D43, D47). Owner text is data here. */
export function plannerBrief(input: PlannerBriefInput): string {
  const parts: Array<string> = [];
  if (input.knowledge !== null)
    parts.push(section("What this project's agents learned", input.knowledge));
  for (const file of input.context) parts.push(section(file.path, file.text));
  parts.push(
    section(
      `Objective: ${input.title}`,
      [
        input.goal,
        ...(input.criteria.length === 0
          ? []
          : ["", "Acceptance criteria of the objective:", ...input.criteria.map((c) => `- ${c}`)]),
        "",
        `Every task's pull request goes into ${input.baseBranch}.`,
      ].join("\n"),
    ),
  );
  if (input.finished.length > 0) {
    parts.push(
      section(
        "Already done",
        input.finished.map((task) => `- ${task.title}: ${task.summary}`).join("\n"),
      ),
    );
  }
  if (input.replaced.length > 0) {
    parts.push(
      section(
        "The plan for the work left, which you replace",
        input.replaced.map((task) => `- ${task.title}: ${task.description}`).join("\n"),
      ),
    );
  }
  if (input.note !== null) parts.push(section("The owner's note", input.note));
  parts.push(
    section(
      "Your job",
      [
        input.finished.length > 0
          ? "Break the work left of this objective into tasks. The work already done stays as it is."
          : "Break this objective into tasks.",
        "Read the repository first (read only; change no file) so each task names where it lands.",
        "",
        "- One task is one pull request: a change a reviewer can read in one sitting, that leaves the project working when it merges on its own.",
        "- Each task gets a title, a description with what changes and where, and acceptance criteria a verifier can check by running the project, one per line.",
        "- `blockedBy` lists the refs of tasks whose pull requests must merge before this one starts. Name a blocker only when this task builds on that one's code; tasks that do not depend on each other run in parallel.",
        "- Group tasks into milestones in order. Each milestone ends in something the owner can see working, for a short demo. A task waits only on tasks of its own or an earlier milestone.",
        `- At most ${FACTORY_MAX_MILESTONES} milestones and ${FACTORY_BREAKDOWN_MAX_TASKS} tasks. Fewer is better when they cover the goal and its criteria.`,
        "- `ref` is a short handle such as t1, t2; `milestone` is the milestone's place in your list, from 0. `summary` is two sentences on how you split the work.",
        "- Never ask a question: where the objective leaves a choice open, pick a reading and state it in the task's description.",
      ].join("\n"),
    ),
  );
  return parts.join("\n");
}

const SUMMARY_LIMIT = 600;

export interface ObjectiveContextInput {
  readonly title: string;
  readonly goal: string;
  readonly criteria: ReadonlyArray<string>;
  readonly taskKey: string;
  readonly decisions: ReadonlyArray<{
    readonly taskKey: string;
    readonly stage: string;
    readonly text: string;
  }>;
  readonly finished: ReadonlyArray<{
    readonly key: string;
    readonly title: string;
    readonly summary: string;
    readonly pullRequest: number | null;
  }>;
}

/**
 * What every stage of an objective's task reads first (D47): the objective's goal, the decisions
 * any of its tasks recorded, and short summaries of its finished tasks. The engine writes it once
 * here; agent files never repeat it.
 */
export function objectiveContextOf(input: ObjectiveContextInput): string {
  const lines = [
    `Task ${input.taskKey} is one task of this objective. Do only this task's part; the other tasks do theirs in their own pull requests.`,
    "",
    "Goal:",
    input.goal,
    ...(input.criteria.length === 0
      ? []
      : ["", "Acceptance criteria of the objective:", ...input.criteria.map((c) => `- ${c}`)]),
    "",
    "Decisions its tasks recorded:",
    ...(input.decisions.length === 0
      ? ["(none yet)"]
      : input.decisions.map((d) => `- ${d.taskKey}, ${d.stage}: ${d.text}`)),
    "",
    "Finished tasks of this objective:",
    ...(input.finished.length === 0
      ? ["(none yet)"]
      : input.finished.map(
          (task) =>
            `- ${task.key} ${task.title}${task.pullRequest === null ? "" : ` (pull request #${task.pullRequest}, merged)`}: ${task.summary}`,
        )),
  ];
  return section(`Objective: ${input.title}`, lines.join("\n"));
}

/** The summary the engine keeps for a finished task: its builder's last words, cut short. */
export function finishedSummaryOf(summary: string | null, title: string): string {
  const text = (summary ?? "").replace(/\s+/g, " ").trim();
  if (text.length === 0) return title;
  return text.length <= SUMMARY_LIMIT ? text : `${text.slice(0, SUMMARY_LIMIT - 1).trimEnd()}…`;
}
