import type {
  EnvironmentId,
  FactoryCard,
  FactoryStopReason,
  FactoryColumn,
  FactoryPriority,
  ProjectId,
} from "@t3tools/contracts";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { FactoryRequestId } from "@t3tools/contracts";
import { msg } from "gt-react";

import { randomUUID } from "~/lib/utils";

/** One id per user action; a retry of that same action reuses it, so it never applies twice. */
export const newFactoryRequestId = () => FactoryRequestId.make(randomUUID());

/** What a failed factory command says: the server's own sentence when it sent one. */
export function factoryFailureMessage(result: Parameters<typeof squashAtomCommandFailure>[0]) {
  const failure = squashAtomCommandFailure(result);
  return typeof failure === "object" && failure !== null && "message" in failure
    ? String(failure.message)
    : String(failure);
}

export const FACTORY_COLUMNS: ReadonlyArray<{
  readonly id: FactoryColumn;
  readonly name: string;
  readonly empty: string;
}> = [
  {
    id: "backlog",
    name: msg("Backlog", { $context: "factory board column of tasks not started" }),
    empty: msg("Nothing in the backlog."),
  },
  {
    id: "ready",
    name: msg("Ready", { $context: "factory board column of tasks waiting to start" }),
    empty: msg("Drop a task here to start it."),
  },
  {
    id: "working",
    name: msg("Working", { $context: "factory board column of running tasks" }),
    empty: msg("No task is running."),
  },
  {
    id: "needs-you",
    name: msg("Needs you", { $context: "factory board column of tasks waiting on the owner" }),
    empty: msg("Nothing is waiting on you."),
  },
  {
    id: "in-review",
    name: msg("In review", { $context: "factory board column of tasks with an open pull request" }),
    empty: msg("No pull request is open."),
  },
  {
    id: "done",
    name: msg("Done", { $context: "factory board column of finished tasks" }),
    empty: msg("Finished tasks land here."),
  },
];

export const FACTORY_PRIORITIES: ReadonlyArray<{
  readonly id: FactoryPriority;
  readonly label: string;
  /** How many of the three bars are full. */
  readonly bars: number;
}> = [
  { id: "urgent", label: msg("Urgent", { $context: "task priority" }), bars: 3 },
  { id: "high", label: msg("High", { $context: "task priority" }), bars: 3 },
  { id: "normal", label: msg("Normal", { $context: "task priority" }), bars: 2 },
  { id: "low", label: msg("Low", { $context: "task priority" }), bars: 1 },
];

export interface FactoryBoardSearch {
  /** The environment that serves the project, when the project id alone is ambiguous. */
  readonly env?: string;
}

export function readFactoryBoardSearch(raw: Record<string, unknown>): FactoryBoardSearch {
  return typeof raw.env === "string" && raw.env.length > 0 ? { env: raw.env.slice(0, 200) } : {};
}

/** Search and the priority filter work on the held cards and never ask the server again. */
export function filterFactoryCards(
  cards: ReadonlyArray<FactoryCard>,
  query: string,
  priority: FactoryPriority | "all",
): ReadonlyArray<FactoryCard> {
  const needle = query.trim().toLowerCase();
  return cards.filter(
    (card) =>
      (priority === "all" || card.priority === priority) &&
      (needle === "" ||
        card.title.toLowerCase().includes(needle) ||
        card.key.toLowerCase().includes(needle)),
  );
}

/** Acceptance criteria as typed in the form: one per line, blank lines dropped. */
export function factoryCriteriaLines(text: string): ReadonlyArray<string> {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

export interface FactoryProjectChoice {
  readonly environmentId: EnvironmentId;
  readonly id: ProjectId;
  readonly title: string;
  readonly isScratch?: true;
}

/**
 * The project a factory link opens: the one on screen when its environment has the factory on,
 * otherwise the first project of such an environment.
 */
export function pickFactoryProject<P extends FactoryProjectChoice>(
  projects: ReadonlyArray<P>,
  factoryEnvironmentIds: ReadonlyArray<EnvironmentId>,
  onScreen: { readonly environmentId: EnvironmentId; readonly projectId: ProjectId } | null,
): P | null {
  const candidates = projects.filter(
    (project) =>
      project.isScratch !== true && factoryEnvironmentIds.includes(project.environmentId),
  );
  return (
    candidates.find(
      (project) =>
        onScreen !== null &&
        project.environmentId === onScreen.environmentId &&
        project.id === onScreen.projectId,
    ) ??
    candidates[0] ??
    null
  );
}

/** Why a task stopped for the owner, in the owner's words (D39). */
export const FACTORY_STOP_REASON_WORDS: Record<FactoryStopReason, string> = {
  "sign-in": msg("A sign-in, secret or setting only you hold"),
  "business-rule": msg("A business rule nobody wrote down"),
  "visible-action": msg("An action other people will see"),
  gate: msg("A gate this project or task added"),
  "owner-stopped": msg("You stopped it"),
  "retries-spent": msg("Retries spent"),
  "machine-failed": msg("The machine kept failing"),
};
