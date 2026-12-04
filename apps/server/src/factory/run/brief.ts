import { FactoryOwnerReason } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import { KNOWLEDGE_SAVE_TEXT } from "../knowledge.ts";
import type { FrozenDefinition, FrozenStage } from "./frozen.ts";
import type { ReviewComment, RunSetup, StageRecord } from "./FactoryStepPort.ts";

/** What a stage or fixer keeps for the project's next agents (D55); its topic replaces an entry. */
const KnowledgeSaved = Schema.optional(
  Schema.Array(Schema.Struct({ topic: Schema.String, text: Schema.String })),
);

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
  /** Judgement calls the agent made on its own, for the pull request (D39). */
  decisions: Schema.optional(Schema.Array(Schema.String)),
  knowledge: KnowledgeSaved,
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
  decisions: Schema.optional(Schema.Array(Schema.String)),
  knowledge: KnowledgeSaved,
});
export type FixerResult = typeof FixerResult.Type;

const OWNER_REASON_TEXT = [
  `Only these are the owner's to answer; name the one that applies as ownerReason:`,
  `- "sign-in": a sign-in, secret or account only the owner holds.`,
  `- "business-rule": a business rule nobody wrote down in the task, the repository or its docs.`,
  `- "visible-action": an action other people would see (a message, a release, a change to a shared system).`,
].join("\n");

/** What run version 4 does with a question that names none (D39). */
const GATE_TEXT = `A question without one of these never reaches the owner: it comes back to you to decide.`;

/** The run's answer to a stop that names no owner-only reason (D39). */
const DECIDE_YOURSELF =
  "Decide it yourself and record the decision: pick the reading that best fits the task, the repository and its docs, do the work, and list what you decided in `decisions`. The owner reviews every decision in the pull request.";

const DECISIONS_TEXT = `List every judgement call you made on your own in \`decisions\`, one plain sentence each: a criterion you waived and why, the reading you took of a vague criterion, a fix outside the task you kept. They are listed in the pull request under "Decisions made".`;

/** Why work came back to a stage: the result, gate reason or pull request comments behind it. */
export type SendBack =
  | { readonly kind: "result"; readonly record: StageRecord }
  | { readonly kind: "gate"; readonly stage: string; readonly comment: string }
  | { readonly kind: "answer"; readonly question: string; readonly answer: string }
  /** A stop for the owner that named no owner-only reason (D39), and what the fixer found. */
  | { readonly kind: "decide"; readonly question: string; readonly found?: string }
  | {
      readonly kind: "review";
      readonly round: number;
      readonly comments: ReadonlyArray<ReviewComment>;
    };

const lastLines = (text: string, count: number) => text.trimEnd().split("\n").slice(-count);

const section = (heading: string, body: string) => `## ${heading}\n\n${body.trim()}\n`;

const KNOWLEDGE_HEADING = "What this project's agents learned";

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
    case "decide":
      return [
        `You asked: ${sendBack.question}`,
        `This is not the owner's to answer. ${DECIDE_YOURSELF}`,
        ...(sendBack.found === undefined
          ? []
          : [`The fixer looked into it and found: ${sendBack.found}`]),
      ].join("\n\n");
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
  /** The run refuses stops with no owner-only reason and records decisions (D39). */
  readonly ownerGate?: boolean;
  /** The task's files, by where they are stored on the instance. */
  readonly files?: ReadonlyArray<{
    readonly name: string;
    readonly mimeType: string;
    readonly path: string;
  }>;
  /** The project's knowledge as the stage received it at launch (D55). */
  readonly knowledge?: string | null;
  /** The stage may save knowledge with its result (D55). */
  readonly learns?: boolean;
}): string {
  const { setup, stage } = input;
  const parts: Array<string> = [];
  if (input.instanceNote !== undefined && input.instanceNote !== null) {
    parts.push(section("What this instance offers you", input.instanceNote));
  }
  if (input.knowledge !== undefined && input.knowledge !== null) {
    parts.push(section(KNOWLEDGE_HEADING, input.knowledge));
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
        ...(input.ownerGate === true ? [GATE_TEXT, DECISIONS_TEXT] : []),
        ...(input.learns === true ? [KNOWLEDGE_SAVE_TEXT] : []),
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
  /** A question that was not the owner's to answer (D39), and who asked it. */
  readonly refusedQuestion?: { readonly text: string; readonly from: string } | null;
  readonly ownerGate?: boolean;
  readonly files?: ReadonlyArray<{
    readonly name: string;
    readonly mimeType: string;
    readonly path: string;
  }>;
  readonly knowledge?: string | null;
  readonly learns?: boolean;
}): string {
  const { setup, stage } = input;
  return [
    ...(input.instanceNote === null
      ? []
      : [section("What this instance offers you", input.instanceNote)]),
    ...(input.knowledge === undefined || input.knowledge === null
      ? []
      : [section(KNOWLEDGE_HEADING, input.knowledge)]),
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
    ...(input.refusedQuestion === undefined || input.refusedQuestion === null
      ? []
      : [
          section(
            "A question that is not the owner's",
            `${input.refusedQuestion.from} asked: ${input.refusedQuestion.text}\n\nThis is not the owner's to answer. ${DECIDE_YOURSELF}`,
          ),
        ]),
    section(
      "Your job",
      [
        `You are the fixer. The ${stage.title} ${stage.kind === "check" ? "checks" : "stage"} failed on every retry, and the task stops for its owner unless you solve it. Work in the current folder, the task's worktree.`,
        "1. Read the failures and find the cause. Run commands to confirm it; do not guess.",
        "2. Fix a technical cause yourself: a missing dependency, a service the tests need (start it in the instance's Docker, on the port and with the credentials the checks expect), a port in use, a flaky test, or a bug in the work (fix it and commit on the task's branch).",
        '3. Check that the failing command now passes, then return outcome "fixed" with the cause in one line.',
        `Return outcome "owner" only when the cause is the owner's alone, with the exact question.`,
        OWNER_REASON_TEXT,
        ...(input.ownerGate === true ? [GATE_TEXT, DECISIONS_TEXT] : []),
        `Return outcome "failed" when you could not find or fix the cause, and say what you tried.`,
        ...(input.learns === true ? [KNOWLEDGE_SAVE_TEXT] : []),
        "Never merge a pull request and never push to a main branch.",
      ].join("\n"),
    ),
  ].join("\n");
}

/** A check that already failed on the base commit, as the pull request lists it (D39). */
export interface PreExistingCheck {
  readonly name: string;
  readonly baseCommit: string;
  readonly tail: string;
  readonly followUp: string | null;
}

/** The brief of a stage turn continued after the machine cut the last one short (D39). */
export const machineResumeBrief = (cause: string) =>
  `Your last turn on this task was cut short by the machine (${cause}). The work so far is in the current folder. Carry on from where you stopped, then return your result.`;

/** The pull request body built from the task (factory-format 3.6). */
export function pullRequestBody(input: {
  readonly setup: RunSetup;
  readonly latest: { readonly [stage: string]: StageRecord };
  readonly decisions?: ReadonlyArray<{ readonly stage: string; readonly text: string }>;
  readonly preExisting?: ReadonlyArray<PreExistingCheck>;
}): string {
  const decisions = input.decisions ?? [];
  const preExisting = input.preExisting ?? [];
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
    ...(decisions.length === 0
      ? []
      : [
          "## Decisions made",
          ...decisions.map((decision) => `- **${decision.stage}**: ${decision.text}`),
          "",
        ]),
    ...(preExisting.length === 0
      ? []
      : [
          "## Checks already failing on the base",
          "These fail on the base commit too, so they did not fail this task.",
          ...preExisting.flatMap((check) => [
            `- \`${check.name}\` fails on ${check.baseCommit.slice(0, 12)}${check.followUp === null ? "" : `; follow-up task ${check.followUp}`}`,
            ...(check.tail.trim().length === 0
              ? []
              : ["  ```", ...lastLines(check.tail, 15).map((line) => `  ${line}`), "  ```"]),
          ]),
          "",
        ]),
    `Opened by the Software Factory for task ${input.setup.key}.`,
  ].join("\n");
}
