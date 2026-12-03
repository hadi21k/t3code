import type { FactoryDefinitionFile, FactoryDefinitionProblem } from "@t3tools/contracts";
import {
  type FactoryAgentField,
  factoryAgentFieldOf,
  factoryAgentNameOf,
  readFactoryAgent,
} from "@t3tools/shared/factoryAgentFile";
import { msg } from "gt-react";

import type { MessageResolver } from "~/i18n/messages";

/** Claude Code's built-in tools an agent file may take away (or, in the older form, list). */
export const FACTORY_BUILT_IN_TOOLS = [
  "Read",
  "Glob",
  "Grep",
  "Edit",
  "Write",
  "Bash",
  "WebFetch",
  "WebSearch",
  "NotebookEdit",
  "TodoWrite",
] as const;

/** Lowest first, as T3 Code orders permission modes. */
export const FACTORY_RUNTIME_MODES = [
  { id: "approval-required", label: msg("Ask before each action") },
  { id: "auto-accept-edits", label: msg("Accept edits, ask for the rest") },
  { id: "auto", label: msg("Auto") },
  { id: "full-access", label: msg("Full access") },
] as const;

/** A mode's label; a value the format does not know is shown as written, never as a real mode. */
export function modeLabel(mode: string, resolve: (message: string) => string): string {
  const known = FACTORY_RUNTIME_MODES.find((entry) => entry.id === mode);
  return known === undefined ? mode : resolve(known.label);
}

export interface FactoryAgentSummary {
  readonly name: string;
  readonly path: string;
  readonly content: string;
  readonly description: string;
  readonly model: string | null;
}

export function factoryAgentsOf(
  files: ReadonlyArray<FactoryDefinitionFile>,
): ReadonlyArray<FactoryAgentSummary> {
  return files
    .flatMap((file) => {
      const name = factoryAgentNameOf(file.path);
      if (name === null) return [];
      const draft = readFactoryAgent(file.content);
      return [
        {
          name,
          path: file.path,
          content: file.content,
          description: draft.description,
          model: draft.model?.model || null,
        },
      ];
    })
    .toSorted((a, b) => (a.name < b.name ? -1 : 1));
}

/**
 * The version number the owner sees for a setup: the first save that had it. Every save is a
 * version of its own, and a task names the setup it started with by this number.
 */
export function setupVersionNumber(
  entries: ReadonlyArray<{ readonly number: number; readonly version: { readonly hash: string } }>,
  version: { readonly hash: string },
): number | null {
  return entries.reduce<number | null>(
    (first, entry) =>
      entry.version.hash === version.hash && (first === null || entry.number < first)
        ? entry.number
        : first,
    null,
  );
}

/** A setup file named in the owner's words, for the text view's file list. */
export function factorySetupFileLabel(path: string, resolve: MessageResolver): string {
  const skill = /^skills\/([^/]+)\//.exec(path)?.[1];
  if (skill !== undefined) return resolve(msg("Skill {name}", { name: skill }));
  return factoryProblemArea({ file: path }, resolve);
}

/** A refused save's problems split into the editor's fields and the rest of the setup. */
export function splitFactoryAgentProblems(
  problems: ReadonlyArray<FactoryDefinitionProblem>,
  path: string,
  resolve: MessageResolver,
): {
  readonly byField: ReadonlyMap<FactoryAgentField, ReadonlyArray<string>>;
  readonly other: ReadonlyArray<FactoryDefinitionProblem>;
} {
  const byField = new Map<FactoryAgentField, Array<string>>();
  const other: Array<FactoryDefinitionProblem> = [];
  for (const problem of problems) {
    if (problem.severity !== "error") continue;
    const field = problem.file === path ? factoryAgentFieldOf(problem) : null;
    if (field === null) {
      other.push(problem);
      continue;
    }
    byField.set(field, [...(byField.get(field) ?? []), factoryProblemText(problem, resolve)]);
  }
  return { byField, other };
}

/**
 * Which part of the setup a problem is in, in the owner's words. The server's own sentence
 * names files and keys, so it is shown only in the setup's text view.
 */
export function factoryProblemArea(
  problem: Pick<FactoryDefinitionProblem, "file">,
  resolve: MessageResolver,
): string {
  const file = problem.file ?? "";
  const agent = factoryAgentNameOf(file);
  if (agent !== null) return resolve(msg("Agent {name}", { name: agent }));
  const skill = /^skills\/([^/]+)/.exec(file)?.[1];
  if (skill !== undefined) return resolve(msg("Skill {name}", { name: skill }));
  const workflow = /^workflows\/([^/]+)\.ya?ml$/.exec(file)?.[1];
  if (workflow !== undefined)
    return workflow === "default"
      ? resolve(msg("Workflow", { $context: "setup area" }))
      : resolve(msg("Workflow {name}", { name: workflow }));
  const checks = /^checks\/([^/]+)\.ya?ml$/.exec(file)?.[1];
  if (checks !== undefined)
    return checks === "project"
      ? resolve(msg("Checks", { $context: "setup area" }))
      : resolve(msg("Checks {name}", { name: checks }));
  if (file === "factory.yaml") return resolve(msg("Project defaults", { $context: "setup area" }));
  return resolve(msg("Setup", { $context: "setup area" }));
}

/** The fields a problem can point at, in the words the setup screens use for them. */
const FIELD_WORDS: Readonly<Record<string, string>> = {
  title: msg("Title", { $context: "setup field" }),
  timeout: msg("Time limit", { $context: "setup field" }),
  next: msg("Then", { $context: "setup field: the stages that may follow" }),
  onFail: msg("When it fails", { $context: "setup field" }),
  agent: msg("Agent", { $context: "setup field" }),
  check: msg("Checks", { $context: "setup field" }),
  guidance: msg("Guidance", { $context: "setup field" }),
  maxIterations: msg("Coordinator turns per run"),
  retries: msg("Rounds of fixes per stage"),
  run: msg("Command", { $context: "setup field" }),
  name: msg("Name", { $context: "setup field" }),
  env: msg("Environment variables"),
  description: msg("Description", { $context: "setup field" }),
  model: msg("Model", { $context: "setup field" }),
  runtimeMode: msg("Permission asked for"),
  maxRuntimeMode: msg("Highest permission"),
  autoStart: msg("Start Ready tasks on their own"),
  backlogToReady: msg("Move new tasks to Ready"),
  skills: msg("Skills", { $context: "setup field" }),
  mcpServers: msg("MCP servers"),
  canLaunch: msg("Helpers it may launch"),
  disallowedTools: msg("Tools it may not use"),
  tools: msg("Only these tools"),
  commands: msg("Checks", { $context: "setup field" }),
  stages: msg("Stages", { $context: "setup field" }),
  context: msg("Project guides", { $context: "setup field" }),
  format: msg("Setup format", { $context: "setup field" }),
};

/** Fields whose keys are names the owner chose, never field names. */
const MAP_FIELDS: ReadonlySet<string> = new Set(["env", "options", "stages", "mcpServers"]);

const PROBLEM_TEXT: Readonly<Record<string, string>> = {
  duplicate: msg("Two entries have the same name."),
  "empty-instructions": msg("The agent has no instructions."),
  "invalid-name": msg("A name should use lowercase letters, digits and hyphens."),
  "missing-field": msg("A required field is empty."),
  "unknown-field": msg("It has a field the factory does not know."),
  "unknown-check": msg("It names checks the setup does not have."),
  "unreachable-stage": msg("A stage can never be reached."),
  "no-pr-stage": msg("The workflow has no pull request stage."),
  "gate-bypass": msg("A stage can go around a gate."),
  "gate-no-approve": msg("A gate has no way to approve."),
  "gate-on-changes": msg(
    "A gate lets you request changes but names no stage to send them back to.",
  ),
  "gate-optional": msg("A gate can't be skipped."),
  "gate-reason": msg("A gate asks for a reason on a choice it does not offer."),
  "missing-context": msg("A project guide it names is not in the repository."),
  "missing-file": msg("A part of the setup is missing."),
  "invalid-skill": msg("A skill file is outside its skill."),
  "unused-agent": msg("No stage uses this agent."),
  "tool-grant-unused": msg(
    "A tool is granted to an agent that runs no stage: helpers use the tools of the agent that launches them, and the coordinator gets none.",
  ),
  "unused-check": msg("No stage runs these checks."),
  "unknown-file": msg("The factory does not read this part."),
  "unknown-agent": msg("It names an agent the setup does not have."),
  "unknown-skill": msg("It names a skill the setup does not have."),
  "unknown-stage": msg("It names a stage the workflow does not have."),
  "unknown-workflow": msg("It names a workflow the setup does not have."),
  "on-fail-not-next": msg("A stage sends failures to a stage it cannot go to next."),
  "mode-above-cap": msg("It asks for more permission than the project allows."),
  "helper-self": msg("An agent cannot launch itself as a helper."),
  "helper-instance": msg("A helper runs on a provider that cannot be launched from here."),
  "helper-servers": msg("A helper uses MCP servers its agent does not have."),
  "waits-on-approvals": msg("A stage would wait for approvals that never come."),
  "newer-format": msg("It was made by a newer version of the app."),
  "parse-error": msg("Its text could not be read."),
  "no-front-matter": msg("Its text could not be read."),
  "skill-missing-file": msg("The skill has no instructions."),
  "skill-no-description": msg("The skill has no description."),
  "skill-too-large": msg("The skill is too large."),
  "skills-too-large": msg("The skills are too large together."),
  "setup-too-large": msg("The setup is too large."),
  "no-setup": msg("This project has no factory setup yet, so its tasks can't start."),
};

/** What is wrong, in one plain sentence that names no file or key. */
export function factoryProblemText(
  problem: Pick<FactoryDefinitionProblem, "code" | "path">,
  resolve: MessageResolver,
): string {
  const known = Object.hasOwn(PROBLEM_TEXT, problem.code) ? PROBLEM_TEXT[problem.code] : undefined;
  if (known !== undefined && problem.code !== "missing-field") return resolve(known);
  // `stages.build.next`, `commands[0].timeout`: the last key names the field, unless it is a
  // name the owner chose inside a map field (`commands[0].env.CI`), where the map is the field.
  const keys = problem.path?.replace(/\[\d+\]/g, "").split(".") ?? [];
  const key =
    keys.length > 1 && MAP_FIELDS.has(keys.at(-2) ?? "")
      ? (keys.at(-2) ?? "")
      : (keys.at(-1) ?? "");
  const field = Object.hasOwn(FIELD_WORDS, key) ? FIELD_WORDS[key] : undefined;
  if (field === undefined)
    return resolve(known ?? msg("A value here is not one the factory can use."));
  return problem.code === "missing-field"
    ? resolve(msg("{field} is required.", { field: resolve(field) }))
    : resolve(msg("{field} has a value the factory can't use.", { field: resolve(field) }));
}
