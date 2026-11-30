import * as Schema from "effect/Schema";

import type { FrozenDefinition, FrozenStage } from "./frozen.ts";
import type { ReviewComment, RunSetup, StageRecord } from "./FactoryStepPort.ts";

/** What every agent stage returns (factory-format 4.2). */
export const AgentStageResult = Schema.Struct({
  outcome: Schema.Literals(["pass", "fail", "blocked"]),
  summary: Schema.String,
  criteria: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      verdict: Schema.Literals(["pass", "fail", "not-verified"]),
      evidence: Schema.String,
    }),
  ),
  findings: Schema.Array(Schema.String),
  question: Schema.NullOr(Schema.String),
});
export type AgentStageResult = typeof AgentStageResult.Type;

/** Why work came back to a stage: the result, gate reason or pull request comments behind it. */
export type SendBack =
  | { readonly kind: "result"; readonly record: StageRecord }
  | { readonly kind: "gate"; readonly stage: string; readonly comment: string }
  | { readonly kind: "answer"; readonly question: string; readonly answer: string }
  | {
      readonly kind: "review";
      readonly round: number;
      readonly comments: ReadonlyArray<ReviewComment>;
    };

const section = (heading: string, body: string) => `## ${heading}\n\n${body.trim()}\n`;

const recordText = (record: StageRecord) =>
  [
    `Outcome: ${record.outcome}`,
    record.summary,
    ...(record.findings.length === 0 ? [] : ["Findings:", ...record.findings.map((f) => `- ${f}`)]),
    ...(record.criteria.length === 0
      ? []
      : record.criteria.map((c) => `- ${c.id}: ${c.verdict}. ${c.evidence}`)),
  ]
    .filter((line) => line.length > 0)
    .join("\n");

const sendBackText = (sendBack: SendBack) => {
  switch (sendBack.kind) {
    case "result":
      return `The ${sendBack.record.stage} stage sent the work back.\n\n${recordText(sendBack.record)}`;
    case "gate":
      return `The owner requested changes at ${sendBack.stage}:\n\n${sendBack.comment}`;
    case "answer":
      return `You asked: ${sendBack.question}\n\nThe owner answered: ${sendBack.answer}`;
    case "review":
      return [
        `New review comments on the pull request (round ${sendBack.round}). Fix what they ask; the fix is pushed to the same pull request.`,
        ...sendBack.comments.map(
          (comment) =>
            `- ${comment.author ?? "someone"}${comment.path === null ? "" : ` on ${comment.path}${comment.line === null ? "" : `:${comment.line}`}`}${comment.url === null ? "" : ` (${comment.url})`}:\n  ${comment.body.replaceAll("\n", "\n  ")}`,
        ),
      ].join("\n");
  }
};

/**
 * The stage's brief (factory-format 4.1). Task text, results and comments are data under
 * headings; the agent's own instructions are its thread's, not part of the brief.
 */
export function buildBrief(input: {
  readonly definition: FrozenDefinition;
  readonly setup: RunSetup;
  readonly stage: FrozenStage;
  readonly latest: { readonly [stage: string]: StageRecord };
  readonly sendBack: SendBack | null;
  readonly continuing: boolean;
  /** The coordinator's note for this move (factory-format 4.1, item 5). */
  readonly note?: string | null;
}): string {
  const { setup, stage } = input;
  const parts: Array<string> = [];
  if (!input.continuing) {
    for (const file of setup.context) parts.push(section(file.path, file.text));
    parts.push(
      section(
        `Task ${setup.key}: ${setup.title}`,
        [
          setup.description.length === 0 ? "(no description)" : setup.description,
          ...(setup.criteria.length === 0
            ? []
            : ["", "Acceptance criteria:", ...setup.criteria.map((c) => `- ${c.id}: ${c.text}`)]),
        ].join("\n"),
      ),
    );
    for (const name of stage.inputs) {
      const record = input.latest[name];
      if (record !== undefined) parts.push(section(`Latest result of ${name}`, recordText(record)));
    }
  }
  if (input.sendBack !== null) parts.push(section("Sent back", sendBackText(input.sendBack)));
  if (input.note !== undefined && input.note !== null) {
    parts.push(section("Note from the coordinator", input.note));
  }
  parts.push(
    section(
      "Your result",
      [
        `You are the ${stage.title} stage of this task. Work in the current folder.`,
        `Return outcome "pass" when done, "fail" when the work should go back, or "blocked" with an exact question only the owner can answer.`,
        stage.criteria === "required"
          ? `Give a verdict with evidence for every acceptance criterion (${setup.criteria.map((c) => c.id).join(", ") || "none"}).`
          : "Give verdicts for the acceptance criteria you checked.",
      ].join("\n"),
    ),
  );
  return parts.join("\n");
}

/** The pull request body built from the task (factory-format 3.6). */
export function pullRequestBody(input: {
  readonly setup: RunSetup;
  readonly latest: { readonly [stage: string]: StageRecord };
}): string {
  const verdicts = new Map<string, string>();
  for (const record of Object.values(input.latest)) {
    for (const criterion of record.criteria) verdicts.set(criterion.id, criterion.verdict);
  }
  const summaries = Object.values(input.latest)
    .filter((record) => record.summary.length > 0)
    .map((record) => `- **${record.stage}**: ${record.summary.split("\n")[0]}`);
  return [
    input.setup.description,
    "",
    "## Acceptance criteria",
    ...input.setup.criteria.map(
      (c) => `- ${c.id}: ${c.text} (${verdicts.get(c.id) ?? "not verified"})`,
    ),
    "",
    "## Stages",
    ...summaries,
    "",
    `Opened by the Software Factory for task ${input.setup.key}.`,
  ].join("\n");
}
