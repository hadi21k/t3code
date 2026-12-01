import { FactoryOwnerReason } from "@t3tools/contracts";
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
  /** Why only the owner can answer a blocked result (D37). */
  ownerReason: Schema.optional(Schema.NullOr(FactoryOwnerReason)),
});
export type AgentStageResult = typeof AgentStageResult.Type;

/** What a fixer turn returns (D37). */
export const FixerResult = Schema.Struct({
  outcome: Schema.Literals(["fixed", "owner", "failed"]),
  /** The cause in one line, as the task's history shows it. */
  cause: Schema.String,
  summary: Schema.String,
  ownerReason: Schema.NullOr(FactoryOwnerReason),
  question: Schema.NullOr(Schema.String),
});
export type FixerResult = typeof FixerResult.Type;

const OWNER_REASON_TEXT = [
  `Only these are the owner's to answer; name the one that applies as ownerReason:`,
  `- "sign-in": a sign-in, secret or account only the owner holds.`,
  `- "business-rule": a business rule nobody wrote down in the task, the repository or its docs.`,
  `- "visible-action": an action other people would see (a message, a release, a change to a shared system).`,
].join("\n");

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
  /** What the instance offers this stage (D37), read at its launch. */
  readonly instanceNote?: string | null;
  /** The stage runs in plan mode, unattended (#46). */
  readonly readOnly?: boolean;
  /** The task's files, by where they are stored on the instance. */
  readonly files?: ReadonlyArray<{
    readonly name: string;
    readonly mimeType: string;
    readonly path: string;
  }>;
}): string {
  const { setup, stage } = input;
  const parts: Array<string> = [];
  if (input.instanceNote !== undefined && input.instanceNote !== null) {
    parts.push(section("What this instance offers you", input.instanceNote));
  }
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
    if (input.files !== undefined && input.files.length > 0) {
      parts.push(
        section(
          "Files attached to the task",
          [
            "Open them from these paths; images also came with this message.",
            ...input.files.map((file) => `- ${file.name} (${file.mimeType}): ${file.path}`),
          ].join("\n"),
        ),
      );
    }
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
        `A technical problem (a missing dependency, a service the tests need, a port in use) is yours to solve, never a question.`,
        ...(input.readOnly === true
          ? [
              "This stage is read-only and runs unattended: nobody approves a plan or leaving plan mode. Do the review or specification, then return your result; never ask to start or to leave plan mode.",
            ]
          : []),
        OWNER_REASON_TEXT,
        stage.criteria === "required"
          ? `Give a verdict with evidence for every acceptance criterion (${setup.criteria.map((c) => c.id).join(", ") || "none"}).`
          : "Give verdicts for the acceptance criteria you checked.",
      ].join("\n"),
    ),
  );
  return parts.join("\n");
}

/**
 * The fixer's brief (D37): the failures that spent a stage's retries, what the instance offers,
 * and the line between a technical cause it fixes and what only the owner can do.
 */
export function fixerBrief(input: {
  readonly setup: RunSetup;
  readonly stage: { readonly title: string; readonly kind: string };
  readonly failures: ReadonlyArray<StageRecord>;
  readonly instanceNote: string | null;
  readonly files?: ReadonlyArray<{
    readonly name: string;
    readonly mimeType: string;
    readonly path: string;
  }>;
}): string {
  const { setup, stage } = input;
  return [
    ...(input.instanceNote === null
      ? []
      : [section("What this instance offers you", input.instanceNote)]),
    section(
      `Task ${setup.key}: ${setup.title}`,
      setup.description.length === 0 ? "(no description)" : setup.description,
    ),
    ...(input.files === undefined || input.files.length === 0
      ? []
      : [
          section(
            "Files attached to the task",
            input.files.map((file) => `- ${file.name} (${file.mimeType}): ${file.path}`).join("\n"),
          ),
        ]),
    section(
      `${stage.title} keeps failing`,
      input.failures
        .map((record) => `### Try ${record.iteration}\n\n${recordText(record)}`)
        .join("\n\n"),
    ),
    section(
      "Your job",
      [
        `You are the fixer. The ${stage.title} ${stage.kind === "check" ? "checks" : "stage"} failed on every retry, and the task stops for its owner unless you solve it. Work in the current folder, the task's worktree.`,
        "1. Read the failures and find the cause. Run commands to confirm it; do not guess.",
        "2. Fix a technical cause yourself: a missing dependency, a service the tests need (start it in the instance's Docker, on the port and with the credentials the checks expect), a port in use, a flaky test, or a bug in the work (fix it and commit on the task's branch).",
        '3. Check that the failing command now passes, then return outcome "fixed" with the cause in one line.',
        `Return outcome "owner" only when the cause is the owner's alone, with the exact question.`,
        OWNER_REASON_TEXT,
        `Return outcome "failed" when you could not find or fix the cause, and say what you tried.`,
        "Never merge a pull request and never push to a main branch.",
      ].join("\n"),
    ),
  ].join("\n");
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
