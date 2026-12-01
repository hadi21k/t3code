import { describe, expect, it } from "vite-plus/test";

import { factoryFolderMissing, factoryUncommittedChecks } from "./factorySetup.logic";

describe("factoryFolderMissing", () => {
  it.each([
    { code: "no-folder", missing: true },
    { code: "not-a-folder", missing: false },
    { code: "checkout-unreadable", missing: false },
  ])("offers a starter for $code: $missing", ({ code, missing }) => {
    expect(factoryFolderMissing([{ severity: "error", code, message: "" }])).toBe(missing);
  });
});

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
    {
      name: "a folder nested in the project's own",
      uncommitted: ["apps/web/.factory/skills/x/.factory/checks/project.yaml"],
    },
  ])("finds nothing to review for $name", ({ uncommitted }) => {
    expect(factoryUncommittedChecks(uncommitted, ".factory", files)).toBeUndefined();
  });
});
