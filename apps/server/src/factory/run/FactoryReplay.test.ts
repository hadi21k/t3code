import { assert, it } from "@effect/vitest";
import { FACTORY_OWNER_ONLY_STOP_REASONS } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import * as Workflows from "../../workflows/Workflows.ts";
import {
  bareGit,
  DEFAULT_SETUP,
  run,
  type Script,
  setup,
  type TurnOf,
} from "./FactoryRun.testkit.ts";
import { runOverlayOf, stopReasonOf } from "./runView.ts";

/*
 * Replays of every way a live task stopped for its owner (D39). Each runs on a sealed instance
 * from Ready to an open pull request with no stop for the owner; a stop that names no owner-only
 * reason fails the suite.
 */

const ASKS = ["gate.asked", "budget.spent", "question.asked", "commands.pending"];

interface TaskEvent {
  readonly kind: string;
  readonly data: Record<string, unknown>;
}

const eventsOf = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{
    readonly kind: string;
    readonly data_json: string;
  }>`SELECT kind, data_json FROM factory_task_events WHERE task_id = 'task-1' ORDER BY seq`;
  return rows.map((row): TaskEvent => ({
    kind: row.kind,
    data: JSON.parse(row.data_json) as Record<string, unknown>,
  }));
});

/** Every stop that reached the owner, with the reason it names. */
export const ownerStopsOf = (events: ReadonlyArray<TaskEvent>) =>
  events
    .filter((event) => ASKS.includes(event.kind))
    .map((event) => ({
      question: String(event.data.question ?? ""),
      text: String(event.data.text ?? ""),
      reason: stopReasonOf(event.kind, event.data),
    }));

/** Stops that reached the owner without an owner-only reason: what D39 forbids. */
export const unjustifiedStops = (events: ReadonlyArray<TaskEvent>) =>
  ownerStopsOf(events).filter(
    (stop) => stop.reason === null || !FACTORY_OWNER_ONLY_STOP_REASONS.includes(stop.reason),
  );

/** The run is waiting on its pull request, on the owner, or has stopped. */
const settled = (run: { readonly status: string; readonly detail: string | null }) =>
  run.status === "paused" ||
  run.status === "stopped" ||
  run.status === "completed" ||
  (run.status === "waiting" &&
    /^(sleep pr:wait|gate:|budget:|question:|commands:|machine:|stopped:)/.test(run.detail ?? ""));

type Harness = Effect.Success<ReturnType<typeof setup>>;

interface Scenario {
  readonly name: string;
  readonly script: Script;
  /** What else the scenario shows once its pull request is open. */
  readonly shows?: (
    harness: Harness,
    events: ReadonlyArray<TaskEvent>,
  ) => Effect.Effect<void, never, SqlClient.SqlClient>;
}

/** Runs a task to where it settles and returns where it got and what it recorded. */
const replay = (script: Script, shows?: Scenario["shows"]) =>
  run(
    Effect.gen(function* () {
      const harness = yield* setup(DEFAULT_SETUP, script);
      return yield* harness.boot(
        Effect.gen(function* () {
          const runId = yield* harness.startTask;
          const workflows = yield* Workflows.Workflows;
          const end = yield* workflows.waitFor(runId, settled);
          const events = yield* eventsOf;
          if (shows !== undefined && (end.detail ?? "").startsWith("sleep pr:wait")) {
            yield* shows(harness, events);
          }
          return { status: end.status, detail: end.detail, events, harness };
        }),
      );
    }),
  );

/** A builder that commits its work, and asks when git refuses, as the live agent did. */
const commitsItsWork: TurnOf = ({ worktree }) => {
  const done = bareGit(["commit", "-q", "--allow-empty", "-m", "Add the export button"], worktree);
  return done.status === 0
    ? { outcome: "pass" }
    : {
        outcome: "blocked",
        question: `git refused the commit: ${done.stderr.trim().split("\n")[0]}. Which name and email should commits use?`,
      };
};

const SIGKILL = "Claude Code process terminated by signal SIGKILL";

export const SCENARIOS: ReadonlyArray<Scenario> = [
  {
    name: "git has no commit identity on the instance",
    script: {
      sealed: true,
      git: true,
      agents: { build: Array.from({ length: 6 }, () => commitsItsWork) },
      checks: [],
    },
    shows: (harness) =>
      Effect.sync(() => {
        const worktree = `${harness.home}/worktrees/factory-sf-1-a1`;
        const author = bareGit(["log", "-1", "--format=%an <%ae>"], worktree).stdout.trim();
        assert.equal(author, "T3 Factory <factory@localhost>");
      }),
  },
  {
    name: "a broken pnpm store",
    script: {
      sealed: true,
      agents: {
        build: [
          {
            outcome: "blocked",
            question:
              "pnpm install fails with ERR_PNPM_STORE_BROKEN: the package store is damaged. May I delete the store and install again?",
          },
          { outcome: "pass", decisions: ["Deleted the damaged pnpm store and installed again."] },
        ],
      },
      checks: [],
    },
    shows: (harness) =>
      Effect.sync(() => {
        const body = harness.forge.pullRequests[0]!.body;
        assert.include(body, "## Decisions made");
        assert.include(body, "Deleted the damaged pnpm store and installed again.");
      }),
  },
  {
    name: "a broken npm cache under the checks",
    script: {
      sealed: true,
      agents: {},
      checks: Array.from({ length: 4 }, () => [
        { name: "tests", exitCode: 1, tail: "npm ERR! code EINTEGRITY: the cache is corrupt" },
      ]),
      fixer: [
        {
          outcome: "owner",
          cause: "The npm cache is corrupt",
          summary: "",
          ownerReason: null,
          question: "May I clear the npm cache with npm cache clean --force?",
        },
        {
          outcome: "fixed",
          cause: "The npm cache was corrupt; cleared it and installed again",
          summary: "",
          ownerReason: null,
          question: null,
          decisions: ["Cleared the corrupt npm cache."],
        },
      ],
    },
    shows: (harness) =>
      Effect.sync(() => {
        const body = harness.forge.pullRequests[0]!.body;
        assert.include(body, "Cleared the corrupt npm cache.");
        assert.include(body, "Kept the fixer's fix on the branch");
      }),
  },
  {
    name: "checks that already fail on the base branch",
    script: {
      sealed: true,
      agents: {},
      checks: Array.from({ length: 12 }, () => [
        { name: "install", exitCode: 0 },
        { name: "typecheck", exitCode: 134, tail: "FATAL ERROR: JavaScript heap out of memory" },
        { name: "tests", exitCode: 1, tail: "Tests: 29 failed, 412 passed" },
      ]),
      baseline: [
        { name: "install", exitCode: 0 },
        { name: "typecheck", exitCode: 134, tail: "FATAL ERROR: JavaScript heap out of memory" },
        { name: "tests", exitCode: 1, tail: "Tests: 29 failed, 412 passed" },
      ],
    },
    shows: (harness, events) =>
      Effect.sync(() => {
        assert.deepStrictEqual(
          harness.followUps.map((followUp) => followUp.name),
          ["typecheck", "tests"],
        );
        assert.equal(events.filter((event) => event.kind === "check.pre-existing").length, 2);
        const body = harness.forge.pullRequests[0]!.body;
        assert.include(body, "## Checks already failing on the base");
        assert.include(body, "`typecheck` fails on b45e0000c0ff; follow-up task SF-2");
        assert.include(body, "JavaScript heap out of memory");
      }),
  },
  {
    name: "missing system packages",
    script: {
      sealed: true,
      agents: {
        build: [
          {
            outcome: "blocked",
            question:
              "The browser tests need libcups2 libcairo2 libpango-1.0-0 unzip poppler-utils. Please install them on the instance.",
          },
          { outcome: "pass", decisions: ["Installed the missing system packages with sudo."] },
        ],
      },
      checks: [],
    },
  },
  {
    name: "a criterion waived by fixes outside the task",
    script: {
      sealed: true,
      agents: {
        review: [
          {
            outcome: "blocked",
            question:
              "AC1 fails only because of a bug outside this task, which also fails on main. Should I waive AC1 and keep the fixes I made outside the task?",
          },
          {
            outcome: "pass",
            decisions: [
              "Waived AC1: it fails on main for a reason outside this task.",
              "Kept the fixes outside the task on the branch.",
            ],
          },
        ],
      },
      checks: [],
    },
    shows: (harness) =>
      Effect.sync(() => {
        assert.include(
          harness.forge.pullRequests[0]!.body,
          "Waived AC1: it fails on main for a reason outside this task.",
        );
      }),
  },
  {
    name: "the coordinator in plan mode asks whether to run Checks",
    script: {
      sealed: true,
      agents: {},
      checks: [],
      coordinator: [
        { kind: "run", stage: "specification", brief: "", reason: "Start." },
        { kind: "run", stage: "build", brief: "", reason: "Build it." },
        {
          kind: "ask",
          stage: null,
          brief: "Should I run the Checks stage now?",
          reason: "Plan mode waits for approval before going on.",
        },
      ],
    },
  },
  {
    name: "a plan-mode Review asks to leave plan mode",
    script: {
      sealed: true,
      agents: {
        review: [
          {
            outcome: "blocked",
            question: "Approve leaving plan mode so I can apply the review fixes?",
          },
          {
            outcome: "pass",
            decisions: ["Listed the review fixes for Build instead of applying them."],
          },
        ],
      },
      checks: [],
    },
  },
  {
    name: "a stage killed by the machine running out of memory",
    script: {
      sealed: true,
      agents: { build: [{ dies: SIGKILL }, { dies: SIGKILL }, "pass"] },
      checks: [],
    },
    shows: (_harness, events) =>
      Effect.sync(() => {
        const retried = events.filter((event) => event.kind === "stage.retried");
        // The step starts the first killed turn again at once; the second waits its turn.
        assert.deepStrictEqual(
          retried.map((event) => event.data.wait),
          [null, "30 seconds"],
        );
        assert.include(String(retried[1]!.data.cause), "cut short");
        assert.equal(retried[1]!.data.stage, "build");
      }),
  },
];

it.effect.each(SCENARIOS)(
  "replay: $name reaches an open pull request with no owner stop",
  (scenario) =>
    Effect.gen(function* () {
      const end = yield* replay(scenario.script, scenario.shows);
      // D39: the suite fails on any stop that reached the owner without an owner-only reason.
      assert.deepStrictEqual(unjustifiedStops(end.events), [], "a stop without an owner reason");
      assert.deepStrictEqual(ownerStopsOf(end.events), []);
      assert.equal(end.status, "waiting");
      assert.match(end.detail ?? "", /^sleep pr:wait/);
      assert.isTrue(end.events.some((event) => event.kind === "pr.opened"));
    }),
);

it.effect("the suite fails a task that reaches the owner without an owner-only reason", () =>
  Effect.gen(function* () {
    // Checks that fail on the task alone, and a fixer that cannot fix them: retries spent.
    const end = yield* replay({
      sealed: true,
      agents: {},
      checks: Array.from({ length: 8 }, () => "fail"),
    });
    assert.equal(end.detail, "budget:checks:4");
    assert.deepStrictEqual(
      unjustifiedStops(end.events).map((stop) => stop.reason),
      ["retries-spent"],
    );
  }),
);

it.effect("a stop with an owner-only reason reaches the owner and passes the suite's check", () =>
  Effect.gen(function* () {
    const end = yield* replay({
      sealed: true,
      agents: {
        build: [
          {
            outcome: "blocked",
            question: "Which payment account should the export use?",
            ownerReason: "sign-in",
          },
        ],
      },
      checks: [],
    });
    assert.equal(end.detail, "question:build:1");
    assert.deepStrictEqual(
      ownerStopsOf(end.events).map((stop) => stop.reason),
      ["sign-in"],
    );
    assert.deepStrictEqual(unjustifiedStops(end.events), []);
  }),
);

/** Each kind of stop the agents raise, and the last engine version that let it through (D39). */
const STOP_KINDS = [
  { kind: "a coordinator question", scenario: 6, ungated: 2 },
  { kind: "a blocked stage outcome", scenario: 1, ungated: 3 },
  { kind: "a fixer question", scenario: 2, ungated: 3 },
] as const;

it.effect.each(STOP_KINDS)(
  "the gate: $kind with no owner-only reason reaches the owner without it, and not with it",
  (stop) =>
    Effect.gen(function* () {
      const script = SCENARIOS[stop.scenario]!.script;
      const without = yield* replay({ ...script, version: stop.ungated });
      assert.lengthOf(ownerStopsOf(without.events), 1);
      const gated = yield* replay(script);
      assert.deepStrictEqual(ownerStopsOf(gated.events), []);
      assert.isTrue(
        gated.events.some(
          (event) => event.kind === "stop.refused" || event.kind === "coordinator.refused",
        ),
      );
    }),
);

it.effect("a check that passes on the base and fails on the task still fails the task", () =>
  Effect.gen(function* () {
    const end = yield* replay({
      sealed: true,
      agents: {},
      checks: [[{ name: "tests", exitCode: 1, tail: "1 failed" }]],
      baseline: [{ name: "tests", exitCode: 0 }],
    });
    assert.match(end.detail ?? "", /^sleep pr:wait/);
    const finished = end.events.filter(
      (event) => event.kind === "stage.finished" && event.data.stage === "checks",
    );
    assert.deepStrictEqual(
      finished.map((event) => event.data.outcome),
      ["fail", "pass"],
    );
    assert.isFalse(end.events.some((event) => event.kind === "check.pre-existing"));
    assert.deepStrictEqual(end.harness.followUps, []);
  }),
);

it.effect(
  "a stage the machine kills on every retry stops with the machine's error, and Resume goes on",
  () =>
    run(
      Effect.gen(function* () {
        const harness = yield* setup(DEFAULT_SETUP, {
          sealed: true,
          agents: { build: [...Array.from({ length: 8 }, () => ({ dies: SIGKILL })), "pass"] },
          checks: [],
        });
        yield* harness.boot(
          Effect.gen(function* () {
            const runId = yield* harness.startTask;
            const workflows = yield* Workflows.Workflows;
            const stopped = yield* workflows.waitFor(runId, settled);
            assert.equal(stopped.detail, "machine:build:1:4");
            const events = yield* eventsOf;
            assert.deepStrictEqual(
              events
                .filter((event) => event.kind === "stage.retried" && event.data.wait !== null)
                .map((event) => [event.data.retry, event.data.wait]),
              [
                [1, "30 seconds"],
                [2, "2 minutes"],
                [3, "5 minutes"],
              ],
            );
            const asked = events.findLast((event) => event.kind === "budget.spent")!;
            assert.equal(asked.data.reason, "machine-failed");
            assert.include(String(asked.data.text), "The machine failed running Build 4 times");
            const card = runOverlayOf({
              events,
              run: { status: stopped.status, detail: stopped.detail },
              reconciled: false,
              question: null,
              limitedUntil: null,
              criteriaTotal: 1,
              criteriaPassed: 0,
            });
            assert.equal(card.attention?.title, "The machine failed");
            assert.equal(card.attention?.reason, "machine-failed");
            assert.include(card.attention?.detail ?? "", "cut short");
            yield* harness.ownerAnswers(runId, "machine:build:1:4", "retry");
            yield* harness.waiting(runId, "sleep pr:wait:1:1");
          }),
        );
      }),
    ),
);

it.effect("a task commits as the instance's commit author when one is set", () =>
  Effect.gen(function* () {
    const end = yield* replay(
      {
        ...SCENARIOS[0]!.script,
        identity: { name: "Factory Owner", email: "owner@example.com" },
      },
      (harness) =>
        Effect.sync(() => {
          const worktree = `${harness.home}/worktrees/factory-sf-1-a1`;
          assert.equal(
            bareGit(["log", "-1", "--format=%an <%ae>"], worktree).stdout.trim(),
            "Factory Owner <owner@example.com>",
          );
        }),
    );
    assert.deepStrictEqual(ownerStopsOf(end.events), []);
  }),
);

it.effect("a server restart that cancels a stage's turn retries the stage on its own", () =>
  Effect.gen(function* () {
    const end = yield* replay({
      sealed: true,
      agents: { build: [{ cancelled: true }, "pass"] },
      checks: [],
    });
    assert.match(end.detail ?? "", /^sleep pr:wait/);
    assert.deepStrictEqual(ownerStopsOf(end.events), []);
    const retried = end.events.filter((event) => event.kind === "stage.retried");
    assert.lengthOf(retried, 1);
    assert.include(String(retried[0]!.data.cause), "cancelled");
    assert.equal(retried[0]!.data.wait, "30 seconds");
    assert.isFalse(end.events.some((event) => event.kind === "fixer.started"));
  }),
);

it.effect("a stage killed once is started again at once, and its history says so", () =>
  Effect.gen(function* () {
    const end = yield* replay({
      sealed: true,
      agents: { build: [{ dies: SIGKILL }, "pass"] },
      checks: [],
    });
    assert.match(end.detail ?? "", /^sleep pr:wait/);
    assert.deepStrictEqual(ownerStopsOf(end.events), []);
    const retried = end.events.filter((event) => event.kind === "stage.retried");
    assert.lengthOf(retried, 1);
    assert.isNull(retried[0]!.data.wait);
    assert.include(String(retried[0]!.data.cause), "cut short");
  }),
);

it.effect("a stage someone stopped is not started again until the owner resumes it", () =>
  run(
    Effect.gen(function* () {
      const harness = yield* setup(DEFAULT_SETUP, {
        sealed: true,
        agents: { build: [{ stopped: "interrupted" }, "pass"] },
        checks: [],
      });
      yield* harness.boot(
        Effect.gen(function* () {
          const runId = yield* harness.startTask;
          const workflows = yield* Workflows.Workflows;
          const stopped = yield* workflows.waitFor(runId, settled);
          assert.equal(stopped.detail, "stopped:build:1:1");
          const events = yield* eventsOf;
          assert.deepStrictEqual(
            ownerStopsOf(events).map((stop) => stop.reason),
            ["owner-stopped"],
          );
          assert.isFalse(events.some((event) => event.kind === "stage.retried"));
          yield* harness.ownerAnswers(runId, "stopped:build:1:1", "retry");
          yield* harness.waiting(runId, "sleep pr:wait:1:1");
        }),
      );
    }),
  ),
);

it.effect("a stage out of time fails like any failed result, with no owner stop", () =>
  Effect.gen(function* () {
    const end = yield* replay({
      sealed: true,
      agents: { build: [{ stopped: "it was not done after 20 minutes" }, "pass"] },
      checks: [],
      // Build has no onFail: a failed Build goes to the fixer, which here finds the cause.
      fixer: [
        {
          outcome: "fixed",
          cause: "Split the slow step",
          summary: "",
          ownerReason: null,
          question: null,
        },
      ],
    });
    assert.match(end.detail ?? "", /^sleep pr:wait/);
    assert.deepStrictEqual(ownerStopsOf(end.events), []);
    const build = end.events.filter(
      (event) => event.kind === "stage.finished" && event.data.stage === "build",
    );
    assert.deepStrictEqual(
      build.map((event) => event.data.outcome),
      ["fail", "pass"],
    );
  }),
);

it.effect("a refused question past the stage's retries reaches the fixer, not the owner", () =>
  run(
    Effect.gen(function* () {
      const question = "Should the export include archived orders?";
      const harness = yield* setup(DEFAULT_SETUP, {
        sealed: true,
        agents: {
          build: Array.from({ length: 5 }, () => ({ outcome: "blocked" as const, question })),
        },
        checks: [],
        fixer: [
          {
            outcome: "fixed",
            cause: "Decided to leave archived orders out",
            summary: "",
            ownerReason: null,
            question: null,
          },
        ],
      });
      yield* harness.boot(
        Effect.gen(function* () {
          const runId = yield* harness.startTask;
          yield* harness.waiting(runId, "sleep pr:wait:1:1");
          const fixer = harness.agents.started.find((start) => start.key.includes("/fixer:"));
          assert.include(fixer?.prompt ?? "", `The Build stage asked: ${question}`);
          // The stage learns what the fixer found, and decides instead of asking again.
          const fixerAt = harness.agents.started.findIndex((start) =>
            start.key.includes("/fixer:"),
          );
          const rerun = harness.agents.started
            .slice(fixerAt + 1)
            .find((start) => start.key.includes("/stage:build:"));
          assert.include(rerun?.prompt ?? "", "The fixer looked into it and found");
          assert.deepStrictEqual(ownerStopsOf(yield* eventsOf), []);
        }),
      );
    }),
  ),
);

it.effect("a base that cannot be checked excuses nothing and does not stop the run", () =>
  Effect.gen(function* () {
    const end = yield* replay({
      sealed: true,
      agents: {},
      checks: [[{ name: "tests", exitCode: 1 }]],
      baselineFails: "no common commit with main",
    });
    assert.match(end.detail ?? "", /^sleep pr:wait/);
    assert.deepStrictEqual(
      end.events
        .filter((event) => event.kind === "stage.finished" && event.data.stage === "checks")
        .map((event) => event.data.outcome),
      ["fail", "pass"],
    );
  }),
);

it.effect("a check missing on the bare base excuses nothing", () =>
  Effect.gen(function* () {
    const end = yield* replay({
      sealed: true,
      agents: {},
      checks: [[{ name: "tests", exitCode: 1, tail: "1 failed" }]],
      baseline: [{ name: "tests", exitCode: 127, tail: "sh: 1: vitest: not found" }],
    });
    assert.match(end.detail ?? "", /^sleep pr:wait/);
    assert.isFalse(end.events.some((event) => event.kind === "check.pre-existing"));
    assert.deepStrictEqual(
      end.events
        .filter((event) => event.kind === "stage.finished" && event.data.stage === "checks")
        .map((event) => event.data.outcome),
      ["fail", "pass"],
    );
  }),
);
