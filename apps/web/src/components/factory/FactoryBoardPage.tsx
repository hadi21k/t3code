import { useAtomValue } from "@effect/atom-react";
import {
  DndContext,
  type DragEndEvent,
  DragOverlay,
  PointerSensor,
  useDroppable,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import {
  type EnvironmentId,
  type FactoryCard as FactoryCardData,
  type FactoryColumn,
  factoryMoveDecision,
  type FactoryOwnerStops as FactoryOwnerStopsData,
  type FactoryPriority,
  type ProjectId,
} from "@t3tools/contracts";
import { Link, useNavigate } from "@tanstack/react-router";
import {
  ChartColumnIcon,
  CircleCheckBigIcon,
  CircleDashedIcon,
  CirclePlayIcon,
  EllipsisIcon,
  GaugeIcon,
  HandIcon,
  InboxIcon,
  ListFilterIcon,
  PlusIcon,
  SlidersHorizontalIcon,
  SquareKanbanIcon,
  TargetIcon,
  type LucideIcon,
} from "lucide-react";
import { T, useGT, useMessages, Var } from "gt-react";
import { useState } from "react";

import { PullRequestGlyph } from "~/components/pullRequest/pullRequestIcons";
import { PullRequestSearchInput } from "~/components/pullRequest/PullRequestListFilters";
import { Button } from "~/components/ui/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "~/components/ui/empty";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "~/components/ui/menu";
import { RefreshIcon } from "~/components/ui/refresh-icon";
import { Skeleton } from "~/components/ui/skeleton";
import { toastManager } from "~/components/ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { PullRequestCompactFilterMenu } from "~/components/pullRequest/PullRequestCompactFilterMenu";
import { cn } from "~/lib/utils";
import { factory } from "~/state/factory";
import { useAtomCommand } from "~/state/use-atom-command";

import { FactoryBenchUsage } from "./FactoryBenchUsage";
import { FactoryCard, FactoryCardPreview, FactoryPriorityBarsIcon } from "./FactoryCard";
import {
  FACTORY_COLUMNS,
  FACTORY_PRIORITIES,
  FACTORY_STOP_REASON_WORDS,
  filterFactoryCards,
  newFactoryRequestId,
} from "./factoryBoard.logic";
import { useFactoryQuery } from "./factoryFailure";
import { FactoryNewObjectiveDialog } from "./FactoryNewObjectiveDialog";
import { FactoryNewTaskDialog } from "./FactoryNewTaskForm";
import { waitsOnOf } from "./factoryObjective.logic";
import { FactoryObjectivesList } from "./FactoryObjectivesList";
import { FactoryPage, useFactoryPageTarget } from "./FactoryPage";
import { useFactorySetupSearch } from "./FactorySetupPage";
import { FactoryStarterButton } from "./FactoryStarterButton";
import { factoryFailureToast } from "./factoryToast";
import { FactoryWarningLine } from "./FactoryWarningLine";

const newRequestId = newFactoryRequestId;

/** The card's priority bars as menu icons, one component per priority. */
const priorityIcon = (bars: number) =>
  function FactoryPriorityIcon({ className }: { readonly className?: string }) {
    return <FactoryPriorityBarsIcon bars={bars} {...(className ? { className } : {})} />;
  };
const PRIORITY_ICONS = Object.fromEntries(
  FACTORY_PRIORITIES.map((entry) => [entry.id, priorityIcon(entry.bars)]),
) as Record<FactoryPriority, ReturnType<typeof priorityIcon>>;

const COLUMN_ICONS: Record<FactoryColumn, LucideIcon> = {
  backlog: InboxIcon,
  ready: CircleDashedIcon,
  working: CirclePlayIcon,
  "needs-you": HandIcon,
  "in-review": PullRequestGlyph.pullRequest,
  done: CircleCheckBigIcon,
};

/** Wraps a control the lost connection disables, so the reason shows where it is hovered. */
function OfflineHint({
  offline,
  children,
}: {
  readonly offline: boolean;
  readonly children: React.ReactElement;
}) {
  if (!offline) return children;
  return (
    <Tooltip>
      <TooltipTrigger render={<span className="inline-flex" />}>{children}</TooltipTrigger>
      <TooltipPopup>
        <T>Reconnect this environment to change tasks.</T>
      </TooltipPopup>
    </Tooltip>
  );
}

function FactoryColumnSection({
  column,
  name,
  count,
  children,
  droppable,
}: {
  readonly column: FactoryColumn;
  readonly name: string;
  readonly count: number | null;
  readonly children: React.ReactNode;
  readonly droppable: boolean;
}) {
  const { setNodeRef, isOver } = useDroppable({ id: column, disabled: !droppable });
  const Icon = COLUMN_ICONS[column];
  return (
    <section
      ref={setNodeRef}
      aria-label={name}
      data-testid={`factory-column-${column}`}
      className={cn(
        "flex min-h-[min(620px,70dvh)] min-w-44 flex-1 basis-0 flex-col gap-1 rounded-md",
        isOver && "outline-2 outline-primary/40",
      )}
    >
      <h2 className="flex items-center gap-1.5 px-3 font-medium text-muted-foreground text-xs">
        <Icon aria-hidden className="size-3.5 shrink-0" />
        <span>{name}</span>
        {count === null ? null : <span className="font-normal tabular-nums">{count}</span>}
      </h2>
      {children}
    </section>
  );
}

function FactoryBoardLoading() {
  const m = useMessages();
  return (
    <div className="flex gap-3" role="status" aria-label={m(FACTORY_COLUMNS[0]!.name)}>
      <span className="sr-only">
        <T>Loading the board…</T>
      </span>
      {FACTORY_COLUMNS.map((column) => (
        <FactoryColumnSection
          key={column.id}
          column={column.id}
          name={m(column.name)}
          count={null}
          droppable={false}
        >
          {column.id === "done" ? null : (
            <div aria-hidden className="flex flex-col gap-2">
              <Skeleton className="h-14" />
              <Skeleton className="h-14" />
            </div>
          )}
        </FactoryColumnSection>
      ))}
    </div>
  );
}

export function FactoryBoardPage() {
  const target = useFactoryPageTarget();
  if (target.kind !== "ready")
    return (
      <FactoryPage target={target}>
        {target.kind === "loading" ? <FactoryBoardLoading /> : null}
      </FactoryPage>
    );
  return (
    <FactoryBoard
      // Another project is another board: its form, search and pending moves start fresh.
      key={`${target.environmentId}:${target.projectId}`}
      environmentId={target.environmentId}
      projectId={target.projectId}
      projectKey={target.projectKey}
      title={target.title}
      offline={target.offline}
      instanceLabel={target.instanceLabel}
    />
  );
}

export function FactoryBoard({
  environmentId,
  projectId,
  projectKey,
  title,
  offline,
  instanceLabel,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly projectKey: string;
  readonly title: string;
  readonly offline: boolean;
  readonly instanceLabel: string;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const board = useFactoryQuery(factory.board({ environmentId, input: { projectId } }));
  const canOperate = useAtomValue(factory.moveTask.permissionAtom(environmentId));
  const canEnable = useAtomValue(factory.enableProject.permissionAtom(environmentId));
  const moveTask = useAtomCommand(factory.moveTask, {
    label: "factory move",
    reportFailure: false,
  });
  const enableProject = useAtomCommand(factory.enableProject, {
    label: "factory enable",
    reportFailure: false,
  });
  const archiveTask = useAtomCommand(factory.archiveTask, {
    label: "factory archive",
    reportFailure: false,
  });
  const updateProject = useAtomCommand(factory.updateProject, {
    label: "factory turn off",
    reportFailure: false,
  });
  const navigate = useNavigate();
  const setupSearch = useFactorySetupSearch({ environmentId, projectId }) ?? {};
  const [query, setQuery] = useState("");
  const [priority, setPriority] = useState<FactoryPriority | "all">("all");
  const [formOpen, setFormOpen] = useState(false);
  const [objectiveFormOpen, setObjectiveFormOpen] = useState(false);
  const [pending, setPending] = useState<ReadonlySet<string>>(new Set());
  const [dragging, setDragging] = useState<FactoryCardData | null>(null);
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 6 } }));

  const say = (text: string) => toastManager.add({ type: "info", title: text });

  const move = async (card: FactoryCardData, to: FactoryColumn) => {
    const decision = factoryMoveDecision(card.column, to);
    if (decision.kind === "same") return;
    if (offline) return;
    if (decision.kind === "refused") {
      say(
        decision.refusal === "only-backlog-or-ready"
          ? gt("A task can only go to Ready from here. The factory moves it after that.")
          : gt(
              "{key} moves on its own while the factory works. To stop it, open the task and cancel the run.",
              { key: card.key },
            ),
      );
      return;
    }
    setPending((held) => new Set(held).add(card.taskId));
    const result = await moveTask({
      environmentId,
      input: {
        requestId: newRequestId(),
        taskId: card.taskId,
        expectedRevision: card.revision,
        to: decision.to,
      },
    });
    setPending((held) => {
      const next = new Set(held);
      next.delete(card.taskId);
      return next;
    });
    if (result._tag === "Failure") {
      factoryFailureToast(gt("Could not move {key}", { key: card.key }), result);
      return;
    }
    if (decision.to === "ready") say(gt("{key} is Ready.", { key: card.key }));
  };

  const onDragEnd = (event: DragEndEvent) => {
    setDragging(null);
    const card = event.active.data.current?.card as FactoryCardData | undefined;
    const to = event.over?.id as FactoryColumn | undefined;
    if (card === undefined || to === undefined) return;
    void move(card, to);
  };

  const enable = async () => {
    const result = await enableProject({
      environmentId,
      input: { requestId: newRequestId(), projectId },
    });
    if (result._tag === "Failure") factoryFailureToast(gt("Could not turn the factory on"), result);
    else board.refresh();
  };

  const archive = async (card: FactoryCardData) => {
    if (offline) return;
    const result = await archiveTask({
      environmentId,
      input: { requestId: newRequestId(), taskId: card.taskId },
    });
    if (result._tag === "Failure") {
      factoryFailureToast(gt("Could not archive {key}", { key: card.key }), result);
      return;
    }
    // The board leaves archived tasks out, so the way back is offered here.
    toastManager.add({
      type: "info",
      title: gt("{key} archived.", { key: card.key }),
      actionProps: {
        children: gt("Undo", { $context: "verb, brings an archived task back" }),
        onClick: () =>
          void moveTask({
            environmentId,
            input: {
              requestId: newRequestId(),
              taskId: card.taskId,
              expectedRevision: card.revision + 1,
              to: "backlog",
            },
          }).then((undone) => {
            if (undone._tag === "Failure")
              factoryFailureToast(gt("Could not bring {key} back", { key: card.key }), undone);
          }),
      },
    });
  };

  const turnOff = async () => {
    if (offline || board.data === null) return;
    const result = await updateProject({
      environmentId,
      input: {
        requestId: newRequestId(),
        projectId,
        expectedRevision: board.data.project.revision,
        patch: { enabled: false },
      },
    });
    if (result._tag === "Failure")
      factoryFailureToast(gt("Could not turn the factory off"), result);
    else {
      say(gt("The factory is off for {project}. Its tasks are kept.", { project: title }));
      board.refresh();
    }
  };

  const openSetup = () => void navigate({ to: "/settings/factory", search: setupSearch });

  const failure = board.failure as { readonly _tag?: string; readonly reason?: string } | null;
  // A failed stream keeps its last board, so these are read from the failure alone.
  const turnedOff = failure?._tag === "FactoryRequestError" && failure.reason === "project-off";
  const notEnabled =
    turnedOff ||
    (failure?._tag === "FactoryRequestError" && failure.reason === "project-not-enabled");
  const state = notEnabled ? null : board.data;

  const headerActions = (
    <>
      <Button
        variant="ghost-muted"
        size="sm"
        disabled={state === null}
        render={
          <Link
            to="/projects/$projectKey/factory/reports"
            params={{ projectKey }}
            search={{ env: environmentId }}
          />
        }
      >
        <ChartColumnIcon />
        <T context="opens the factory's reports">Reports</T>
      </Button>
      <Button
        variant="ghost-muted"
        size="sm"
        disabled={state === null}
        render={
          <Link
            to="/projects/$projectKey/factory/benchmarks"
            params={{ projectKey }}
            search={{ env: environmentId }}
          />
        }
      >
        <GaugeIcon />
        <T context="opens the factory's benchmarks">Benchmarks</T>
      </Button>
      <Button
        variant="ghost-muted"
        size="sm"
        disabled={state === null}
        render={<Link to="/settings/factory" search={setupSearch} />}
      >
        <SlidersHorizontalIcon />
        <T context="opens the factory setup screens">Setup</T>
      </Button>
      <Menu>
        <OfflineHint offline={offline}>
          <MenuTrigger
            render={
              <Button
                size="icon-sm"
                variant="ghost-muted"
                disabled={offline || !canEnable || state === null}
                aria-label={gt("Factory options for this project")}
              />
            }
          >
            <EllipsisIcon />
          </MenuTrigger>
        </OfflineHint>
        <MenuPopup align="end">
          <MenuItem onClick={() => void turnOff()}>
            <T>Turn off the factory for this project</T>
          </MenuItem>
        </MenuPopup>
      </Menu>
    </>
  );

  // Search and filters as the issues list lays them out (issue/IssuesPage.tsx).
  const toolbar = (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <div className="min-w-48 flex-1">
          <PullRequestSearchInput
            value={query}
            label={gt("Search tasks")}
            placeholder={gt("Search tasks")}
            onChange={setQuery}
            onSubmit={setQuery}
          />
        </div>
        <PullRequestCompactFilterMenu
          label={gt("Priority")}
          outlined
          value={priority}
          options={[
            { value: "all", label: gt("All priorities"), Icon: ListFilterIcon },
            ...FACTORY_PRIORITIES.map((entry) => ({
              value: entry.id,
              label: resolve(entry.label),
              Icon: PRIORITY_ICONS[entry.id],
            })),
          ]}
          onChange={setPriority}
        />
        <Button
          size="icon"
          variant="outline"
          aria-label={gt("Refresh")}
          onClick={() => board.refresh()}
          disabled={board.isPending}
        >
          <RefreshIcon size="md" refreshing={board.isPending} />
        </Button>
        <OfflineHint offline={offline}>
          <Button
            variant="outline"
            disabled={offline || !canOperate || state === null}
            onClick={() => setObjectiveFormOpen(true)}
          >
            <TargetIcon />
            <T>New objective</T>
          </Button>
        </OfflineHint>
        <OfflineHint offline={offline}>
          <Button
            disabled={offline || !canOperate || state === null}
            onClick={() => setFormOpen(true)}
          >
            <PlusIcon />
            <T>New task</T>
          </Button>
        </OfflineHint>
      </div>
      <div className="flex flex-wrap gap-x-4 gap-y-1">
        {state?.project.ownerStops === undefined ? null : (
          <FactoryOwnerStops stops={state.project.ownerStops} />
        )}
        {state === null ? null : (
          <FactoryBenchUsage
            environmentId={environmentId}
            projectId={projectId}
            projectKey={projectKey}
          />
        )}
      </div>
    </div>
  );

  let body: React.ReactNode;
  const emptyMedia = (
    <EmptyMedia variant="icon">
      <SquareKanbanIcon />
    </EmptyMedia>
  );
  if (state === null && turnedOff) {
    body = (
      <Empty>
        {emptyMedia}
        <EmptyHeader>
          <EmptyTitle>
            <T>Factory is off</T>
          </EmptyTitle>
          <EmptyDescription>
            <T>Its tasks and history are kept. Turn it back on to see the board again.</T>
          </EmptyDescription>
        </EmptyHeader>
        <EmptyContent>
          <OfflineHint offline={offline}>
            <Button disabled={offline || !canEnable} onClick={() => void enable()}>
              <T>Turn the factory back on</T>
            </Button>
          </OfflineHint>
        </EmptyContent>
      </Empty>
    );
  } else if (state === null && notEnabled) {
    body = (
      <Empty>
        {emptyMedia}
        <EmptyHeader>
          <EmptyTitle>
            <T>No factory yet</T>
          </EmptyTitle>
          <EmptyDescription>
            <T>
              Use the factory in this project to keep a board of tasks for <Var>{title}</Var>. It
              starts from a setup you can review.
            </T>
          </EmptyDescription>
        </EmptyHeader>
        <EmptyContent>
          <OfflineHint offline={offline}>
            <Button disabled={offline || !canEnable} onClick={() => void enable()}>
              <T>Use the factory in this project</T>
            </Button>
          </OfflineHint>
        </EmptyContent>
      </Empty>
    );
  } else if (state === null && board.error !== null) {
    body = (
      <Empty role="alert">
        {emptyMedia}
        <EmptyHeader>
          <EmptyTitle>
            <T>Could not load the board</T>
          </EmptyTitle>
          <EmptyDescription>{board.error}</EmptyDescription>
        </EmptyHeader>
        <EmptyContent>
          <Button
            size="sm"
            variant="outline"
            onClick={() => board.refresh()}
            disabled={board.isPending}
            aria-busy={board.isPending}
          >
            <RefreshIcon size="sm" refreshing={board.isPending} />
            <T>Retry</T>
          </Button>
        </EmptyContent>
      </Empty>
    );
  } else if (state === null) {
    body = <FactoryBoardLoading />;
  } else {
    const shown = filterFactoryCards(state.cards, query, priority);
    const filtering = query.trim() !== "" || priority !== "all";
    const errors = state.project.definition.problems.filter(
      (problem) => problem.severity === "error",
    );
    body = (
      <div className="flex flex-col gap-4">
        {board.error === null ? null : (
          <FactoryWarningLine refreshing={board.isPending} onRetry={() => board.refresh()}>
            <T>
              <Var>{board.error}</Var> Showing the tasks that loaded.
            </T>
          </FactoryWarningLine>
        )}
        {errors.length > 0 ? (
          <FactoryWarningLine
            action={
              <>
                {errors.some((problem) => problem.code === "no-setup") ? (
                  <FactoryStarterButton
                    environmentId={environmentId}
                    projectId={projectId}
                    offline={offline}
                    size="xs"
                    onCreated={() => board.refresh()}
                    review={{ label: gt("Open setup"), onClick: openSetup }}
                  />
                ) : null}
                <Button
                  size="xs"
                  variant="outline"
                  render={<Link to="/settings/factory" search={setupSearch} />}
                >
                  <T context="opens the factory setup screens">Setup</T>
                </Button>
              </>
            }
          >
            <T>The factory setup has a problem, so new tasks can't start.</T>
          </FactoryWarningLine>
        ) : null}
        {formOpen ? (
          <FactoryNewTaskDialog
            environmentId={environmentId}
            projectId={projectId}
            onClose={() => setFormOpen(false)}
          />
        ) : null}
        {objectiveFormOpen ? (
          <FactoryNewObjectiveDialog
            environmentId={environmentId}
            projectId={projectId}
            projectKey={projectKey}
            onClose={() => setObjectiveFormOpen(false)}
          />
        ) : null}
        <FactoryObjectivesList
          objectives={state.objectives}
          cards={state.cards}
          environmentId={environmentId}
          projectKey={projectKey}
        />
        <DndContext
          sensors={sensors}
          onDragStart={(event) =>
            setDragging((event.active.data.current?.card as FactoryCardData | undefined) ?? null)
          }
          onDragCancel={() => setDragging(null)}
          onDragEnd={onDragEnd}
        >
          <div className="flex gap-3 overflow-x-auto pb-4" data-testid="factory-board">
            {FACTORY_COLUMNS.map((column) => {
              const cards = shown.filter((card) => card.column === column.id);
              const total = state.cards.filter((card) => card.column === column.id).length;
              const teach = column.id === "backlog" && state.cards.length === 0;
              return (
                <FactoryColumnSection
                  key={column.id}
                  column={column.id}
                  name={resolve(column.name)}
                  count={total}
                  droppable={!offline && canOperate}
                >
                  {cards.map((card) => (
                    <FactoryCard
                      key={card.taskId}
                      card={card}
                      environmentId={environmentId}
                      projectKey={projectKey}
                      waitsOn={waitsOnOf(card, state.cards)}
                      pending={pending.has(card.taskId)}
                      disabled={offline || !canOperate}
                      offline={offline}
                      onMove={(moved, to) => void move(moved, to)}
                      onArchive={(archived) => void archive(archived)}
                    />
                  ))}
                  {teach ? (
                    <div className="flex flex-col gap-2 px-3 py-2.5 text-sm">
                      <p>
                        <T>No tasks yet</T>
                      </p>
                      <p className="text-muted-foreground text-xs">
                        <T>
                          A task is one change: what to build and how you will know it is done. Add
                          one, move it to Ready, and the factory takes it to a pull request,
                          stopping where your setup asks for approval.
                        </T>
                      </p>
                      <OfflineHint offline={offline}>
                        <Button
                          size="sm"
                          variant="outline"
                          className="self-start"
                          disabled={offline || !canOperate}
                          onClick={() => setFormOpen(true)}
                        >
                          <PlusIcon />
                          <T>Add the first task</T>
                        </Button>
                      </OfflineHint>
                    </div>
                  ) : cards.length === 0 ? (
                    <p className="px-3 py-2 text-muted-foreground text-xs">
                      {filtering && total > 0 ? gt("No matches.") : resolve(column.empty)}
                    </p>
                  ) : null}
                </FactoryColumnSection>
              );
            })}
          </div>
          <DragOverlay dropAnimation={null}>
            {dragging === null ? null : <FactoryCardPreview card={dragging} />}
          </DragOverlay>
        </DndContext>
      </div>
    );
  }

  return (
    <FactoryPage
      target={{
        kind: "ready",
        environmentId,
        projectId,
        projectKey,
        title,
        offline,
        instanceLabel,
      }}
      onPickProject={(next) =>
        void navigate({
          to: "/projects/$projectKey/factory",
          params: { projectKey: next.id },
          search: { env: next.environmentId },
        })
      }
      toolbar={state === null && notEnabled ? null : toolbar}
      headerActions={state === null && notEnabled ? undefined : headerActions}
    >
      {body}
    </FactoryPage>
  );
}

/**
 * How often finished tasks stopped for the owner, and why (D39). The factory aims for none: a
 * stop is either the owner's alone or a failure to fix.
 */
function FactoryOwnerStops({ stops }: { readonly stops: FactoryOwnerStopsData }) {
  const gt = useGT();
  const resolve = useMessages();
  const perTask = stops.finishedTasks === 0 ? null : (stops.stops / stops.finishedTasks).toFixed(1);
  const reasons = stops.reasons
    .map((entry) => `${resolve(FACTORY_STOP_REASON_WORDS[entry.reason])}: ${entry.count}`)
    .join("\n");
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span data-testid="factory-owner-stops" className="text-muted-foreground text-xs" />
        }
      >
        {perTask === null
          ? gt("No finished tasks in the last {days} days", { days: stops.days })
          : gt("{perTask} stops for you per finished task ({stops} in {tasks}, last {days} days)", {
              perTask,
              stops: stops.stops,
              tasks: stops.finishedTasks,
              days: stops.days,
            })}
      </TooltipTrigger>
      <TooltipPopup>
        <span className="whitespace-pre-line">
          {reasons === "" ? gt("No task stopped for you.") : reasons}
        </span>
      </TooltipPopup>
    </Tooltip>
  );
}
