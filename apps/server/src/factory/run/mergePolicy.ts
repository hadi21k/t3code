import type {
  FactoryMergeCheck,
  FactoryMergeReadiness,
  FactoryMergeRecord,
  FactoryReviewFinding,
  FactoryReviewRoute,
  FactoryRisk,
} from "@t3tools/contracts";

import type { MergePolicy, PullRequestStanding, RevertReason } from "./FactoryStepPort.ts";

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
  /** The task's criteria by id: one with no passing verdict, or none at all, is unproven. */
  readonly criteria: ReadonlyArray<string>;
}

/** Files that define how CI runs on the common hosts; a change to one cannot vouch for itself. */
const CI_DEFINITIONS = [
  /^\.github\/workflows\//,
  /^\.github\/actions\//,
  /^\.gitlab-ci\.ya?ml$/,
  /^\.gitlab\/ci\//,
  /^\.circleci\//,
  /^\.buildkite\//,
  /^azure-pipelines\.ya?ml$/,
  /^bitbucket-pipelines\.ya?ml$/,
  /^\.drone\.ya?ml$/,
  /^\.woodpecker(\.ya?ml|\/)/,
  /^Jenkinsfile$/,
  /^\.travis\.ya?ml$/,
  /^\.?appveyor\.ya?ml$/,
  /^\.cirrus\.ya?ml$/,
  // A repository's own action, which its workflows run with `uses: ./`.
  /^action\.ya?ml$/,
];

export const isCiDefinition = (path: string) => CI_DEFINITIONS.some((rule) => rule.test(path));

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

  const ciFiles = standing.ciFiles ?? [];
  const ci: FactoryMergeCheck =
    ciFiles.length > 0
      ? unmet("ci", "ci-changed", ciFiles)
      : standing.ci.state === "passed"
        ? met("ci")
        : standing.ci.state === "running"
          ? {
              condition: "ci",
              state: "waiting",
              cause: "ci-running",
              names: [...standing.ci.names],
            }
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

  // A workflow with no verifier after the change leaves every criterion without a verdict.
  const unprovenCriteria = evidence.criteria.filter(
    (id) => evidence.verdicts.find((entry) => entry.id === id)?.verdict !== "pass",
  );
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
  "ci-changed": "the change rewrites the CI that would vouch for it",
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

/** A cause in plain words, as Activity and the pull request say it; a cause not known reads plainly. */
export const mergeCauseText = (cause: string): string =>
  (CAUSE_TEXT as Record<string, string>)[cause] ?? "a condition is not met";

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

/** The revert pull request's description: why the factory opened it (D48). */
export function revertBodyOf(number: number, why: RevertReason): string {
  const names = why.names.length === 0 ? "" : ` (${why.names.join(", ")})`;
  return [
    `Reverts #${number}.`,
    "",
    why.cause === "ci"
      ? `The base branch's CI failed on the merge commit of #${number}${names}.`
      : `The project's checks failed on the base branch at the merge commit of #${number}${names}.`,
    why.by === "factory"
      ? `The Software Factory merged #${number} under the project's merge level, so it merges this revert under the same branch rules and then puts the task back to rework. If the rules block it, the revert waits for the owner.`
      : `#${number} was merged by the owner, so the Software Factory proposes this revert and leaves the merge to the owner.`,
  ].join("\n");
}

/** The events a project's merge record counts, oldest first. */
export const MERGE_RECORD_EVENTS = [
  "pr.merged",
  "pr.closed",
  "merge.watched",
  "merge.reverted",
  "merge.revert.proposed",
] as const;

/**
 * A project's merge record (D48): how often the owner decided as the report said, the factory's
 * and the owner's merges at level 2 or 3, merges that broke the base, reverts, and the reviewer's
 * rating against how each pull request ended. Level 1 merges have no report and are not counted.
 */
export function mergeRecordOf(
  rows: ReadonlyArray<{ readonly taskId: string; readonly kind: string; readonly data: unknown }>,
): FactoryMergeRecord {
  const risks = new Map<FactoryRisk, { merged: number; brokeAfter: number; closed: number }>();
  const riskRow = (risk: FactoryRisk) => {
    const found = risks.get(risk) ?? { merged: 0, brokeAfter: 0, closed: 0 };
    risks.set(risk, found);
    return found;
  };
  const isRisk = (value: unknown): value is FactoryRisk =>
    value === "low" || value === "medium" || value === "high";
  const mergedRisk = new Map<string, FactoryRisk>();
  const record = {
    decided: 0,
    matched: 0,
    factoryMerges: 0,
    ownerMerges: 0,
    brokeAfter: 0,
    reverts: 0,
  };
  for (const row of rows) {
    const data = (row.data ?? {}) as Record<string, unknown>;
    switch (row.kind) {
      case "pr.merged": {
        if (typeof data.level !== "number" || data.level < 2) break;
        if (data.by === "factory") record.factoryMerges += 1;
        else {
          record.ownerMerges += 1;
          if (typeof data.ready === "boolean") {
            record.decided += 1;
            if (data.ready) record.matched += 1;
          }
        }
        if (isRisk(data.risk)) {
          riskRow(data.risk).merged += 1;
          mergedRisk.set(row.taskId, data.risk);
        }
        break;
      }
      case "pr.closed":
        if (typeof data.ready === "boolean") {
          record.decided += 1;
          if (!data.ready) record.matched += 1;
        }
        if (isRisk(data.risk)) riskRow(data.risk).closed += 1;
        break;
      case "merge.watched": {
        if (data.after !== "broken") break;
        record.brokeAfter += 1;
        const risk = mergedRisk.get(row.taskId);
        if (risk !== undefined) riskRow(risk).brokeAfter += 1;
        break;
      }
      case "merge.reverted":
      case "merge.revert.proposed":
        record.reverts += 1;
        break;
    }
  }
  return {
    ...record,
    risks: (["low", "medium", "high"] as const).flatMap((risk) => {
      const row = risks.get(risk);
      return row === undefined ? [] : [{ risk, ...row }];
    }),
  };
}

/** The report as it stands, without its time: a new report is written only when this changes. */
export const readinessKey = (readiness: FactoryMergeReadiness) =>
  JSON.stringify({ ...readiness, at: null });
