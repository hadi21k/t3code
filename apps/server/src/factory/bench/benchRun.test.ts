import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import * as Workflows from "../../workflows/Workflows.ts";
import { DEFAULT_SETUP, run, type Script, setup } from "../run/FactoryRun.testkit.ts";
import { BENCH_OWNER_STOP, REFERENCE_STAGE } from "./reference.ts";

const SAVED_CHECK = "Run `wc -w README.md` and read the count: it must be 4.";

const ended = (status: string) =>
  status === "completed" || status === "stopped" || status === "failed" || status === "paused";

/** Runs the task as a benchmark's run of a case to its end, with its events and the agents' briefs. */
const benchRun = (script: Script) =>
  run(
    Effect.gen(function* () {
      const harness = yield* setup(DEFAULT_SETUP, script);
      harness.startBench.value = { checks: [SAVED_CHECK] };
      return yield* harness.boot(
        Effect.gen(function* () {
          const runId = yield* harness.startTask;
          const workflows = yield* Workflows.Workflows;
          const end = yield* workflows.waitFor(runId, (state) => ended(state.status));
          const sql = yield* SqlClient.SqlClient;
          const events = yield* sql<{ readonly kind: string; readonly data_json: string }>`
            SELECT kind, data_json FROM factory_task_events WHERE task_id = 'task-1' ORDER BY seq
          `;
          const [attempt] = yield* sql<{ readonly run_id: string | null }>`
            SELECT run_id FROM factory_bench_attempts WHERE attempt_id = 'attempt-1'
          `;
          const [reference] = yield* sql<{ readonly outcome: string }>`
            SELECT outcome FROM factory_stage_results WHERE stage = ${REFERENCE_STAGE}
          `;
          return { runId, end, events, attempt, reference, harness };
        }),
      );
    }),
  );

it.effect(
  "a benchmark's run opens its pull request on the local forge without watching it, then the reference grades it",
  () =>
    Effect.gen(function* () {
      const result = yield* benchRun({ sealed: true, agents: {}, checks: [] });
      assert.equal(result.end.status, "completed");
      assert.equal(result.attempt?.run_id, result.runId);
      const kinds = result.events.map((event) => event.kind);
      assert.include(kinds, "pr.opened");
      assert.notInclude(kinds, "pr.merged");
      assert.include(kinds, "bench.graded");
      assert.equal(result.reference?.outcome, "pass");
      // The saved check reaches the reference alone; no stage of the run under test sees it.
      const briefs = result.harness.agents.started;
      const reference = briefs.filter((start) => start.key.includes(`stage:${REFERENCE_STAGE}:`));
      assert.equal(reference.length, 1);
      assert.include(reference[0]!.prompt, SAVED_CHECK);
      for (const start of briefs.filter((entry) => !reference.includes(entry))) {
        assert.notInclude(start.prompt, SAVED_CHECK);
      }
    }),
);

it.effect("every agent of a benchmark's run is refused any push or forge write", () =>
  Effect.gen(function* () {
    const result = yield* benchRun({ sealed: true, agents: {}, checks: [] });
    const launches = result.harness.agents.started.map((start) => start.launch);
    assert.isAbove(launches.length, 0);
    for (const launch of launches) {
      assert.equal(launch?.agentProfile?.refusePublish, true);
    }
  }),
);

it.effect(
  "a reference turn that cannot finish ends the grade as an error, and the run still ends instead of pausing",
  () =>
    Effect.gen(function* () {
      const result = yield* benchRun({
        sealed: true,
        agents: {
          [REFERENCE_STAGE]: Array.from({ length: 6 }, () => ({
            dies: "Claude Code process terminated by signal SIGKILL",
          })),
        },
        checks: [],
      });
      assert.equal(result.end.status, "completed");
      assert.equal(result.reference?.outcome, "error");
      const graded = result.events.find((event) => event.kind === "bench.graded");
      assert.isDefined(graded);
      assert.isNotNull(JSON.parse(graded!.data_json).error);
    }),
);

it.effect(
  "a benchmark's run ends where it would wait for the owner, and the stop is counted and graded",
  () =>
    Effect.gen(function* () {
      const result = yield* benchRun({
        sealed: true,
        agents: {
          build: [
            { outcome: "blocked", question: "Which currency?", ownerReason: "business-rule" },
          ],
        },
        checks: [],
      });
      assert.equal(result.end.status, "stopped");
      assert.equal(result.end.detail, BENCH_OWNER_STOP);
      const kinds = result.events.map((event) => event.kind);
      assert.include(kinds, "question.asked");
      assert.notInclude(kinds, "pr.opened");
      assert.include(kinds, "bench.graded");
    }),
);
