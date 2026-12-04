import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import type { CoordinatorMove } from "./coordinator.ts";
import { factoryRunEntryOf } from "./timeline.ts";
import { DEFAULT_SETUP, GATED_SETUP, REVIEWED_SETUP, run, setup } from "./FactoryRun.testkit.ts";

/** Every event of the task with its data, oldest first. */
const events = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return (yield* sql<{ readonly kind: string; readonly data_json: string }>`
    SELECT kind, data_json FROM factory_task_events WHERE task_id = 'task-1' ORDER BY seq
  `).map((row) => ({ kind: row.kind, data: JSON.parse(row.data_json) as Record<string, unknown> }));
});

/** The prompt each turn of `stage` got, in order. */
const promptsOf = (
  started: ReadonlyArray<{ readonly key: string; readonly prompt: string }>,
  stage: string,
) => started.filter((start) => start.key.includes(`/stage:${stage}:`)).map((start) => start.prompt);

const move = (stage: string, reason = "The record calls for it."): CoordinatorMove => ({
  kind: "run",
  stage,
  brief: "",
  reason,
});

it.effect(
  "a review that finds evidence missing sends the work to the verifier, which produces it on the same commit",
  () =>
    run(
      Effect.gen(function* () {
        const harness = yield* setup(REVIEWED_SETUP, {
          agents: {
            reproduce: [{ classify: "feature", verdicts: { AC1: "fail" } }],
            review: [
              {
                outcome: "fail",
                verdicts: { AC1: "not-verified" },
                review: { missing: [{ criterion: "AC1", what: "A recording of the export" }] },
              },
              "pass",
            ],
          },
          checks: [],
        });
        harness.approvedCommands.hash = harness.definition.commandsHash;
        yield* harness.boot(
          Effect.gen(function* () {
            const runId = yield* harness.startTask;
            yield* harness.waiting(runId, "sleep pr:wait:1:1");
            const back = (yield* events).find((entry) => entry.kind === "review.sent-back");
            assert.deepInclude(back?.data, { to: "verify", cause: "evidence" });
            const verify = promptsOf(harness.agents.started, "verify");
            assert.lengthOf(verify, 2);
            // The verifier gets the missing evidence, never the builder's or the reviewer's reasoning.
            assert.include(verify[1]!, "A recording of the export");
            assert.notInclude(verify[1]!, "build pass");
            assert.deepStrictEqual(
              harness.reviews.map((review) => [review.route, review.commit]),
              [
                ["verifier", "c2"],
                ["pass", "c2"],
              ],
            );
            // Build ran once: missing evidence is not a defect.
            assert.lengthOf(promptsOf(harness.agents.started, "build"), 1);
            assert.lengthOf(harness.forge.pullRequests, 1);
          }),
        );
      }),
    ),
);

it.effect("a review that finds a defect sends it to the builder with its file, line and fix", () =>
  run(
    Effect.gen(function* () {
      const harness = yield* setup(REVIEWED_SETUP, {
        agents: {
          reproduce: [{ classify: "feature", verdicts: { AC1: "fail" } }],
          review: [
            {
              outcome: "fail",
              review: {
                findings: [
                  {
                    severity: "high",
                    category: "correctness",
                    file: "src/cart.ts",
                    line: 12,
                    text: "Totals ignore the discount.",
                    fix: "Apply the discount before summing.",
                  },
                ],
                process: [{ kind: "tests-not-run", stage: "Build", text: "No test ran." }],
                risk: "medium",
              },
            },
            "pass",
          ],
        },
        checks: [],
      });
      harness.approvedCommands.hash = harness.definition.commandsHash;
      yield* harness.boot(
        Effect.gen(function* () {
          const runId = yield* harness.startTask;
          yield* harness.waiting(runId, "sleep pr:wait:1:1");
          const back = (yield* events).find((entry) => entry.kind === "review.sent-back");
          assert.deepInclude(back?.data, { to: "build", cause: "defect" });
          const build = promptsOf(harness.agents.started, "build");
          assert.lengthOf(build, 2);
          assert.include(
            build[1]!,
            "high correctness in src/cart.ts:12: Totals ignore the discount.",
          );
          assert.include(build[1]!, "Fix: Apply the discount before summing.");
          // The fix is a new commit, so the checks, the verifier and the review run on it again.
          assert.deepStrictEqual(
            harness.reviews.map((review) => [review.route, review.commit, review.risk]),
            [
              ["builder", "c2", "medium"],
              ["pass", "c3", "low"],
            ],
          );
          assert.deepStrictEqual(harness.reviews[0]!.process, [
            { kind: "tests-not-run", stage: "Build", text: "No test ran." },
          ]);
        }),
      );
    }),
  ),
);

it.effect(
  "a criterion still unproven after the verifier's tries goes to the pull request as not verified",
  () =>
    run(
      Effect.gen(function* () {
        const unproven = {
          outcome: "fail" as const,
          verdicts: { AC1: "not-verified" as const },
          review: { missing: [{ criterion: "AC1", what: "A recording of the export" }] },
        };
        const harness = yield* setup(REVIEWED_SETUP, {
          agents: {
            reproduce: [{ classify: "feature", verdicts: { AC1: "fail" } }],
            review: [unproven, unproven, unproven, unproven],
          },
          checks: [],
        });
        harness.approvedCommands.hash = harness.definition.commandsHash;
        yield* harness.boot(
          Effect.gen(function* () {
            const runId = yield* harness.startTask;
            yield* harness.waiting(runId, "sleep pr:wait:1:1");
            assert.deepStrictEqual(
              harness.reviews.map((review) => review.route),
              ["verifier", "verifier", "verifier", "not-verified"],
            );
            const body = harness.forge.pullRequests[0]!.body;
            assert.include(body, "| Not verified |");
            assert.include(body, "Evidence still missing:");
            assert.include(body, "Left AC1 not verified");
          }),
        );
      }),
    ),
);

it.effect("the verifier gets its rounds for missing evidence again on every new commit", () =>
  run(
    Effect.gen(function* () {
      const unproven = {
        outcome: "fail" as const,
        verdicts: { AC1: "not-verified" as const },
        review: { missing: [{ criterion: "AC1", what: "A recording of the export" }] },
      };
      const defect = {
        outcome: "fail" as const,
        review: {
          findings: [
            {
              severity: "high" as const,
              category: "correctness" as const,
              file: null,
              line: null,
              text: "The export drops the last row.",
              fix: "Include the last row.",
            },
          ],
        },
      };
      const harness = yield* setup(
        {
          ...REVIEWED_SETUP,
          "workflows/default.yaml": REVIEWED_SETUP["workflows/default.yaml"]!.replace(
            "review: true\n    criteria: required",
            "review: true\n    retries: 1\n    criteria: required",
          ),
        },
        {
          agents: {
            reproduce: [{ classify: "feature", verdicts: { AC1: "fail" } }],
            review: [unproven, defect, unproven, "pass"],
          },
          checks: [],
        },
      );
      harness.approvedCommands.hash = harness.definition.commandsHash;
      yield* harness.boot(
        Effect.gen(function* () {
          const runId = yield* harness.startTask;
          yield* harness.waiting(runId, "sleep pr:wait:1:1");
          assert.deepStrictEqual(
            harness.reviews.map((review) => [review.route, review.commit]),
            [
              ["verifier", "c2"],
              ["builder", "c2"],
              ["verifier", "c3"],
              ["pass", "c3"],
            ],
          );
        }),
      );
    }),
  ),
);

it.effect("a review that commits is set aside, its commit undone, and it reviews again", () =>
  run(
    Effect.gen(function* () {
      const harness = yield* setup(REVIEWED_SETUP, {
        agents: {
          reproduce: [{ classify: "feature", verdicts: { AC1: "fail" } }],
          review: [{ commits: true }, "pass"],
        },
        checks: [],
      });
      harness.approvedCommands.hash = harness.definition.commandsHash;
      yield* harness.boot(
        Effect.gen(function* () {
          const runId = yield* harness.startTask;
          yield* harness.waiting(runId, "sleep pr:wait:1:1");
          const wrote = (yield* events).find((entry) => entry.kind === "review.wrote");
          assert.include(String(wrote?.data.changed), "committed");
          assert.deepStrictEqual(
            harness.restored.map((snapshot) => snapshot.commit),
            ["c2"],
          );
          const review = promptsOf(harness.agents.started, "review");
          assert.lengthOf(review, 2);
          assert.include(review[1]!, "Your last review changed the work");
          // Only the second review is recorded: the first one's result was set aside.
          assert.deepStrictEqual(
            harness.reviews.map((entry) => [entry.route, entry.commit]),
            [["pass", "c2"]],
          );
        }),
      );
    }),
  ),
);

it.effect("a review that commits and ends with no result is undone all the same", () =>
  run(
    Effect.gen(function* () {
      const harness = yield* setup(REVIEWED_SETUP, {
        agents: {
          reproduce: [{ classify: "feature", verdicts: { AC1: "fail" } }],
          review: [{ commits: true, noResult: true }, "pass"],
        },
        checks: [],
      });
      harness.approvedCommands.hash = harness.definition.commandsHash;
      yield* harness.boot(
        Effect.gen(function* () {
          const runId = yield* harness.startTask;
          yield* harness.waiting(runId, "sleep pr:wait:1:1");
          assert.deepStrictEqual(
            harness.restored.map((snapshot) => snapshot.commit),
            ["c2"],
          );
          assert.isDefined((yield* events).find((entry) => entry.kind === "review.wrote"));
          assert.deepStrictEqual(
            harness.reviews.map((entry) => [entry.route, entry.commit]),
            [["pass", "c2"]],
          );
        }),
      );
    }),
  ),
);

it("the review's history line names its model, never the model's id", () => {
  const line = factoryRunEntryOf(
    {
      sequence: 1,
      at: "2026-01-01T00:00:00.000Z",
      kind: "review.finished",
      actor: "agent",
      link: null,
      data: null,
    },
    "review.finished",
    { route: "pass", risk: "low", findings: 0, missing: 0, model: "claude-sonnet-5-5" },
  );
  assert.include(line?.text, "on Claude Sonnet 5.5");
  assert.notInclude(line?.text, "claude-sonnet-5-5");
});

const lineOf = (kind: string, data: Record<string, unknown>) =>
  factoryRunEntryOf(
    {
      sequence: 1,
      at: "2026-01-01T00:00:00.000Z",
      kind,
      actor: "agent",
      link: null,
      data: null,
    },
    kind,
    data,
  );

it("a refused move names the stage by its title, and by its id only without one", () => {
  const titled = lineOf("coordinator.refused", {
    foreman: true,
    detail: "it already ran",
    title: "Pull request",
    move: { kind: "run", stage: "pull-request" },
  });
  assert.include(titled?.text, "choice of Pull request was refused");
  assert.notInclude(titled?.text, "pull-request");
  const untitled = lineOf("coordinator.refused", {
    foreman: true,
    detail: "x",
    move: { kind: "run", stage: "pull-request" },
  });
  assert.include(untitled?.text, "choice of pull-request was refused");
});

it("the Foreman's move to the pull request reads as moving on", () => {
  const line = lineOf("coordinator.decided", {
    foreman: true,
    stage: "pr",
    title: "Pull request",
    stageKind: "pr",
    reason: "All proof passed.",
  });
  assert.equal(line?.text, "Foreman moved on to the pull request: All proof passed.");
});

it("the review's finish line is short when nothing was found, and counts otherwise", () => {
  const quiet = lineOf("review.finished", { route: "pass", risk: "low", findings: 0, missing: 0 });
  assert.equal(quiet?.text, "Review rated the risk low; nothing found");
  const some = lineOf("review.finished", {
    route: "builder",
    risk: "high",
    findings: 1,
    missing: 2,
    model: "claude-sonnet-5-5",
  });
  assert.equal(
    some?.text,
    "Review rated the risk high: 1 finding, 2 missing evidence, on Claude Sonnet 5.5",
  );
});

it("a sent-back line cuts its first item at a word, never in the middle of one", () => {
  const long = `${"word ".repeat(60)}end`;
  const line = lineOf("review.sent-back", { to: "build", cause: "defect", items: [long, "b"] });
  const first = /\((.*)…, and 1 more\)/.exec(line?.text ?? "")?.[1] ?? "";
  assert.isAtMost(first.length, 140);
  assert.isTrue(first.endsWith("word"));
});

it("a review that sends the work back finishes quietly, never as a failure", () => {
  for (const routed of ["builder", "verifier"]) {
    const line = lineOf("stage.finished", {
      stage: "review",
      title: "Review",
      outcome: "fail",
      summary: "AC1 lacks a recording.",
      routed,
    });
    assert.deepInclude(line, { tone: "muted", text: "Review finished: AC1 lacks a recording." });
  }
  assert.include(
    lineOf("stage.finished", { stage: "review", title: "Review", outcome: "pass", routed: "pass" })
      ?.text,
    "Review finished",
  );
});

it.effect("the review's model follows the task's risk", () =>
  Effect.gen(function* () {
    const reviewModelOf = (risk: "low" | "high") =>
      run(
        Effect.gen(function* () {
          const harness = yield* setup(REVIEWED_SETUP, {
            agents: {
              reproduce: [{ classify: "feature", classifyRisk: risk, verdicts: { AC1: "fail" } }],
            },
            checks: [],
          });
          harness.approvedCommands.hash = harness.definition.commandsHash;
          return yield* harness.boot(
            Effect.gen(function* () {
              const runId = yield* harness.startTask;
              yield* harness.waiting(runId, "sleep pr:wait:1:1");
              const review = harness.launches.find((launch) => launch.stage === "review");
              assert.strictEqual(review?.risk, risk);
              const started = harness.agents.started.find((start) =>
                start.key.includes("/stage:review:"),
              );
              return JSON.stringify(started ?? null);
            }),
          );
        }),
      );
    const low = yield* reviewModelOf("low");
    assert.include(low, "claude-sonnet-5-5");
    assert.include(low, '"medium"');
    const high = yield* reviewModelOf("high");
    assert.include(high, "claude-opus-5-5");
    assert.include(high, '"high"');
  }),
);

it.effect(
  "the Foreman repeats a stage out of order, and the engine refuses a pull request without a review on the head",
  () =>
    run(
      Effect.gen(function* () {
        const harness = yield* setup(REVIEWED_SETUP, {
          agents: { reproduce: [{ classify: "feature", verdicts: { AC1: "fail" } }] },
          checks: [],
          coordinator: [
            move("reproduce"),
            move("build"),
            move("checks"),
            move("verify"),
            move("verify", "Verify again before the review."),
            move("pr", "Everything passed."),
          ],
        });
        harness.approvedCommands.hash = harness.definition.commandsHash;
        yield* harness.boot(
          Effect.gen(function* () {
            const runId = yield* harness.startTask;
            yield* harness.waiting(runId, "sleep pr:wait:1:1");
            const all = yield* events;
            const again = all.find(
              (entry) =>
                entry.kind === "coordinator.decided" &&
                entry.data.stage === "verify" &&
                entry.data.again === true,
            );
            assert.deepInclude(again?.data, { foreman: true, again: true });
            const refused = all.find((entry) => entry.kind === "coordinator.refused");
            assert.deepInclude(refused?.data, { rule: "proof-missing" });
            assert.include(String(refused?.data.detail), "Review");
            assert.lengthOf(promptsOf(harness.agents.started, "verify"), 2);
            // The review ran before the pull request, on the commit it carries.
            assert.deepStrictEqual(
              harness.reviews.map((review) => [review.route, review.commit]),
              [["pass", "c2"]],
            );
            assert.lengthOf(harness.forge.pullRequests, 1);
          }),
        );
      }),
    ),
);

it.effect("a Foreman's move past an optional stage records that stage as skipped", () =>
  run(
    Effect.gen(function* () {
      const harness = yield* setup(
        {
          ...DEFAULT_SETUP,
          "workflows/default.yaml": DEFAULT_SETUP["workflows/default.yaml"]!.replace(
            "agent: specification\n    next: [build]",
            "agent: specification\n    optional: true\n    next: [build]",
          ),
        },
        { agents: {}, checks: [], coordinator: [move("build", "A one-word copy fix.")] },
      );
      harness.approvedCommands.hash = harness.definition.commandsHash;
      yield* harness.boot(
        Effect.gen(function* () {
          const runId = yield* harness.startTask;
          yield* harness.waiting(runId, "sleep pr:wait:1:1");
          const first = (yield* events).find((entry) => entry.kind === "coordinator.decided");
          assert.deepInclude(first?.data, {
            stage: "build",
            skipped: ["specification"],
            foreman: true,
          });
        }),
      );
    }),
  ),
);

it.effect("the Foreman cannot run a stage behind a gate the owner has not approved", () =>
  run(
    Effect.gen(function* () {
      const harness = yield* setup(GATED_SETUP, {
        agents: {},
        checks: [],
        coordinator: [move("build", "Skip ahead.")],
      });
      harness.approvedCommands.hash = harness.definition.commandsHash;
      yield* harness.boot(
        Effect.gen(function* () {
          const runId = yield* harness.startTask;
          yield* harness.waiting(runId, "gate:approve:1");
          const all = yield* events;
          const refused = all.find((entry) => entry.kind === "coordinator.refused");
          assert.deepInclude(refused?.data, { rule: "gate-skipped" });
          assert.lengthOf(promptsOf(harness.agents.started, "build"), 0);
          assert.lengthOf(promptsOf(harness.agents.started, "specification"), 1);
        }),
      );
    }),
  ),
);
