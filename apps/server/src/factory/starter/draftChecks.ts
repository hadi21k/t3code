/**
 * Checks drafted from what a project says about itself (D55): its CI workflows first, then its
 * build files, for any stack. Each check names where it came from, in words, and the tool and
 * Docker image it needs, so an instance without that tool runs it in Docker (D37) instead of
 * anything being installed into the project.
 */

import {
  factoryDockerRun as inDocker,
  isFactoryDockerImage,
} from "@t3tools/shared/factorySetupFile";
import { parse as parseYaml } from "yaml";

/** What the starter read from the project's base branch. */
export interface ProjectFacts {
  /** Names at the repository root, files and folders. */
  readonly rootNames: ReadonlySet<string>;
  /** The text of each file read, by its path from the root. */
  readonly texts: ReadonlyMap<string, string>;
}

export interface DraftCheck {
  readonly name: string;
  /** The command as the project runs it, before any Docker wrapping. */
  readonly run: string;
  readonly timeout: string;
  /** Where it came from, in words people read. */
  readonly source: string;
  /** The program the command needs, or null when a shell is enough. */
  readonly tool: string | null;
  /** The image that has the tool, for an instance that lacks it. */
  readonly image: string | null;
}

/** CI files the starter reads, besides every file in `.github/workflows/`. */
export const CI_FILES = [".gitlab-ci.yml"];
export const WORKFLOWS_FOLDER = ".github/workflows";

/** Build and toolchain files the starter reads at the root, for any stack. */
export const BUILD_FILES = [
  "go.mod",
  "Cargo.toml",
  "Cargo.lock",
  "rust-toolchain",
  "rust-toolchain.toml",
  "pyproject.toml",
  "setup.py",
  "setup.cfg",
  "requirements.txt",
  "requirements-dev.txt",
  "requirements_dev.txt",
  "pom.xml",
  "mvnw",
  "build.gradle",
  "build.gradle.kts",
  "gradlew",
  "global.json",
  "Gemfile",
  ".ruby-version",
  "Rakefile",
  "composer.json",
  "Makefile",
  ".python-version",
];

const MAX_CHECKS = 8;

const isObj = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const parse = (text: string): unknown => {
  try {
    return parseYaml(text);
  } catch {
    return null;
  }
};

const slug = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40) || "check";

/** A check name the setup format takes: a lowercase letter, then letters, digits and dashes. */
const nameOf = (text: string) => {
  const name = slug(text);
  return /^[a-z]/.test(name) ? name : `check-${name}`.slice(0, 40);
};

/** Versions a CI job asks its setup actions for, by tool. */
interface Toolchain {
  go?: string | undefined;
  python?: string | undefined;
  java?: string | undefined;
  dotnet?: string | undefined;
  node?: string | undefined;
  ruby?: string | undefined;
  php?: string | undefined;
  rust?: string | undefined;
}

const versionText = (value: unknown): string | undefined => {
  const text = Array.isArray(value) ? value[0] : value;
  if (typeof text === "number") return String(text);
  if (typeof text !== "string" || text.includes("${{")) return undefined;
  return text.trim();
};

/** A version as an image tag: `1.22.x` and `>=3.11` become `1.22` and `3.11`. */
const tagOf = (version: string | undefined, parts = 2): string | undefined => {
  const match = /(\d+(?:\.\d+){0,2})/.exec(version ?? "");
  if (match === null) return undefined;
  return match[1]!.split(".").slice(0, parts).join(".");
};

/** The first word that names a program, past `cd`, variable settings and `sudo`. */
const programsOf = (command: string) =>
  command
    .split(/&&|\|\||;|\n|\|/)
    .map((part) =>
      part
        .trim()
        .split(/\s+/)
        .find((word) => word.length > 0 && !/^[A-Z_][A-Z0-9_]*=/.test(word) && word !== "sudo"),
    )
    .filter((word): word is string => word !== undefined && word !== "cd");

/** Each tool's program names, and the image that has it at a version. */
const TOOLS: ReadonlyArray<{
  readonly tool: string;
  readonly programs: ReadonlyArray<string>;
  readonly image: (chain: Toolchain) => string;
}> = [
  { tool: "go", programs: ["go", "gofmt"], image: (c) => `golang:${tagOf(c.go) ?? "1"}` },
  {
    tool: "cargo",
    programs: ["cargo", "rustc", "rustup"],
    image: (c) => `rust:${tagOf(c.rust) ?? "1"}`,
  },
  {
    tool: "dotnet",
    programs: ["dotnet"],
    image: (c) => `mcr.microsoft.com/dotnet/sdk:${tagOf(c.dotnet) ?? "8.0"}`,
  },
  {
    tool: "mvn",
    programs: ["mvn", "./mvnw"],
    image: (c) => `maven:3-eclipse-temurin-${tagOf(c.java, 1) ?? "17"}`,
  },
  {
    tool: "gradle",
    programs: ["gradle", "./gradlew"],
    image: (c) => `gradle:jdk${tagOf(c.java, 1) ?? "17"}`,
  },
  {
    tool: "python3",
    programs: ["python", "python3", "pip", "pip3", "pytest", "poetry", "tox", "ruff", "mypy", "uv"],
    image: (c) => `python:${tagOf(c.python) ?? "3.12"}`,
  },
  {
    tool: "ruby",
    programs: ["ruby", "bundle", "bundler", "rake", "rspec", "gem"],
    image: (c) => `ruby:${tagOf(c.ruby) ?? "3.3"}`,
  },
  {
    tool: "composer",
    programs: ["composer", "php", "vendor/bin/phpunit", "phpunit"],
    image: () => "composer:2",
  },
  {
    tool: "node",
    programs: ["node", "npm", "npx", "pnpm", "yarn", "bun"],
    image: (c) => `node:${tagOf(c.node, 1) ?? "22"}`,
  },
];

const toolOf = (command: string, chain: Toolchain) => {
  const programs = programsOf(command);
  for (const entry of TOOLS)
    if (programs.some((program) => entry.programs.includes(program)))
      return { tool: entry.tool, image: entry.image(chain) };
  if (programs.includes("make")) return { tool: "make", image: null };
  return { tool: null, image: null };
};

/** Steps that install, build, lint or test: what a check is. */
const CHECK_WORDS =
  /\b(test|tests|pytest|unittest|vet|lint|clippy|fmt|format|check|typecheck|mypy|ruff|flake8|build|verify|compile|restore|install|ci|rspec|rake|phpunit|tox|nox|spec)\b/i;
/** Steps a check must never run: ones that publish, deploy or reach other people. */
const NEVER =
  /\b(deploy|publish|release|upload|push|login|codecov|coveralls|gh\s+(pr|release)|git\s+(commit|tag)|npm\s+publish|twine|cargo\s+publish|docker\s+(build|push|login))\b/i;
/** Jobs that are not a check: they publish, deploy or build documentation. */
const SKIPPED_JOB = /deploy|release|publish|pages|docs|documentation|docker|image|benchmark/i;

const triggersOnChanges = (on: unknown) => {
  const names =
    typeof on === "string" ? [on] : Array.isArray(on) ? on : isObj(on) ? Object.keys(on) : [];
  // No trigger listed: treat it as a check workflow rather than lose it.
  return names.length === 0 || names.some((name) => name === "push" || name === "pull_request");
};

const chainOf = (steps: ReadonlyArray<unknown>, matrix: Record<string, unknown>): Toolchain => {
  const chain: Toolchain = {};
  const resolve = (value: unknown) => {
    const text = typeof value === "string" ? value : undefined;
    const named = text === undefined ? null : /\$\{\{\s*matrix\.([\w-]+)\s*\}\}/.exec(text);
    return named === null ? value : matrix[named[1]!];
  };
  for (const step of steps) {
    if (!isObj(step) || typeof step.uses !== "string") continue;
    const uses = step.uses.toLowerCase();
    const inputs = isObj(step.with) ? step.with : {};
    const input = (key: string) => versionText(resolve(inputs[key]));
    if (uses.startsWith("actions/setup-go")) chain.go = input("go-version");
    else if (uses.startsWith("actions/setup-python")) chain.python = input("python-version");
    else if (uses.startsWith("actions/setup-java")) chain.java = input("java-version");
    else if (uses.startsWith("actions/setup-dotnet")) chain.dotnet = input("dotnet-version");
    else if (uses.startsWith("actions/setup-node")) chain.node = input("node-version");
    else if (uses.startsWith("ruby/setup-ruby")) chain.ruby = input("ruby-version");
    else if (uses.startsWith("shivammathur/setup-php")) chain.php = input("php-version");
    else if (uses.startsWith("dtolnay/rust-toolchain") || uses.startsWith("actions-rs/toolchain"))
      chain.rust = input("toolchain") ?? /@(\d[\w.]*)/.exec(uses)?.[1];
  }
  return chain;
};

const join = (commands: ReadonlyArray<string>) =>
  commands
    .map((command) => command.trim())
    // A multi-line step stops at its first failing line, as CI runs it, in a shell of its own:
    // errexit does not hold inside a compound command that `&&` continues.
    .map((command) =>
      command.includes("\n") ? `sh -ec '${command.replaceAll("'", `'\\''`)}'` : command,
    )
    .join(" && ");

/** One check per CI job: its install, build, lint and test steps, in order. */
function fromGitHubWorkflows(facts: ProjectFacts): Array<DraftCheck> {
  const checks: Array<DraftCheck> = [];
  const files = [...facts.texts.keys()]
    .filter((file) => file.startsWith(`${WORKFLOWS_FOLDER}/`) && /\.ya?ml$/.test(file))
    .toSorted();
  for (const file of files) {
    const doc = parse(facts.texts.get(file) ?? "");
    if (!isObj(doc) || !isObj(doc.jobs) || !triggersOnChanges(doc.on)) continue;
    const workflow = typeof doc.name === "string" ? doc.name : file.split("/").pop()!;
    for (const [id, job] of Object.entries(doc.jobs)) {
      if (!isObj(job) || !Array.isArray(job.steps)) continue;
      const jobName = typeof job.name === "string" && !job.name.includes("${{") ? job.name : id;
      if (SKIPPED_JOB.test(id) || SKIPPED_JOB.test(jobName)) continue;
      const strategy = isObj(job.strategy) && isObj(job.strategy.matrix) ? job.strategy.matrix : {};
      const matrix = Object.fromEntries(
        Object.entries(strategy).map(([key, value]) => [
          key,
          Array.isArray(value) ? value[0] : value,
        ]),
      );
      const runs = job.steps
        .filter(isObj)
        .map((step) => (typeof step.run === "string" ? step.run : null))
        .filter((run): run is string => run !== null && run.trim().length > 0)
        // Expressions and secrets need GitHub's own runner to mean anything.
        .filter((run) => !run.includes("${{") && !NEVER.test(run) && CHECK_WORDS.test(run));
      if (runs.length === 0) continue;
      const run = join(runs);
      // The tool comes from the steps as CI writes them, before any is wrapped in its own shell.
      const { tool, image } = toolOf(runs.join("\n"), chainOf(job.steps, matrix));
      checks.push({
        name: nameOf(id),
        run,
        timeout: "30 minutes",
        source: `From the CI workflow "${workflow}", job "${jobName}"`,
        tool,
        image,
      });
    }
  }
  return checks;
}

/** One check per GitLab CI job whose stage tests or builds. */
function fromGitLab(facts: ProjectFacts): Array<DraftCheck> {
  const doc = parse(facts.texts.get(".gitlab-ci.yml") ?? "");
  if (!isObj(doc)) return [];
  const checks: Array<DraftCheck> = [];
  for (const [id, job] of Object.entries(doc)) {
    if (id.startsWith(".") || !isObj(job) || !Array.isArray(job.script)) continue;
    const stage = typeof job.stage === "string" ? job.stage : "test";
    if (SKIPPED_JOB.test(id) || SKIPPED_JOB.test(stage)) continue;
    const before = Array.isArray(job.before_script) ? job.before_script : [];
    const runs = [...before, ...job.script]
      .filter((line): line is string => typeof line === "string" && line.trim().length > 0)
      .filter((line) => !line.includes("$CI_") && !NEVER.test(line));
    if (runs.length === 0 || !runs.some((line) => CHECK_WORDS.test(line))) continue;
    const image =
      typeof job.image === "string" ? job.image : typeof doc.image === "string" ? doc.image : null;
    // The repository writes this name; one that is not a plain image reference is not used.
    const usable = image !== null && isFactoryDockerImage(image) ? image : null;
    const run = join(runs);
    const found = toolOf(runs.join("\n"), {});
    checks.push({
      name: nameOf(id),
      run,
      timeout: "30 minutes",
      source: `From the GitLab CI job "${id}"`,
      tool: found.tool,
      image: usable ?? found.image,
    });
  }
  return checks;
}

const has = (facts: ProjectFacts, name: string) => facts.rootNames.has(name);
const text = (facts: ProjectFacts, name: string) => facts.texts.get(name) ?? "";

/** The project's own Makefile targets, by name. */
const makeTargets = (makefile: string) =>
  new Set([...makefile.matchAll(/^([A-Za-z][\w.-]*)\s*:(?!=)/gm)].map((match) => match[1]!));

/** One check per stack the root's build files name, for projects whose CI said nothing usable. */
function fromBuildFiles(facts: ProjectFacts): Array<DraftCheck> {
  const checks: Array<DraftCheck> = [];
  const add = (name: string, run: string, source: string, chain: Toolchain = {}) => {
    const found = toolOf(run, chain);
    checks.push({ name, run, timeout: "30 minutes", source, ...found });
  };
  if (has(facts, "go.mod")) {
    const go = /^go\s+(\d+\.\d+)/m.exec(text(facts, "go.mod"))?.[1];
    add("go", "go vet ./... && go test ./...", "From go.mod", { go });
  }
  if (has(facts, "Cargo.toml")) {
    const locked = has(facts, "Cargo.lock") ? " --locked" : "";
    const channel = /(\d+\.\d+(?:\.\d+)?)/.exec(
      text(facts, "rust-toolchain.toml") || text(facts, "rust-toolchain"),
    )?.[1];
    add("rust", `cargo build${locked} && cargo test${locked}`, "From Cargo.toml", {
      rust: channel,
    });
  }
  const pyproject = text(facts, "pyproject.toml");
  const requirements = ["requirements-dev.txt", "requirements_dev.txt", "requirements.txt"].find(
    (file) => has(facts, file),
  );
  if (pyproject.length > 0 || requirements !== undefined || has(facts, "setup.py")) {
    const python =
      /requires-python\s*=\s*["'][^"'\d]*(\d+\.\d+)/.exec(pyproject)?.[1] ??
      tagOf(text(facts, ".python-version"));
    const extra = /^\s*(test|tests|dev)\s*=\s*\[/m.exec(
      /\[project\.optional-dependencies\]([\s\S]*?)(?:\n\[|$)/.exec(pyproject)?.[1] ?? "",
    )?.[1];
    const install =
      requirements !== undefined
        ? `pip install -r ${requirements}${pyproject.length > 0 || has(facts, "setup.py") ? " && pip install -e ." : ""}`
        : `pip install -e "${extra === undefined ? "." : `.[${extra}]`}"`;
    const all = `${pyproject}\n${text(facts, requirements ?? "")}`;
    const testsFolder = has(facts, "tests") || has(facts, "test");
    const run = /\bpytest\b/.test(all)
      ? "python -m pytest -q"
      : testsFolder
        ? "python -m unittest discover"
        : null;
    if (run !== null)
      add(
        "python",
        `${install} && ${run}`,
        `From ${pyproject.length > 0 ? "pyproject.toml" : (requirements ?? "setup.py")}`,
        { python },
      );
  }
  const dotnetFile = [...facts.rootNames].find((name) => /\.(sln|slnx|csproj|fsproj)$/.test(name));
  if (dotnetFile !== undefined) {
    const sdk =
      /"version"\s*:\s*"(\d+\.\d+)/.exec(text(facts, "global.json"))?.[1] ??
      /<TargetFramework>net(\d+\.\d+)</.exec(text(facts, dotnetFile))?.[1];
    add("dotnet", "dotnet test", `From ${dotnetFile}`, { dotnet: sdk });
  }
  if (has(facts, "pom.xml")) {
    const pom = text(facts, "pom.xml");
    const java =
      /<maven\.compiler\.release>(\d+)</.exec(pom)?.[1] ??
      /<maven\.compiler\.source>(?:1\.)?(\d+)</.exec(pom)?.[1] ??
      /<java\.version>(?:1\.)?(\d+)</.exec(pom)?.[1];
    add("maven", `${has(facts, "mvnw") ? "./mvnw" : "mvn"} -B verify`, "From pom.xml", { java });
  } else if (has(facts, "build.gradle") || has(facts, "build.gradle.kts")) {
    add(
      "gradle",
      `${has(facts, "gradlew") ? "./gradlew" : "gradle"} build`,
      `From ${has(facts, "build.gradle") ? "build.gradle" : "build.gradle.kts"}`,
    );
  }
  if (has(facts, "Gemfile")) {
    const gemfile = text(facts, "Gemfile");
    const ruby = tagOf(text(facts, ".ruby-version"));
    const run =
      /\brspec\b/.test(gemfile) || has(facts, "spec")
        ? "bundle exec rspec"
        : has(facts, "Rakefile")
          ? "bundle exec rake"
          : null;
    if (run !== null) add("ruby", `bundle install && ${run}`, "From Gemfile", { ruby });
  }
  if (has(facts, "composer.json")) {
    let manifest: unknown = null;
    try {
      manifest = JSON.parse(text(facts, "composer.json"));
    } catch {
      manifest = null;
    }
    const scripts = isObj(manifest) && isObj(manifest.scripts) ? manifest.scripts : {};
    const dev = isObj(manifest) && isObj(manifest["require-dev"]) ? manifest["require-dev"] : {};
    const run =
      scripts.test !== undefined
        ? "composer test"
        : Object.keys(dev).some((name) => name.includes("phpunit"))
          ? "vendor/bin/phpunit"
          : null;
    if (run !== null)
      add("php", `composer install --no-interaction && ${run}`, "From composer.json");
  }
  if (checks.length === 0 && has(facts, "Makefile")) {
    const targets = makeTargets(text(facts, "Makefile"));
    const target = ["test", "check"].find((name) => targets.has(name));
    if (target !== undefined)
      add(nameOf(`make-${target}`), `make ${target}`, `From the Makefile's ${target} target`);
  }
  return checks;
}

/**
 * The checks a project's own files name. CI jobs come first: they are how the project already
 * checks itself. A stack the CI left out still gets its build file's check.
 */
export function draftChecks(facts: ProjectFacts): ReadonlyArray<DraftCheck> {
  const ci = [...fromGitHubWorkflows(facts), ...fromGitLab(facts)];
  const covered = new Set(ci.map((check) => check.tool));
  const built = fromBuildFiles(facts).filter(
    (check) => check.tool === null || !covered.has(check.tool),
  );
  const seen = new Set<string>();
  const names = new Set<string>();
  const checks: Array<DraftCheck> = [];
  for (const check of [...ci, ...built]) {
    if (seen.has(check.run)) continue;
    seen.add(check.run);
    let name = check.name;
    for (let index = 2; names.has(name); index++) name = `${check.name.slice(0, 36)}-${index}`;
    names.add(name);
    checks.push({ ...check, name });
  }
  return checks.slice(0, MAX_CHECKS);
}

/**
 * How the instance may run a draft: as written when it has the tool, with the image as a second
 * try when that fails (the instance's tool may lack what CI installs or pins); in the image when
 * the tool is missing. Null when neither is possible.
 */
export const runnableOn = (
  check: DraftCheck,
  instance: { readonly tools: ReadonlySet<string>; readonly docker: boolean },
): { readonly run: string; readonly fallback: string | null } | null => {
  const docker = check.image !== null && instance.docker ? inDocker(check.image, check.run) : null;
  if (check.tool === null || instance.tools.has(check.tool))
    return { run: check.run, fallback: docker };
  return docker === null ? null : { run: docker, fallback: null };
};

/** The longest command a setup's check holds. */
export const MAX_CHECK_RUN = 2000;

export { inDocker };
