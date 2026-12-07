import {
  type FactoryBoardCounts,
  type FactoryBoardStreamItem,
  type FactoryCard,
  type FactoryObjective,
  FactoryRequestError,
  type FactoryTaskStreamItem,
  type ProjectId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import { rpcInitialItems } from "../rpcInitialItems.ts";
import {
  factoryCardOf,
  factoryProjectStateOf,
  factoryProjectUnavailable,
  factoryTaskDetailOf,
  factoryTimelineEntryOf,
  type FactoryInstanceState,
} from "./factoryCards.ts";
import * as FactoryDefinitions from "./FactoryDefinitions.ts";
import * as FactoryStore from "./FactoryStore.ts";
import * as FactoryRunView from "./run/FactoryRunView.ts";
import { objectiveViewsOf } from "./objectives/objectiveRecord.ts";
import { ObjectiveStore } from "./objectives/ObjectiveStore.ts";
import { OWNER_ASK_EVENTS, ownerStopsOf } from "./run/runView.ts";

/** The window of the board's owner-stop count (D39). */
export const OWNER_STOP_DAYS = 30;
/** What the board last sent of the objectives, to send them again only when they changed. */
const signatureOf = (value: unknown): string => JSON.stringify(value) ?? "";
/** Past this many missed events a board gets a fresh snapshot instead of a replay. */
const REPLAY_LIMIT = 500;

export interface FactoryProjectContext {
  readonly projectId: ProjectId;
  readonly title: string;
  readonly workspaceRoot: string;
}

export interface FactoryViewContext {
  readonly project: FactoryProjectContext;
  readonly instance: FactoryInstanceState;
}

type BoardError = FactoryStore.FactoryStoreError | FactoryRequestError;

export class FactoryBoard extends Context.Service<
  FactoryBoard,
  {
    readonly subscribeBoard: (
      context: FactoryViewContext,
      afterSequence: number | undefined,
    ) => Stream.Stream<FactoryBoardStreamItem, BoardError>;
    readonly subscribeTask: (
      context: FactoryViewContext,
      number: number,
      afterSequence: number | undefined,
    ) => Stream.Stream<FactoryTaskStreamItem, BoardError>;
  }
>()("t3/factory/FactoryBoard") {}

const emptyCounts = (): { -readonly [K in keyof FactoryBoardCounts]: number } => ({
  backlog: 0,
  ready: 0,
  working: 0,
  needsYou: 0,
  inReview: 0,
  done: 0,
});

function factoryBoardCounts(cards: ReadonlyArray<FactoryCard>): FactoryBoardCounts {
  const counts = emptyCounts();
  for (const card of cards) {
    if (card.column === "needs-you") counts.needsYou += 1;
    else if (card.column === "in-review") counts.inReview += 1;
    else counts[card.column] += 1;
  }
  return counts;
}

const make = Effect.gen(function* () {
  const store = yield* FactoryStore.FactoryStore;
  const definitions = yield* FactoryDefinitions.FactoryDefinitions;
  const runView = yield* Effect.serviceOption(FactoryRunView.FactoryRunView);
  const objectiveStore = yield* ObjectiveStore;
  const objectivesOf = (projectId: ProjectId) =>
    objectiveViewsOf({ objectives: objectiveStore, store }, projectId);
  const cardOf = (task: FactoryStore.FactoryTaskRow, prefix: string) =>
    Option.match(runView, {
      onNone: () => Effect.succeed(factoryCardOf(task, prefix)),
      onSome: (view) => view.card(factoryCardOf(task, prefix), task),
    });

  const location = (context: FactoryViewContext, folder: string) => ({
    projectId: context.project.projectId,
    workspaceRoot: context.project.workspaceRoot,
    folder,
  });

  const projectState = Effect.fn("FactoryBoard.projectState")(function* (
    context: FactoryViewContext,
  ) {
    const project = yield* store.getProject(context.project.projectId);
    if (Option.isNone(project) || !project.value.enabled)
      return yield* factoryProjectUnavailable(Option.isSome(project));
    const current =
      project.value.currentDefinitionHash === null
        ? Option.none()
        : yield* store.getVersion(context.project.projectId, project.value.currentDefinitionHash);
    const since = DateTime.formatIso(
      DateTime.subtract(yield* DateTime.now, { days: OWNER_STOP_DAYS }),
    );
    const stops = yield* store.ownerStops(context.project.projectId, since, OWNER_ASK_EVENTS);
    return {
      row: project.value,
      current: Option.getOrNull(current),
      state: factoryProjectStateOf({
        projectId: context.project.projectId,
        title: context.project.title,
        project: project.value,
        current: Option.getOrNull(current),
        instance: context.instance,
        ownerStops: ownerStopsOf(stops, OWNER_STOP_DAYS),
      }),
    };
  });

  /** Changes to a folder not yet imported, settled, while a view is open. */
  const folderChecks = (context: FactoryViewContext, folder: string) =>
    definitions.changes(location(context, folder)).pipe(
      Stream.debounce(Duration.millis(300)),
      Stream.mapEffect(() => definitions.refresh(location(context, folder)).pipe(Effect.ignore)),
      Stream.drain,
    );

  const subscribeBoard = (context: FactoryViewContext, afterSequence: number | undefined) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const projectId = context.project.projectId;
        // Subscribe before any read, so nothing committed meanwhile is missed.
        const wakeUps = yield* PubSub.subscribe(store.wakeUps);
        const first = yield* projectState(context);
        yield* definitions.refresh(location(context, first.row.folder));
        const header = yield* projectState(context);
        const high = yield* store.highWater({ projectId });
        const lastSent = yield* Ref.make(high);
        const objectives = yield* objectivesOf(projectId);
        // Sent again only when they changed: a run's every event wakes the board.
        const lastObjectives = yield* Ref.make(signatureOf(objectives));
        /** Of each objective's task, what its objective shows of it; most run events change none. */
        const shownOf = (card: FactoryCard) =>
          `${card.column}|${card.pullRequest?.state ?? ""}|${card.pullRequest?.number ?? ""}`;
        const lastShown = yield* Ref.make(new Map<string, string>());

        const cardsFor = Effect.fn("FactoryBoard.cards")(function* () {
          const [tasks, project] = yield* Effect.all([
            store.listBoardTasks(projectId),
            projectState(context),
          ]);
          return {
            project,
            cards: yield* Effect.forEach(tasks, (task) => cardOf(task, project.row.taskPrefix)),
          };
        });

        const changedCards = Effect.fn("FactoryBoard.changedCards")(function* (
          after: number,
          limit: number,
        ) {
          const events = yield* store.eventsAfter({ projectId }, after, limit);
          const lastByTask = new Map<string, number>();
          for (const event of events) lastByTask.set(event.taskId, event.seq);
          const items: Array<FactoryBoardStreamItem> = [];
          for (const [taskId, sequence] of [...lastByTask].toSorted((a, b) => a[1] - b[1])) {
            const task = yield* store.getTask(taskId as never);
            if (Option.isNone(task) || task.value.state === "archived") {
              items.push({ kind: "card.removed", sequence, taskId: taskId as never });
              continue;
            }
            items.push({
              kind: "card.upserted",
              sequence,
              card: yield* cardOf(task.value, header.row.taskPrefix),
            });
          }
          return { items, last: events.at(-1)?.seq ?? after };
        });

        let initial: ReadonlyArray<FactoryBoardStreamItem>;
        const missed =
          afterSequence === undefined || afterSequence > high
            ? REPLAY_LIMIT + 1
            : (yield* store.eventsAfter({ projectId }, afterSequence, REPLAY_LIMIT + 1)).length;
        if (afterSequence === undefined || missed > REPLAY_LIMIT) {
          const { cards } = yield* cardsFor();
          initial = [
            {
              kind: "snapshot",
              snapshotSequence: high,
              project: header.state,
              cards,
              counts: factoryBoardCounts(cards),
              objectives,
            },
            { kind: "synchronized" },
          ];
        } else {
          const { items } = yield* changedCards(afterSequence, REPLAY_LIMIT);
          initial = [
            ...items,
            { kind: "project.updated", project: header.state, objectives },
            { kind: "synchronized" },
          ];
        }

        const tail = Stream.fromSubscription(wakeUps).pipe(
          Stream.filter((wakeUp) => wakeUp.projectId === projectId),
          Stream.mapEffect(
            Effect.fnUntraced(function* (wakeUp) {
              const items: Array<FactoryBoardStreamItem> = [];
              const after = yield* Ref.get(lastSent);
              const changed = yield* changedCards(after, REPLAY_LIMIT);
              yield* Ref.set(lastSent, changed.last);
              // A task that finished changes the owner-stop count in the header.
              const finished = changed.items.some(
                (item) => item.kind === "card.upserted" && item.card.column === "done",
              );
              // Objectives are read again only when the change could touch one: a project-level
              // change, or a card of an objective's task.
              const shown = new Map(yield* Ref.get(lastShown));
              let touchesObjective = wakeUp.taskId === null;
              for (const item of changed.items) {
                if (item.kind === "card.removed") {
                  touchesObjective ||= shown.delete(item.taskId);
                } else if (item.kind === "card.upserted" && item.card.objective !== undefined) {
                  const now = shownOf(item.card);
                  if (shown.get(item.card.taskId) !== now) {
                    shown.set(item.card.taskId, now);
                    touchesObjective = true;
                  }
                }
              }
              yield* Ref.set(lastShown, shown);
              let objectives: ReadonlyArray<FactoryObjective> | undefined;
              if (touchesObjective) {
                const now = yield* objectivesOf(projectId);
                const text = signatureOf(now);
                if (text !== (yield* Ref.get(lastObjectives))) {
                  yield* Ref.set(lastObjectives, text);
                  objectives = now;
                }
              }
              if (wakeUp.taskId === null || finished || objectives !== undefined) {
                const project = yield* projectState(context);
                items.push({
                  kind: "project.updated",
                  project: project.state,
                  ...(objectives === undefined ? {} : { objectives }),
                });
              }
              items.push(...changed.items);
              return items;
            }),
          ),
          Stream.flatMap((items) => Stream.fromIterable(items)),
        );

        return rpcInitialItems(initial).pipe(
          Stream.concat(Stream.merge(tail, folderChecks(context, header.row.folder))),
        );
      }),
    );

  const subscribeTask = (
    context: FactoryViewContext,
    number: number,
    afterSequence: number | undefined,
  ) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const projectId = context.project.projectId;
        const wakeUps = yield* PubSub.subscribe(store.wakeUps);
        const header = yield* projectState(context);
        const found = yield* store.getTaskByNumber(projectId, number);
        if (Option.isNone(found))
          return yield* new FactoryRequestError({
            reason: "not-found",
            message: "This task does not exist in this project.",
          });
        const taskId = found.value.taskId;
        const detail = Effect.fn("FactoryBoard.taskDetail")(function* () {
          const [task, project] = yield* Effect.all([store.getTask(taskId), projectState(context)]);
          const row = Option.getOrThrow(task);
          const pinned =
            row.definitionHash === null
              ? Option.none()
              : yield* store.getVersion(projectId, row.definitionHash);
          const base = factoryTaskDetailOf({
            task: row,
            prefix: project.row.taskPrefix,
            definition: Option.isSome(pinned) ? pinned.value : project.current,
          });
          return Option.isNone(runView)
            ? base
            : yield* runView.value.detail(base, row, project.row.taskPrefix);
        });
        const high = yield* store.highWater({ taskId });
        const lastSent = yield* Ref.make(high);
        const replay =
          afterSequence !== undefined && afterSequence <= high
            ? yield* store.eventsAfter({ taskId }, afterSequence, REPLAY_LIMIT + 1)
            : null;
        let initial: ReadonlyArray<FactoryTaskStreamItem>;
        if (replay === null || replay.length > REPLAY_LIMIT) {
          // Only up to the snapshot's sequence: anything later arrives once, from the live tail.
          const timeline = (yield* store.eventsAfter({ taskId }, 0, 10_000)).filter(
            (event) => event.seq <= high,
          );
          initial = [
            {
              kind: "snapshot",
              snapshotSequence: high,
              task: yield* detail(),
              timeline: timeline.map(factoryTimelineEntryOf),
            },
            { kind: "synchronized" },
          ];
        } else {
          const task = yield* detail();
          initial = [
            ...replay.map((event): FactoryTaskStreamItem => ({
              kind: "timeline.appended",
              sequence: event.seq,
              entry: factoryTimelineEntryOf(event),
            })),
            ...(replay.length === 0
              ? []
              : [{ kind: "task.updated" as const, sequence: replay.at(-1)!.seq, task }]),
            { kind: "synchronized" },
          ];
        }
        const tail = Stream.fromSubscription(wakeUps).pipe(
          Stream.filter(
            (wakeUp) =>
              wakeUp.projectId === projectId &&
              (wakeUp.taskId === null || wakeUp.taskId === taskId),
          ),
          Stream.mapEffect(
            Effect.fnUntraced(function* () {
              const after = yield* Ref.get(lastSent);
              const events = yield* store.eventsAfter({ taskId }, after, REPLAY_LIMIT);
              const items: Array<FactoryTaskStreamItem> = events.map((event) => ({
                kind: "timeline.appended",
                sequence: event.seq,
                entry: factoryTimelineEntryOf(event),
              }));
              const last = events.at(-1)?.seq ?? after;
              yield* Ref.set(lastSent, last);
              items.push({ kind: "task.updated", sequence: last, task: yield* detail() });
              return items;
            }),
          ),
          Stream.flatMap((items) => Stream.fromIterable(items)),
        );
        return rpcInitialItems(initial).pipe(
          Stream.concat(Stream.merge(tail, folderChecks(context, header.row.folder))),
        );
      }),
    );

  return FactoryBoard.of({ subscribeBoard, subscribeTask });
});

export const layer = Layer.effect(FactoryBoard, make);
