import { assert, describe, it } from "@effect/vitest";

import {
  checkBreakdown,
  finishedSummaryOf,
  objectiveContextOf,
  objectiveStepOf,
  type ObjectiveFacts,
  type ObjectiveTaskFacts,
  plannerBrief,
  tidyBreakdown,
} from "./objectiveLogic.ts";

const task = (taskId: string, fields: Partial<ObjectiveTaskFacts> = {}): ObjectiveTaskFacts => ({
  taskId,
  state: "backlog",
  everStarted: false,
  milestone: 0,
  blockedBy: [],
  merged: false,
  ...fields,
});

const facts = (fields: Partial<ObjectiveFacts>): ObjectiveFacts => ({
  state: "running",
  milestoneCount: 2,
  reviewedThrough: -1,
  milestoneReview: true,
  tasks: [],
  ...fields,
});

const merged = (taskId: string, fields: Partial<ObjectiveTaskFacts> = {}) =>
  task(taskId, { state: "started", everStarted: true, merged: true, ...fields });

describe("objectiveStepOf", () => {
  it("makes every task with no blocker Ready at once, and holds the one that waits", () => {
    const step = objectiveStepOf(
      facts({
        tasks: [task("a"), task("b"), task("c", { blockedBy: ["a"] })],
        milestoneCount: 1,
      }),
    );
    assert.deepStrictEqual(step.ready, ["a", "b"]);
    assert.strictEqual(step.state, "running");
  });

  it("makes a waiting task Ready only once its blocker merged, not when it merely started", () => {
    const started = objectiveStepOf(
      facts({
        milestoneCount: 1,
        tasks: [
          task("a", { state: "started", everStarted: true }),
          task("c", { blockedBy: ["a"] }),
        ],
      }),
    );
    assert.deepStrictEqual(started.ready, []);
    const afterMerge = objectiveStepOf(
      facts({ milestoneCount: 1, tasks: [merged("a"), task("c", { blockedBy: ["a"] })] }),
    );
    assert.deepStrictEqual(afterMerge.ready, ["c"]);
  });

  it("stops for the milestone's review once its tasks all merged, holding the next milestone", () => {
    const step = objectiveStepOf(
      facts({ tasks: [merged("a"), merged("b"), task("c", { milestone: 1 })] }),
    );
    assert.strictEqual(step.state, "milestone-review");
    assert.deepStrictEqual(step.ready, []);
  });

  it("opens the next milestone once the owner reviewed the last one", () => {
    const step = objectiveStepOf(
      facts({
        reviewedThrough: 0,
        tasks: [merged("a"), task("c", { milestone: 1, blockedBy: ["a"] })],
      }),
    );
    assert.deepStrictEqual(step.ready, ["c"]);
    assert.strictEqual(step.state, "running");
  });

  it("with milestone reviews off, runs later milestones as soon as their blockers merged", () => {
    const step = objectiveStepOf(
      facts({
        milestoneReview: false,
        tasks: [
          task("a"),
          task("c", { milestone: 1 }),
          task("d", { milestone: 1, blockedBy: ["a"] }),
        ],
      }),
    );
    assert.deepStrictEqual(step.ready, ["a", "c"]);
  });

  it("is done when every task merged and the last milestone was reviewed", () => {
    assert.strictEqual(
      objectiveStepOf(
        facts({ reviewedThrough: 1, tasks: [merged("a"), merged("c", { milestone: 1 })] }),
      ).state,
      "done",
    );
    assert.strictEqual(
      objectiveStepOf(
        facts({ milestoneReview: false, tasks: [merged("a"), merged("c", { milestone: 1 })] }),
      ).state,
      "done",
    );
  });

  it("keeps holding a task whose blocker was archived: an archived task never merged", () => {
    const step = objectiveStepOf(
      facts({
        milestoneCount: 1,
        tasks: [task("a", { state: "archived" }), task("c", { blockedBy: ["a"] })],
      }),
    );
    assert.deepStrictEqual(step.ready, []);
    assert.strictEqual(step.state, "running");
  });

  it("passes a milestone with no tasks on its own", () => {
    const step = objectiveStepOf(
      facts({
        milestoneCount: 3,
        reviewedThrough: 0,
        tasks: [merged("a"), task("c", { milestone: 2 })],
      }),
    );
    assert.strictEqual(step.reviewedThrough, 1);
    assert.deepStrictEqual(step.ready, ["c"]);
  });

  it("moves nothing while the objective waits for its owner", () => {
    for (const state of ["planning", "breakdown", "milestone-review", "stopped"] as const) {
      assert.deepStrictEqual(objectiveStepOf(facts({ state, tasks: [task("a")] })).ready, []);
    }
  });

  it("never moves a task that already ran", () => {
    const step = objectiveStepOf(
      facts({ milestoneCount: 1, tasks: [task("a", { everStarted: true })] }),
    );
    assert.deepStrictEqual(step.ready, []);
  });
});

describe("breakdowns", () => {
  const breakdownTask = (ref: string, blockedBy: Array<string> = [], milestone = 0) => ({
    ref,
    title: `Task ${ref}`,
    description: "",
    criteria: [],
    blockedBy,
    milestone,
  });

  it("refuses tasks that wait on each other, naming them", () => {
    const checked = checkBreakdown(
      ["One"],
      [breakdownTask("t1", ["t2"]), breakdownTask("t2", ["t1"])],
    );
    assert.isFalse(checked.ok);
    if (!checked.ok) assert.include(checked.problem, '"Task t1", "Task t2"');
  });

  it("refuses a task that waits on a later milestone", () => {
    const checked = checkBreakdown(
      ["One", "Two"],
      [breakdownTask("t1", [], 1), breakdownTask("t2", ["t1"], 0)],
    );
    assert.isFalse(checked.ok);
  });

  it("tidies the Planner's answer: new refs in order, unknown waits dropped, waits pull a task later", () => {
    const tidy = tidyBreakdown(
      {
        summary: "",
        milestones: [{ title: "Data" }, { title: "Screen" }],
        tasks: [
          {
            ref: "schema",
            title: "Schema",
            description: "d",
            criteria: ["a", " "],
            blockedBy: [],
            milestone: 1,
          },
          {
            ref: "api",
            title: "Endpoint",
            description: "d",
            criteria: [],
            blockedBy: ["schema", "nope"],
            milestone: 0,
          },
        ],
      },
      "Objective",
    );
    assert.isTrue(tidy.ok);
    if (!tidy.ok) return;
    assert.deepStrictEqual(
      tidy.tasks.map((t) => [t.ref, t.blockedBy, t.milestone, t.criteria]),
      [
        ["t1", [], 1, ["a"]],
        ["t2", ["t1"], 1, []],
      ],
    );
  });

  it("gives a breakdown with no milestone one named after the objective", () => {
    const tidy = tidyBreakdown(
      {
        summary: "",
        milestones: [],
        tasks: [
          { ref: "x", title: "X", description: "", criteria: [], blockedBy: [], milestone: 4 },
        ],
      },
      "Orders export",
    );
    assert.isTrue(tidy.ok);
    if (tidy.ok) {
      assert.deepStrictEqual(tidy.milestones, ["Orders export"]);
      assert.strictEqual(tidy.tasks[0]?.milestone, 0);
    }
  });
});

describe("briefs", () => {
  it("tells the Planner to keep tasks to one pull request and name blockers only when needed", () => {
    const brief = plannerBrief({
      title: "Orders export",
      goal: "Owners export their orders.",
      criteria: ["A CSV downloads"],
      baseBranch: "main",
      note: "Keep the API first.",
      finished: [],
      replaced: [],
      knowledge: null,
      context: [],
    });
    assert.include(brief, "## Objective: Orders export");
    assert.include(brief, "One task is one pull request");
    assert.include(brief, "## The owner's note\n\nKeep the API first.");
  });

  it("gives every task the goal, the decisions its siblings recorded and the finished siblings", () => {
    const text = objectiveContextOf({
      title: "Orders export",
      goal: "Owners export their orders.",
      criteria: ["A CSV downloads"],
      taskKey: "SF-3",
      decisions: [{ taskKey: "SF-1", stage: "Build", text: "Dates are written in UTC." }],
      finished: [
        { key: "SF-1", title: "Endpoint", summary: "Added GET /orders.csv.", pullRequest: 12 },
      ],
    });
    assert.include(text, "Owners export their orders.");
    assert.include(text, "- SF-1, Build: Dates are written in UTC.");
    assert.include(text, "- SF-1 Endpoint (pull request #12, merged): Added GET /orders.csv.");
  });

  it("keeps a finished task's summary short", () => {
    assert.strictEqual(finishedSummaryOf(null, "Endpoint"), "Endpoint");
    assert.isAtMost(finishedSummaryOf("x".repeat(2000), "Endpoint").length, 600);
  });
});
