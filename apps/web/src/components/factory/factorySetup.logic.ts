import type { FactoryDefinitionFile, FactoryDefinitionProblem } from "@t3tools/contracts";
import {
  type FactoryAgentField,
  factoryAgentFieldOf,
  factoryAgentNameOf,
  readFactoryAgent,
} from "@t3tools/shared/factoryAgentFile";
import { msg } from "gt-react";

/** Claude Code's built-in tools an agent may list; with none listed it gets Claude Code's set. */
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

/** The files the Files tab edits as text: everything but agents and skills. */
export function factoryTextFilesOf(
  files: ReadonlyArray<FactoryDefinitionFile>,
): ReadonlyArray<FactoryDefinitionFile> {
  return files.filter(
    (file) => factoryAgentNameOf(file.path) === null && !file.path.startsWith("skills/"),
  );
}

/** A refused save's problems split into the editor's fields and the rest of the folder. */
export function splitFactoryAgentProblems(
  problems: ReadonlyArray<FactoryDefinitionProblem>,
  path: string,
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
    byField.set(field, [...(byField.get(field) ?? []), problem.message]);
  }
  return { byField, other };
}

/** Only a truly missing folder may get a starter; a file or link by its name, or an unreadable checkout, may not. */
export function factoryFolderMissing(problems: ReadonlyArray<FactoryDefinitionProblem>): boolean {
  return problems.some((problem) => problem.code === "no-folder");
}

/**
 * The first uncommitted checks file still in the folder, by its path inside the folder. Uncommitted
 * paths come from git, relative to the repository root, which may hold the project in a subfolder.
 */
export function factoryUncommittedChecks(
  uncommitted: ReadonlyArray<string>,
  folder: string,
  files: ReadonlyArray<FactoryDefinitionFile>,
): string | undefined {
  const marker = `${folder}/`;
  for (const path of uncommitted) {
    // The first match is the project's own folder; a later one is nested inside it.
    const at = path.startsWith(marker) ? 0 : path.indexOf(`/${marker}`) + 1;
    if (at === 0 && !path.startsWith(marker)) continue;
    const inside = path.slice(at + marker.length);
    if (inside.startsWith("checks/") && files.some((file) => file.path === inside)) return inside;
  }
  return undefined;
}
