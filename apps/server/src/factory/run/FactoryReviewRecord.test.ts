import { assert, it } from "@effect/vitest";
import { FactoryTaskId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as FactoryRunStore from "./FactoryRunStore.ts";
import { DEFAULT_SETUP, run, setup } from "./FactoryRun.testkit.ts";
import type { ReviewRecordInput } from "./FactoryStepPort.ts";

const TASK = FactoryTaskId.make("task-1");

const reviewOf = (commit: string): ReviewRecordInput => ({
  stage: "review",
  commit,
  route: "builder",
  outcome: "fail",
  summary: "The retry loop never stops.",
  risk: "high",
  reasons: ["touches the scheduler"],
  taskRisk: "medium",
  model: "claude-opus",
  effort: "high",
  criteria: [{ id: "AC1", verdict: "fail", evidence: "the loop ran 50 times" }],
  findings: [
    {
      severity: "high",
      category: "correctness",
      file: "a.ts",
      line: 3,
      text: "No bound",
      fix: "Add one",
    },
  ],
  process: [{ kind: "tests-not-run", stage: "build", text: "No test ran" }],
  missing: [{ criterion: "AC1", what: "a recording" }],
  threadId: "thread-1",
});

it.effect("a review is kept with its event, read back, and marked stale by a later commit", () =>
  run(
    Effect.gen(function* () {
      const harness = yield* setup(DEFAULT_SETUP, { agents: {}, checks: [] });
      yield* harness.boot(
        Effect.gen(function* () {
          const runId = yield* harness.startTask;
          const runs = yield* FactoryRunStore.FactoryRunStore;
          assert.isTrue(Option.isNone(yield* runs.review(TASK)));
          yield* runs.insertReview(
            TASK,
            runId,
            { ...reviewOf("c1"), step: "stage:review:1" },
            {
              kind: "review.finished",
              actor: "agent",
              data: { stage: "review" },
              dedupeKey: `run:${runId}:stage:review:1`,
            },
          );
          const review = Option.getOrThrow(yield* runs.review(TASK));
          assert.deepStrictEqual(
            [review.commit, review.route, review.risk, review.taskRisk, review.stale],
            ["c1", "builder", "high", "medium", false],
          );
          assert.deepStrictEqual(
            review.findings.map((finding) => finding.text),
            ["No bound"],
          );
          assert.deepStrictEqual(
            review.criteria.map((criterion) => criterion.id),
            ["AC1"],
          );
          assert.deepStrictEqual(
            review.missing.map((item) => item.what),
            ["a recording"],
          );
          assert.include(yield* harness.eventKinds, "review.finished");

          yield* runs.markStale(TASK, runId, "c1");
          assert.isFalse(Option.getOrThrow(yield* runs.review(TASK)).stale);
          yield* runs.markStale(TASK, runId, "c2");
          assert.isTrue(Option.getOrThrow(yield* runs.review(TASK)).stale);
        }),
      );
    }),
  ),
);
