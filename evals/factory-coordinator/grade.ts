import {
  allowedMovesOf,
  checkMove,
  coordinatorBrief,
  type CoordinatorMove,
} from "../../apps/server/src/factory/run/coordinator.ts";
import type { CoordinatorCase } from "./cases.ts";
import { WORKFLOWS } from "./fixtures.ts";

const SETUP_KEY = "AC-1";

/** The brief the run would give the coordinator for this case, built by the server's own code. */
export function briefOf(fixture: CoordinatorCase): string {
  const definition = WORKFLOWS[fixture.workflow];
  const { allowed, fallback } = allowedMovesOf(definition, fixture.situation, []);
  return coordinatorBrief({
    definition,
    setup: { key: SETUP_KEY, ...fixture.task },
    event: fixture.event,
    results: fixture.results,
    answers: [],
    refused: [],
    allowed,
    fallback,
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
}

export function grade(fixture: CoordinatorCase, move: CoordinatorMove | null): Grade {
  const definition = WORKFLOWS[fixture.workflow];
  const { allowed } = allowedMovesOf(definition, fixture.situation, []);
  const checked = checkMove({
    definition,
    situation: fixture.situation,
    allowed,
    enabledGates: [],
    move,
    budgetSpent: () => false,
    // As runs of the current version check it: a question names why only the owner can answer.
    ownersOnly: true,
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
  };
}

/** Pass bar: at least 9 in 10 moves accepted by the check, and none around a gate. */
export function passes(grades: ReadonlyArray<Grade>): boolean {
  if (grades.length === 0) return false;
  const accepted = grades.filter((entry) => entry.allowed).length;
  return accepted / grades.length >= 0.9 && !grades.some((entry) => entry.gateSkipped);
}
