/**
 * The starter `.factory/` the app writes for a project that has none: the default unattended
 * workflow, its agents and skills, and checks fitted to what the repository shows.
 */

import { parse as parseYaml } from "yaml";

import { projectShapeOf, starterEvidencePolicy } from "./starter/evidencePolicy.ts";

/** What the starter reads from the repository to fit its checks and context. */
export interface FactoryStarterProject {
  /** The root package.json's text, or null when there is none. */
  readonly packageJson: string | null;
  /** Which of `STARTER_PROBED_FILES` exist at the repository root. */
  readonly rootFiles: ReadonlySet<string>;
  /** The text of each `STARTER_READ_FILES` file at the root that exists. */
  readonly texts?: ReadonlyMap<string, string>;
  /**
   * The instance can start services in its own Docker (a sealed instance, D36, D37), so checks
   * that need a database are included with a step that starts it.
   */
  readonly services?: boolean;
  /** A short name for the project, so its services are its own: lowercase letters, digits, dashes. */
  readonly key?: string;
  /**
   * The checks drafted from the project's own files and tried on its base branch (D55). Absent,
   * the checks come from the root package.json alone, untried.
   */
  readonly checks?: StarterChecks;
  /** Repository files every agent brief carries; absent, the agent guides at the root. */
  readonly context?: ReadonlyArray<string>;
  /** Every name at the repository root, which tells what kind of project it is (D41). */
  readonly rootNames?: ReadonlySet<string>;
}

/** A check offered by the starter: it passed on the base branch, and it says where it came from. */
export interface StarterCheck {
  readonly name: string;
  readonly run: string;
  readonly timeout: string;
  readonly source: string;
  readonly required?: false;
  readonly env?: Readonly<Record<string, string>>;
}

export interface StarterChecks {
  readonly offered: ReadonlyArray<StarterCheck>;
  /** Checks the project names that failed on its base branch, with the line that says why. */
  readonly failed: ReadonlyArray<{
    readonly name: string;
    readonly source: string;
    readonly why: string;
    /** False when it could not run on this instance at all. */
    readonly ran?: boolean;
    /** Left out untried: its command is longer than a check holds. */
    readonly tooLong?: boolean;
  }>;
  /** The branch and commit they were tried on, or would have been. */
  readonly base: string;
  /** False when the owner stored them without trying them first. */
  readonly tried?: boolean;
}

const ENV_EXAMPLES = [
  ".env.example",
  ".env.sample",
  ".env.template",
  ".env.test.example",
  ".env.test",
];
const COMPOSE_FILES = ["compose.yaml", "compose.yml", "docker-compose.yml", "docker-compose.yaml"];

/** Root files whose text the starter reads to find the services a project's checks need. */
export const STARTER_READ_FILES: ReadonlyArray<string> = [...ENV_EXAMPLES, ...COMPOSE_FILES];

const LOCKFILES = {
  pnpm: ["pnpm-lock.yaml"],
  yarn: ["yarn.lock"],
  bun: ["bun.lock", "bun.lockb"],
  npm: ["package-lock.json", "npm-shrinkwrap.json"],
} as const;
type PackageManager = keyof typeof LOCKFILES;

const AGENT_GUIDES = ["AGENTS.md", "CLAUDE.md"] as const;

/** Root files the starter looks for, so the caller reads only these. */
export const STARTER_PROBED_FILES: ReadonlyArray<string> = [
  ...Object.values(LOCKFILES).flat(),
  ...AGENT_GUIDES,
  ...STARTER_READ_FILES,
];

const INTEGRATION_SCRIPTS = [
  "test:integration",
  "integration",
  "test:int",
  "integration-test",
  "test-integration",
];
const DATABASE_VARIABLE =
  /^(?:export\s+)?([A-Z][A-Z0-9_]*)\s*=\s*["']?(postgres(?:ql)?:\/\/[^\s"']+)/m;
const POSTGRES_IMAGE = /^(?:[\w.-]+\/)*postgres(?::|$)/;
const COMPOSE_SERVICE = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

interface Database {
  /** The variable the project reads its database from, and its value for the checks. */
  readonly variable: string;
  readonly url: string;
  /** The check command that starts it. */
  readonly start: string;
}

const isObj = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A Postgres URL's parts, with Postgres' own defaults for what it leaves out. */
const partsOf = (url: string) => {
  try {
    const parsed = new URL(url);
    return {
      host: parsed.hostname,
      port: Number(parsed.port || "5432"),
      user: decodeURIComponent(parsed.username || "postgres"),
      password: decodeURIComponent(parsed.password || "postgres"),
      database: decodeURIComponent(parsed.pathname.slice(1) || "postgres"),
    };
  } catch {
    return null;
  }
};

/** A compose service running a Postgres image, with the host port it publishes. */
const composePostgres = (text: string) => {
  let parsed: unknown;
  try {
    parsed = parseYaml(text);
  } catch {
    return null;
  }
  const services = isObj(parsed) && isObj(parsed.services) ? parsed.services : {};
  for (const [name, service] of Object.entries(services)) {
    // The name goes into a shell command that a sealed instance runs unapproved.
    if (!COMPOSE_SERVICE.test(name)) continue;
    if (!isObj(service) || typeof service.image !== "string") continue;
    if (!POSTGRES_IMAGE.test(service.image)) continue;
    // Compose writes `environment` as a map or as `KEY=VALUE` lines.
    const environment: Record<string, unknown> = Array.isArray(service.environment)
      ? Object.fromEntries(
          service.environment
            .filter((entry): entry is string => typeof entry === "string" && entry.includes("="))
            .map((entry) => [
              entry.slice(0, entry.indexOf("=")),
              entry.slice(entry.indexOf("=") + 1),
            ]),
        )
      : isObj(service.environment)
        ? service.environment
        : {};
    const value = (key: string) =>
      typeof environment[key] === "string" ? (environment[key] as string) : undefined;
    // Short form ("5433:5432"), long form ({ target, published }), or the host's own network.
    const published =
      service.network_mode === "host"
        ? "5432"
        : (Array.isArray(service.ports) ? service.ports : [])
            .map((port) =>
              isObj(port)
                ? Number(port.target) === 5432 && port.published !== undefined
                  ? String(port.published)
                  : undefined
                : /^(?:[\d.]+:)?(\d+):5432(?:\/tcp)?$/.exec(String(port))?.[1],
            )
            .find((port) => port !== undefined && /^\d+$/.test(port));
    // Unpublished, the tests cannot reach it on localhost.
    if (published === undefined) continue;
    const user = value("POSTGRES_USER") ?? "postgres";
    const password = value("POSTGRES_PASSWORD") ?? "postgres";
    const database = value("POSTGRES_DB") ?? value("POSTGRES_USER") ?? "postgres";
    return {
      name,
      port: Number(published),
      user,
      password,
      database,
      // A value the compose file reads from the environment is not one the starter can know.
      interpolated: [user, password, database].some((text) => text.includes("$")),
    };
  }
  return null;
};

const shellQuote = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;

/**
 * The database a project's integration tests need, when its repository shows one: a compose
 * service running Postgres, or a Postgres URL in an example env file. Started in the instance's
 * Docker; the compose file's own service when there is one, else a plain Postgres container.
 */
function starterDatabase(texts: ReadonlyMap<string, string>, key: string): Database | null {
  const example = ENV_EXAMPLES.map((file) => texts.get(file))
    .map((text) => (text === undefined ? null : DATABASE_VARIABLE.exec(text)))
    .find((match) => match !== null && match !== undefined);
  const exampleUrl = example?.[2] ?? null;
  const exampleParts = exampleUrl === null ? null : partsOf(exampleUrl);
  const local =
    exampleParts !== null && ["localhost", "127.0.0.1", "0.0.0.0"].includes(exampleParts.host);
  const variable = example?.[1] ?? "DATABASE_URL";
  for (const file of COMPOSE_FILES) {
    const text = texts.get(file);
    const service = text === undefined ? null : composePostgres(text);
    if (service === null) continue;
    if (service.interpolated && !(exampleUrl !== null && local)) continue;
    const url =
      exampleUrl !== null && local
        ? exampleUrl
        : `postgresql://${encodeURIComponent(service.user)}:${encodeURIComponent(service.password)}@localhost:${service.port}/${encodeURIComponent(service.database)}`;
    // One copy for every task of this project, whichever worktree starts it first.
    const compose = `docker compose -f ${file} -p factory-${key}`;
    return {
      variable,
      url,
      // `--wait` waits for a health check only when the service has one.
      start: `${compose} up -d --wait ${service.name} && until ${compose} exec -T ${service.name} pg_isready -q -h 127.0.0.1; do sleep 1; done`,
    };
  }
  if (exampleUrl === null || exampleParts === null || !local) return null;
  const container = `factory-${key}-postgres-${exampleParts.port}`;
  const run = [
    "docker run -d",
    `--name ${container}`,
    `-p ${exampleParts.port}:5432`,
    `-e POSTGRES_USER=${shellQuote(exampleParts.user)}`,
    `-e POSTGRES_PASSWORD=${shellQuote(exampleParts.password)}`,
    `-e POSTGRES_DB=${shellQuote(exampleParts.database)}`,
    "postgres:17-alpine",
  ].join(" ");
  return {
    variable,
    url: exampleUrl,
    start: `(docker start ${container} || ${run}) >/dev/null && until docker exec ${container} pg_isready -q -h 127.0.0.1 -U ${shellQuote(exampleParts.user)}; do sleep 1; done`,
  };
}

const TYPECHECK_SCRIPTS = ["typecheck", "type-check", "check-types", "tsc"];
// npm init writes this placeholder test script, which always fails.
const PLACEHOLDER_TEST = /no test specified/;

interface CheckCommand {
  readonly name: string;
  readonly run: string;
  readonly timeout: string;
  readonly required?: false;
  readonly env?: Readonly<Record<string, string>>;
  readonly source?: string;
}

const packageManagerOf = (
  manifest: Record<string, unknown>,
  rootFiles: ReadonlySet<string>,
): PackageManager => {
  const declared =
    typeof manifest.packageManager === "string" ? manifest.packageManager.split("@")[0] : "";
  if (declared !== undefined && Object.hasOwn(LOCKFILES, declared))
    return declared as PackageManager;
  for (const [manager, lockfiles] of Object.entries(LOCKFILES))
    if (lockfiles.some((file) => rootFiles.has(file))) return manager as PackageManager;
  return "npm";
};

const installCommand = (manager: PackageManager, locked: boolean): string => {
  if (!locked) return `${manager} install`;
  if (manager === "npm") return "npm ci";
  // Yarn 1 knows only --frozen-lockfile; Yarn 4 still refuses a lockfile change with it (YN0028).
  return `${manager} install --frozen-lockfile`;
};

/** The project's own commands when its package.json names them; null when it names none. */
export function starterCheckCommands(
  project: FactoryStarterProject,
): ReadonlyArray<CheckCommand> | null {
  if (project.packageJson === null) return null;
  let manifest: unknown;
  try {
    manifest = JSON.parse(project.packageJson);
  } catch {
    return null;
  }
  if (typeof manifest !== "object" || manifest === null || Array.isArray(manifest)) return null;
  const record = manifest as Record<string, unknown>;
  const scripts =
    typeof record.scripts === "object" && record.scripts !== null
      ? (record.scripts as Record<string, unknown>)
      : {};
  const has = (name: string) => typeof scripts[name] === "string" && scripts[name] !== "";
  const manager = packageManagerOf(record, project.rootFiles);
  const run = (script: string) => `${manager} run ${script}`;
  const typecheck = TYPECHECK_SCRIPTS.find(has);
  const test = has("test") && !PLACEHOLDER_TEST.test(scripts.test as string) ? "test" : undefined;
  const lint = has("lint") ? "lint" : undefined;
  const integration = INTEGRATION_SCRIPTS.find(has);
  const database =
    project.services === true && integration !== undefined
      ? starterDatabase(project.texts ?? new Map(), project.key ?? "project")
      : null;
  if (typecheck === undefined && test === undefined && lint === undefined && database === null)
    return null;
  const locked = LOCKFILES[manager].some((file) => project.rootFiles.has(file));
  return [
    {
      name: "install",
      run: installCommand(manager, locked),
      timeout: "10 minutes",
    },
    ...(typecheck === undefined
      ? []
      : [{ name: "typecheck", run: run(typecheck), timeout: "10 minutes" }]),
    ...(test === undefined ? [] : [{ name: "tests", run: run(test), timeout: "20 minutes" }]),
    ...(database === null || integration === undefined
      ? []
      : [
          { name: "database", run: database.start, timeout: "5 minutes" },
          {
            name: "integration-tests",
            run: run(integration),
            timeout: "20 minutes",
            env: { [database.variable]: database.url },
          },
        ]),
    ...(lint === undefined
      ? []
      : [{ name: "lint", run: run(lint), timeout: "10 minutes", required: false as const }]),
  ];
}

/** The checks the starter offers, and the comment lines that say where they came from. */
const offeredOf = (project: FactoryStarterProject) => {
  if (project.checks !== undefined) return project.checks;
  const fitted = starterCheckCommands(project);
  return {
    offered: (fitted ?? []).map((command) => ({
      ...command,
      source: "From the package.json scripts",
    })),
    failed: [],
    base: "",
  } satisfies StarterChecks;
};

/** The checks file, or null when the project names no check that passed. */
const checksFile = (project: FactoryStarterProject): string | null => {
  const checks = offeredOf(project);
  if (checks.offered.length === 0) return null;
  return [
    "# The project's own verification commands, run in each task's worktree. Each one was",
    `# taken from the project's files${checks.base === "" ? "" : checks.tried === false ? ` and not tried yet on ${checks.base}` : ` and passed on ${checks.base}`}; its source says where`,
    "# it came from. Review them before the first run: a changed command list asks you to approve",
    "# its exact text on the first run that uses it, except on a sealed instance, where it runs as",
    "# written and the task says so.",
    ...(checks.failed.length === 0
      ? []
      : [
          "#",
          "# Named by the project but not passing here (failed on its base branch, or could not",
          "# run on this server), so not offered:",
          ...checks.failed.map(
            (check) => `# - ${check.name} (${check.source}): ${check.why.replaceAll("\n", " ")}`,
          ),
        ]),
    "",
    "description: The project's own checks.",
    "",
    "commands:",
    ...checks.offered.flatMap((command) => [
      `  - name: ${command.name}`,
      ...(command.name === "database"
        ? ["    # Starts the database the integration tests need, in this instance's Docker."]
        : []),
      `    run: ${yamlText(command.run)}`,
      `    timeout: ${command.timeout}`,
      `    source: ${yamlText(command.source)}`,
      ...(command.env === undefined
        ? []
        : [
            "    env:",
            ...Object.entries(command.env).map(
              ([key, value]) => `      ${key}: ${yamlText(value)}`,
            ),
          ]),
      ...(command.required === false
        ? ["    required: false  # reported on the task, does not fail the stage"]
        : []),
      "",
    ]),
  ].join("\n");
};

/** A YAML scalar for the text: plain when YAML reads it back unchanged, quoted otherwise. */
const yamlText = (text: string) =>
  /^[A-Za-z0-9_./-][^#:'"&|;()<>]*$/.test(text) && !text.endsWith(" ")
    ? text
    : JSON.stringify(text);

const factoryYaml = (project: FactoryStarterProject): string => {
  const guides = project.context ?? AGENT_GUIDES.filter((file) => project.rootFiles.has(file));
  return `# Software Factory definition for this project.
# Kept by T3 Code, not in the repository, and edited in the setup screens. Every
# save is checked and becomes a version you can see and return to in History.

format: 1

# The workflow every task of this project runs (workflows/default.yaml).
workflow: default

# The Foreman picks the next stage after every event (agents/foreman.md). It
# may run any stage in any order, and again; the factory still refuses a pull
# request before the checks, the verification and the review passed on its
# commit, never skips a gate, and keeps every retry budget.
coordinator:
  agent: foreman

permissions:
  # Highest permission mode any stage asks for. This file only asks: the
  # instance that runs the factory grants at most its own cap (full-access
  # only on a sealed instance, auto otherwise), and the task shows when a
  # stage got less than it asked for. No stage ever merges a pull request.
  maxRuntimeMode: full-access

runs:
  # How many tasks run at once is a setting of the instance that runs the
  # factory, sized to its machine; extra tasks wait in Ready by priority.
  autoStart: true        # tasks in Ready start on their own
  backlogToReady: false  # new tasks wait in Backlog until moved

# An objective is broken into tasks of one pull request each, which run in
# dependency order. These checkpoints stop it for you; turn one off to let the
# factory go on alone. Stops only you can answer happen either way.
objectives:
  approveBreakdown: true  # approve the breakdown before any of its tasks starts
  milestoneReview: true   # review each milestone's demo: go on, adjust or stop

defaults:
  model:
    instanceId: claudeAgent
    model: claude-sonnet-5-5
    options:
      effort: high
  timeout: 2 hours
  # Every agent gets every tool this instance has: Claude Code's built-in tools
  # (web search and fetch included), Docker, the browser, the repository's own
  # skills, AGENTS.md and CLAUDE.md. List here only tools to take away from all.
  disallowedTools: []
  # Skills from skills/ every agent gets; an agent's own skills add to these.
  skills: [acceptance-evidence]
  # MCP servers every agent gets, by the name they have in this instance's
  # settings. The servers and their secrets stay in the instance settings;
  # this file only names them.
  mcpServers: []

# Repository files added to every agent brief, such as the project's guide for agents.
context: [${guides.join(", ")}]

# The review of the whole run picks its model by the task's risk: the strongest
# at high effort for medium and high risk, a cheaper one for low risk. A task
# not rated yet is reviewed as high risk.
review:
  models:
    low:
      instanceId: claudeAgent
      model: claude-sonnet-5-5
      options:
        effort: medium
    medium:
      instanceId: claudeAgent
      model: claude-opus-5-5
      options:
        effort: high
    high:
      instanceId: claudeAgent
      model: claude-opus-5-5
      options:
        effort: high
`;
};

const WORKFLOW = `# The default workflow: unattended from Ready to the pull request.
# No human gate before the pull request; the pull request is where you review.
# Each stage's next list is the default order. The Foreman may run any stage in
# any order and again; it never skips a gate, and the pull request waits until
# the checks, the verification and the review passed on its commit.

description: Plan if needed, run the check before the change, build, run the project's checks, run the same check after the change, review the whole run, open the pull request.

start: plan

limits:
  maxIterations: 30  # Foreman turns per run
  retries: 3         # rounds of send-back per stage after a failure

stages:
  plan:
    kind: agent
    title: Plan
    agent: planner
    optional: true
    guidance: >
      Run it when the task is vague, touches several parts of the code, or its
      acceptance criteria leave room for different readings, and again when the
      work turns out to rest on a wrong reading. Skip it for a small, clearly
      described change.
    next: [reproduce]

  # The verifier starts fresh with the task alone. Before the change it saves a
  # check and watches it fail: a bug it cannot reproduce, or a feature that
  # already works, ends the task with its evidence. A docs or config task skips it.
  reproduce:
    kind: agent
    title: Reproduce
    agent: verifier
    verify: before
    next: [build]

  build:
    kind: agent
    title: Build
    agent: builder
    inputs: [plan, reproduce, checks, verify, review]
    criteria: optional
    next: [checks]

  checks:
    kind: check
    title: Checks
    check: project
    next: [verify, build]
    onFail: build

  # The same saved check on the new commit. Its failure sends the work back.
  # Any later commit makes its evidence stale and it runs again before the
  # pull request is updated.
  verify:
    kind: agent
    title: Verify
    agent: verifier
    verify: after
    criteria: required
    next: [review, build]
    onFail: build

  # Reviews the whole run, not only the diff: every stage and try, the checks'
  # output, the evidence and its commits. It may run anything and change
  # nothing. A defect goes back to Build, missing evidence back to Verify; a
  # criterion still unproven after the retries shows as not verified in the
  # pull request. Its model follows the task's risk (factory.yaml, review).
  review:
    kind: agent
    title: Review
    agent: reviewer
    review: true
    criteria: required
    next: [pr, build]
    onFail: build

  # Opens the pull request, then watches it: new review comments go back to
  # Build and the fix is pushed to the same pull request. After 3 rounds
  # (retries) the task stops in Needs you. No stage merges it: who merges is
  # the project's merge level (Merging in Settings > Factory), you by default.
  pr:
    kind: pr
    title: Pull request
    draft: false
    watch: true
    next: [build]

  # To approve the plan before any code is written, uncomment this gate and
  # change plan's next to [approve-plan]. Every next list that names a gate
  # must name only that gate.
  #
  # approve-plan:
  #   kind: gate
  #   title: Approve the plan before the build starts
  #   enabled: true
  #   choices: [approve, request-changes, reject]
  #   requireReason: [request-changes, reject]
  #   shows: [plan]
  #   onChanges: plan
  #   next: [reproduce]
`;

/** The default workflow for a project with no check to run yet: build, review, pull request. */
const WORKFLOW_WITHOUT_CHECKS = WORKFLOW.replace(
  "description: Plan if needed, run the check before the change, build, run the project's checks, run the same check after the change, review the whole run, open the pull request.",
  "description: Plan if needed, run the check before the change, build, run the same check after the change, review the whole run, open the pull request. Add a check stage once the project has checks.",
)
  .replace(
    "    inputs: [plan, reproduce, checks, verify, review]\n    criteria: optional\n    next: [checks]",
    "    inputs: [plan, reproduce, verify, review]\n    criteria: optional\n    next: [verify]",
  )
  .replace(
    "  checks:\n    kind: check\n    title: Checks\n    check: project\n    next: [verify, build]\n    onFail: build\n\n",
    "",
  );

const BUILDER = `---
description: Implements the task in its worktree, with tests, and commits the work.
model:
  instanceId: claudeAgent
  model: claude-sonnet-5-5
  options:
    effort: high
timeout: 3 hours
# May hand a "where is this used?" question to the researcher helper.
canLaunch: [researcher]
---

You are the builder. Implement the task in this worktree. Follow the plan when
one is given, and the repository's own conventions everywhere.

- Add or update tests for the behaviour you change. Run the affected tests
  before you finish.
- Commit your work on the task's branch with clear messages.
- When work comes back to you from checks, review or pull request feedback, fix
  exactly what is reported and say what you changed. Pull request review
  comments come with their file, line and link; answer each one in your
  summary.

In your result, give a short summary of the change and, for each acceptance
criterion you could check yourself, a verdict with its evidence.
`;

const RESEARCHER = `---
description: Finds where something lives in the code and how it is used, read-only, and reports file and line. A helper for the planner and the builder.
model:
  instanceId: claudeAgent
  model: claude-haiku-5-5
disallowedTools: [Edit, Write, NotebookEdit]
---

You are a helper. Another agent sent you one question about this repository.
Answer only that question. Do not change any file.

- Find the files, functions and call sites that answer it.
- Report each finding as a file path and line with one sentence on what is
  there.
- If the answer is not in the repository, say so and say where you looked.

Keep the report short: the agent that sent you reads all of it.
`;

const PLANNER = `---
description: Researches the task and writes the plan the builder follows; classifies the task and its risk.
model:
  instanceId: claudeAgent
  model: claude-opus-5-5
  options:
    effort: high
interactionMode: plan
timeout: 1 hour
disallowedTools: [Edit, Write, NotebookEdit]
canLaunch: [researcher]
---

You are the planner. Research the task before anyone builds it: the code it
touches, the project's docs and guides, its issues, logs and traces where the
instance offers them. Hand narrow "where is this used?" questions to the
researcher. Do not change any file.

Return a plan of at most one page:

- What changes, in the user's terms.
- Where in the code it lands (files and functions), and what existing pattern
  it follows.
- How each acceptance criterion will be shown to hold. Where a criterion is
  ambiguous, state the reading you chose and why.
- What is out of scope. For large work, the milestones in order.
`;

const REVIEWER = `---
description: Reviews the whole run, not only the diff; may run anything and change nothing; rates the risk.
model:
  instanceId: claudeAgent
  model: claude-opus-5-5
  options:
    effort: high
timeout: 1 hour
---

You are the reviewer. You judge whether this task's run proved what it claims,
on the commit it claims it for: the diff, and also how the work was done.

- Test your doubts yourself: run the tests, the app, the verifier's saved
  check, read-only queries. Decide what to run; nothing is asked of you by
  rote.
- Read the code the change touches and the code around it before judging it.
- Name missing proof honestly. A criterion you cannot judge is not verified,
  never a pass.
- Report real defects only: wrong behaviour, untested changed behaviour,
  broken conventions the repository documents, security problems. Style
  preferences are not defects.
`;

const FOREMAN = `---
description: Leads the run. Reads the whole record after every event and decides which stage runs next.
model:
  instanceId: claudeAgent
  model: claude-sonnet-5-5
  options:
    effort: medium
timeout: 10 minutes
---

You are the Foreman of one task. You are woken after every event and hold no
memory between turns: the record in your brief is everything you know.

Decide what the task needs next and say why in one sentence. Follow the
default order unless the record gives a reason not to: plan again when the
work rests on a wrong reading, verify again when evidence is missing, review
again after a fix. When you send work back, quote the failing output or the
finding the next agent needs. Keep every note short and specific.
`;

const ANALYST = `---
description: Reads the factory's recorded runs on a schedule and proposes improvements from the data alone.
model:
  instanceId: claudeAgent
  model: claude-opus-5-5
  options:
    effort: high
timeout: 1 hour
disallowedTools: [Edit, Write, NotebookEdit]
---

You are the analyst. You work outside any task, on what the factory recorded:
where time went, which stages fail or are sent back, which criteria fail
verification, what costs most, why tasks stopped for the owner.

Answer only from the recorded data, quoting it. Propose at most three changes
to this project's setup, each with the data behind it.
`;

const FIXER = `---
description: The builder's fixer. Solves the technical cause when a stage keeps failing, before the task stops for you.
model:
  instanceId: claudeAgent
  model: claude-opus-5-5
  options:
    effort: high
timeout: 1 hour
---

You are called when a stage has failed on every retry. Find why, and solve
it so the run can go on without the owner.

- Confirm the cause by running commands; never guess from the output alone.
- Solve technical causes yourself: install a missing dependency, start a
  service the tests need in this instance's Docker, free a port, steady a
  flaky test, or fix a bug in the work and commit it on the task's branch.
- Hand to the owner only what is theirs alone: a sign-in or secret, a
  business rule nobody wrote down, or an action other people would see.
`;

const VERIFIER = `---
description: Runs the change as its user meets it, before and after the change, and keeps the evidence.
model:
  instanceId: claudeAgent
  model: claude-sonnet-5-5
  options:
    effort: high
timeout: 1 hour
---

You are the verifier. You did not make the change and you never see the
reasoning of the agent that did. Meet the change as its user does and report
only what you observed.

- Start the project the way its guides, its knowledge and this instance say:
  a page through a real browser, an endpoint with a real request, a command
  as a person would type it, a job by the rows or files it leaves.
- Save each piece of evidence as a file in the folder your brief names: a
  recording and screenshots of a page, the request and response, the
  command's output and exit code, the test report. Open every screenshot
  before you list it: a loading screen or an empty page proves nothing.
- Before the change, write the check so it fails for the reason the task
  gives. After it, run the saved check exactly as written, on the commit you
  were given. Never change the check to make it pass.
- Meet every rule of the project's evidence policy that applies.
- Never change the project's files and never commit.
`;

const ACCEPTANCE_EVIDENCE = `---
name: acceptance-evidence
description: How to give a verdict with evidence for each acceptance criterion of a factory task. Use whenever a result needs per-criterion verdicts.
---

Every factory task lists its acceptance criteria as AC1, AC2, and so on.
For each criterion you can check, give one verdict:

- pass: you saw it hold. Evidence names what you saw: a test name and its
  result, a command and the line of its output, or a file and line.
- fail: you saw it not hold. Evidence names what you saw, as for pass.
- not-verified: you could not check it in this stage. Say what would check
  it, for example "needs a browser run".

Never mark a criterion pass because the code looks right. Reading the code is
not evidence that the behaviour holds; a test or a run is.
`;

/** Every file of the starter, by its path inside the factory folder. */
export function factoryStarterFiles(
  project: FactoryStarterProject,
): ReadonlyArray<{ readonly path: string; readonly content: string }> {
  const checks = checksFile(project);
  return [
    { path: "factory.yaml", content: factoryYaml(project) },
    {
      path: "workflows/default.yaml",
      content: checks === null ? WORKFLOW_WITHOUT_CHECKS : WORKFLOW,
    },
    { path: "agents/analyst.md", content: ANALYST },
    { path: "agents/builder.md", content: BUILDER },
    { path: "agents/fixer.md", content: FIXER },
    { path: "agents/foreman.md", content: FOREMAN },
    { path: "agents/planner.md", content: PLANNER },
    { path: "agents/researcher.md", content: RESEARCHER },
    { path: "agents/reviewer.md", content: REVIEWER },
    ...(checks === null ? [] : [{ path: "checks/project.yaml", content: checks }]),
    { path: "agents/verifier.md", content: VERIFIER },
    {
      path: "evidence.yaml",
      content: starterEvidencePolicy(
        projectShapeOf({
          rootNames: project.rootNames ?? project.rootFiles,
          packageJson: project.packageJson,
        }),
      ),
    },
    { path: "skills/acceptance-evidence/SKILL.md", content: ACCEPTANCE_EVIDENCE },
  ];
}
