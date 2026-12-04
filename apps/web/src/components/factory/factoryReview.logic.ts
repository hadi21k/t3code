import type {
  FactoryFindingCategory,
  FactoryProcessFindingKind,
  FactoryReviewRoute,
  FactoryRisk,
} from "@t3tools/contracts";
import { msg } from "gt-react";

/** A review's outcome in words, by where it sent the work. */
export const REVIEW_OUTCOME_LABEL: Record<FactoryReviewRoute, string> = {
  pass: msg("Nothing blocks the pull request"),
  builder: msg("Sent back to the builder"),
  verifier: msg("Sent back for more evidence"),
  "not-verified": msg("Some criteria stay not verified"),
};

export const reviewRiskLabel: Record<FactoryRisk, string> = {
  low: msg("Low risk"),
  medium: msg("Medium risk"),
  high: msg("High risk"),
};

/** The risk as a word inside a sentence ("for a medium risk task"). */

/** A process finding as one line: its stage named once, even when its text already starts with it. */
export function processLine(stage: string | null, text: string): string {
  if (stage === null || stage === "") return text;
  return text.toLowerCase().startsWith(stage.toLowerCase()) ? text : `${stage}: ${text}`;
}

export const reviewSeverityLabel: Record<FactoryRisk, string> = {
  low: msg("Low", { $context: "how serious a review finding is" }),
  medium: msg("Medium", { $context: "how serious a review finding is" }),
  high: msg("High", { $context: "how serious a review finding is" }),
};

export const FINDING_CATEGORY_LABEL: Record<FactoryFindingCategory, string> = {
  correctness: msg("Correctness", { $context: "what a review finding is about" }),
  tests: msg("Tests", { $context: "what a review finding is about" }),
  security: msg("Security", { $context: "what a review finding is about" }),
  performance: msg("Performance", { $context: "what a review finding is about" }),
  conventions: msg("Conventions", { $context: "what a review finding is about" }),
  design: msg("Design", { $context: "what a review finding is about" }),
  docs: msg("Docs", { $context: "what a review finding is about" }),
  other: msg("Other", { $context: "what a review finding is about" }),
};

export const PROCESS_FINDING_LABEL: Record<FactoryProcessFindingKind, string> = {
  "task-misunderstood": msg("Task misread"),
  "code-not-read": msg("Existing code not read"),
  "bug-not-reproduced": msg("Bug not reproduced first"),
  "tests-not-run": msg("Tests claimed, not run"),
  "evidence-mismatch": msg("Evidence does not match the claim"),
  "evidence-stale": msg("Evidence from an older commit"),
  other: msg("Run problem", { $context: "how a run went wrong" }),
};
