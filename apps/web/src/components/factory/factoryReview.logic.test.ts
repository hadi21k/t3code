import { FACTORY_FINDING_CATEGORIES, FACTORY_PROCESS_FINDING_KINDS } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { m } from "~/i18n/messages";

import {
  FINDING_CATEGORY_LABEL,
  PROCESS_FINDING_LABEL,
  REVIEW_OUTCOME_LABEL,
  reviewRiskLabel,
  reviewSeverityLabel,
} from "./factoryReview.logic";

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
    expect(m(reviewRiskLabel.high)).toBe("Rated high risk");
    expect(m(reviewRiskLabel.low)).toBe("Rated low risk");
    expect(m(PROCESS_FINDING_LABEL.other)).toBe("Run problem");
    expect(m(reviewSeverityLabel.medium)).toBe("Medium");
  });
});
