// @effect-diagnostics nodeBuiltinImport:off - the checker is a pure, synchronous function.
import * as NodeCrypto from "node:crypto";

import {
  FACTORY_EVIDENCE_KINDS,
  type FactoryDefinitionProblem,
  type RuntimeMode,
} from "@t3tools/contracts";
import { parse as parseYaml } from "yaml";

/** The definition format this server reads. A newer one is refused and the last valid kept. */
const FACTORY_FORMAT = 1;
const SKILL_LIMIT_BYTES = 1024 * 1024;
const SKILLS_LIMIT_BYTES = 4 * 1024 * 1024;

export interface FactoryFile {
  /** Relative to the definition folder, forward slashes. */
  readonly path: string;
  readonly bytes: Uint8Array;
}

type Json = null | boolean | number | string | ReadonlyArray<Json> | { readonly [k: string]: Json };
type Obj = { readonly [k: string]: Json };

export interface FactoryStageSummary {
  readonly name: string;
  readonly title: string;
  readonly kind: "agent" | "check" | "gate" | "pr";
}

/** What the board needs from a valid definition, kept with its version. */
export interface FactoryDefinitionContent {
  readonly format: number;
  readonly workflow: string;
  readonly stages: ReadonlyArray<FactoryStageSummary>;
  readonly maxRuntimeMode: RuntimeMode;
  readonly autoStart: boolean;
  readonly backlogToReady: boolean;
  /** An objective's checkpoints (D47), both on unless the setup turns one off. */
  readonly objectives?: FactoryObjectiveCheckpoints;
  readonly files: { readonly [path: string]: Json };
}

export interface FactoryObjectiveCheckpoints {
  readonly approveBreakdown: boolean;
  readonly milestoneReview: boolean;
}

/** A version stored before objectives existed reads with both checkpoints on. */
export const objectiveCheckpointsOf = (
  content: Pick<FactoryDefinitionContent, "objectives"> | null,
): FactoryObjectiveCheckpoints => ({
  approveBreakdown: content?.objectives?.approveBreakdown !== false,
  milestoneReview: content?.objectives?.milestoneReview !== false,
});

export interface FactoryDefinitionCheck {
  readonly valid: boolean;
  readonly problems: ReadonlyArray<FactoryDefinitionProblem>;
  /** SHA-256 over every file's path and bytes, sorted, leaving out README.md. */
  readonly hash: string;
  /** SHA-256 over every check command's run, cwd and env, to know when approval is needed. */
  readonly commandsHash: string;
  readonly content: FactoryDefinitionContent | null;
}

const NAME = /^[a-z][a-z0-9-]{0,39}$/;
const DURATION = /^[1-9][0-9]* (second|seconds|minute|minutes|hour|hours)$/;
const TOOL = /^[A-Z][A-Za-z]{1,39}$/;
const MCP_SERVER = /^[a-z][a-z0-9_-]*$/;
const INSTANCE = /^[a-zA-Z][a-zA-Z0-9_-]*$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const RUNTIME_MODES: ReadonlyArray<RuntimeMode> = [
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
];
const RESERVED_TOOLS = new Set(["Agent", "Task", "Skill"]);
const GATE_CHOICES = ["approve", "request-changes", "reject"];

const isObj = (value: unknown): value is Obj =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const sha256 = (parts: ReadonlyArray<string | Uint8Array>) => {
  const hash = NodeCrypto.createHash("sha256");
  for (const part of parts) hash.update(part);
  return hash.digest("hex");
};

/** The definition's version hash: every file but README.md, by path, each path and its bytes. */
export function factoryDefinitionHash(files: ReadonlyArray<FactoryFile>): string {
  return factoryFolderHash(files.filter((file) => file.path !== "README.md"));
}

/** Every file in the folder, README.md included: what a save checks for changes on disk. */
export function factoryFolderHash(files: ReadonlyArray<FactoryFile>): string {
  const counted = files.toSorted((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return sha256(counted.flatMap((file) => [file.path, "\0", file.bytes, "\0"]));
}

class Problems {
  readonly list: Array<FactoryDefinitionProblem> = [];
  error(code: string, file: string, message: string, path?: string) {
    this.list.push({ severity: "error", code, message, file, ...(path ? { path } : {}) });
  }
  warn(code: string, file: string, message: string, path?: string) {
    this.list.push({ severity: "warning", code, message, file, ...(path ? { path } : {}) });
  }
}

type Rule = (value: Json, at: string) => string | null;

const describe = (value: Json) => JSON.stringify(value);
const str =
  (min = 1, max = Number.POSITIVE_INFINITY): Rule =>
  (value) =>
    typeof value === "string" && value.length >= min && value.length <= max
      ? null
      : max === Number.POSITIVE_INFINITY
        ? "should be text"
        : `should be text of ${min} to ${max} characters`;
const pattern =
  (regex: RegExp, hint: string): Rule =>
  (value) =>
    typeof value === "string" && regex.test(value) ? null : hint;
const name: Rule = pattern(NAME, "should be a name of lowercase letters, digits and hyphens");
const duration: Rule = pattern(DURATION, 'should be a duration like "20 minutes" or "2 hours"');
const bool: Rule = (value) => (typeof value === "boolean" ? null : "should be true or false");
const int =
  (min: number, max: number): Rule =>
  (value) =>
    typeof value === "number" && Number.isInteger(value) && value >= min && value <= max
      ? null
      : `should be a whole number from ${min} to ${max}`;
const oneOf =
  (values: ReadonlyArray<string>): Rule =>
  (value) =>
    typeof value === "string" && values.includes(value)
      ? null
      : `should be one of ${values.join(", ")}`;
const runtimeMode = oneOf(RUNTIME_MODES);

/** Checks a list's shape; each item's own message comes from `item`. */
function checkList(
  problems: Problems,
  file: string,
  at: string,
  value: Json,
  item: Rule,
  options: { readonly max?: number; readonly min?: number } = {},
) {
  if (!Array.isArray(value)) {
    problems.error("invalid-value", file, `In ${file}, ${at} should be a list.`, at);
    return;
  }
  if (options.max !== undefined && value.length > options.max)
    problems.error("invalid-value", file, `In ${file}, ${at} lists more than ${options.max}.`, at);
  if (options.min !== undefined && value.length < options.min)
    problems.error("invalid-value", file, `In ${file}, ${at} should not be empty.`, at);
  const seen = new Set<string>();
  value.forEach((entry, index) => {
    const message = item(entry, `${at}[${index}]`);
    if (message !== null)
      problems.error(
        "invalid-value",
        file,
        `In ${file}, ${at} has ${describe(entry)}, which ${message}.`,
        `${at}[${index}]`,
      );
    const key = describe(entry);
    if (seen.has(key))
      problems.error("duplicate", file, `In ${file}, ${at} lists ${key} twice.`, `${at}[${index}]`);
    seen.add(key);
  });
}

type Field = Rule | ((problems: Problems, file: string, at: string, value: Json) => void);
interface Shape {
  readonly required?: ReadonlyArray<string>;
  readonly fields: { readonly [key: string]: { readonly check: Field; readonly kind?: "deep" } };
}

/** Checks an object's fields: unknown fields are errors, so a typo never passes silently. */
function checkObject(problems: Problems, file: string, at: string, value: Json, shape: Shape) {
  const where = at === "" ? file : `${file}, ${at},`;
  if (!isObj(value)) {
    problems.error(
      "invalid-value",
      file,
      `In ${where} should be a set of fields.`,
      at || undefined,
    );
    return;
  }
  for (const key of shape.required ?? []) {
    if (!(key in value))
      problems.error(
        "missing-field",
        file,
        `${at === "" ? file : `In ${file}, ${at}`} is missing "${key}".`,
        at === "" ? key : `${at}.${key}`,
      );
  }
  for (const [key, field] of Object.entries(value)) {
    const path = at === "" ? key : `${at}.${key}`;
    const spec = Object.hasOwn(shape.fields, key) ? shape.fields[key] : undefined;
    if (spec === undefined) {
      problems.error(
        "unknown-field",
        file,
        `${file} has a field "${path}" the factory does not know.`,
        path,
      );
      continue;
    }
    if (spec.kind === "deep") {
      (spec.check as (p: Problems, f: string, a: string, v: Json) => void)(
        problems,
        file,
        path,
        field,
      );
      continue;
    }
    const message = (spec.check as Rule)(field, path);
    if (message !== null)
      problems.error(
        "invalid-value",
        file,
        `In ${file}, ${path} is ${describe(field)}; it ${message}.`,
        path,
      );
  }
}

const plain = (check: Rule) => ({ check });
const deep = (check: (problems: Problems, file: string, at: string, value: Json) => void) => ({
  check,
  kind: "deep" as const,
});
const list = (item: Rule, options: { readonly max?: number; readonly min?: number } = {}) =>
  deep((problems, file, at, value) => checkList(problems, file, at, value, item, options));

const toolName: Rule = (value) => {
  if (typeof value !== "string" || !TOOL.test(value))
    return "should be a bare tool name like Read or Bash, without a rule";
  if (RESERVED_TOOLS.has(value)) return "is added by the factory itself, so it may not be listed";
  return null;
};
const mcpServerName: Rule = (value) => {
  if (typeof value !== "string" || !MCP_SERVER.test(value) || value.length > 48)
    return "should be an MCP server name of lowercase letters, digits, hyphens and underscores";
  if (value === "t3-code") return "is reserved for T3 Code's own server";
  return null;
};
const relativePath: Rule = (value) =>
  typeof value === "string" &&
  value.length > 0 &&
  !value.startsWith("/") &&
  !/^[A-Za-z]:/.test(value) &&
  !value.includes("\\") &&
  !value.split("/").includes("..")
    ? null
    : "should be a path inside the repository, with forward slashes";

const modelShape = deep((problems, file, at, value) =>
  checkObject(problems, file, at, value, {
    required: ["instanceId", "model"],
    fields: {
      instanceId: plain((v) =>
        typeof v === "string" && INSTANCE.test(v) && v.length <= 64
          ? null
          : "should be a provider instance id like claudeAgent",
      ),
      model: plain(str()),
      options: deep((p, f, a, v) => {
        if (!isObj(v)) {
          p.error("invalid-value", f, `In ${f}, ${a} should be a set of options.`, a);
          return;
        }
        for (const [key, option] of Object.entries(v)) {
          if (!(typeof option === "boolean" || (typeof option === "string" && option.length > 0)))
            p.error(
              "invalid-value",
              f,
              `In ${f}, ${a}.${key} should be text or true or false.`,
              `${a}.${key}`,
            );
        }
      }),
    },
  }),
);

const factoryShape: Shape = {
  required: ["format", "workflow", "coordinator"],
  fields: {
    format: plain(() => null),
    name: plain(str(1, 80)),
    workflow: plain(name),
    coordinator: deep((p, f, a, v) =>
      checkObject(p, f, a, v, { required: ["agent"], fields: { agent: plain(name) } }),
    ),
    permissions: deep((p, f, a, v) =>
      checkObject(p, f, a, v, { fields: { maxRuntimeMode: plain(runtimeMode) } }),
    ),
    runs: deep((p, f, a, v) =>
      checkObject(p, f, a, v, { fields: { autoStart: plain(bool), backlogToReady: plain(bool) } }),
    ),
    objectives: deep((p, f, a, v) =>
      checkObject(p, f, a, v, {
        fields: { approveBreakdown: plain(bool), milestoneReview: plain(bool) },
      }),
    ),
    defaults: deep((p, f, a, v) =>
      checkObject(p, f, a, v, {
        fields: {
          model: modelShape,
          timeout: plain(duration),
          tools: list(toolName, { max: 40 }),
          disallowedTools: list(toolName, { max: 40 }),
          skills: list(name, { max: 32 }),
          mcpServers: list(mcpServerName, { max: 20 }),
        },
      }),
    ),
    context: list(relativePath, { max: 10 }),
    // Who merges the project's pull requests (D48): level 1 unless the owner raised it.
    merge: deep((p, f, a, v) =>
      checkObject(p, f, a, v, {
        fields: {
          level: plain(int(1, 3)),
          allowRisks: list(oneOf(["low", "medium", "high"]), { max: 3 }),
        },
      }),
    ),
    // The review's model by the task's risk (D42); a risk left out keeps the reviewer's own.
    review: deep((p, f, a, v) =>
      checkObject(p, f, a, v, {
        fields: {
          models: deep((p2, f2, a2, v2) =>
            checkObject(p2, f2, a2, v2, {
              fields: { low: modelShape, medium: modelShape, high: modelShape },
            }),
          ),
        },
      }),
    ),
  },
};

const stageCommon = {
  kind: plain(() => null),
  title: plain(str(1, 60)),
  guidance: plain(str(0, 2000)),
};
const retries = plain(int(0, 10));
const stageShapes: { readonly [kind: string]: Shape } = {
  agent: {
    required: ["kind", "agent", "next"],
    fields: {
      ...stageCommon,
      next: list(name, { min: 1 }),
      agent: plain(name),
      optional: plain(bool),
      onFail: plain(name),
      retries,
      inputs: list(name),
      criteria: plain(oneOf(["required", "optional"])),
      session: plain(oneOf(["continue", "new"])),
      interactionMode: plain(oneOf(["plan"])),
      timeout: plain(duration),
      // A verifier stage (D41): it runs the saved check before the change or after it.
      verify: plain(oneOf(["before", "after"])),
      // The review of the whole run (D42): it may run anything and change nothing.
      review: plain(bool),
    },
  },
  check: {
    required: ["kind", "check", "next"],
    fields: {
      ...stageCommon,
      next: list(name, { min: 1 }),
      check: plain(name),
      optional: plain(bool),
      onFail: plain(name),
      retries,
    },
  },
  gate: {
    required: ["kind", "title", "next"],
    fields: {
      ...stageCommon,
      title: plain(str(1, 120)),
      next: list(name, { min: 1 }),
      enabled: plain(bool),
      choices: list(oneOf(GATE_CHOICES), { min: 1 }),
      requireReason: list(oneOf(GATE_CHOICES)),
      shows: list(name),
      onChanges: plain(name),
      timeout: plain(duration),
    },
  },
  pr: {
    required: ["kind", "next"],
    fields: {
      ...stageCommon,
      next: list(name),
      draft: plain(bool),
      watch: plain(bool),
      retries,
    },
  },
};

const workflowShape: Shape = {
  required: ["start", "stages"],
  fields: {
    description: plain(str(0, 500)),
    start: plain(name),
    limits: deep((p, f, a, v) =>
      checkObject(p, f, a, v, {
        fields: { maxIterations: plain(int(1, 200)), retries: plain(int(0, 10)) },
      }),
    ),
    stages: deep((p, f, a, v) => {
      if (!isObj(v) || Object.keys(v).length === 0) {
        p.error("invalid-value", f, `In ${f}, stages should list at least one stage.`, a);
        return;
      }
      for (const [stageName, stage] of Object.entries(v)) {
        const at = `${a}.${stageName}`;
        if (!NAME.test(stageName))
          p.error(
            "invalid-name",
            f,
            `In ${f}, the stage name "${stageName}" should use lowercase letters, digits and hyphens.`,
            at,
          );
        const kind = isObj(stage) ? stage.kind : undefined;
        const shape =
          typeof kind === "string" && Object.hasOwn(stageShapes, kind)
            ? stageShapes[kind]
            : undefined;
        if (shape === undefined) {
          p.error(
            "invalid-value",
            f,
            `In ${f}, the stage "${stageName}" needs a kind: agent, check, gate or pr.`,
            `${at}.kind`,
          );
          continue;
        }
        checkObject(p, f, at, stage, shape);
      }
    }),
  },
};

const checkFileShape: Shape = {
  required: ["commands"],
  fields: {
    description: plain(str(0, 500)),
    commands: deep((p, f, a, v) => {
      if (!Array.isArray(v) || v.length === 0 || v.length > 20) {
        p.error("invalid-value", f, `In ${f}, commands should list 1 to 20 commands.`, a);
        return;
      }
      const names = new Set<string>();
      v.forEach((command, index) => {
        const at = `${a}[${index}]`;
        checkObject(p, f, at, command, {
          required: ["name", "run"],
          fields: {
            name: plain(name),
            run: plain(str(1, 2000)),
            cwd: plain(relativePath),
            timeout: plain(duration),
            required: plain(bool),
            // Where the check came from, in words (D55); shown with it, never run.
            source: plain(str(1, 300)),
            env: deep((pp, ff, aa, vv) => {
              if (!isObj(vv)) {
                pp.error("invalid-value", ff, `In ${ff}, ${aa} should be a set of variables.`, aa);
                return;
              }
              for (const [key, envValue] of Object.entries(vv)) {
                if (!ENV_NAME.test(key) || typeof envValue !== "string")
                  pp.error(
                    "invalid-value",
                    ff,
                    `In ${ff}, ${aa}.${key} should be a variable name with a text value.`,
                    `${aa}.${key}`,
                  );
              }
            }),
          },
        });
        const commandName = isObj(command) ? command.name : undefined;
        if (typeof commandName === "string") {
          if (names.has(commandName))
            p.error(
              "duplicate",
              f,
              `In ${f}, two commands are named "${commandName}".`,
              `${at}.name`,
            );
          names.add(commandName);
        }
      });
    }),
  },
};

/** A project's evidence policy (D41): what proof a kind of change needs. */
const evidenceShape: Shape = {
  required: ["rules"],
  fields: {
    rules: deep((p, f, a, v) => {
      if (!Array.isArray(v) || v.length > 30) {
        p.error("invalid-value", f, `In ${f}, rules should list at most 30 rules.`, a);
        return;
      }
      const names = new Set<string>();
      v.forEach((rule, index) => {
        const at = `${a}[${index}]`;
        checkObject(p, f, at, rule, {
          required: ["name", "when", "needs"],
          fields: {
            name: plain(name),
            when: plain(str(1, 300)),
            needs: list(oneOf(FACTORY_EVIDENCE_KINDS), { min: 1 }),
          },
        });
        const ruleName = isObj(rule) ? rule.name : undefined;
        if (typeof ruleName === "string") {
          if (names.has(ruleName))
            p.error("duplicate", f, `In ${f}, two rules are named "${ruleName}".`, `${at}.name`);
          names.add(ruleName);
        }
      });
    }),
  },
};

const agentShape: Shape = {
  required: ["description"],
  fields: {
    description: plain(str(1, 200)),
    model: modelShape,
    runtimeMode: plain(runtimeMode),
    interactionMode: plain(oneOf(["default", "plan"])),
    timeout: plain(duration),
    tools: list(toolName, { max: 40 }),
    disallowedTools: list(toolName, { max: 40 }),
    skills: list(name, { max: 32 }),
    mcpServers: list(mcpServerName, { max: 20 }),
    canLaunch: list(name, { max: 10 }),
  },
};

// The same pattern as the setup screen's agent-file reader, so both agree on an empty block.
const FRONT_MATTER = /^---\r?\n(?:([\s\S]*?)\r?\n)?---(?:\r?\n([\s\S]*))?$/;

const decoder = new TextDecoder();

/** Parses YAML text; a parse failure is a problem, never an exception. */
function readYaml(problems: Problems, file: string, text: string): Json | undefined {
  try {
    return (parseYaml(text) ?? null) as Json;
  } catch (cause) {
    const position =
      cause !== null && typeof cause === "object" && "linePos" in cause
        ? (cause.linePos as ReadonlyArray<{ line: number }> | undefined)?.[0]?.line
        : undefined;
    problems.error(
      "parse-error",
      file,
      `${file} is not valid YAML${position === undefined ? "" : ` (line ${position})`}.`,
    );
    return undefined;
  }
}

function readFrontMatter(
  problems: Problems,
  file: string,
  text: string,
): { readonly data: Json; readonly body: string } | undefined {
  const match = FRONT_MATTER.exec(text);
  if (match === null) {
    problems.error(
      "no-front-matter",
      file,
      `${file} should start with front matter between two --- lines.`,
    );
    return undefined;
  }
  const data = readYaml(problems, file, match[1] ?? "");
  return data === undefined ? undefined : { data, body: match[2] ?? "" };
}

const titleOf = (stages: Obj, stage: string) => {
  const entry = stages[stage];
  const title = isObj(entry) ? entry.title : undefined;
  return typeof title === "string" ? title : stage;
};
const stageList = (value: Json | undefined): ReadonlyArray<string> =>
  Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];

/**
 * Validates a whole `.factory/` folder as one unit. A definition is valid only when it has no
 * error; warnings are shown and never stop it.
 */
export function checkFactoryDefinition(
  files: ReadonlyArray<FactoryFile>,
  options: { readonly repositoryHas?: (path: string) => boolean } = {},
): FactoryDefinitionCheck {
  const problems = new Problems();
  const byPath = new Map(files.map((file) => [file.path, file]));
  const text = (path: string) => {
    const file = byPath.get(path);
    return file === undefined ? undefined : decoder.decode(file.bytes);
  };
  const parsed: Record<string, Json> = {};

  const factoryText = text("factory.yaml");
  if (factoryText === undefined) {
    problems.error("missing-file", "factory.yaml", "The folder has no factory.yaml.");
  }
  const factory =
    factoryText === undefined ? undefined : readYaml(problems, "factory.yaml", factoryText);
  if (factory !== undefined) {
    parsed["factory.yaml"] = factory;
    const format = isObj(factory) ? factory.format : undefined;
    if (typeof format === "number" && format > FACTORY_FORMAT) {
      problems.error(
        "newer-format",
        "factory.yaml",
        `factory.yaml uses format ${format}, made by a newer version of the factory. This server reads format ${FACTORY_FORMAT}.`,
        "format",
      );
    } else if (format !== FACTORY_FORMAT) {
      problems.error(
        "invalid-value",
        "factory.yaml",
        `In factory.yaml, format should be ${FACTORY_FORMAT}.`,
        "format",
      );
    }
    checkObject(problems, "factory.yaml", "", factory, factoryShape);
  }
  const factoryObj: Obj = isObj(factory) ? factory : {};
  const defaults: Obj = isObj(factoryObj.defaults) ? factoryObj.defaults : {};

  const agents = new Map<string, Obj>();
  const checks = new Map<string, Obj>();
  const workflows = new Map<string, Obj>();
  const skillFiles = new Map<string, Array<FactoryFile>>();

  for (const file of files) {
    const parts = file.path.split("/");
    const [top, second] = parts;
    if (file.path === "factory.yaml" || file.path === "README.md") continue;
    if (file.path === "evidence.yaml") {
      const data = readYaml(problems, file.path, decoder.decode(file.bytes));
      if (data === undefined) continue;
      parsed[file.path] = data;
      checkObject(problems, file.path, "", data, evidenceShape);
      continue;
    }
    if (top === "agents" && parts.length === 2 && second?.endsWith(".md")) {
      const agentName = second.slice(0, -3);
      if (!NAME.test(agentName)) {
        problems.error(
          "invalid-name",
          file.path,
          `The agent file name "${second}" should use lowercase letters, digits and hyphens.`,
        );
        continue;
      }
      const front = readFrontMatter(problems, file.path, decoder.decode(file.bytes));
      if (front === undefined) continue;
      parsed[file.path] = front.data;
      checkObject(problems, file.path, "", front.data, agentShape);
      if (front.body.trim().length === 0)
        problems.error("empty-instructions", file.path, `${file.path} has no instructions.`);
      if (isObj(front.data)) agents.set(agentName, front.data);
      continue;
    }
    if (
      (top === "checks" || top === "workflows") &&
      parts.length === 2 &&
      second?.endsWith(".yaml")
    ) {
      const fileName = second.slice(0, -5);
      if (!NAME.test(fileName)) {
        problems.error(
          "invalid-name",
          file.path,
          `The file name "${second}" should use lowercase letters, digits and hyphens.`,
        );
        continue;
      }
      const data = readYaml(problems, file.path, decoder.decode(file.bytes));
      if (data === undefined) continue;
      parsed[file.path] = data;
      if (top === "checks") {
        checkObject(problems, file.path, "", data, checkFileShape);
        if (isObj(data)) checks.set(fileName, data);
      } else if (isObj(data)) {
        workflows.set(fileName, data);
      } else {
        problems.error("invalid-value", file.path, `${file.path} should be a set of fields.`);
      }
      continue;
    }
    if (top === "skills" && parts.length >= 3 && second !== undefined) {
      const held = skillFiles.get(second) ?? [];
      held.push(file);
      skillFiles.set(second, held);
      continue;
    }
    if (top === "skills") {
      problems.error("invalid-skill", file.path, `${file.path} should be inside a skill folder.`);
      continue;
    }
    problems.warn("unknown-file", file.path, `${file.path} is not a file the factory reads.`);
  }

  // Skills: a folder per skill with a SKILL.md whose front matter has a description.
  const skills = new Set<string>();
  let skillsBytes = 0;
  for (const [skillName, held] of skillFiles) {
    const folder = `skills/${skillName}`;
    const size = held.reduce((total, file) => total + file.bytes.byteLength, 0);
    skillsBytes += size;
    if (!NAME.test(skillName))
      problems.error(
        "invalid-name",
        folder,
        `The skill folder "${skillName}" should use lowercase letters, digits and hyphens.`,
      );
    if (size > SKILL_LIMIT_BYTES)
      problems.error("skill-too-large", folder, `The skill ${skillName} is larger than 1 MiB.`);
    const skillText = text(`${folder}/SKILL.md`);
    if (skillText === undefined) {
      problems.error(
        "skill-missing-file",
        folder,
        `The skill folder ${skillName} has no SKILL.md.`,
      );
      continue;
    }
    const front = readFrontMatter(problems, `${folder}/SKILL.md`, skillText);
    if (front === undefined) continue;
    const description = isObj(front.data) ? front.data.description : undefined;
    if (typeof description !== "string" || description.trim().length === 0) {
      problems.error(
        "skill-no-description",
        `${folder}/SKILL.md`,
        `The skill ${skillName} has no description in its SKILL.md front matter.`,
      );
      continue;
    }
    skills.add(skillName);
  }
  if (skillsBytes > SKILLS_LIMIT_BYTES)
    problems.error("skills-too-large", "skills", "The skills folder is larger than 4 MiB.");

  // The workflow in use.
  const workflowName = typeof factoryObj.workflow === "string" ? factoryObj.workflow : undefined;
  const workflowFile = workflowName === undefined ? undefined : `workflows/${workflowName}.yaml`;
  const workflow = workflowName === undefined ? undefined : workflows.get(workflowName);
  if (
    workflowName !== undefined &&
    workflow === undefined &&
    !problems.list.some((p) => p.file === workflowFile)
  ) {
    problems.error(
      "unknown-workflow",
      "factory.yaml",
      `factory.yaml runs the workflow "${workflowName}", but workflows/${workflowName}.yaml does not exist.`,
      "workflow",
    );
  }
  for (const [fileName, data] of workflows) {
    checkObject(problems, `workflows/${fileName}.yaml`, "", data, workflowShape);
  }

  const coordinator = isObj(factoryObj.coordinator) ? factoryObj.coordinator.agent : undefined;
  if (typeof coordinator === "string" && !agents.has(coordinator))
    problems.error(
      "unknown-agent",
      "factory.yaml",
      `The coordinator uses the agent "${coordinator}", but agents/${coordinator}.md does not exist.`,
      "coordinator.agent",
    );

  // Permission requests: no agent asks for more than the project's own cap.
  const permissions = isObj(factoryObj.permissions) ? factoryObj.permissions : {};
  const cap: RuntimeMode =
    typeof permissions.maxRuntimeMode === "string" &&
    RUNTIME_MODES.includes(permissions.maxRuntimeMode as RuntimeMode)
      ? (permissions.maxRuntimeMode as RuntimeMode)
      : "full-access";
  for (const [agentName, agent] of agents) {
    const file = `agents/${agentName}.md`;
    const mode = agent.runtimeMode;
    if (
      typeof mode === "string" &&
      RUNTIME_MODES.indexOf(mode as RuntimeMode) > RUNTIME_MODES.indexOf(cap)
    )
      problems.error(
        "mode-above-cap",
        file,
        `The agent ${agentName} asks for ${mode}, above the project's maxRuntimeMode of ${cap}.`,
        "runtimeMode",
      );
    if (mode === "approval-required" || mode === "auto-accept-edits")
      problems.warn(
        "waits-on-approvals",
        file,
        `The agent ${agentName} asks for ${mode}, which makes its stage wait for approvals and stops an unattended run.`,
        "runtimeMode",
      );
  }

  // Skills named by agents and defaults exist.
  for (const skill of stageList(defaults.skills)) {
    if (!skills.has(skill) && !skillFiles.has(skill))
      problems.error(
        "unknown-skill",
        "factory.yaml",
        `defaults.skills names the skill "${skill}", but skills/${skill}/ does not exist.`,
        "defaults.skills",
      );
  }
  for (const [agentName, agent] of agents) {
    for (const skill of stageList(agent.skills)) {
      if (!skills.has(skill) && !skillFiles.has(skill))
        problems.error(
          "unknown-skill",
          `agents/${agentName}.md`,
          `The agent ${agentName} uses the skill "${skill}", but skills/${skill}/ does not exist.`,
          "skills",
        );
    }
  }

  // Helpers: other agents only, within the launcher's MCP servers, on the same provider instance.
  const serversOf = (agent: Obj) =>
    new Set([...stageList(defaults.mcpServers), ...stageList(agent.mcpServers)]);
  const instanceOf = (agent: Obj) => {
    const model = isObj(agent.model) ? agent.model : isObj(defaults.model) ? defaults.model : null;
    return model !== null && typeof model.instanceId === "string" ? model.instanceId : null;
  };
  const helpers = new Set<string>();
  for (const [agentName, agent] of agents) {
    const file = `agents/${agentName}.md`;
    for (const helper of stageList(agent.canLaunch)) {
      if (helper === agentName) {
        problems.error(
          "helper-self",
          file,
          `The agent ${agentName} lists itself in canLaunch; an agent cannot launch itself.`,
          "canLaunch",
        );
        continue;
      }
      const helperAgent = agents.get(helper);
      if (helperAgent === undefined) {
        problems.error(
          "unknown-agent",
          file,
          `The agent ${agentName} may launch "${helper}", but agents/${helper}.md does not exist.`,
          "canLaunch",
        );
        continue;
      }
      helpers.add(helper);
      const launcherServers = serversOf(agent);
      const extra = [...serversOf(helperAgent)].filter((server) => !launcherServers.has(server));
      if (extra.length > 0)
        problems.error(
          "helper-servers",
          file,
          `The helper ${helper} uses the MCP server${extra.length > 1 ? "s" : ""} ${extra.join(", ")}, which ${agentName} does not have.`,
          "canLaunch",
        );
      const launcherInstance = instanceOf(agent);
      const helperInstance = instanceOf(helperAgent);
      if (
        launcherInstance !== null &&
        helperInstance !== null &&
        launcherInstance !== helperInstance
      )
        problems.error(
          "helper-instance",
          file,
          `The helper ${helper} runs on ${helperInstance}, but ${agentName} runs on ${launcherInstance}; a helper runs on its launcher's provider.`,
          "canLaunch",
        );
    }
  }

  // Stages: references, gates, reachability.
  // Without a prototype, a stage named like an Object member ("constructor") is just unknown.
  const stages: Obj = Object.assign(
    Object.create(null) as Obj,
    workflow !== undefined && isObj(workflow.stages) ? workflow.stages : {},
  );
  const usedAgents = new Set<string>(typeof coordinator === "string" ? [coordinator] : []);
  const usedChecks = new Set<string>();
  if (workflow !== undefined && workflowFile !== undefined) {
    const file = workflowFile;
    const unknownStage = (from: string, target: string, path: string) =>
      problems.error(
        "unknown-stage",
        file,
        from === ""
          ? `The workflow starts at a stage called "${target}", which doesn't exist.`
          : `The ${titleOf(stages, from)} stage sends work to a stage called "${target}", which doesn't exist.`,
        path,
      );
    const start = typeof workflow.start === "string" ? workflow.start : undefined;
    if (start !== undefined && !(start in stages)) unknownStage("", start, "start");
    const gates = new Set(
      Object.entries(stages)
        .filter(([, stage]) => isObj(stage) && stage.kind === "gate")
        .map(([stageName]) => stageName),
    );
    for (const [stageName, stage] of Object.entries(stages)) {
      if (!isObj(stage)) continue;
      const at = `stages.${stageName}`;
      const next = stageList(stage.next);
      for (const target of next)
        if (!(target in stages)) unknownStage(stageName, target, `${at}.next`);
      for (const key of ["inputs", "shows"] as const)
        for (const target of stageList(stage[key]))
          if (!(target in stages)) unknownStage(stageName, target, `${at}.${key}`);
      if (typeof stage.onChanges === "string" && !(stage.onChanges in stages))
        unknownStage(stageName, stage.onChanges, `${at}.onChanges`);
      if (typeof stage.onFail === "string" && !next.includes(stage.onFail))
        problems.error(
          "on-fail-not-next",
          file,
          `The ${titleOf(stages, stageName)} stage goes to "${stage.onFail}" on a failure, so that stage must also be in its next list.`,
          `${at}.onFail`,
        );
      if (stage.kind === "agent" && typeof stage.agent === "string") {
        usedAgents.add(stage.agent);
        if (!agents.has(stage.agent))
          problems.error(
            "unknown-agent",
            file,
            `The ${titleOf(stages, stageName)} stage is run by the agent "${stage.agent}", but agents/${stage.agent}.md does not exist.`,
            `${at}.agent`,
          );
      }
      if (
        stage.kind === "agent" &&
        typeof stage.verify === "string" &&
        stageList(stage.inputs).length > 0
      )
        problems.error(
          "verifier-inputs",
          file,
          `The ${titleOf(stages, stageName)} stage is a verifier, which starts fresh with the task alone, so it reads no other stage's result.`,
          `${at}.inputs`,
        );
      if (stage.kind === "agent" && stage.review === true && typeof stage.verify === "string")
        problems.error(
          "review-verifies",
          file,
          `The ${titleOf(stages, stageName)} stage cannot both review the run and verify the change: the review checks the verifier's work.`,
          `${at}.review`,
        );
      if (stage.kind === "agent" && stage.review === true && stage.interactionMode === "plan")
        problems.error(
          "review-plan",
          file,
          `The ${titleOf(stages, stageName)} stage reviews the run, which means running the work, so it cannot run in plan mode.`,
          `${at}.interactionMode`,
        );
      if (stage.kind === "check" && typeof stage.check === "string") {
        usedChecks.add(stage.check);
        if (!checks.has(stage.check))
          problems.error(
            "unknown-check",
            file,
            `The ${titleOf(stages, stageName)} stage runs the checks "${stage.check}", but checks/${stage.check}.yaml does not exist.`,
            `${at}.check`,
          );
      }
      if (stage.kind === "gate") {
        if (stage.optional === true)
          problems.error(
            "gate-optional",
            file,
            `The gate ${titleOf(stages, stageName)} cannot be optional.`,
            at,
          );
        const choices = Array.isArray(stage.choices) ? stageList(stage.choices) : GATE_CHOICES;
        const requireReason = Array.isArray(stage.requireReason)
          ? stageList(stage.requireReason)
          : ["request-changes", "reject"];
        if (!choices.includes("approve"))
          problems.error(
            "gate-no-approve",
            file,
            `The gate ${titleOf(stages, stageName)} must offer approve.`,
            `${at}.choices`,
          );
        if (requireReason.some((choice) => !choices.includes(choice)))
          problems.error(
            "gate-reason",
            file,
            `The gate ${titleOf(stages, stageName)} requires a reason for an answer it does not offer.`,
            `${at}.requireReason`,
          );
        if (choices.includes("request-changes") && typeof stage.onChanges !== "string")
          problems.error(
            "gate-on-changes",
            file,
            `The gate ${titleOf(stages, stageName)} offers request changes, so it needs onChanges: the stage that revises the work.`,
            at,
          );
      }
    }
    const lists: Array<[string, string, ReadonlyArray<string>]> = [
      ["", "start", start === undefined ? [] : [start]],
      ...Object.entries(stages).map(
        ([stageName, stage]): [string, string, ReadonlyArray<string>] => [
          stageName,
          `stages.${stageName}.next`,
          isObj(stage) ? stageList(stage.next) : [],
        ],
      ),
    ];
    for (const [from, path, targets] of lists) {
      const gate = targets.find((target) => gates.has(target));
      if (gate !== undefined && targets.length !== 1)
        problems.error(
          "gate-bypass",
          file,
          `${from === "" ? "The workflow's start" : `The ${titleOf(stages, from)} stage`} names the gate ${titleOf(stages, gate)} beside other stages, so work could go around the gate.`,
          path,
        );
    }
    const reached = new Set<string>();
    const todo = start === undefined ? [] : [start];
    while (todo.length > 0) {
      const current = todo.pop() as string;
      const stage = stages[current];
      if (reached.has(current) || !isObj(stage)) continue;
      reached.add(current);
      todo.push(...stageList(stage.next));
    }
    for (const stageName of Object.keys(stages)) {
      if (!reached.has(stageName) && start !== undefined && start in stages)
        problems.error(
          "unreachable-stage",
          file,
          `The ${titleOf(stages, stageName)} stage can never run: no stage leads to it from the start.`,
          `stages.${stageName}`,
        );
    }
    if (
      start !== undefined &&
      start in stages &&
      ![...reached].some((stageName) => {
        const stage = stages[stageName];
        return isObj(stage) && stage.kind === "pr";
      })
    )
      problems.error(
        "no-pr-stage",
        file,
        "The workflow never reaches a pull request stage, so no task could finish.",
        "stages",
      );
  }

  // Warnings that never stop a version.
  const context = Array.isArray(factoryObj.context) ? stageList(factoryObj.context) : [];
  if (options.repositoryHas !== undefined)
    for (const path of context)
      if (!options.repositoryHas(path))
        problems.warn(
          "missing-context",
          "factory.yaml",
          `The context file ${path} does not exist in the repository.`,
          "context",
        );
  for (const agentName of agents.keys()) {
    // An agent named fixer runs when a stage's retries are spent (D37); one named analyst reads
    // the record on a schedule, outside any task (D43).
    if (
      !usedAgents.has(agentName) &&
      !helpers.has(agentName) &&
      agentName !== "fixer" &&
      agentName !== "analyst"
    )
      problems.warn(
        "unused-agent",
        `agents/${agentName}.md`,
        `No stage, coordinator or agent uses the agent ${agentName}.`,
      );
  }
  for (const checkName of checks.keys()) {
    if (!usedChecks.has(checkName))
      problems.warn(
        "unused-check",
        `checks/${checkName}.yaml`,
        `No stage runs the checks ${checkName}.`,
      );
  }

  const hash = factoryDefinitionHash(files);
  const commandsHash = sha256(
    [...checks.entries()]
      .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .flatMap(([checkName, data]) =>
        (Array.isArray(data.commands) ? data.commands : []).map((command) =>
          JSON.stringify([
            checkName,
            isObj(command) ? command.run : null,
            isObj(command) ? (command.cwd ?? null) : null,
            isObj(command) ? (command.env ?? null) : null,
          ]),
        ),
      ),
  );
  const valid = !problems.list.some((problem) => problem.severity === "error");
  const runs = isObj(factoryObj.runs) ? factoryObj.runs : {};
  const objectives = isObj(factoryObj.objectives) ? factoryObj.objectives : {};
  return {
    valid,
    problems: problems.list,
    hash,
    commandsHash,
    content:
      valid && workflowName !== undefined
        ? {
            format: FACTORY_FORMAT,
            workflow: workflowName,
            stages: Object.entries(stages).map(([stageName, stage]) => ({
              name: stageName,
              title: titleOf(stages, stageName),
              kind: (isObj(stage) ? stage.kind : "agent") as FactoryStageSummary["kind"],
            })),
            maxRuntimeMode: cap,
            autoStart: runs.autoStart !== false,
            backlogToReady: runs.backlogToReady === true,
            objectives: {
              approveBreakdown: objectives.approveBreakdown !== false,
              milestoneReview: objectives.milestoneReview !== false,
            },
            files: parsed,
          }
        : null,
  };
}
