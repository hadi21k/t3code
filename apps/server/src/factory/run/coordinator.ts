import { FactoryOwnerReason } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import { type FrozenDefinition, type FrozenStage, stageOf } from "./frozen.ts";
import type { RunSetup, StageRecord } from "./FactoryStepPort.ts";

/** The coordinator's one tool (tech-spec 6.2, factory-format 3.7): a stage to run, or a question. */
export const CoordinatorMove = Schema.Struct({
  kind: Schema.Literals(["run", "ask"]),
  stage: Schema.NullOr(Schema.String),
  brief: Schema.String.check(Schema.isMaxLength(4_000)),
  reason: Schema.String.check(Schema.isMaxLength(2_000)),
  /** For an ask: why only the owner can answer (D37). Absent from moves made before it. */
  ownerReason: Schema.optional(Schema.NullOr(FactoryOwnerReason)),
});
export type CoordinatorMove = typeof CoordinatorMove.Type;

/** A stage the coordinator may choose, and the optional stages choosing it skips. */
export interface AllowedMove {
  readonly stage: string;
  readonly skipped: ReadonlyArray<string>;
}

/** Where the run stands when the coordinator is asked: after a stage, or at the start. */
export interface Situation {
  readonly after: string | null;
  readonly failed: boolean;
}

export type RefusalRule =
  | "unknown-stage"
  | "not-allowed"
  | "gate-skipped"
  | "budget-spent"
  | "empty-question"
  | "not-owners-question"
  | "coordinator-failed";

export type CheckedMove =
  | { readonly _tag: "Run"; readonly stage: string; readonly skipped: ReadonlyArray<string> }
  | { readonly _tag: "Ask"; readonly question: string; readonly ownerReason: FactoryOwnerReason }
  | { readonly _tag: "Refused"; readonly rule: RefusalRule; readonly detail: string };

/** Refused moves in a row before the run takes the default (factory-format 3.7, rule 4). */
export const REFUSALS_BEFORE_DEFAULT = 3;

const gateOn = (stage: FrozenStage, enabledGates: ReadonlyArray<string>) =>
  stage.kind === "gate" && (stage.enabled || enabledGates.includes(stage.name));

/** The stage a move to `name` lands on: a gate that is off is passed through to its `next`. */
export const resolveStage = (
  definition: FrozenDefinition,
  name: string,
  enabledGates: ReadonlyArray<string>,
): string => {
  const seen = new Set<string>();
  let current = name;
  for (;;) {
    const stage = stageOf(definition, current);
    if (stage === undefined || stage.kind !== "gate" || seen.has(current)) return current;
    if (gateOn(stage, enabledGates)) return current;
    seen.add(current);
    current = stage.next[0] ?? current;
  }
};

/**
 * What the coordinator may choose (tech-spec 6.3, rule 1): the current stage's `next`, only its
 * `onFail` after a failure, or `[start]`. A gate that is off is passed through to its `next`; an
 * optional stage also opens its own `next`, recorded as skipped. A gate that is on is never
 * skipped.
 */
export function allowedMovesOf(
  definition: FrozenDefinition,
  situation: Situation,
  enabledGates: ReadonlyArray<string>,
): { readonly allowed: ReadonlyArray<AllowedMove>; readonly fallback: string | null } {
  const from = situation.after === null ? null : (stageOf(definition, situation.after) ?? null);
  // After a failed result only `onFail` is open: task text or check output must not be able to
  // talk the coordinator past a failed check.
  const base =
    from === null
      ? [definition.start]
      : situation.failed && from.onFail !== null
        ? [from.onFail]
        : from.next;
  const allowed = new Map<string, AllowedMove>();
  const visit = (name: string, skipped: ReadonlyArray<string>, seen: ReadonlySet<string>) => {
    const stage = stageOf(definition, name);
    if (stage === undefined || seen.has(name)) return;
    const inPath = new Set([...seen, name]);
    if (stage.kind === "gate" && !gateOn(stage, enabledGates)) {
      for (const next of stage.next) visit(next, skipped, inPath);
      return;
    }
    if (!allowed.has(name)) allowed.set(name, { stage: name, skipped });
    // A failed result goes to its fix, even when that stage is optional.
    if (stage.optional && stage.kind !== "gate" && !situation.failed) {
      for (const next of stage.next) visit(next, [...skipped, name], inPath);
    }
  };
  for (const name of base) visit(name, [], new Set());
  const preferred =
    from === null
      ? definition.start
      : situation.failed && from.onFail !== null
        ? from.onFail
        : // A stage with no `next` runs again, as the fixed path always did.
          (from.next[0] ?? from.name);
  return {
    allowed: [...allowed.values()],
    fallback: preferred === null ? null : resolveStage(definition, preferred, enabledGates),
  };
}

const titleOf = (definition: FrozenDefinition, name: string) =>
  stageOf(definition, name)?.title ?? name;

/** The gate that is on and stands between the allowed set and `stage`, if one does. */
const gateBefore = (
  definition: FrozenDefinition,
  allowed: ReadonlyArray<AllowedMove>,
  stage: string,
  enabledGates: ReadonlyArray<string>,
): FrozenStage | undefined =>
  allowed
    .map((move) => stageOf(definition, move.stage))
    .find(
      (gate): gate is FrozenStage =>
        gate !== undefined && gateOn(gate, enabledGates) && gate.next.includes(stage),
    );

/**
 * Checks a proposed move against the frozen definition (tech-spec 6.3). Pure: the same record
 * gives the same answer on every replay.
 */
export function checkMove(input: {
  readonly definition: FrozenDefinition;
  readonly situation: Situation;
  readonly allowed: ReadonlyArray<AllowedMove>;
  readonly enabledGates: ReadonlyArray<string>;
  /** Null when no valid move came back; `failure` says why. */
  readonly move: CoordinatorMove | null;
  readonly failure?: string;
  readonly budgetSpent: (stage: string) => boolean;
  /** Questions must name why only the owner can answer (run version 3). */
  readonly ownersOnly?: boolean;
}): CheckedMove {
  const { definition, move } = input;
  if (move === null) {
    return {
      _tag: "Refused",
      rule: "coordinator-failed",
      detail: `no valid move came back${input.failure === undefined ? "" : ` (${input.failure})`}`,
    };
  }
  if (move.kind === "ask") {
    const question = move.brief.trim();
    if (question.length === 0 || move.reason.trim().length === 0) {
      return {
        _tag: "Refused",
        rule: "empty-question",
        detail: "a question needs the question and what was looked at",
      };
    }
    // D37: the owner is asked only what is theirs alone, never whether to run a stage.
    if (input.ownersOnly === true && (move.ownerReason ?? null) === null) {
      return {
        _tag: "Refused",
        rule: "not-owners-question",
        detail:
          "the owner is asked only for a sign-in, a business rule nobody wrote down or an action other people would see; decide it yourself and choose a stage",
      };
    }
    return { _tag: "Ask", question, ownerReason: move.ownerReason ?? "business-rule" };
  }
  const name = move.stage ?? "";
  if (stageOf(definition, name) === undefined) {
    return {
      _tag: "Refused",
      rule: "unknown-stage",
      detail: name.length === 0 ? "no stage was named" : `${name} is not a stage of this workflow`,
    };
  }
  const found = input.allowed.find((entry) => entry.stage === name);
  if (found === undefined) {
    const gate = gateBefore(definition, input.allowed, name, input.enabledGates);
    const after =
      input.situation.after === null ? "the start" : titleOf(definition, input.situation.after);
    return gate !== undefined
      ? {
          _tag: "Refused",
          rule: "gate-skipped",
          detail: `${gate.title} is a gate and cannot be skipped`,
        }
      : {
          _tag: "Refused",
          rule: "not-allowed",
          detail: `${titleOf(definition, name)} is not next after ${after}`,
        };
  }
  if (input.budgetSpent(name)) {
    return {
      _tag: "Refused",
      rule: "budget-spent",
      detail: `${titleOf(definition, name)} has used all its retries`,
    };
  }
  return { _tag: "Run", stage: found.stage, skipped: found.skipped };
}

const STAGE_KIND_WORDS: Record<FrozenStage["kind"], string> = {
  agent: "an agent works",
  check: "runs the project's check commands",
  gate: "waits for the owner's approval",
  pr: "opens the pull request and waits for review",
};

/** What just happened, as the coordinator reads it first. */
export type CoordinatorEvent =
  | { readonly kind: "started" }
  | { readonly kind: "finished"; readonly record: StageRecord }
  | { readonly kind: "approved"; readonly stage: string }
  | { readonly kind: "resumed"; readonly stage: string }
  | {
      readonly kind: "feedback";
      readonly round: number;
      readonly comments: ReadonlyArray<string>;
    };

const firstLine = (text: string) => text.split("\n")[0] ?? "";

const eventText = (definition: FrozenDefinition, event: CoordinatorEvent) => {
  switch (event.kind) {
    case "started":
      return "The task has just started. No stage has run yet.";
    case "finished": {
      const { record } = event;
      return [
        `${titleOf(definition, record.stage)} ${record.outcome === "pass" ? "passed" : "failed"} (try ${record.iteration}).`,
        record.summary,
        ...record.findings.map((finding) => `- ${finding}`),
      ]
        .filter((line) => line.length > 0)
        .join("\n");
    }
    case "approved":
      return `The owner approved ${titleOf(definition, event.stage)}.`;
    case "resumed":
      return `The owner resumed the run after ${titleOf(definition, event.stage)} used its retries.`;
    case "feedback":
      return [
        `New review comments on the pull request (round ${event.round}):`,
        ...event.comments.map((comment) => `- ${comment}`),
      ].join("\n");
  }
};

/**
 * The coordinator's brief (tech-spec 6.1): the record, then the allowed set in words, then how
 * to answer. The coordinator holds no memory, so everything it needs is here (D3).
 */
export function coordinatorBrief(input: {
  readonly definition: FrozenDefinition;
  readonly setup: Pick<RunSetup, "key" | "title" | "description" | "criteria">;
  readonly event: CoordinatorEvent;
  readonly results: ReadonlyArray<StageRecord>;
  readonly answers: ReadonlyArray<{ readonly question: string; readonly answer: string }>;
  readonly refused: ReadonlyArray<string>;
  readonly allowed: ReadonlyArray<AllowedMove>;
  readonly fallback: string | null;
}): string {
  const { definition, setup } = input;
  const section = (heading: string, body: string) => `## ${heading}\n\n${body.trim()}\n`;
  const name = (stage: string) => `\`${stage}\` (${titleOf(definition, stage)})`;
  const parts = [
    section(
      `Task ${setup.key}: ${setup.title}`,
      [
        setup.description.length === 0 ? "(no description)" : setup.description,
        ...(setup.criteria.length === 0
          ? []
          : ["", "Acceptance criteria:", ...setup.criteria.map((c) => `- ${c.id}: ${c.text}`)]),
      ].join("\n"),
    ),
    section("What just happened", eventText(definition, input.event)),
  ];
  if (input.results.length > 0) {
    parts.push(
      section(
        "Results so far",
        input.results
          .map(
            (record) =>
              `- ${titleOf(definition, record.stage)}, try ${record.iteration}: ${record.outcome}. ${firstLine(record.summary)}`,
          )
          .join("\n"),
      ),
    );
  }
  if (input.answers.length > 0) {
    parts.push(
      section(
        "The owner's answers",
        input.answers.map((a) => `- You asked: ${a.question}\n  Answer: ${a.answer}`).join("\n"),
      ),
    );
  }
  parts.push(
    section(
      "Stages of this workflow",
      definition.stages
        .map((stage) =>
          [
            `- ${name(stage.name)}: ${STAGE_KIND_WORDS[stage.kind]}`,
            stage.optional ? " (optional)" : "",
            stage.next.length === 0 ? "" : `; next: ${stage.next.join(", ")}`,
            stage.guidance === undefined || stage.guidance === null
              ? ""
              : `. ${stage.guidance.trim()}`,
          ].join(""),
        )
        .join("\n"),
    ),
  );
  if (input.refused.length > 0) {
    parts.push(
      section(
        "Refused moves",
        [
          ...input.refused.map((line) => `- ${line}`),
          `After ${REFUSALS_BEFORE_DEFAULT} refused moves in a row the run takes the default next stage.`,
        ].join("\n"),
      ),
    );
  }
  const choices = input.allowed.map((move) =>
    move.skipped.length === 0
      ? name(move.stage)
      : `${name(move.stage)}, which skips ${move.skipped.map((s) => titleOf(definition, s)).join(" and ")}`,
  );
  parts.push(
    section(
      "Your move",
      [
        `You may choose: ${choices.join("; or ")}.`,
        ...(input.fallback === null ? [] : [`Default next stage: \`${input.fallback}\`.`]),
        "",
        "Choose exactly one move:",
        '- `kind: "run"` with `stage` set to one of the names after "You may choose". Any other stage is refused. A gate is never skipped.',
        "- Prefer the default next stage. Skip an optional stage only when its guidance says this task does not need it.",
        "- After a failed check or review, choose the stage that fixes the work, and put in `brief` the failing output or finding its agent needs.",
        '- `kind: "ask"` with `stage: null`, the question in `brief` (one plain sentence) and `ownerReason`, only for what is the owner\'s alone: "sign-in" (a sign-in, secret or account), "business-rule" (a rule nobody wrote down in the task, the repository or its docs) or "visible-action" (an action other people would see). The task stops until the owner answers. A question without one of these is refused.',
        "- `brief`: for a run, a short note added to that stage's brief; it may be empty.",
        "- `reason`: one short sentence saying why, shown in the task's history. For a question, also say what you looked at.",
        "",
        "Your move is the decision itself: it needs nobody's approval, and the run carries it out at once. Never ask whether to run a stage. You have no tools that change files, and need none. Read the repository only when the record leaves the move unclear.",
      ].join("\n"),
    ),
  );
  return parts.join("\n");
}
