import { assert, it } from "@effect/vitest";
import { FactoryTaskId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as Workflows from "../../workflows/Workflows.ts";
import * as FactoryRunStore from "./FactoryRunStore.ts";
import { run, setup, VERIFIED_SETUP } from "./FactoryRun.testkit.ts";

const TASK = FactoryTaskId.make("task-1");

/** The prompt each stage turn got, by its step, in order. */
const promptsOf = (started: ReadonlyArray<{ readonly key: string; readonly prompt: string }>) =>
  started
    .filter((start) => start.key.includes("/stage:"))
    .map((start) => ({ step: start.key.split("/")[1] ?? "", prompt: start.prompt }));

it.effect(
  "a bug is reproduced failing before the fix and passes the same check after it, on the new commit",
  () =>
    run(
      Effect.gen(function* () {
        const harness = yield* setup(VERIFIED_SETUP, {
          agents: {
            reproduce: [{ classify: "bug", verdicts: { AC1: "fail" } }],
            verify: [{ verdicts: { AC1: "pass" } }],
          },
          checks: [],
        });
        harness.approvedCommands.hash = harness.definition.commandsHash;
        yield* harness.boot(
          Effect.gen(function* () {
            const runId = yield* harness.startTask;
            yield* harness.waiting(runId, "sleep pr:wait:1:1");
            const runs = yield* FactoryRunStore.FactoryRunStore;
            assert.deepInclude(yield* runs.taskClass(TASK), { type: "bug", by: "agent" });
            const evidence = yield* runs.evidence(TASK);
            // The run before the fix proves nothing about the commit the pull request carries.
            assert.deepStrictEqual(
              evidence.map((item) => [
                item.phase,
                item.criterion,
                item.verdict,
                item.commit,
                item.stale,
              ]),
              [
                ["before", "AC1", "fail", "c1", true],
                ["after", "AC1", "pass", "c2", false],
              ],
            );
            const prompts = promptsOf(harness.agents.started);
            const verify = prompts.find((entry) => entry.step.startsWith("stage:verify"))!;
            // The after run repeats the saved check and never reads the builder's reasoning.
            assert.include(verify.prompt, "## The saved check");
            assert.include(verify.prompt, "Open the export page and press Export");
            assert.notInclude(verify.prompt, "build pass");
            assert.include(
              verify.prompt,
              "A change a person sees on a page: recording, screenshot",
            );
            const pr = harness.forge.pullRequests[0]!;
            assert.include(
              pr.body,
              "| AC1: The button downloads a CSV. | Pass | browser walk | `c2` |",
            );
            assert.include(pr.body, "![AC1](./ac1.png)");
            assert.deepStrictEqual(pr.images, ["ac1.png"]);
          }),
        );
      }),
    ),
);

it.effect("a bug the verifier cannot reproduce ends as such, with its evidence and no fix", () =>
  run(
    Effect.gen(function* () {
      const harness = yield* setup(VERIFIED_SETUP, {
        agents: { reproduce: [{ classify: "bug", verdicts: { AC1: "pass" } }] },
        checks: [],
      });
      yield* harness.boot(
        Effect.gen(function* () {
          const runId = yield* harness.startTask;
          const workflows = yield* Workflows.Workflows;
          const ended = yield* workflows.waitFor(runId, (r) => r.status === "stopped");
          assert.equal(ended.detail, "cannot-reproduce");
          assert.include(yield* harness.eventKinds, "verify.premise");
          const runs = yield* FactoryRunStore.FactoryRunStore;
          assert.deepStrictEqual(
            (yield* runs.evidence(TASK)).map((item) => [item.phase, item.verdict]),
            [["before", "pass"]],
          );
          assert.isFalse(
            promptsOf(harness.agents.started).some((entry) => entry.step.startsWith("stage:build")),
          );
        }),
      );
    }),
  ),
);

it.effect("a feature whose check already passes stops as a wrong premise", () =>
  run(
    Effect.gen(function* () {
      const harness = yield* setup(VERIFIED_SETUP, {
        agents: { reproduce: [{ classify: "feature", verdicts: { AC1: "pass" } }] },
        checks: [],
      });
      yield* harness.boot(
        Effect.gen(function* () {
          const runId = yield* harness.startTask;
          const workflows = yield* Workflows.Workflows;
          const ended = yield* workflows.waitFor(runId, (r) => r.status === "stopped");
          assert.equal(ended.detail, "wrong-premise");
        }),
      );
    }),
  ),
);

it.effect("a docs task the owner typed gets no run before the change and one check after", () =>
  run(
    Effect.gen(function* () {
      const harness = yield* setup(VERIFIED_SETUP, {
        agents: {},
        checks: [],
        ownerType: "docs",
      });
      harness.approvedCommands.hash = harness.definition.commandsHash;
      yield* harness.boot(
        Effect.gen(function* () {
          const runId = yield* harness.startTask;
          yield* harness.waiting(runId, "sleep pr:wait:1:1");
          const steps = promptsOf(harness.agents.started).map((entry) => entry.step);
          assert.isFalse(steps.some((step) => step.startsWith("stage:reproduce")));
          assert.isTrue(steps.some((step) => step.startsWith("stage:verify")));
          const runs = yield* FactoryRunStore.FactoryRunStore;
          // The owner's type stands, and no stage was asked to classify the task.
          assert.deepInclude(yield* runs.taskClass(TASK), { type: "docs", by: "owner" });
          assert.isFalse(
            promptsOf(harness.agents.started).some((entry) =>
              entry.prompt.includes("This task has no type yet"),
            ),
          );
        }),
      );
    }),
  ),
);

it.effect(
  "a commit after verification marks its evidence stale, and checks, verifier and review run again first",
  () =>
    run(
      Effect.gen(function* () {
        const harness = yield* setup(VERIFIED_SETUP, {
          agents: {
            reproduce: [{ classify: "bug", verdicts: { AC1: "fail" } }],
            // Build leaves its work uncommitted, so the pull request's own commit comes after
            // every proof.
            build: [{ uncommitted: true }],
          },
          checks: [],
        });
        harness.approvedCommands.hash = harness.definition.commandsHash;
        yield* harness.boot(
          Effect.gen(function* () {
            const runId = yield* harness.startTask;
            yield* harness.waiting(runId, "sleep pr:wait:2:1");
            const kinds = yield* harness.eventKinds;
            assert.include(kinds, "evidence.stale");
            const steps = promptsOf(harness.agents.started).map((entry) => entry.step);
            assert.deepStrictEqual(
              steps.filter((step) => /^stage:(verify|review)/.test(step)),
              ["stage:verify:1", "stage:review:1", "stage:verify:2", "stage:review:2"],
            );
            const runs = yield* FactoryRunStore.FactoryRunStore;
            const after = (yield* runs.evidence(TASK)).filter((item) => item.phase === "after");
            assert.deepStrictEqual(
              after.map((item) => [item.commit, item.stale]),
              [
                ["c1", true],
                ["c2", false],
              ],
            );
            assert.include(harness.forge.pullRequests[0]!.body, "| Pass | browser walk | `c2` |");
          }),
        );
      }),
    ),
);

it.effect(
  "after the change, a verdict with no file is not verified and a failing criterion fails the stage",
  () =>
    run(
      Effect.gen(function* () {
        const harness = yield* setup(VERIFIED_SETUP, {
          agents: {
            reproduce: [{ classify: "bug", verdicts: { AC1: "fail" } }],
            verify: [
              { verdicts: { AC1: "pass" }, files: ["missing.png:AC1:screenshot"] },
              { verdicts: { AC1: "fail" } },
              { verdicts: { AC1: "pass" } },
            ],
          },
          checks: [],
        });
        harness.approvedCommands.hash = harness.definition.commandsHash;
        yield* harness.boot(
          Effect.gen(function* () {
            const runId = yield* harness.startTask;
            yield* harness.waiting(runId, "sleep pr:wait:1:1");
            const runs = yield* FactoryRunStore.FactoryRunStore;
            const verifies = (yield* runs.stageResults(TASK)).filter(
              (result) => result.stage === "verify",
            );
            assert.deepStrictEqual(
              verifies.map((result) => [result.outcome, result.criteria[0]?.verdict]),
              [
                ["fail", "not-verified"],
                ["fail", "fail"],
                ["pass", "pass"],
              ],
            );
          }),
        );
      }),
    ),
);
