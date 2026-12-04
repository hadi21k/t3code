import { FACTORY_FINDING_CATEGORIES, FACTORY_PROCESS_FINDING_KINDS } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { m } from "~/i18n/messages";

import {
  FINDING_CATEGORY_LABEL,
  PROCESS_FINDING_LABEL,
  REVIEW_OUTCOME_LABEL,
  reviewModelName,
  reviewRiskLabel,
  reviewSeverityLabel,
} from "./factoryReview.logic";

describe("reviewModelName", () => {
  it("turns a Claude model id into its name", () => {
    expect(reviewModelName("claude-opus-5-5")).toBe("Claude Opus 5.5");
    expect(reviewModelName("claude-sonnet-4-6")).toBe("Claude Sonnet 4.6");
    expect(reviewModelName("claude-haiku-5")).toBe("Claude Haiku 5");
  });

  it("drops a date suffix", () => {
    expect(reviewModelName("claude-opus-4-1-20250805")).toBe("Claude Opus 4.1");
  });

  it("keeps an id it does not know as written", () => {
    expect(reviewModelName("gpt-5-codex")).toBe("gpt-5-codex");
    expect(reviewModelName("claude-")).toBe("claude-");
    expect(reviewModelName("")).toBe("");
  });
});

describe("review labels", () => {
  it("names every category, process kind and route in words", () => {
    for (const category of FACTORY_FINDING_CATEGORIES)
      expect(m(FINDING_CATEGORY_LABEL[category])).toBeTruthy();
    for (const kind of FACTORY_PROCESS_FINDING_KINDS)
      expect(PROCESS_FINDING_LABEL[kind]).toBeTruthy();
    expect(REVIEW_OUTCOME_LABEL.pass).toBe("Nothing blocks the pull request");
    expect(REVIEW_OUTCOME_LABEL.builder).toBe("Sent back to the builder");
    expect(REVIEW_OUTCOME_LABEL.verifier).toBe("Sent back for more evidence");
    expect(REVIEW_OUTCOME_LABEL["not-verified"]).toBe("Some criteria stay not verified");
  });

  it("labels risk and severity", () => {
    expect(m(reviewRiskLabel.high)).toBe("High risk");
    expect(m(reviewSeverityLabel.medium)).toBe("Medium");
  });
});
