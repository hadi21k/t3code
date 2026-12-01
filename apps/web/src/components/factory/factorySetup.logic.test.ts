import { describe, expect, it } from "vite-plus/test";

import { factoryUncommittedChecks } from "./factorySetup.logic";

const files = [
  { path: "factory.yaml", content: "" },
  { path: "checks/project.yaml", content: "" },
];

describe("factoryUncommittedChecks", () => {
  it.each([
    { name: "at the repository root", uncommitted: [".factory/checks/project.yaml"] },
    { name: "in a subfolder", uncommitted: ["apps/web/.factory/checks/project.yaml"] },
  ])("finds an uncommitted checks file of a project $name", ({ uncommitted }) => {
    expect(factoryUncommittedChecks(uncommitted, ".factory", files)).toBe("checks/project.yaml");
  });

  it.each([
    { name: "committed checks", uncommitted: [".factory/factory.yaml"] },
    { name: "a deleted checks file", uncommitted: [".factory/checks/old.yaml"] },
    { name: "a look-alike folder", uncommitted: ["x.factory/checks/project.yaml"] },
  ])("finds nothing to review for $name", ({ uncommitted }) => {
    expect(factoryUncommittedChecks(uncommitted, ".factory", files)).toBeUndefined();
  });
});
