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
  if (file.startsWith("workflows/")) return resolve(msg("Workflow", { $context: "setup area" }));
  if (file.startsWith("checks/")) return resolve(msg("Checks", { $context: "setup area" }));
  if (file === "factory.yaml") return resolve(msg("Project defaults", { $context: "setup area" }));
  return resolve(msg("Setup", { $context: "setup area" }));
}

const PROBLEM_TEXT: Readonly<Record<string, string>> = {
  duplicate: msg("Two entries have the same name."),
  "empty-instructions": msg("The agent has no instructions."),
  "invalid-name": msg("A name should use lowercase letters, digits and hyphens."),
  "missing-field": msg("A required field is empty."),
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
  problem: Pick<FactoryDefinitionProblem, "code">,
  resolve: MessageResolver,
): string {
  return resolve(PROBLEM_TEXT[problem.code] ?? msg("A value here is not one the factory can use."));
}
