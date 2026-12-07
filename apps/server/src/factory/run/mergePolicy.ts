import type {
  FactoryMergeCheck,
  FactoryMergeReadiness,
  FactoryReviewFinding,
  FactoryReviewRoute,
  FactoryRisk,
} from "@t3tools/contracts";

import type { MergePolicy, PullRequestStanding } from "./FactoryStepPort.ts";

/** What the run knows of its own proof when the pull request is read (D41, D42). */
export interface MergeEvidence {
  /** The commit the factory last pushed; a head anyone else moved carries no proof. */
  readonly pushed: string | null;
  /** Titles of the stages that prove the change and have not passed on the head. */
  readonly unproven: ReadonlyArray<string>;
  /** The latest review of the whole run; null when none ran. */
  readonly review: {
    readonly commit: string;
    readonly route: FactoryReviewRoute;
    readonly risk: FactoryRisk;
    readonly findings: ReadonlyArray<FactoryReviewFinding>;
    readonly missing: ReadonlyArray<string>;
  } | null;
  /** Each criterion's latest verdict after the change, as the pull request shows it. */
  readonly verdicts: ReadonlyArray<{ readonly id: string; readonly verdict: string }>;
}

const met = (condition: FactoryMergeCheck["condition"]): FactoryMergeCheck => ({
  condition,
  state: "met",
  cause: null,
  names: [],
});
const unmet = (
  condition: FactoryMergeCheck["condition"],
  cause: NonNullable<FactoryMergeCheck["cause"]>,
  names: ReadonlyArray<string> = [],
): FactoryMergeCheck => ({ condition, state: "unmet", cause, names: [...names] });

/**
 * Every condition of D48 on the pull request's head, in the report's order. The factory merges
 * only when all are met; at level 2 the same report tells the owner, who merges.
 */
export function mergeReadinessOf(
  policy: MergePolicy,
  standing: PullRequestStanding,
  evidence: MergeEvidence,
): FactoryMergeReadiness {
  const head = standing.head;
  const review = evidence.review;
  const onHead = review !== null && head !== null && review.commit === head;

  const ci: FactoryMergeCheck =
    standing.ci.state === "passed"
      ? met("ci")
      : standing.ci.state === "running"
        ? { condition: "ci", state: "waiting", cause: "ci-running", names: [...standing.ci.names] }
        : standing.ci.state === "failed"
          ? unmet("ci", "ci-failed", standing.ci.names)
          : unmet("ci", "ci-none");

  const proof: FactoryMergeCheck =
    head === null || evidence.pushed !== head
      ? unmet("proof", "head-moved")
      : evidence.unproven.length > 0
        ? unmet("proof", "proof-stale", evidence.unproven)
        : review === null
          ? unmet("proof", "review-missing")
          : !onHead
            ? unmet("proof", "proof-stale")
            : review.route !== "pass"
              ? unmet("proof", "review-not-passed")
              : met("proof");

  const unprovenCriteria = evidence.verdicts
    .filter((entry) => entry.verdict !== "pass")
    .map((entry) => entry.id);
  const evidenceCheck: FactoryMergeCheck =
    review === null
      ? unmet("evidence", "review-missing")
      : review.missing.length > 0 || unprovenCriteria.length > 0
        ? unmet("evidence", "evidence-missing", [...unprovenCriteria, ...review.missing])
        : met("evidence");

  const high = (review?.findings ?? []).filter((finding) => finding.severity === "high");
  const findings: FactoryMergeCheck =
    review === null
      ? unmet("findings", "review-missing")
      : high.length > 0
        ? unmet(
            "findings",
            "high-finding",
            high.map((finding) => finding.text),
          )
        : met("findings");

  // At level 2 the owner merges, so the risk only needs a rating to show; the classes the
  // project allows govern the factory merging on its own.
  const risk: FactoryMergeCheck =
    review === null
      ? unmet("risk", "risk-unrated")
      : policy.level === 3 && !policy.allowRisks.includes(review.risk)
        ? unmet("risk", "risk-not-allowed", [review.risk])
        : met("risk");

  const protection: FactoryMergeCheck =
    standing.protection === "allowed"
      ? met("protection")
      : unmet(
          "protection",
          standing.protection === "blocked"
            ? "protection-blocked"
            : standing.protection === "conflict"
              ? "protection-conflict"
              : standing.protection === "behind"
                ? "protection-behind"
                : standing.protection === "draft"
                  ? "protection-draft"
                  : "protection-unknown",
        );

  const checks = [ci, proof, evidenceCheck, findings, risk, protection];
  return {
    level: policy.level,
    allowed: [...policy.allowRisks],
    risk: review?.risk ?? null,
    commit: head,
    checks,
    ready: checks.every((check) => check.state === "met"),
    at: standing.at,
  };
}

const CONDITION_TEXT: Record<FactoryMergeCheck["condition"], string> = {
  ci: "The repository's CI passed on the head commit",
  proof: "Checks, verification and review passed on that commit",
  evidence: "Evidence is complete for the project's evidence policy",
  findings: "The review found nothing of high severity",
  risk: "The reviewer's risk rating",
  protection: "The repository's branch rules allow the merge",
};

const CAUSE_TEXT: Record<NonNullable<FactoryMergeCheck["cause"]>, string> = {
  "ci-failed": "CI failed",
  "ci-running": "CI is still running",
  "ci-none": "no CI ran on this commit",
  "proof-stale": "not yet passed on this commit",
  "review-missing": "no review of the run yet",
  "review-not-passed": "the review sent the work back",
  "evidence-missing": "evidence is missing",
  "high-finding": "high-severity findings",
  "risk-unrated": "not rated yet",
  "risk-not-allowed": "not a risk the project lets the factory merge",
  "protection-blocked": "the branch rules block it",
  "protection-conflict": "it conflicts with the base branch",
  "protection-behind": "it is behind the base branch",
  "protection-draft": "it is a draft",
  "protection-unknown": "the repository's host cannot say",
  "head-moved": "the head is not the commit the factory pushed",
};

/** The readiness report as the pull request body shows it (D48). */
export function readinessSectionOf(readiness: FactoryMergeReadiness): ReadonlyArray<string> {
  const state = (check: FactoryMergeCheck) =>
    check.state === "met" ? "Met" : check.state === "waiting" ? "Waiting" : "Not met";
  const line = (check: FactoryMergeCheck) => {
    const label =
      check.condition === "risk" && readiness.risk !== null
        ? `${CONDITION_TEXT.risk}: ${readiness.risk}`
        : CONDITION_TEXT[check.condition];
    const why =
      check.cause === null
        ? ""
        : ` (${CAUSE_TEXT[check.cause]}${check.names.length === 0 ? "" : `: ${check.names.join(", ")}`})`;
    return `| ${label} | ${state(check)}${why.replaceAll("|", "\\|")} |`;
  };
  return [
    "## Readiness to merge",
    readiness.level === 3
      ? readiness.ready
        ? "Every condition is met, so the factory merges this pull request."
        : "The factory merges this pull request once every condition is met."
      : readiness.ready
        ? "Every condition is met: ready for the owner to merge."
        : "Not ready yet: the owner decides whether to merge.",
    "",
    "| Condition | State |",
    "| --- | --- |",
    ...readiness.checks.map(line),
    ...(readiness.commit === null ? [] : ["", `Checked on \`${readiness.commit.slice(0, 12)}\`.`]),
    "",
  ];
}

/** The report as it stands, without its time: a new report is written only when this changes. */
export const readinessKey = (readiness: FactoryMergeReadiness) =>
  JSON.stringify({ ...readiness, at: null });
