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
  | "coordinator-failed"
  /** A pull request asked for before checks, verification and review passed on the head (D43). */
  | "proof-missing";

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

/** The stages the start reaches only through `gate`: they wait on its approval. */
export function stagesBehind(definition: FrozenDefinition, gate: string): ReadonlySet<string> {
  const reached = new Set<string>();
  const queue = [definition.start];
  while (queue.length > 0) {
    const name = queue.pop()!;
    if (name === gate || reached.has(name)) continue;
    const stage = stageOf(definition, name);
    if (stage === undefined) continue;
    reached.add(name);
    queue.push(
      ...stage.next,
      ...(stage.onFail === null ? [] : [stage.onFail]),
      ...(stage.onChanges === null ? [] : [stage.onChanges]),
    );
  }
  return new Set(
    definition.stages
      .map((stage) => stage.name)
      .filter((name) => name !== gate && !reached.has(name)),
  );
}

/**
 * The Foreman's moves (D43): any stage of the workflow, in any order, again or for the first
 * time. A gate that is off is no stage to run; a stage behind a gate that is on waits until the
 * owner approved that gate, so a gate is never skipped. `behind` names the gate each held stage
 * waits on.
 */
export function foremanMovesOf(
  definition: FrozenDefinition,
  enabledGates: ReadonlyArray<string>,
  approved: ReadonlySet<string>,
): {
  readonly allowed: ReadonlyArray<AllowedMove>;
  readonly behind: ReadonlyMap<string, string>;
} {
  const behind = new Map<string, string>();
  for (const gate of definition.stages) {
    if (!gateOn(gate, enabledGates) || approved.has(gate.name)) continue;
    for (const name of stagesBehind(definition, gate.name)) {
      if (!behind.has(name)) behind.set(name, gate.name);
    }
  }
  const allowed = definition.stages
    .filter((stage) => stage.kind !== "gate" || gateOn(stage, enabledGates))
    .filter((stage) => stage.kind !== "gate" || !approved.has(stage.name))
    .filter((stage) => !behind.has(stage.name))
    .map((stage) => ({ stage: stage.name, skipped: [] }));
  return { allowed, behind };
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
  /** Stages held behind a gate the owner has not approved, with that gate (D43). */
  readonly behind?: ReadonlyMap<string, string>;
  /** Why a pull request stage may not run yet, or null when its proof is all on the head. */
  readonly proofMissing?: (stage: string) => string | null;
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
  const heldBy = input.behind?.get(name);
  if (heldBy !== undefined) {
    return {
      _tag: "Refused",
      rule: "gate-skipped",
      detail: `${titleOf(definition, name)} waits behind ${titleOf(definition, heldBy)}, a gate the owner has not approved yet, and a gate cannot be skipped`,
    };
  }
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
  const missing = input.proofMissing?.(name) ?? null;
  if (missing !== null) {
    return { _tag: "Refused", rule: "proof-missing", detail: missing };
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
  /** The owner asked for changes at a gate that names no stage for them (D43). */
  | { readonly kind: "changes"; readonly stage: string; readonly comment: string }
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
    case "changes":
      return `The owner requested changes at ${titleOf(definition, event.stage)}, which stays closed until approved:\n${event.comment}`;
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

/** What the Foreman reads beyond the stage results each turn (D43), built by the run. */
export interface ForemanRecord {
  /** The task's head commit, or null before its worktree exists. */
  readonly head: string | null;
  /** Each stage that proves the change, and the commit it last passed on. */
  readonly proof: ReadonlyArray<{ readonly stage: string; readonly commit: string | null }>;
  readonly budgets: ReadonlyArray<{
    readonly stage: string;
    readonly failures: number;
    readonly allowance: number;
  }>;
  readonly turns: { readonly used: number; readonly allowed: number };
  /** The latest verifier verdict of each criterion, with the commit it ran on. */
  readonly evidence: ReadonlyArray<{
    readonly criterion: string;
    readonly verdict: string;
    readonly commit: string | null;
  }>;
  readonly review: {
    readonly route: string;
    readonly risk: string;
    readonly commit: string;
    readonly findings: ReadonlyArray<string>;
    readonly missing: ReadonlyArray<string>;
  } | null;
  readonly waits: ReadonlyArray<{ readonly kind: string; readonly ms: number | null }>;
  readonly behind: ReadonlyMap<string, string>;
}

const shortOf = (commit: string | null) => (commit === null ? "none" : commit.slice(0, 12));

/**
 * The Foreman's brief (D43): the full run record, then the rules the engine holds. Its order is
 * free: any stage, again or out of the default order. The default next stage stays named.
 */
export function foremanBrief(input: {
  readonly definition: FrozenDefinition;
  readonly setup: Pick<RunSetup, "key" | "title" | "description" | "criteria">;
  readonly event: CoordinatorEvent;
  readonly results: ReadonlyArray<StageRecord>;
  readonly answers: ReadonlyArray<{ readonly question: string; readonly answer: string }>;
  readonly refused: ReadonlyArray<string>;
  readonly allowed: ReadonlyArray<AllowedMove>;
  readonly fallback: string | null;
  readonly record: ForemanRecord;
}): string {
  const { definition, setup, record } = input;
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
    section(
      "The run record",
      input.results.length === 0
        ? "No stage has run yet."
        : input.results
            .map((result) => {
              const verified = (result.output as { readonly verifiedCommit?: string } | null)
                ?.verifiedCommit;
              return [
                `- ${titleOf(definition, result.stage)}, try ${result.iteration}: ${result.outcome}${verified === undefined ? "" : ` on ${shortOf(verified)}`}. ${result.summary.split("\n").slice(0, 3).join(" ")}`,
                ...result.findings
                  .slice(0, 5)
                  .map((finding) => `  - ${finding.split("\n")[0]?.slice(0, 300) ?? ""}`),
                ...result.criteria.map((criterion) => `  - ${criterion.id}: ${criterion.verdict}`),
              ].join("\n");
            })
            .join("\n"),
    ),
    section(
      "Proof on the current commit",
      [
        `Head: ${shortOf(record.head)}.`,
        ...record.proof.map(
          (entry) =>
            `- ${titleOf(definition, entry.stage)}: ${entry.commit === null ? "not passed" : entry.commit === record.head ? "passed on the head" : `passed on ${shortOf(entry.commit)}, not the head`}`,
        ),
        ...(record.evidence.length === 0
          ? []
          : [
              "Evidence per criterion (the verifier's latest):",
              ...record.evidence.map(
                (entry) =>
                  `- ${entry.criterion}: ${entry.verdict} on ${shortOf(entry.commit)}${entry.commit !== null && entry.commit !== record.head ? " (stale)" : ""}`,
              ),
            ]),
      ].join("\n"),
    ),
  ];
  if (record.review !== null) {
    parts.push(
      section(
        "The latest review",
        [
          `On ${shortOf(record.review.commit)}: ${record.review.route === "pass" ? "passed" : record.review.route === "not-verified" ? "passed with criteria left not verified" : `sent the work to the ${record.review.route}`}. Risk: ${record.review.risk}.`,
          ...record.review.findings.map((finding) => `- ${finding}`),
          ...record.review.missing.map((item) => `- Missing evidence: ${item}`),
        ].join("\n"),
      ),
    );
  }
  parts.push(
    section(
      "Budgets and waits",
      [
        `Turns: ${record.turns.used} of ${record.turns.allowed}.`,
        ...record.budgets.map(
          (budget) =>
            `- ${titleOf(definition, budget.stage)}: ${budget.failures} failures of ${budget.allowance} allowed`,
        ),
        ...(record.waits.length === 0
          ? []
          : [
              `Waits: ${record.waits.map((wait) => `${wait.kind}${wait.ms === null ? " (still waiting)" : ` ${Math.round(wait.ms / 1000)} s`}`).join(", ")}.`,
            ]),
      ].join("\n"),
    ),
  );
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
            `- ${name(stage.name)}: ${stage.review === true ? "reviews the whole run" : STAGE_KIND_WORDS[stage.kind]}`,
            stage.next.length === 0 ? "" : `; default next: ${stage.next.join(", ")}`,
            record.behind.has(stage.name)
              ? `; waits behind the gate ${titleOf(definition, record.behind.get(stage.name)!)}`
              : "",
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
  parts.push(
    section(
      "Your move",
      [
        `You may choose any of: ${input.allowed.map((move) => name(move.stage)).join(", ")}.`,
        ...(input.fallback === null ? [] : [`Default next stage: \`${input.fallback}\`.`]),
        "",
        "You are the Foreman: you decide the order. Run any stage, again or out of the default order, when the record gives a reason: research again when the work rests on a wrong reading, verify again when evidence is missing, review again after a fix. Otherwise take the default next stage.",
        "The engine holds these rules and refuses a move that breaks one:",
        "- A pull request stage runs only once the checks, the verification and the review passed on the head commit.",
        "- A gate the owner set is never skipped: a stage behind it waits until the owner approved it.",
        "- A stage that used all its retries runs again only when the owner allows it.",
        "",
        'Choose exactly one move: `kind: "run"` with `stage` set to a stage named above, and in `brief` what its agent needs (the failing output, the finding, what to research). Or `kind: "ask"` with `stage: null`, the question in `brief` and `ownerReason`, only for what is the owner\'s alone: "sign-in", "business-rule" (a rule nobody wrote down in the task, the repository or its docs) or "visible-action" (an action other people would see). A question without one of these is refused.',
        "`reason`: one short sentence saying why, shown in the task's history. For a question, also say what you looked at.",
        "",
        "Your move is the decision itself: it needs nobody's approval, and the run carries it out at once. You have no tools that change files, and need none.",
      ].join("\n"),
    ),
  );
  return parts.join("\n");
}
