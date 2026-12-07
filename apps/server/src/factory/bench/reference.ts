/**
 * The reference reviewer that grades every benchmark run (D44): one agent, pinned by model and
 * instructions, so two setups are judged by the same judge. It reads the case's saved checks,
 * which no candidate ever sees, runs them on the run's last commit and gives a verdict. A
 * candidate's own verifier and reviewer never grade; how often they agreed with it is measured.
 */

import * as Schema from "effect/Schema";

import type { FrozenDefinition, FrozenStage } from "../run/frozen.ts";
import type { WorktreeDiff } from "../run/FactoryStepPort.ts";

/** Raised whenever the model or the instructions change: results of two versions do not compare. */
export const REFERENCE_VERSION = 1;
export const REFERENCE_MODEL = "claude-sonnet-5-5";
export const REFERENCE_STAGE = "bench-reference";
/** How a benchmark run ends where it would have reached the owner. */
export const BENCH_OWNER_STOP = "benchmark-owner-stop";
const REFERENCE_AGENT = "bench-reference";
/** The step names the grading writes, which a candidate's measures leave out. */
export const BENCH_STAGES: ReadonlyArray<string> = [REFERENCE_STAGE, "bench-regressions"];

const REFERENCE_INSTRUCTIONS = [
  "You are the fixed reference reviewer of a software factory's benchmark. Another setup did the task below; you grade the result the same way every time, so setups compare fairly.",
  "",
  "- Run every saved check yourself on the working tree as it is: the commands, the requests, the pages they name. A criterion passes only when you observed it pass here. Judge by what ran, not by what the work or its notes claim.",
  "- The saved checks were written for an earlier solution of this task. Grade each criterion by what it asks, not by details of that solution: a different number of tests, other test or file names, or another way to build the same behaviour is not a failure. Helper scripts or files a check names are not here; do what they describe with the tools you have, installing what you need.",
  "- You may run anything (tests, the app, scripts) but you change nothing: no edits, no commits, no pushes.",
  "- Give one verdict per criterion: pass or fail, with what you observed in a sentence.",
  "- The overall verdict is pass only when every criterion passes and the change does nothing the task did not ask for that a careful maintainer would refuse. Otherwise fail, with the reason in the summary.",
  "- Never ask a question. If something cannot run, the criterion fails and the summary says why.",
].join("\n");

export const ReferenceResult = Schema.Struct({
  verdict: Schema.Literals(["pass", "fail"]),
  summary: Schema.String,
  criteria: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      verdict: Schema.Literals(["pass", "fail"]),
      evidence: Schema.String,
    }),
  ),
});
export type ReferenceResult = typeof ReferenceResult.Type;

/** The Claude instance the reference runs on: the one the setup's own agents use. */
const referenceInstanceOf = (definition: FrozenDefinition): string =>
  definition.defaults.model?.instanceId ??
  Object.values(definition.agents).find((agent) => agent.model !== null)?.model?.instanceId ??
  "claudeAgent";

const referenceStage: FrozenStage = {
  name: REFERENCE_STAGE,
  kind: "agent",
  title: "Reference review",
  next: [],
  optional: false,
  onFail: null,
  retries: 0,
  agent: REFERENCE_AGENT,
  inputs: [],
  criteria: "required",
  session: "new",
  interactionMode: null,
  timeout: "30 minutes",
  check: null,
  enabled: true,
  choices: [],
  requireReason: [],
  shows: [],
  onChanges: null,
  draft: false,
  watch: false,
  // A review stage may run anything and change nothing (D42).
  review: true,
};

/**
 * The run's definition with the reference reviewer added beside its own agents, for its one turn.
 * The project's review models by risk are left out, so the pinned model always holds.
 */
export const withReference = (definition: FrozenDefinition): FrozenDefinition => {
  const { reviewModels: _byRisk, ...rest } = definition;
  return {
    ...rest,
    stages: [...definition.stages, referenceStage],
    agents: {
      ...definition.agents,
      [REFERENCE_AGENT]: {
        name: REFERENCE_AGENT,
        description: "Grades a benchmark run against its saved checks",
        model: { instanceId: referenceInstanceOf(definition), model: REFERENCE_MODEL },
        runtimeMode: null,
        interactionMode: "default",
        timeout: "30 minutes",
        tools: null,
        skills: [],
        mcpServers: [],
        canLaunch: [],
        instructions: REFERENCE_INSTRUCTIONS,
      },
    },
  };
};

/** The reference's brief: the task, its criteria, the saved checks and the change. */
export const referenceBrief = (input: {
  readonly title: string;
  readonly description: string;
  readonly criteria: ReadonlyArray<{ readonly id: string; readonly text: string }>;
  readonly checks: ReadonlyArray<string>;
  readonly diff: WorktreeDiff;
}): string =>
  [
    "## The task",
    "",
    input.title,
    "",
    input.description.trim().length === 0 ? "(no description)" : input.description.trim(),
    "",
    "## Acceptance criteria",
    "",
    ...(input.criteria.length === 0
      ? ["(none written: grade the task as described)"]
      : input.criteria.map((criterion) => `- ${criterion.id}: ${criterion.text}`)),
    "",
    "## The saved checks",
    "",
    input.checks.length === 0
      ? "(none saved: check each criterion yourself, the way its user would meet it)"
      : input.checks.join("\n\n---\n\n"),
    "",
    `## The change against ${input.diff.base.slice(0, 12)}`,
    "",
    "```",
    input.diff.stat,
    "```",
    "",
    "```diff",
    input.diff.patch,
    "```",
    ...(input.diff.truncated
      ? ["", `The patch was cut. See all of it with \`git diff ${input.diff.base}\`.`]
      : []),
    "",
    "Answer with the verdict, a summary and one verdict per criterion, by its id.",
  ].join("\n");
