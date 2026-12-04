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
export const reviewRiskWord: Record<FactoryRisk, string> = {
  low: msg("low", { $context: "a factory task's risk, inside a sentence" }),
  medium: msg("medium", { $context: "a factory task's risk, inside a sentence" }),
  high: msg("high", { $context: "a factory task's risk, inside a sentence" }),
};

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
  other: msg("Other", { $context: "how a run went wrong" }),
};

const CLAUDE_ID = /^claude-([a-z]+)((?:-\d{1,2})+)(?:-\d{8})?$/;

/** A Claude model id as its name ("claude-opus-5-5" is "Claude Opus 5.5"); any other id as written. */
export function reviewModelName(id: string): string {
  const match = CLAUDE_ID.exec(id);
  if (match === null) return id;
  const family = match[1]!;
  const version = match[2]!.slice(1).replaceAll("-", ".");
  return `Claude ${family.charAt(0).toUpperCase()}${family.slice(1)} ${version}`;
}
