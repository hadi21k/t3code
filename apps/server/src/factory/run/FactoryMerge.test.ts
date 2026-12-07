import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import * as Workflows from "../../workflows/Workflows.ts";
import { REVIEWED_SETUP, run, setup, type Script } from "./FactoryRun.testkit.ts";
import { mergeStateOf } from "./runView.ts";

/** Every event of the task with its data, oldest first. */
const events = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return (yield* sql<{ readonly kind: string; readonly data_json: string }>`
    SELECT kind, data_json FROM factory_task_events WHERE task_id = 'task-1' ORDER BY seq
  `).map((row) => ({ kind: row.kind, data: JSON.parse(row.data_json) as Record<string, unknown> }));
});

const ofKind = (kind: string) =>
  Effect.map(events, (all) =>
    all.filter((entry) => entry.kind === kind).map((entry) => entry.data),
  );

/** A verified, reviewed run to its pull request, with the review rating `risk`. */
const script = (
  merge: Script["merge"],
  risk: "low" | "medium" | "high" = "low",
  extra: Partial<Script> = {},
): Script => ({
  agents: {
    reproduce: [{ classify: "feature", verdicts: { AC1: "fail" } }],
    review: [{ outcome: "pass", review: { risk } }],
  },
  checks: [],
  version: 8,
  ...(merge === undefined ? {} : { merge }),
  ...extra,
});

const completed = (runId: string) =>
  Effect.flatMap(Workflows.Workflows, (workflows) =>
    workflows.waitFor(runId, (r) => r.status === "completed"),
  );

it.effect("at level 1 the owner merges as before: no report, no merge, no watch", () =>
  run(
    Effect.gen(function* () {
      const harness = yield* setup(REVIEWED_SETUP, script(undefined));
      harness.approvedCommands.hash = harness.definition.commandsHash;
      yield* harness.boot(
        Effect.gen(function* () {
          const runId = yield* harness.startTask;
          yield* harness.waiting(runId, "sleep pr:wait:1:2");
          const pr = harness.forge.pullRequests[0]!;
          pr.ci = "passed";
          pr.state = "merged";
          const done = yield* completed(runId);
          assert.deepStrictEqual(done.result, { outcome: "merged" });
          const kinds = yield* harness.eventKinds;
          assert.isEmpty(kinds.filter((kind) => kind.startsWith("merge.")));
          assert.deepInclude((yield* ofKind("pr.merged"))[0], { by: "owner", level: 1 });
          assert.deepStrictEqual(pr.actions, ["open:SF-1 Export as CSV"]);
          assert.isEmpty(harness.afterMergeRuns);
        }),
      );
    }),
  ),
);

it.effect(
  "at level 3 with low risk allowed, the engine merges a low-risk pull request pinned to its head, then finds the base healthy",
  () =>
    run(
      Effect.gen(function* () {
        const harness = yield* setup(REVIEWED_SETUP, script({ level: 3, allowRisks: ["low"] }));
        harness.approvedCommands.hash = harness.definition.commandsHash;
        yield* harness.boot(
          Effect.gen(function* () {
            const runId = yield* harness.startTask;
            yield* harness.waiting(runId, "sleep pr:wait:1:1");
            const pr = harness.forge.pullRequests[0]!;
            pr.ci = "passed";
            const done = yield* completed(runId);
            assert.deepStrictEqual(done.result, { outcome: "merged" });
            assert.deepStrictEqual(pr.actions, ["open:SF-1 Export as CSV", `merge:${pr.head}`]);
            const [readiness] = yield* ofKind("merge.readiness");
            assert.deepInclude(readiness, { level: 3, ready: true, commit: pr.head, risk: "low" });
            assert.deepInclude((yield* ofKind("pr.merged"))[0], {
              by: "factory",
              level: 3,
              commit: "m7",
              ready: true,
              risk: "low",
            });
            assert.deepStrictEqual(harness.afterMergeRuns, ["m7"]);
            assert.deepInclude((yield* ofKind("merge.watched"))[0], { after: "healthy" });
            assert.include(pr.body, "## Readiness to merge");
          }),
        );
      }),
    ),
);

it.effect("at level 3 a medium-risk pull request is not merged, and the report says why", () =>
  run(
    Effect.gen(function* () {
      const harness = yield* setup(
        REVIEWED_SETUP,
        script({ level: 3, allowRisks: ["low"] }, "medium"),
      );
      harness.approvedCommands.hash = harness.definition.commandsHash;
      yield* harness.boot(
        Effect.gen(function* () {
          const runId = yield* harness.startTask;
          yield* harness.waiting(runId, "sleep pr:wait:1:1");
          const pr = harness.forge.pullRequests[0]!;
          pr.ci = "passed";
          yield* harness.waiting(runId, "sleep pr:wait:1:3");
          assert.deepStrictEqual(pr.actions, ["open:SF-1 Export as CSV"]);
          const reports = yield* ofKind("merge.readiness");
          const last = reports.at(-1) as { ready: boolean; checks: ReadonlyArray<unknown> };
          assert.strictEqual(last.ready, false);
          assert.deepInclude(last.checks, {
            condition: "risk",
            state: "unmet",
            cause: "risk-not-allowed",
            names: ["medium"],
          });
          // The same report is written once, however many looks find it unchanged.
          assert.lengthOf(reports, 1);
        }),
      );
    }),
  ),
);

it.effect(
  "at level 3 with no risk class allowed nothing merges; the owner's merge is watched",
  () =>
    run(
      Effect.gen(function* () {
        const harness = yield* setup(REVIEWED_SETUP, script({ level: 3, allowRisks: [] }));
        harness.approvedCommands.hash = harness.definition.commandsHash;
        yield* harness.boot(
          Effect.gen(function* () {
            const runId = yield* harness.startTask;
            yield* harness.waiting(runId, "sleep pr:wait:1:1");
            const pr = harness.forge.pullRequests[0]!;
            pr.ci = "passed";
            yield* harness.waiting(runId, "sleep pr:wait:1:3");
            assert.deepStrictEqual(pr.actions, ["open:SF-1 Export as CSV"]);
            const last = (yield* ofKind("merge.readiness")).at(-1) as {
              checks: ReadonlyArray<{ condition: string; cause: string | null }>;
            };
            assert.deepStrictEqual(
              last.checks.filter((check) => check.cause !== null).map((check) => check.cause),
              ["risk-not-allowed"],
            );
            pr.state = "merged";
            pr.mergeCommit = "m-owner";
            yield* completed(runId);
            assert.deepInclude((yield* ofKind("pr.merged"))[0], { by: "owner", commit: "m-owner" });
            assert.deepStrictEqual(harness.afterMergeRuns, ["m-owner"]);
          }),
        );
      }),
    ),
);

it.effect("a level lowered while the pull request is open holds at the next look", () =>
  run(
    Effect.gen(function* () {
      const harness = yield* setup(REVIEWED_SETUP, script({ level: 3, allowRisks: ["low"] }));
      harness.approvedCommands.hash = harness.definition.commandsHash;
      yield* harness.boot(
        Effect.gen(function* () {
          const runId = yield* harness.startTask;
          yield* harness.waiting(runId, "sleep pr:wait:1:1");
          const pr = harness.forge.pullRequests[0]!;
          pr.ci = "running";
          yield* harness.waiting(runId, "sleep pr:wait:1:2");
          harness.mergePolicy.level = 2;
          pr.ci = "passed";
          yield* harness.waiting(runId, "sleep pr:wait:1:4");
          assert.deepStrictEqual(pr.actions, ["open:SF-1 Export as CSV"]);
          const reports = yield* ofKind("merge.readiness");
          assert.deepInclude(reports[0], { level: 3, ready: false });
          assert.deepInclude(reports.at(-1), { level: 2, ready: true });
          assert.include(pr.body, "## Readiness to merge");
          // Down to 1: the report is withdrawn from the task and the pull request at once.
          harness.mergePolicy.level = 1;
          yield* harness.waiting(runId, "sleep pr:wait:1:6");
          assert.lengthOf(yield* ofKind("merge.readiness.cleared"), 1);
          assert.isNull(mergeStateOf(yield* events));
          assert.notInclude(pr.body, "## Readiness to merge");
        }),
      );
    }),
  ),
);

it.effect("a merge the forge refuses is reported once, and the run keeps waiting", () =>
  run(
    Effect.gen(function* () {
      const harness = yield* setup(REVIEWED_SETUP, script({ level: 3, allowRisks: ["low"] }));
      harness.approvedCommands.hash = harness.definition.commandsHash;
      yield* harness.boot(
        Effect.gen(function* () {
          const runId = yield* harness.startTask;
          yield* harness.waiting(runId, "sleep pr:wait:1:1");
          const pr = harness.forge.pullRequests[0]!;
          harness.forge.refuse.reason = "Required status check is expected.";
          pr.ci = "passed";
          yield* harness.waiting(runId, "sleep pr:wait:1:4");
          assert.strictEqual(pr.state, "open");
          assert.deepStrictEqual(
            (yield* ofKind("merge.declined")).map((data) => data.detail),
            ["Required status check is expected."],
          );
        }),
      );
    }),
  ),
);

it.effect(
  "a factory merge that breaks the base branch's CI is reverted at once, and the run says so",
  () =>
    run(
      Effect.gen(function* () {
        const harness = yield* setup(REVIEWED_SETUP, script({ level: 3, allowRisks: ["low"] }));
        harness.approvedCommands.hash = harness.definition.commandsHash;
        harness.forge.baseCi["m7"] = "failed";
        yield* harness.boot(
          Effect.gen(function* () {
            const runId = yield* harness.startTask;
            yield* harness.waiting(runId, "sleep pr:wait:1:1");
            harness.forge.pullRequests[0]!.ci = "passed";
            yield* completed(runId);
            const revert = harness.forge.pullRequests[1]!;
            assert.strictEqual(revert.reverts, 7);
            assert.deepStrictEqual(revert.actions, ["open:Revert #7", "merge"]);
            assert.strictEqual(revert.state, "merged");
            // The revert says why, for anyone reading it on the forge.
            assert.include(
              revert.body,
              "The base branch's CI failed on the merge commit of #7 (build).",
            );
            assert.include(revert.body, "merges this revert under the same branch rules");
            assert.deepInclude((yield* ofKind("merge.reverted"))[0], {
              number: 7,
              revert: 8,
              merged: true,
              cause: "ci",
              names: ["build"],
            });
            // The base's CI failed, so the project's checks were not needed to find it.
            assert.isEmpty(harness.afterMergeRuns);
          }),
        );
      }),
    ),
);

it.effect(
  "an owner's merge that fails the project's checks gets a revert proposal, not a merge",
  () =>
    run(
      Effect.gen(function* () {
        const harness = yield* setup(
          REVIEWED_SETUP,
          script({ level: 2, allowRisks: [] }, "low", {
            afterMerge: [{ name: "tests", exitCode: 1 }],
          }),
        );
        harness.approvedCommands.hash = harness.definition.commandsHash;
        yield* harness.boot(
          Effect.gen(function* () {
            const runId = yield* harness.startTask;
            yield* harness.waiting(runId, "sleep pr:wait:1:2");
            const pr = harness.forge.pullRequests[0]!;
            pr.state = "merged";
            pr.mergeCommit = "m-owner";
            yield* completed(runId);
            const revert = harness.forge.pullRequests[1]!;
            assert.strictEqual(revert.state, "open");
            assert.deepStrictEqual(revert.actions, ["open:Revert #7"]);
            assert.include(revert.body, "leaves the merge to the owner");
            assert.deepInclude((yield* ofKind("merge.revert.proposed"))[0], {
              revert: 8,
              cause: "checks",
              names: ["tests"],
            });
            assert.isEmpty(yield* ofKind("merge.reverted"));
          }),
        );
      }),
    ),
);

it.effect(
  "a queued merge that lands while the pull request cannot be read still ends the run",
  () =>
    run(
      Effect.gen(function* () {
        const harness = yield* setup(REVIEWED_SETUP, script({ level: 3, allowRisks: ["low"] }));
        harness.approvedCommands.hash = harness.definition.commandsHash;
        harness.forge.queue.on = true;
        yield* harness.boot(
          Effect.gen(function* () {
            const runId = yield* harness.startTask;
            yield* harness.waiting(runId, "sleep pr:wait:1:1");
            const pr = harness.forge.pullRequests[0]!;
            pr.ci = "passed";
            yield* harness.waiting(runId, "sleep pr:wait:1:3");
            assert.lengthOf(yield* ofKind("merge.queued"), 1);
            // The queue lands it, and the read of the merged pull request fails: the run records
            // the merge without knowing whose it was, and never reads it twice.
            harness.forge.unreadable.on = true;
            pr.state = "merged";
            pr.mergeCommit = "m-queue";
            yield* completed(runId);
            assert.deepInclude((yield* ofKind("pr.merged"))[0], { by: "owner", commit: null });
          }),
        );
      }),
    ),
);

it.effect("a merge a queue took is asked once, and is the factory's when it lands", () =>
  run(
    Effect.gen(function* () {
      const harness = yield* setup(REVIEWED_SETUP, script({ level: 3, allowRisks: ["low"] }));
      harness.approvedCommands.hash = harness.definition.commandsHash;
      harness.forge.queue.on = true;
      yield* harness.boot(
        Effect.gen(function* () {
          const runId = yield* harness.startTask;
          yield* harness.waiting(runId, "sleep pr:wait:1:1");
          const pr = harness.forge.pullRequests[0]!;
          pr.ci = "passed";
          yield* harness.waiting(runId, "sleep pr:wait:1:4");
          // Asked once; the queue holds it, and the next looks do not ask again.
          assert.deepStrictEqual(pr.actions, ["open:SF-1 Export as CSV", `merge:${pr.head}`]);
          assert.lengthOf(yield* ofKind("merge.queued"), 1);
          // The queue lands it on the head the factory asked for.
          pr.state = "merged";
          pr.mergeCommit = "m-queue";
          yield* completed(runId);
          assert.deepInclude((yield* ofKind("pr.merged"))[0], {
            by: "factory",
            level: 3,
            commit: "m-queue",
          });
        }),
      );
    }),
  ),
);

it.effect(
  "a check that cannot run on the merge commit neither breaks the merge nor clears it",
  () =>
    run(
      Effect.gen(function* () {
        const harness = yield* setup(
          REVIEWED_SETUP,
          script({ level: 3, allowRisks: ["low"] }, "low", {
            // A command missing on the bare checkout says nothing about the merge.
            afterMerge: [{ name: "tests", exitCode: 127 }],
          }),
        );
        harness.approvedCommands.hash = harness.definition.commandsHash;
        yield* harness.boot(
          Effect.gen(function* () {
            const runId = yield* harness.startTask;
            yield* harness.waiting(runId, "sleep pr:wait:1:1");
            harness.forge.pullRequests[0]!.ci = "passed";
            yield* completed(runId);
            assert.deepInclude((yield* ofKind("merge.watched"))[0], {
              after: "unknown",
              unsure: "checks-unrun",
            });
            // Nothing is reverted on a check that proves nothing.
            assert.lengthOf(harness.forge.pullRequests, 1);
          }),
        );
      }),
    ),
);
