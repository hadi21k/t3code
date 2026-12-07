import {
  type FactoryOwnerStops,
  type FactoryCard,
  type FactoryColumn,
  type FactoryDefinitionVersion,
  type FactoryProjectState,
  FactoryRequestError,
  type FactoryTaskDetail,
  type FactoryTimelineEntry,
  type ProjectId,
  type RuntimeMode,
} from "@t3tools/contracts";

import { factoryRunEntryOf } from "./run/timeline.ts";
import { storedFactoryOverrides } from "./FactoryOverrides.ts";
import type {
  FactoryEventRow,
  FactoryProjectRow,
  FactoryTaskRow,
  FactoryVersionRow,
} from "./FactoryStore.ts";

/** A card's column. Only Backlog and Ready are stored; until runs exist a started task is Working. */
export function factoryColumnOf(task: Pick<FactoryTaskRow, "state">): FactoryColumn {
  switch (task.state) {
    case "backlog":
      return "backlog";
    case "ready":
      return "ready";
    default:
      return "working";
  }
}

export const factoryTaskKey = (prefix: string, number: number) => `${prefix}-${number}`;

export function factoryCardOf(task: FactoryTaskRow, prefix: string): FactoryCard {
  const column = factoryColumnOf(task);
  return {
    taskId: task.taskId,
    projectId: task.projectId,
    number: task.number,
    key: factoryTaskKey(prefix, task.number),
    title: task.title,
    priority: task.priority,
    labels: task.labels,
    column,
    stageLabel: null,
    // Nothing starts yet, so no Ready task waits behind another; the scheduler fills this in.
    queuePosition: null,
    attention: null,
    failed: false,
    criteria: { passed: 0, total: task.criteria.length },
    pullRequest: null,
    waitingUntil: null,
    revision: task.revision,
    updatedAt: task.updatedAt,
    ...(task.objective === null ? {} : { objective: task.objective }),
  };
}

const factoryVersionSummary = (version: FactoryVersionRow): FactoryDefinitionVersion => ({
  hash: version.hash,
  ordinal: version.ordinal,
  createdAt: version.createdAt,
});

export interface FactoryInstanceState {
  readonly sealed: boolean;
  readonly maxConcurrentRuns: number;
}

/** An unsealed instance grants at most auto; files only ask for a mode, never grant one. */
export const factoryInstanceCap = (instance: Pick<FactoryInstanceState, "sealed">): RuntimeMode =>
  instance.sealed ? "full-access" : "auto";

export function factoryProjectStateOf(input: {
  readonly projectId: ProjectId;
  readonly title: string;
  readonly project: FactoryProjectRow;
  readonly current: FactoryVersionRow | null;
  readonly instance: FactoryInstanceState;
  readonly ownerStops?: FactoryOwnerStops;
}): FactoryProjectState {
  const content = input.current?.content ?? null;
  const requested: RuntimeMode = content?.maxRuntimeMode ?? "auto";
  return {
    projectId: input.projectId,
    title: input.title,
    taskPrefix: input.project.taskPrefix,
    enabled: input.project.enabled,
    definition: {
      current: input.current === null ? null : factoryVersionSummary(input.current),
      problems: input.project.problems,
      checkedAt: input.project.checkedAt,
    },
    runs: {
      // A personal override may only turn auto-start off.
      autoStart:
        (content?.autoStart ?? true) &&
        storedFactoryOverrides(input.project.overrides).runs?.autoStart !== false,
      backlogToReady: content?.backlogToReady ?? false,
      running: 0,
    },
    ...(input.ownerStops === undefined ? {} : { ownerStops: input.ownerStops }),
    permissionCap: factoryInstanceCap(input.instance),
    permissionRequested: requested,
    instance: {
      sealed: input.instance.sealed,
      maxConcurrentRuns: input.instance.maxConcurrentRuns,
      running: 0,
    },
    revision: input.project.revision,
  };
}

export function factoryTaskDetailOf(input: {
  readonly task: FactoryTaskRow;
  readonly prefix: string;
  readonly definition: FactoryVersionRow | null;
}): FactoryTaskDetail {
  const { task } = input;
  return {
    card: factoryCardOf(task, input.prefix),
    description: task.description,
    attachments: task.attachments,
    criteria: task.criteria.map((criterion) => ({
      ...criterion,
      verdict: "todo",
      evidence: null,
      fromStage: null,
    })),
    // Before a run, the pipeline is the stages of the setup new tasks start under.
    pipeline: (input.definition?.content.stages ?? []).map((stage) => ({
      stage: stage.name,
      title: stage.title,
      kind: stage.kind,
      state: "todo",
      iterations: 0,
    })),
    repository: task.repository,
    baseBranch: task.baseBranch,
    branch: null,
    extraGates: task.extraGates,
    definition: input.definition === null ? null : factoryVersionSummary(input.definition),
    attempt: task.attempt,
    runId: task.runId,
    createdAt: task.createdAt,
    startedAt: task.startedAt,
    finishedAt: task.finishedAt,
    archived: task.state === "archived",
  };
}

const COLUMN_WORDS: Record<FactoryColumn, string> = {
  backlog: "Backlog",
  ready: "Ready",
  working: "Working",
  "needs-you": "Needs you",
  "in-review": "In review",
  done: "Done",
};

const FIELD_WORDS: Record<string, string> = {
  title: "title",
  description: "description",
  acceptanceCriteria: "acceptance criteria",
  priority: "priority",
  labels: "labels",
  baseBranch: "base branch",
};

/** One timeline line, server-written English, from a stored event. */
export function factoryTimelineEntryOf(event: FactoryEventRow): FactoryTimelineEntry {
  const data = (event.data ?? {}) as Record<string, unknown>;
  const base = {
    sequence: event.seq,
    at: event.at,
    kind: event.kind,
    actor: event.actor,
    link: null,
    data: event.data as FactoryTimelineEntry["data"],
  };
  switch (event.kind) {
    case "task.created":
      return {
        ...base,
        tone: "muted",
        text:
          typeof data.objective === "number"
            ? "Task created from its objective's breakdown"
            : "Task created",
      };
    case "task.ready":
      return { ...base, tone: "info", text: "Moved to Ready: every task it waits on is merged" };
    case "task.archived":
      return {
        ...base,
        tone: "muted",
        text: data.by === "objective" ? "Archived with its objective's plan" : "Archived",
      };
    case "task.restored":
      return {
        ...base,
        tone: "muted",
        text: data.to === "done" ? "Restored to Done" : "Restored to Backlog",
      };
    case "task.updated": {
      const fields = Array.isArray(data.fields) ? (data.fields as ReadonlyArray<string>) : [];
      return {
        ...base,
        tone: "muted",
        text: `Edited: ${fields.map((field) => FIELD_WORDS[field] ?? field).join(", ")}`,
      };
    }
    case "task.moved": {
      const to = data.to as FactoryColumn;
      return to === "ready"
        ? { ...base, tone: "info", text: "Moved to Ready by you" }
        : to === "backlog"
          ? { ...base, tone: "muted", text: "Moved back to Backlog by you" }
          : { ...base, tone: "muted", text: `Moved to ${COLUMN_WORDS[to] ?? to}` };
    }
    default:
      return (
        factoryRunEntryOf(base, event.kind, data) ?? { ...base, tone: "muted", text: event.kind }
      );
  }
}

/** Why a project has no board: never turned on here, or turned off with its tasks kept. */
export const factoryProjectUnavailable = (turnedOff: boolean) =>
  turnedOff
    ? new FactoryRequestError({
        reason: "project-off",
        message: "The factory is off for this project. Its tasks are kept.",
      })
    : new FactoryRequestError({
        reason: "project-not-enabled",
        message: "This project has no factory on this instance yet.",
      });

/** A prefix from the project's name: its first two letters in capitals. */
export function defaultTaskPrefix(title: string): string {
  const letters = title.toUpperCase().replace(/[^A-Z]/g, "");
  return letters.length === 0 ? "T" : letters.slice(0, 2);
}
