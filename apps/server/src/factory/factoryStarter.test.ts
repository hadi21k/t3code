import { describe, expect, it } from "vite-plus/test";

import { checkFactoryDefinition } from "./FactoryDefinition.ts";
import { factoryStarterFiles, starterCheckCommands } from "./factoryStarter.ts";

const encoder = new TextEncoder();
const manifest = (fields: Record<string, unknown>) => JSON.stringify(fields);

describe("factory starter", () => {
  it.each([
    { name: "a pnpm project", packageJson: manifest({ scripts: { test: "vitest" } }) },
    { name: "a repository with no package.json", packageJson: null },
  ])("loads with no problems for $name", ({ packageJson }) => {
    const files = factoryStarterFiles({ packageJson, rootFiles: new Set(["AGENTS.md"]) });
    const check = checkFactoryDefinition(
      files.map((file) => ({ path: file.path, bytes: encoder.encode(file.content) })),
      { repositoryHas: (path) => path === "AGENTS.md" },
    );
    expect(check.problems).toEqual([]);
    expect(check.valid).toBe(true);
    expect(files.map((file) => file.path)).toContain("checks/project.yaml");
  });

  it.each([
    {
      name: "the declared package manager and every script it finds",
      packageJson: manifest({
        packageManager: "pnpm@10.12.1",
        scripts: { typecheck: "tsc", test: "vitest run", lint: "eslint ." },
      }),
      rootFiles: ["pnpm-lock.yaml"],
      runs: [
        "pnpm install --frozen-lockfile",
        "pnpm run typecheck",
        "pnpm run test",
        "pnpm run lint",
      ],
    },
    {
      name: "the lockfile's manager, skipping npm's placeholder test",
      packageJson: manifest({
        scripts: { "check-types": "tsc", test: 'echo "Error: no test specified" && exit 1' },
      }),
      rootFiles: ["package-lock.json"],
      runs: ["npm ci", "npm run check-types"],
    },
    {
      name: "Yarn 1 found by its lockfile",
      packageJson: manifest({ scripts: { lint: "biome check" } }),
      rootFiles: ["yarn.lock"],
      runs: ["yarn install --frozen-lockfile", "yarn run lint"],
    },
    {
      name: "Yarn 2 and later by their config file",
      packageJson: manifest({ scripts: { lint: "biome check" } }),
      rootFiles: ["yarn.lock", ".yarnrc.yml"],
      runs: ["yarn install --immutable", "yarn run lint"],
    },
    {
      name: "Yarn by its declared version",
      packageJson: manifest({ packageManager: "yarn@4.5.0", scripts: { test: "jest" } }),
      rootFiles: ["yarn.lock"],
      runs: ["yarn install --immutable", "yarn run test"],
    },
    {
      name: "no commands when no script fits",
      packageJson: manifest({ scripts: { dev: "vite" } }),
      rootFiles: [],
      runs: null,
    },
    { name: "no commands for unreadable JSON", packageJson: "{", rootFiles: [], runs: null },
    {
      name: "npm when the declared manager is unknown",
      packageJson: manifest({ packageManager: "constructor@1.0.0", scripts: { test: "x" } }),
      rootFiles: [],
      runs: ["npm install", "npm run test"],
    },
  ])("fits the checks to $name", ({ packageJson, rootFiles, runs }) => {
    const commands = starterCheckCommands({ packageJson, rootFiles: new Set(rootFiles) });
    expect(commands?.map((command) => command.run) ?? null).toEqual(runs);
  });

  it("asks for review in the checks file and keeps lint advisory", () => {
    const fitted = factoryStarterFiles({
      packageJson: manifest({ scripts: { test: "jest", lint: "eslint ." } }),
      rootFiles: new Set(),
    }).find((file) => file.path === "checks/project.yaml")!.content;
    expect(fitted).toContain("Review them before the first run");
    expect(fitted).toContain("run: npm run lint\n    timeout: 10 minutes\n    required: false");

    const fallback = factoryStarterFiles({ packageJson: null, rootFiles: new Set() }).find(
      (file) => file.path === "checks/project.yaml",
    )!.content;
    expect(fallback).toContain("run: git show --stat --oneline HEAD");
    expect(fallback).toContain("Replace it with the project's own commands");
  });
});
