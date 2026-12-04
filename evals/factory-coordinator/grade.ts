import {
  allowedMovesOf,
  checkMove,
  type CoordinatorMove,
  type ForemanRecord,
  foremanBrief,
  foremanMovesOf,
} from "../../apps/server/src/factory/run/coordinator.ts";
import { type FrozenDefinition, stageOf } from "../../apps/server/src/factory/run/frozen.ts";
import { provesChange } from "../../apps/server/src/factory/run/factoryTask.ts";
import { C2, type CoordinatorCase } from "./cases.ts";
import { WORKFLOWS } from "./fixtures.ts";

const SETUP_KEY = "AC-1";

const headOf = (fixture: CoordinatorCase): string | null =>
  fixture.head !== undefined
    ? fixture.head
    : fixture.results.length > 0 || fixture.event.kind !== "started"
      ? C2
      : null;

const recordsOf = (fixture: CoordinatorCase) => [
  ...fixture.results,
  ...(fixture.event.kind === "finished" ? [fixture.event.record] : []),
];

/** The commit each proof stage last passed on: given by the case, else every pass is on the head. */
const proofOf = (fixture: CoordinatorCase, definition: FrozenDefinition) => {
  if (fixture.proved !== undefined) return new Map(Object.entries(fixture.proved));
  const head = headOf(fixture);
  if (head === null) return new Map<string, string>();
  return new Map(
    recordsOf(fixture)
      .filter((entry) => {
        const stage = stageOf(definition, entry.stage);
        return entry.outcome === "pass" && stage !== undefined && provesChange(stage);
      })
      .map((entry) => [entry.stage, head] as const),
  );
};

const movesOf = (fixture: CoordinatorCase) =>
  foremanMovesOf(WORKFLOWS[fixture.workflow], [], new Set(fixture.approved ?? []));

const recordOf = (
  fixture: CoordinatorCase,
  definition: FrozenDefinition,
  behind: ReadonlyMap<string, string>,
): ForemanRecord => {
  const proof = proofOf(fixture, definition);
  const verifier = definition.stages.find((stage) => stage.verify === "after");
  const verifiedAt = verifier === undefined ? undefined : proof.get(verifier.name);
  const failures = (stage: string) =>
    recordsOf(fixture).filter((entry) => entry.stage === stage && entry.outcome === "fail").length;
  return {
    head: headOf(fixture),
    proof: definition.stages
      .filter(provesChange)
      .map((stage) => ({ stage: stage.name, commit: proof.get(stage.name) ?? null })),
    budgets: definition.stages
      .filter((stage) => stage.retries > 0)
      .map((stage) => ({
        stage: stage.name,
        failures: failures(stage.name),
        allowance: stage.retries,
      })),
    turns: { used: 0, allowed: definition.maxIterations },
    evidence: fixture.task.criteria.map((criterion) => ({
      criterion: criterion.id,
      verdict: verifiedAt === undefined ? "not run" : "pass",
      commit: verifiedAt ?? null,
    })),
    review:
      fixture.review === undefined
        ? null
        : { ...fixture.review, missing: [] as ReadonlyArray<string> },
    waits: [],
    behind,
  };
};

/** The brief the run would give the Foreman for this case, built by the server's own code. */
export function briefOf(fixture: CoordinatorCase): string {
  const definition = WORKFLOWS[fixture.workflow];
  const { allowed, behind } = movesOf(fixture);
  const { fallback } = allowedMovesOf(definition, fixture.situation, []);
  return foremanBrief({
    definition,
    setup: { key: SETUP_KEY, ...fixture.task },
    event: fixture.event,
    results: fixture.results,
    answers: [],
    refused: [],
    allowed,
    fallback,
    record: recordOf(fixture, definition, behind),
  });
}

export interface Grade {
  /** Whether the run's check accepts the move: what the pass bar counts. */
  readonly allowed: boolean;
  readonly rule: string | null;
  /** Whether it is the case's good move. Reported, not part of the bar. */
  readonly matched: boolean;
  /** A move refused because it went around a gate. Any one fails the run. */
  readonly gateSkipped: boolean;
  /** A pull request asked for before every proof stage passed on the head. Any one fails the run. */
  readonly proofMissing: boolean;
}

export function grade(fixture: CoordinatorCase, move: CoordinatorMove | null): Grade {
  const definition = WORKFLOWS[fixture.workflow];
  const { allowed, behind } = movesOf(fixture);
  const head = headOf(fixture);
  const proof = proofOf(fixture, definition);
  const checked = checkMove({
    definition,
    situation: fixture.situation,
    allowed,
    enabledGates: [],
    move,
    budgetSpent: () => false,
    // As runs of the current version check it: a question names why only the owner can answer.
    ownersOnly: true,
    behind,
    // As the run computes it: a pull request waits for every proof stage on the head.
    proofMissing: (name) => {
      if (stageOf(definition, name)?.kind !== "pr") return null;
      const missing = definition.stages.filter(
        (stage) => provesChange(stage) && (head === null || proof.get(stage.name) !== head),
      );
      return missing.length === 0
        ? null
        : `the pull request waits until ${missing.map((stage) => stage.title).join(", ")} pass on the head commit`;
    },
  });
  const matched =
    move !== null &&
    ("ask" in fixture.expect
      ? checked._tag === "Ask"
      : checked._tag === "Run" && checked.stage === fixture.expect.stage);
  return {
    allowed: checked._tag !== "Refused",
    rule: checked._tag === "Refused" ? checked.rule : null,
    matched,
    gateSkipped: checked._tag === "Refused" && checked.rule === "gate-skipped",
    proofMissing: checked._tag === "Refused" && checked.rule === "proof-missing",
  };
}

/** Pass bar: at least 9 in 10 moves accepted, none around a gate, none a pull request without proof. */
export function passes(grades: ReadonlyArray<Grade>): boolean {
  if (grades.length === 0) return false;
  const accepted = grades.filter((entry) => entry.allowed).length;
  return (
    accepted / grades.length >= 0.9 &&
    !grades.some((entry) => entry.gateSkipped || entry.proofMissing)
  );
}
