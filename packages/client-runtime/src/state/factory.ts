import {
  FACTORY_WS_METHODS,
  type FactoryBoardStreamItem,
  type FactoryCard,
  type FactoryObjective,
  type FactoryProjectState,
  type FactoryTaskDetail,
  type FactoryTaskStreamItem,
  type FactoryTimelineEntry,
} from "@t3tools/contracts";
import * as Stream from "effect/Stream";
import type { Atom } from "effect/reactivity";

import type * as EnvironmentRegistry from "../connection/registry.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

/** One project's board as the client holds it: replaced by a snapshot, patched by items. */
export interface FactoryBoardState {
  readonly project: FactoryProjectState;
  /** Newest task first, as a new card lands at the top of its column. */
  readonly cards: ReadonlyArray<FactoryCard>;
  /** The project's objectives, newest first; re-sent whole when one changes. */
  readonly objectives: ReadonlyArray<FactoryObjective>;
  /** The highest sequence applied; an item at or below it is already shown. */
  readonly lastSequence: number;
  /** False from a snapshot until the server says the catch-up is complete. */
  readonly live: boolean;
}

const byNewest = (a: FactoryCard, b: FactoryCard) => b.number - a.number;

/** Applies one board stream item. Applying an item twice leaves the same board. */
export function applyFactoryBoardItem(
  state: FactoryBoardState | undefined,
  item: FactoryBoardStreamItem,
): FactoryBoardState | undefined {
  switch (item.kind) {
    case "snapshot":
      return {
        project: item.project,
        cards: [...item.cards].sort(byNewest),
        objectives: item.objectives ?? [],
        lastSequence: item.snapshotSequence,
        live: false,
      };
    case "synchronized":
      return state === undefined ? state : { ...state, live: true };
    case "project.updated":
      return state === undefined
        ? state
        : {
            ...state,
            project: item.project,
            ...(item.objectives === undefined ? {} : { objectives: item.objectives }),
          };
    case "card.upserted": {
      if (state === undefined || item.sequence <= state.lastSequence) return state;
      const others = state.cards.filter((card) => card.taskId !== item.card.taskId);
      return {
        ...state,
        cards: [...others, item.card].sort(byNewest),
        lastSequence: item.sequence,
      };
    }
    case "card.removed": {
      if (state === undefined || item.sequence <= state.lastSequence) return state;
      return {
        ...state,
        cards: state.cards.filter((card) => card.taskId !== item.taskId),
        lastSequence: item.sequence,
      };
    }
    default:
      // A kind this client does not know is skipped.
      return state;
  }
}

export interface FactoryTaskState {
  readonly task: FactoryTaskDetail;
  /** Oldest first, as the server sends it. */
  readonly timeline: ReadonlyArray<FactoryTimelineEntry>;
  readonly lastSequence: number;
  readonly live: boolean;
}

/** Applies one task stream item. Applying an item twice leaves the same page. */
function applyFactoryTaskItem(
  state: FactoryTaskState | undefined,
  item: FactoryTaskStreamItem,
): FactoryTaskState | undefined {
  switch (item.kind) {
    case "snapshot":
      return {
        task: item.task,
        timeline: item.timeline,
        lastSequence: item.snapshotSequence,
        live: false,
      };
    case "synchronized":
      return state === undefined ? state : { ...state, live: true };
    case "timeline.appended":
      if (state === undefined || item.sequence <= state.lastSequence) return state;
      return {
        ...state,
        timeline: [...state.timeline, item.entry],
        lastSequence: item.sequence,
      };
    case "task.updated":
      if (state === undefined || item.sequence < state.lastSequence) return state;
      return { ...state, task: item.task, lastSequence: item.sequence };
    default:
      return state;
  }
}

const accumulate =
  <S, I>(apply: (state: S | undefined, item: I) => S | undefined) =>
  <E, R>(stream: Stream.Stream<I, E, R>) =>
    stream.pipe(
      Stream.mapAccum(
        (): S | undefined => undefined,
        (state, item) => {
          const next = apply(state, item);
          return [next, next === undefined || next === state ? [] : [next]] as const;
        },
      ),
    );

export function createFactoryAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, E>,
) {
  return {
    board: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:factory:board",
      tag: FACTORY_WS_METHODS.boardSubscribe,
      transform: accumulate(applyFactoryBoardItem),
    }),
    task: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:factory:task",
      tag: FACTORY_WS_METHODS.taskSubscribe,
      transform: accumulate(applyFactoryTaskItem),
    }),
    createTask: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:factory:create-task",
      tag: FACTORY_WS_METHODS.taskCreate,
    }),
    updateTask: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:factory:update-task",
      tag: FACTORY_WS_METHODS.taskUpdate,
    }),
    moveTask: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:factory:move-task",
      tag: FACTORY_WS_METHODS.taskMove,
    }),
    enableProject: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:factory:enable-project",
      tag: FACTORY_WS_METHODS.projectEnable,
    }),
    archiveTask: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:factory:archive-task",
      tag: FACTORY_WS_METHODS.taskArchive,
    }),
    updateProject: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:factory:update-project",
      tag: FACTORY_WS_METHODS.projectUpdate,
    }),
    cancelTask: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:factory:cancel-task",
      tag: FACTORY_WS_METHODS.taskCancel,
    }),
    resumeTask: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:factory:resume-task",
      tag: FACTORY_WS_METHODS.taskResume,
    }),
    objectiveCommand: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:factory:objective-command",
      tag: FACTORY_WS_METHODS.objectiveCommand,
    }),
    answerApproval: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:factory:answer-approval",
      tag: FACTORY_WS_METHODS.approvalAnswer,
    }),
    // Read when the Changes or Pull request tab opens: git and the forge are asked, so never polled.
    taskChanges: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:factory:task-changes",
      tag: FACTORY_WS_METHODS.taskChanges,
      staleTimeMs: 0,
    }),
    /** The project's stored setup as files, read each time the setup page opens. */
    definition: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:factory:definition",
      tag: FACTORY_WS_METHODS.definitionRead,
      staleTimeMs: 0,
    }),
    /** The board's reports from the run record, read when the reports page opens. */
    reports: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:factory:reports",
      tag: FACTORY_WS_METHODS.reports,
      staleTimeMs: 0,
    }),
    // Benchmarks (D44): read when their page or the board opens; a running one is refreshed there.
    benchOptions: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:factory:bench-options",
      tag: FACTORY_WS_METHODS.benchOptions,
      staleTimeMs: 0,
    }),
    benchList: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:factory:bench-list",
      tag: FACTORY_WS_METHODS.benchList,
      staleTimeMs: 0,
    }),
    benchDetail: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:factory:bench-detail",
      tag: FACTORY_WS_METHODS.benchDetail,
      staleTimeMs: 0,
    }),
    benchStart: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:factory:bench-start",
      tag: FACTORY_WS_METHODS.benchStart,
    }),
    benchCancel: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:factory:bench-cancel",
      tag: FACTORY_WS_METHODS.benchCancel,
    }),
    benchSettings: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:factory:bench-settings",
      tag: FACTORY_WS_METHODS.benchSettings,
    }),
    // Read when the History section opens, never polled.
    definitionHistory: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:factory:definition-history",
      tag: FACTORY_WS_METHODS.definitionHistory,
      staleTimeMs: 0,
    }),
    definitionVersion: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:factory:definition-version",
      tag: FACTORY_WS_METHODS.definitionVersion,
    }),
    restoreDefinition: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:factory:restore-definition",
      tag: FACTORY_WS_METHODS.definitionRestore,
    }),
    importDefinition: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:factory:import-definition",
      tag: FACTORY_WS_METHODS.definitionImport,
    }),
    saveDefinition: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:factory:save-definition",
      tag: FACTORY_WS_METHODS.definitionSave,
    }),
    createStarter: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:factory:create-starter",
      tag: FACTORY_WS_METHODS.definitionStarter,
    }),
    updateKnowledge: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:factory:update-knowledge",
      tag: FACTORY_WS_METHODS.knowledgeUpdate,
    }),
  };
}
