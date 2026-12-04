import { describe, expect, it } from "vite-plus/test";

import { checkFactoryDefinition } from "./FactoryDefinition.ts";
import { factoryStarterFiles, starterCheckCommands } from "./factoryStarter.ts";
import { freezeDefinition } from "./run/frozen.ts";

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
  });

  it("offers no check and no check stage to a project that names none", () => {
    const files = factoryStarterFiles({ packageJson: null, rootFiles: new Set(["README.md"]) });
    expect(files.map((file) => file.path)).not.toContain("checks/project.yaml");
    const workflow = files.find((file) => file.path === "workflows/default.yaml")!.content;
    expect(workflow).not.toContain("kind: check");
    expect(workflow).toContain("    verify: before\n    next: [build]");
    expect(workflow).toContain("    criteria: optional\n    next: [verify]");
    expect(files.map((file) => file.content).join("\n")).not.toContain("git show");
  });

  it.each([
    {
      kind: "a site with pages",
      project: { packageJson: manifest({ dependencies: { react: "19" } }), names: [] },
      rules: ["bug-fix", "page-change", "behaviour-change"],
      bug: "[recording, screenshot]",
    },
    {
      kind: "a service with endpoints",
      project: { packageJson: null, names: ["go.mod", "openapi.yaml"] },
      rules: ["bug-fix", "endpoint-change", "behaviour-change"],
      bug: "[request, log]",
    },
    {
      kind: "a command or library",
      project: { packageJson: null, names: ["Cargo.toml"] },
      rules: ["bug-fix", "behaviour-change"],
      bug: "[command-output, test-report]",
    },
  ])("offers an evidence policy fitted to $kind", ({ project, rules, bug }) => {
    const files = factoryStarterFiles({
      packageJson: project.packageJson,
      rootFiles: new Set(),
      rootNames: new Set(project.names),
    });
    const evidence = freezeDefinition(
      files.map((file) => ({ path: file.path, bytes: encoder.encode(file.content) })),
    ).evidence;
    expect(evidence?.map((rule) => rule.name)).toEqual(rules);
    expect(`[${evidence?.[0]?.needs.join(", ")}]`).toBe(bug);
  });

  it("offers the checks it was given with their sources, and lists the ones that failed", () => {
    const files = factoryStarterFiles({
      packageJson: null,
      rootFiles: new Set(["go.mod"]),
      checks: {
        offered: [
          {
            name: "test",
            run: "go vet ./... && go test ./...",
            timeout: "30 minutes",
            source: 'From the CI workflow "CI", job "test"',
          },
        ],
        failed: [
          { name: "lint", source: "From the Makefile's lint target", why: "It exited with 2." },
        ],
        base: "main at 1a2b3c4",
      },
      context: ["README.md"],
    });
    const check = checkFactoryDefinition(
      files.map((file) => ({ path: file.path, bytes: encoder.encode(file.content) })),
      { repositoryHas: (path) => path === "README.md" },
    );
    expect(check.problems).toEqual([]);
    const checks = files.find((file) => file.path === "checks/project.yaml")!.content;
    expect(checks).toContain("passed on main at 1a2b3c4");
    expect(checks).toContain('    run: "go vet ./... && go test ./..."');
    expect(checks).toContain(`    source: "From the CI workflow \\"CI\\", job \\"test\\""`);
    expect(checks).toContain("# - lint (From the Makefile's lint target): It exited with 2.");
    const untried = factoryStarterFiles({
      packageJson: null,
      rootFiles: new Set(["go.mod"]),
      checks: {
        offered: [
          { name: "test", run: "go test ./...", timeout: "30 minutes", source: "From go.mod" },
        ],
        failed: [],
        base: "main at 1a2b3c4",
        tried: false,
      },
    }).find((file) => file.path === "checks/project.yaml")!.content;
    expect(untried).toContain("not tried yet on main at 1a2b3c4");
    expect(files.find((file) => file.path === "factory.yaml")!.content).toContain(
      "context: [README.md]",
    );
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
      name: "Yarn found by its lockfile",
      packageJson: manifest({ scripts: { lint: "biome check" } }),
      rootFiles: ["yarn.lock"],
      runs: ["yarn install --frozen-lockfile", "yarn run lint"],
    },
    {
      name: "Yarn 4 by its declared version",
      packageJson: manifest({ packageManager: "yarn@4.5.0", scripts: { test: "jest" } }),
      rootFiles: ["yarn.lock"],
      runs: ["yarn install --frozen-lockfile", "yarn run test"],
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

  const integration = manifest({
    scripts: { test: "vitest run", "test:integration": "vitest -c it" },
  });

  it.each([
    {
      name: "a Postgres URL in .env.example, as its own container",
      texts: {
        ".env.example": "PORT=3000\nDATABASE_URL=postgresql://app:secret@localhost:5433/shop\n",
      },
      start: "docker start factory-shop-postgres-5433 ||",
      env: { DATABASE_URL: "postgresql://app:secret@localhost:5433/shop" },
    },
    {
      name: "a compose service running Postgres, with the URL built from it",
      texts: {
        "compose.yaml": [
          "services:",
          "  db:",
          "    image: postgres:16",
          "    ports: ['5434:5432']",
          "    environment:",
          "      POSTGRES_USER: shop",
          "      POSTGRES_PASSWORD: pw",
          "",
        ].join("\n"),
      },
      start:
        "docker compose -f compose.yaml -p factory-shop up -d --wait db && until docker compose -f compose.yaml -p factory-shop exec -T db pg_isready -q",
      env: { DATABASE_URL: "postgresql://shop:pw@localhost:5434/shop" },
    },
    {
      name: "a compose service whose environment is a list",
      texts: {
        "docker-compose.yml": [
          "services:",
          "  postgres:",
          "    image: docker.io/library/postgres:17",
          "    ports: ['127.0.0.1:5435:5432']",
          "    environment:",
          "      - POSTGRES_USER=app",
          "      - POSTGRES_PASSWORD=secret",
          "      - POSTGRES_DB=orders",
          "",
        ].join("\n"),
      },
      start: "docker compose -f docker-compose.yml -p factory-shop up -d --wait postgres",
      env: { DATABASE_URL: "postgresql://app:secret@localhost:5435/orders" },
    },
  ])("starts the database integration tests need from $name", ({ texts, start, env }) => {
    const project = {
      packageJson: integration,
      rootFiles: new Set(Object.keys(texts)),
      texts: new Map(Object.entries(texts)),
      services: true,
      key: "shop",
    };
    const commands = starterCheckCommands(project)!;
    const names = commands.map((command) => command.name);
    expect(names).toEqual(["install", "tests", "database", "integration-tests"]);
    expect(commands[2]!.run).toContain(start);
    expect(commands[3]).toMatchObject({ run: "npm run test:integration", env });
    // The written file loads, and reads back the same commands and variables.
    const files = factoryStarterFiles(project);
    const check = checkFactoryDefinition(
      files.map((file) => ({ path: file.path, bytes: encoder.encode(file.content) })),
      { repositoryHas: () => true },
    );
    expect(check.problems).toEqual([]);
    const frozen = freezeDefinition(
      files.map((file) => ({ path: file.path, bytes: encoder.encode(file.content) })),
    );
    expect(frozen.checks.project?.map((command) => command.run)).toEqual(
      commands.map((command) => command.run),
    );
    expect(frozen.checks.project?.[3]?.env).toEqual(env);
  });

  it("never writes a compose service name that is not a plain name into a command", () => {
    const commands = starterCheckCommands({
      packageJson: integration,
      rootFiles: new Set(["compose.yaml"]),
      texts: new Map([
        ["compose.yaml", "services:\n  'db;touch /tmp/owned':\n    image: postgres:16\n"],
      ]),
      services: true,
    });
    expect(commands?.map((command) => command.name)).toEqual(["install", "tests"]);
  });

  it.each([
    {
      name: "long-form ports",
      service: "    ports:\n      - target: 5432\n        published: 5436\n",
      port: 5436,
    },
    { name: "the host's network", service: "    network_mode: host\n", port: 5432 },
  ])("reads a compose Postgres published through $name", ({ service, port }) => {
    const commands = starterCheckCommands({
      packageJson: integration,
      rootFiles: new Set(["compose.yaml"]),
      texts: new Map([["compose.yaml", `services:\n  db:\n    image: postgres:17\n${service}`]]),
      services: true,
      key: "shop",
    });
    expect(commands?.[3]?.env).toEqual({
      DATABASE_URL: `postgresql://postgres:postgres@localhost:${port}/postgres`,
    });
    expect(commands?.[2]?.run).toContain("pg_isready -q -h 127.0.0.1");
  });

  it("leaves integration tests out where the instance cannot start services, or nothing shows a database", () => {
    const texts = new Map([[".env.example", "DATABASE_URL=postgresql://localhost/shop\n"]]);
    const unsealed = starterCheckCommands({
      packageJson: integration,
      rootFiles: new Set(),
      texts,
      services: false,
    });
    expect(unsealed?.map((command) => command.name)).toEqual(["install", "tests"]);
    const remote = starterCheckCommands({
      packageJson: integration,
      rootFiles: new Set(),
      texts: new Map([[".env.example", "DATABASE_URL=postgresql://db.internal/shop\n"]]),
      services: true,
    });
    expect(remote?.map((command) => command.name)).toEqual(["install", "tests"]);
  });

  it("asks for full access, lists only removed tools, and names a fixer", () => {
    const files = factoryStarterFiles({ packageJson: null, rootFiles: new Set() });
    const text = (path: string) => files.find((file) => file.path === path)!.content;
    expect(text("factory.yaml")).toContain("maxRuntimeMode: full-access");
    for (const file of files.filter((entry) => entry.path.startsWith("agents/")))
      expect(file.content).not.toMatch(/^tools:/m);
    // The reviewer runs anything; the engine refuses its edits and commits (D42).
    expect(text("agents/reviewer.md")).not.toContain("disallowedTools");
    expect(text("workflows/default.yaml")).toContain("review: true");
    expect(text("agents/builder.md")).not.toContain("runtimeMode");
    const frozen = freezeDefinition(
      files.map((file) => ({ path: file.path, bytes: encoder.encode(file.content) })),
    );
    expect(frozen.maxRuntimeMode).toBe("full-access");
    expect(frozen.agents.fixer?.interactionMode).toBe("default");
  });

  it("asks for review in the checks file and keeps lint advisory", () => {
    const fitted = factoryStarterFiles({
      packageJson: manifest({ scripts: { test: "jest", lint: "eslint ." } }),
      rootFiles: new Set(),
    }).find((file) => file.path === "checks/project.yaml")!.content;
    expect(fitted).toContain("Review them before the first run");
    expect(fitted).toContain(
      "run: npm run lint\n    timeout: 10 minutes\n    source: From the package.json scripts\n    required: false",
    );
  });
});
