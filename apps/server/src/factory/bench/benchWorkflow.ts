/**
 * The benchmark's run (D44): each planned attempt, one after another, as a factory task run of
 * its own, measured when it ends. Before each attempt the run waits briefly for the cost of the
 * last one, then stops at the benchmark's usage cap and says so. A nightly run starts a small
 * fixed sample against the production setup, by its schedule.
 */

import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { Tick, daily, every } from "../../workflows/triggers.ts";
import {
  invoke,
  skip,
  sleep,
  step,
  tags,
  title,
  workflow,
  type WorkflowDefinition,
} from "../../workflows/workflow.ts";
import type { FactoryRunPayload } from "../run/FactoryStepPort.ts";
import type { FactoryBenchStore, PlannedAttempt } from "./FactoryBenchStore.ts";

export const FACTORY_BENCH_WORKFLOW = "factory-bench";
const FACTORY_BENCH_NIGHTLY_WORKFLOW = "factory-bench-nightly";

const BenchPayload = Schema.Struct({ benchId: Schema.String });

const json = <A>() => Schema.Unknown as unknown as Schema.Codec<A, A>;
/** Claude writes a turn's cost when its process ends; the cap waits this long for it at most. */
const SETTLE_TRIES = 6;
const SETTLE_WAIT: Duration.Input = "30 seconds";

/**
 * When the nightly sample runs: at 03:00 on the server's clock, or every so often on a test
 * server that sets `T3CODE_FACTORY_BENCH_NIGHTLY_EVERY` (`10 minutes`, at least a minute).
 */
const NIGHTLY_EVERY = process.env.T3CODE_FACTORY_BENCH_NIGHTLY_EVERY ?? "";

export const factoryBench = <A>(
  bench: FactoryBenchStore["Service"],
  task: WorkflowDefinition<FactoryRunPayload, A>,
) =>
  workflow(
    FACTORY_BENCH_WORKFLOW,
    {
      version: 1,
      payload: BenchPayload,
      onEnd: (payload, end) =>
        bench
          .finish(payload.benchId, { outcome: end.outcome, reason: end.reason ?? "" })
          .pipe(Effect.ignore),
    },
    (payload, run) =>
      Effect.gen(function* () {
        yield* tags(["factory", "factory-bench"]);
        yield* title("Factory benchmark");
        const plan = yield* step(
          "plan",
          { returns: json<ReadonlyArray<PlannedAttempt>>() },
          bench.plan(payload.benchId, run.id),
        );
        for (const [i, attempt] of plan.entries()) {
          const settles = i === 0 ? 0 : SETTLE_TRIES;
          for (let k = 1; k <= settles; k++) {
            const pending = yield* step(
              `pending:${i}:${k}`,
              { returns: Schema.Number },
              bench.pendingCost(plan[i - 1]!.attemptId),
            );
            if (pending === 0) break;
            yield* sleep(`settle:${i}:${k}`, SETTLE_WAIT);
          }
          const capped = yield* step(
            `cap:${i}`,
            { returns: Schema.Boolean },
            bench.atCap(payload.benchId),
          );
          if (capped) {
            yield* step("capped", { returns: Schema.Void }, bench.stopAtCap(payload.benchId));
            return;
          }
          const tried = yield* step.try(
            `start:${i}`,
            { returns: json<FactoryRunPayload | { readonly failed: string }>() },
            bench.prepare(attempt),
          );
          if (tried.outcome === "failed") {
            yield* step.try(
              `failed:${i}`,
              { returns: Schema.Void },
              bench.markFailed(attempt.attemptId),
            );
            continue;
          }
          if ("failed" in tried.value) continue;
          const started = tried.value;
          const ended = yield* invoke(`run:${i}`, task, started, {
            key: `${FACTORY_BENCH_WORKFLOW}:${attempt.attemptId}`,
          });
          const measured = yield* step.try(
            `measure:${i}`,
            { returns: Schema.Void },
            bench.measure(attempt.attemptId, {
              outcome: ended.outcome,
              reason: ended.outcome === "completed" ? "" : ended.reason,
            }),
          );
          if (measured.outcome === "failed") {
            yield* step.try(
              `failed:${i}`,
              { returns: Schema.Void },
              bench.markFailed(attempt.attemptId),
            );
          }
          yield* step.try(
            `cleanup:${i}`,
            { returns: Schema.Void },
            bench.cleanup(attempt.attemptId),
          );
        }
      }),
  );

export const factoryBenchNightly = (
  bench: FactoryBenchStore["Service"],
  benchRun: ReturnType<typeof factoryBench>,
) =>
  workflow(
    FACTORY_BENCH_NIGHTLY_WORKFLOW,
    {
      version: 1,
      payload: Tick,
      triggers: [
        NIGHTLY_EVERY.length > 0 ? every(NIGHTLY_EVERY as Duration.Input) : daily("03:00"),
      ],
    },
    (tick) =>
      Effect.gen(function* () {
        const benches = yield* step(
          "due",
          { returns: json<ReadonlyArray<string>>() },
          bench.startNightly(tick.scheduledAt, NIGHTLY_EVERY.length > 0),
        );
        // Nothing to run (the factory off, no project asking for one) leaves no run in lists.
        if (benches.length === 0) return yield* skip("no nightly benchmark is due");
        yield* tags(["factory", "factory-bench"]);
        yield* title("Factory nightly benchmark");
        for (const benchId of benches) {
          yield* invoke(`bench:${benchId}`, benchRun, { benchId }, { key: `nightly:${benchId}` });
        }
      }),
  );
