import { useAtomValue } from "@effect/atom-react";
import {
  type ChatAttachment,
  type EnvironmentId,
  type FactoryCriterionState,
  type FactoryPipelineStep,
  type FactoryStageResult,
  type FactoryTimelineEntry,
  type ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import { Link, useNavigate, useParams, useSearch } from "@tanstack/react-router";
import {
  CheckIcon,
  ChevronDownIcon,
  CircleCheckIcon,
  CircleDotIcon,
  CircleIcon,
  CircleXIcon,
  ClockIcon,
  ExternalLinkIcon,
  InfoIcon,
  MessageSquareTextIcon,
  MinusIcon,
  SquareKanbanIcon,
  TriangleAlertIcon,
  XIcon,
  type LucideIcon,
} from "lucide-react";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import { type ReactNode, useEffect, useEffectEvent, useRef } from "react";

import { WorkspaceBreadcrumbText } from "~/components/WorkspaceBreadcrumb";
import { PanelLayoutControls } from "~/components/chat/PanelLayoutControls";
import { Badge } from "~/components/ui/badge";
import { Button, InlineButton } from "~/components/ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "~/components/ui/collapsible";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "~/components/ui/empty";
import { RefreshIcon } from "~/components/ui/refresh-icon";
import { Skeleton } from "~/components/ui/skeleton";
import { toastManager } from "~/components/ui/toast";
import { Toggle, ToggleGroup } from "~/components/ui/toggle-group";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { useClientSettings } from "~/hooks/useSettings";
import { m } from "~/i18n/messages";
import { shortcutLabelForCommand } from "~/keybindings";
import { cn } from "~/lib/utils";
import { useEnvironments } from "~/state/environments";
import { factory } from "~/state/factory";
import {
  factoryTaskPanelRef,
  selectSelectedRightPanelSurface,
  selectThreadRightPanelState,
  useRightPanelStore,
} from "~/rightPanelStore";
import { primaryServerKeybindingsAtom } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { formatDayAwareTimestamp } from "~/timestampFormat";

import { FACTORY_COLUMNS, FACTORY_PRIORITIES, newFactoryRequestId } from "./factoryBoard.logic";
import { useFactoryQuery } from "./factoryFailure";
import { runtimeModeConfig } from "~/components/chat/runtimeModeConfig";

import { factoryPermissionThread, factoryTaskEnvironmentName } from "./factoryTask.logic";
import {
  FactoryNeedsYou,
  FactoryRunStopped,
  FactoryStagePermission,
  useFactoryRunControls,
} from "./FactoryNeedsYou";
import { FactoryPage, useFactoryPageTarget } from "./FactoryPage";
import {
  FactoryTaskThreadPanel,
  openFactoryStageThread,
  openFactoryTaskChanges,
  openFactoryTaskPullRequest,
} from "./FactoryTaskThreadPanel";
import { FactoryTaskWork, useFactoryTaskChanges } from "./FactoryTaskChanges";
import { setupVersionNumber } from "./factorySetup.logic";
import { FactoryWarningLine } from "./FactoryWarningLine";
import {
  FactoryTaskEvidence,
  FactoryTaskTypeSelect,
  factoryRiskLabel,
} from "./FactoryTaskEvidence";
import { FactoryTaskMerge } from "./FactoryTaskMerge";
import { FactoryTaskReview } from "./FactoryTaskReview";
import { FactoryTaskAttachments } from "./FactoryTaskFiles";
import { FactoryTaskOutbound } from "./FactoryTaskOutbound";
import { factoryFailureToast } from "./factoryToast";

export const FACTORY_TASK_TABS = ["overview", "activity"] as const;
export type FactoryTaskTab = (typeof FACTORY_TASK_TABS)[number];

const TONE_ICON: Record<
  FactoryTimelineEntry["tone"],
  { readonly Icon: LucideIcon; readonly className: string }
> = {
  muted: { Icon: CircleIcon, className: "text-muted-foreground" },
  info: { Icon: InfoIcon, className: "text-info" },
  ok: { Icon: CircleCheckIcon, className: "text-success" },
  warn: { Icon: TriangleAlertIcon, className: "text-warning" },
  err: { Icon: CircleXIcon, className: "text-destructive" },
};

const STEP_ICON: Record<FactoryPipelineStep["state"], LucideIcon> = {
  done: CheckIcon,
  now: CircleDotIcon,
  gate: ClockIcon,
  skipped: MinusIcon,
  failed: XIcon,
  todo: CircleIcon,
};

const STEP_STATE: Record<
  FactoryPipelineStep["state"],
  {
    readonly word: string;
    readonly variant: "success" | "info" | "warning" | "error" | "secondary" | "outline";
  }
> = {
  done: { word: msg("done", { $context: "a factory stage state" }), variant: "success" },
  now: { word: msg("running now", { $context: "a factory stage state" }), variant: "info" },
  gate: { word: msg("waiting for you", { $context: "a factory stage state" }), variant: "warning" },
  skipped: { word: msg("skipped", { $context: "a factory stage state" }), variant: "secondary" },
  failed: { word: msg("failed", { $context: "a factory stage state" }), variant: "error" },
  todo: { word: msg("not started", { $context: "a factory stage state" }), variant: "outline" },
};

const VERDICT: Record<
  FactoryCriterionState["verdict"],
  {
    readonly label: string;
    readonly variant: "success" | "error" | "info" | "warning" | "secondary";
  }
> = {
  pass: { label: msg("Passed", { $context: "acceptance criterion verdict" }), variant: "success" },
  fail: { label: msg("Failed", { $context: "acceptance criterion verdict" }), variant: "error" },
  pending: {
    label: msg("Checking", { $context: "acceptance criterion verdict" }),
    variant: "info",
  },
  "not-verified": {
    label: msg("Not verified", { $context: "acceptance criterion verdict" }),
    variant: "warning",
  },
  todo: {
    label: msg("Not checked", { $context: "acceptance criterion verdict" }),
    variant: "secondary",
  },
};

const OUTCOME: Record<
  FactoryStageResult["outcome"],
  { readonly label: string; readonly variant: "success" | "error" | "warning" }
> = {
  pass: { label: msg("Passed", { $context: "factory stage outcome" }), variant: "success" },
  fail: { label: msg("Failed", { $context: "factory stage outcome" }), variant: "error" },
  blocked: { label: msg("Blocked", { $context: "factory stage outcome" }), variant: "warning" },
  error: { label: msg("Error", { $context: "factory stage outcome" }), variant: "error" },
};

export function FactoryTaskPage() {
  const target = useFactoryPageTarget();
  const params = useParams({ strict: false }) as { readonly number?: string };
  const number = Number(params.number);
  if (target.kind !== "ready")
    return (
      <FactoryPage target={target}>
        {target.kind === "loading" ? <FactoryTaskLoading /> : null}
      </FactoryPage>
    );
  return (
    <FactoryTask
      environmentId={target.environmentId}
      projectId={target.projectId}
      projectKey={target.projectKey}
      offline={target.offline}
      instanceLabel={target.instanceLabel}
      title={target.title}
      number={Number.isInteger(number) && number > 0 ? number : 0}
    />
  );
}

function FactoryTaskLoading() {
  return (
    <div role="status" className="flex max-w-3xl flex-col gap-3">
      <span className="sr-only">
        <T>Loading the task…</T>
      </span>
      <Skeleton className="h-6 w-2/3" />
      <Skeleton className="h-7 w-full" />
      <Skeleton className="h-32 w-full" />
    </div>
  );
}

function FactoryTask({
  environmentId,
  projectId,
  projectKey,
  offline,
  instanceLabel,
  title,
  number,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly projectKey: string;
  readonly offline: boolean;
  readonly instanceLabel: string;
  readonly title: string;
  readonly number: number;
}) {
  const gt = useGT();
  const { environments } = useEnvironments();
  const resolve = useMessages();
  const navigate = useNavigate();
  const search = useSearch({ strict: false }) as {
    readonly tab?: string;
  };
  const tab: FactoryTaskTab = FACTORY_TASK_TABS.includes(search.tab as FactoryTaskTab)
    ? (search.tab as FactoryTaskTab)
    : "overview";
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  // A number no task could have is not asked for; it is shown as not found.
  const page = useFactoryQuery(
    number > 0 ? factory.task({ environmentId, input: { projectId, number } }) : null,
  );
  // The setup's versions number every save; a task names the first that had its setup.
  const setupHistory = useFactoryQuery(
    factory.definitionHistory({ environmentId, input: { projectId } }),
  );
  const canOperate = useAtomValue(factory.moveTask.permissionAtom(environmentId));
  const moveTask = useAtomCommand(factory.moveTask, {
    label: "factory start",
    reportFailure: false,
  });
  const updateTask = useAtomCommand(factory.updateTask, {
    label: "factory task files",
    reportFailure: false,
  });
  const controls = useFactoryRunControls(environmentId, page.data?.task ?? null, offline);
  const changes = useFactoryTaskChanges(
    environmentId,
    projectId,
    number,
    (page.data?.task.attempt ?? 0) > 0,
  );
  // What moves the branch or the pull request: a stage finishing, the pull request's state.
  const workKey =
    page.data === null
      ? null
      : [
          page.data.task.attempt,
          // An older server sends no stage list: any card change may then move the work.
          page.data.task.stages?.length ?? page.data.task.card.updatedAt,
          page.data.task.card.pullRequest?.number ?? "",
          page.data.task.card.pullRequest?.state ?? "",
        ].join(":");
  const readWorkKey = useRef(workKey);
  const rereadChanges = useEffectEvent(() => changes.refresh());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- git and the forge hold the branch and pull request, not the board; re-read them only when a stage or the pull request moved
  useEffect(() => {
    if (workKey === null || readWorkKey.current === workKey) return;
    const first = readWorkKey.current === null;
    readWorkKey.current = workKey;
    if (!first) rereadChanges();
  }, [workKey]);
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const panelRef = factoryTaskPanelRef(environmentId, projectKey, number);
  const panelState = useRightPanelStore((store) =>
    selectThreadRightPanelState(store.byThreadKey, panelRef),
  );
  const selectedSurface = useRightPanelStore((store) =>
    selectSelectedRightPanelSurface(store.byThreadKey, panelRef),
  );
  const panelAvailable =
    selectedSurface?.kind === "thread" ||
    selectedSurface?.kind === "pull-request" ||
    (selectedSurface?.kind === "diff" && changes.data?.worktreePath != null);
  const toggleRightPanel = () => {
    const panels = useRightPanelStore.getState();
    if (panelState.isOpen) panels.close(panelRef);
    else if (panelAvailable) panels.show(panelRef);
  };
  const crumb = (
    <WorkspaceBreadcrumbText>{page.data?.task.card.key ?? `#${number}`}</WorkspaceBreadcrumbText>
  );
  const headerActions = (
    <PanelLayoutControls
      showTerminalControl={false}
      showThreadPanelControl={false}
      terminalAvailable={false}
      terminalOpen={false}
      terminalShortcutLabel={null}
      threadPanelOpen={false}
      threadPanelPresentation="inline"
      threadPanelShortcutLabel={null}
      onToggleThreadPanel={() => undefined}
      rightPanelAvailable={panelAvailable}
      rightPanelOpen={panelState.isOpen}
      rightPanelShortcutLabel={shortcutLabelForCommand(keybindings, "rightPanel.toggle")}
      rightPanelUnavailableLabel={gt("Open a thread or the changes first")}
      onToggleTerminal={() => undefined}
      onToggleRightPanel={toggleRightPanel}
    />
  );
  const target = {
    kind: "ready" as const,
    environmentId,
    projectId,
    projectKey,
    title,
    offline,
    instanceLabel,
  };

  const failure = page.failure as { readonly _tag?: string; readonly reason?: string } | null;
  if (page.data === null) {
    const notFound =
      number <= 0 || (failure?._tag === "FactoryRequestError" && failure.reason === "not-found");
    const turnedOff =
      failure?._tag === "FactoryRequestError" &&
      (failure.reason === "project-off" || failure.reason === "project-not-enabled");
    return (
      <FactoryPage target={target} page={crumb} width="expanded">
        {turnedOff ? (
          <Empty>
            <EmptyMedia variant="icon">
              <SquareKanbanIcon />
            </EmptyMedia>
            <EmptyHeader>
              <EmptyTitle>
                <T>The factory is off in this project</T>
              </EmptyTitle>
            </EmptyHeader>
            <EmptyContent>
              <Button
                variant="outline"
                render={
                  <Link
                    to="/projects/$projectKey/factory"
                    params={{ projectKey }}
                    search={{ env: environmentId }}
                  />
                }
              >
                <T>Back to the board</T>
              </Button>
            </EmptyContent>
          </Empty>
        ) : notFound ? (
          <Empty>
            <EmptyMedia variant="icon">
              <SquareKanbanIcon />
            </EmptyMedia>
            <EmptyHeader>
              <EmptyTitle>
                <T>Task not found</T>
              </EmptyTitle>
              <EmptyDescription>
                <T>This project has no task with that number. Go back to the board to find it.</T>
              </EmptyDescription>
            </EmptyHeader>
            <EmptyContent>
              <Button
                variant="outline"
                render={
                  <Link
                    to="/projects/$projectKey/factory"
                    params={{ projectKey }}
                    search={{ env: environmentId }}
                  />
                }
              >
                <T>Back to the board</T>
              </Button>
            </EmptyContent>
          </Empty>
        ) : page.error !== null ? (
          <Empty role="alert">
            <EmptyMedia variant="icon">
              <SquareKanbanIcon />
            </EmptyMedia>
            <EmptyHeader>
              <EmptyTitle>
                <T>Could not load the task</T>
              </EmptyTitle>
              <EmptyDescription>{page.error}</EmptyDescription>
            </EmptyHeader>
            <EmptyContent>
              <Button
                size="sm"
                variant="outline"
                disabled={page.isPending}
                aria-busy={page.isPending}
                onClick={page.refresh}
              >
                <RefreshIcon size="sm" refreshing={page.isPending} />
                <T>Retry</T>
              </Button>
            </EmptyContent>
          </Empty>
        ) : (
          <FactoryTaskLoading />
        )}
      </FactoryPage>
    );
  }

  const { task, timeline } = page.data;
  const card = task.card;
  const permissionThread = factoryPermissionThread(timeline, task.pipeline);
  const column = FACTORY_COLUMNS.find((entry) => entry.id === card.column)!;
  const priority = FACTORY_PRIORITIES.find((entry) => entry.id === card.priority)!;
  const saveAttachments = async (attachments: ReadonlyArray<ChatAttachment>) => {
    const result = await updateTask({
      environmentId,
      input: {
        requestId: newFactoryRequestId(),
        taskId: card.taskId,
        expectedRevision: card.revision,
        patch: { attachments: [...attachments] },
      },
    });
    if (result._tag === "Failure") {
      factoryFailureToast(gt("Could not save the files"), result);
      return false;
    }
    return true;
  };

  const moveTo = async (to: "ready" | "backlog") => {
    if (offline) {
      toastManager.add({
        type: "info",
        title: gt("You're offline. Nothing was changed. Try again once you're reconnected."),
      });
      return;
    }
    const result = await moveTask({
      environmentId,
      input: {
        requestId: newFactoryRequestId(),
        taskId: card.taskId,
        expectedRevision: card.revision,
        to,
      },
    });
    if (result._tag === "Failure")
      factoryFailureToast(
        to === "ready"
          ? gt("Could not move {key} to Ready", { key: card.key })
          : task.archived
            ? gt("Could not restore {key}", { key: card.key })
            : gt("Could not move {key} back to Backlog", { key: card.key }),
        result,
      );
    else
      toastManager.add({
        type: "info",
        title:
          to === "ready"
            ? gt("{key} is Ready.", { key: card.key })
            : result.value.column === "done"
              ? gt("{key} is back in Done.", { key: card.key })
              : gt("{key} is back in Backlog.", { key: card.key }),
      });
  };

  const tabLabels: Record<FactoryTaskTab, string> = {
    overview: gt("Overview", { $context: "task page tab" }),
    activity: gt("Activity", { $context: "task page tab" }),
  };
  const pickTab = (next: FactoryTaskTab) =>
    void navigate({
      to: "/projects/$projectKey/factory/$number",
      params: { projectKey, number: String(number) },
      search: { env: environmentId, ...(next === "overview" ? {} : { tab: next }) },
      replace: true,
    });
  const openThread = (threadId: ThreadId) =>
    openFactoryStageThread(environmentId, projectKey, number, threadId);
  const stages = task.stages ?? [];
  const question = task.question ?? null;
  const stageThreadTitle = (threadId: ThreadId) => {
    const stage = stages.findLast((entry) => entry.threadId === threadId);
    return stage === undefined
      ? null
      : gt("{stage} · try {iteration}", { stage: stage.title, iteration: stage.iteration });
  };
  const modeLabel = (mode: FactoryStageResult["runtimeMode"]) =>
    mode === null ? null : resolve(runtimeModeConfig[mode].label);
  const environmentName = factoryTaskEnvironmentName(environmentId, environments);
  const taskClass = task.taskClass ?? null;
  const details: ReadonlyArray<readonly [string, ReactNode]> = [
    [
      gt("Type", { $context: "a factory task's type" }),
      <FactoryTaskTypeSelect
        key="type"
        environmentId={environmentId}
        card={card}
        taskClass={taskClass}
        disabled={task.archived || offline}
      />,
    ],
    [
      gt("Risk", { $context: "a factory task's risk" }),
      factoryRiskLabel(taskClass, resolve, gt("Not rated yet")),
    ],
    [gt("Priority"), resolve(priority.label)],
    [
      gt("Labels"),
      card.labels.length > 0 ? card.labels.join(", ") : gt("None", { $context: "no labels" }),
    ],
    [gt("Repository"), task.repository],
    [gt("Base branch"), task.baseBranch],
    [gt("Branch"), task.branch ?? gt("Created when Build starts")],
    [
      gt("Setup", { $context: "the factory setup version a task uses" }),
      task.definition === null
        ? gt("No working setup yet")
        : setupVersionNumber(setupHistory.data?.entries ?? [], task.definition) === null
          ? gt("Version {ordinal}", { ordinal: task.definition.ordinal })
          : gt("Version {number}", {
              number: setupVersionNumber(setupHistory.data?.entries ?? [], task.definition),
            }),
    ],
    ...(environmentName === null
      ? []
      : [
          [
            gt("Environment", { $context: "the T3 Code environment a task runs on" }),
            environmentName,
          ] as const,
        ]),
  ];

  const worktreePath = changes.data?.worktreePath ?? null;
  const checkout =
    worktreePath === null
      ? null
      : {
          environmentId,
          projectId,
          worktreePath,
          panelRef: factoryTaskPanelRef(environmentId, projectKey, number),
        };
  const taskPullRequest = changes.data?.pullRequest ?? null;
  const pullRequestTarget =
    taskPullRequest?.repository === undefined
      ? null
      : {
          projectId,
          repository: taskPullRequest.repository,
          ...(taskPullRequest.host === undefined ? {} : { host: taskPullRequest.host }),
          number: taskPullRequest.number,
        };

  return (
    <FactoryPage
      target={target}
      page={crumb}
      width="expanded"
      headerActions={headerActions}
      panel={
        <FactoryTaskThreadPanel
          environmentId={environmentId}
          projectKey={projectKey}
          number={number}
          titleOf={stageThreadTitle}
          checkout={checkout}
          pullRequest={pullRequestTarget}
        />
      }
    >
      <div className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center gap-2.5">
          <h1 className="text-balance text-base font-semibold leading-snug">{card.title}</h1>
          <Badge
            variant={
              card.column === "needs-you"
                ? "warning"
                : card.column === "ready"
                  ? "info"
                  : "secondary"
            }
          >
            {task.archived ? (
              <T context="task state: hidden from the board">Archived</T>
            ) : (
              resolve(column.name)
            )}
          </Badge>
          {card.objective !== undefined && (task.archived || card.column === "backlog") ? (
            // Its objective starts it, and plans it again when it is adjusted (D47).
            <span className="ms-auto text-muted-foreground text-xs">
              {task.archived ? (
                <T>Its objective plans this work again when you adjust it.</T>
              ) : (
                <T>Its objective starts it once the tasks it waits on are merged.</T>
              )}
            </span>
          ) : task.archived ? (
            <Button
              size="sm"
              variant="outline"
              className="ms-auto"
              disabled={offline || !canOperate}
              onClick={() => void moveTo("backlog")}
            >
              <T context="brings an archived task back where it was">Restore</T>
            </Button>
          ) : card.column === "backlog" ? (
            <Button
              size="sm"
              className="ms-auto"
              disabled={offline || !canOperate}
              onClick={() => void moveTo("ready")}
            >
              <T>Start task</T>
            </Button>
          ) : controls.cancelState === "allowed" ? (
            <Button
              size="sm"
              variant="outline"
              className="ms-auto"
              disabled={controls.cancelDisabled}
              onClick={controls.cancel}
            >
              <T>Cancel run</T>
            </Button>
          ) : controls.cancelState === "pull-request-open" ? (
            // A control that cannot act now stays in place, inert, with the reason beside it.
            <Tooltip>
              <TooltipTrigger render={<span className="ms-auto" />}>
                <Button size="sm" variant="outline" disabled>
                  <T>Cancel run</T>
                </Button>
              </TooltipTrigger>
              <TooltipPopup>
                <T>The pull request is open. Close it to stop this task.</T>
              </TooltipPopup>
            </Tooltip>
          ) : null}
        </div>
        {task.pipeline.length > 0 ? (
          <ol aria-label={gt("Stages")} className="flex flex-wrap gap-1.5">
            {task.pipeline.map((step) => {
              const StepIcon = STEP_ICON[step.state];
              return (
                <li key={step.stage}>
                  <Badge variant={STEP_STATE[step.state].variant}>
                    <StepIcon aria-hidden />
                    {step.title}
                    <span className="sr-only">, {resolve(STEP_STATE[step.state].word)}</span>
                  </Badge>
                </li>
              );
            })}
          </ol>
        ) : null}
        <nav
          aria-label={gt("Task sections")}
          className="flex items-center border-t border-border/60 pt-3"
        >
          <ToggleGroup
            className="shrink-0"
            size="segmented"
            variant="segmented"
            value={[tab]}
            onValueChange={(value) => {
              const next = FACTORY_TASK_TABS.find((entry) => entry === value[0]);
              if (next !== undefined) pickTab(next);
            }}
          >
            {FACTORY_TASK_TABS.map((entry) => (
              <Toggle key={entry} value={entry}>
                {tabLabels[entry]}
              </Toggle>
            ))}
          </ToggleGroup>
        </nav>
      </div>
      <div className="flex flex-wrap items-start gap-6">
        <section
          aria-label={tabLabels[tab]}
          className="flex min-w-0 max-w-3xl flex-[999_1_520px] flex-col gap-4 text-sm"
        >
          {page.error === null ? null : (
            <FactoryWarningLine refreshing={page.isPending} onRetry={page.refresh}>
              <T>
                <Var>{page.error}</Var> Showing the last version that loaded.
              </T>
            </FactoryWarningLine>
          )}
          {question !== null ? (
            <FactoryNeedsYou
              key={question.name}
              environmentId={environmentId}
              card={card}
              question={question}
              stages={stages}
              detail={card.attention?.detail ?? null}
              offline={offline}
              controls={controls}
              onOpenThread={openThread}
            />
          ) : card.attention?.kind === "permission" && permissionThread !== null ? (
            <FactoryStagePermission
              environmentId={environmentId}
              threadId={permissionThread.threadId}
              title={permissionThread.title}
              attention={card.attention}
            />
          ) : card.attention !== null ? (
            <FactoryRunStopped attention={card.attention} controls={controls} />
          ) : null}
          {tab === "overview" ? (
            <>
              <FactoryTaskWork
                query={changes}
                onOpenChanges={
                  checkout === null
                    ? null
                    : () => openFactoryTaskChanges(environmentId, projectKey, number)
                }
                onOpenPullRequest={
                  pullRequestTarget === null
                    ? null
                    : () =>
                        openFactoryTaskPullRequest(
                          environmentId,
                          projectKey,
                          number,
                          pullRequestTarget,
                        )
                }
              />
              <FactoryTaskMerge
                environmentId={environmentId}
                merge={task.merge}
                pullRequest={
                  pullRequestTarget === null || taskPullRequest === null
                    ? null
                    : {
                        ...pullRequestTarget,
                        url: taskPullRequest.url,
                        state: taskPullRequest.state,
                      }
                }
                offline={offline}
              />
              <section className="flex flex-col gap-2">
                <h2 className="text-sm font-medium">
                  <T>Description</T>
                </h2>
                <p className="max-w-[70ch] whitespace-pre-line">
                  {task.description === "" ? gt("No description yet.") : task.description}
                </p>
              </section>
              <FactoryTaskAttachments
                environmentId={environmentId}
                attachments={task.attachments ?? []}
                // The brief is fixed while a run holds the task, files with it.
                editable={
                  !task.archived &&
                  !offline &&
                  (card.column === "backlog" || card.column === "ready")
                }
                onSave={saveAttachments}
              />
              {task.criteria.length > 0 ? (
                <section className="flex flex-col gap-1">
                  <h2 className="text-sm font-medium">
                    <T>Acceptance criteria</T>{" "}
                    <span className="font-normal text-muted-foreground">
                      <T>
                        <Var>{card.criteria.passed}</Var> of <Var>{card.criteria.total}</Var> passed
                      </T>
                    </span>
                  </h2>
                  <ol className="divide-y divide-border/60">
                    {task.criteria.map((criterion) => (
                      <li key={criterion.id} className="flex items-start gap-2.5 py-2">
                        <span className="pt-px font-mono text-muted-foreground text-xs">
                          {criterion.id}
                        </span>
                        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                          {criterion.text}
                          {criterion.evidence === null ? null : (
                            <span className="whitespace-pre-line text-muted-foreground text-xs">
                              {criterion.fromStage === null ? null : (
                                <span className="me-1.5 font-medium">
                                  {task.pipeline.find((step) => step.stage === criterion.fromStage)
                                    ?.title ?? criterion.fromStage}
                                </span>
                              )}
                              {criterion.evidence}
                            </span>
                          )}
                        </span>
                        <Badge variant={VERDICT[criterion.verdict].variant}>
                          {resolve(VERDICT[criterion.verdict].label)}
                        </Badge>
                      </li>
                    ))}
                  </ol>
                </section>
              ) : null}
              <FactoryTaskEvidence environmentId={environmentId} evidence={task.evidence ?? []} />
              <FactoryTaskReview review={task.review} />
              {(task.decisions ?? []).length > 0 ? (
                <section className="flex flex-col gap-1">
                  <h2 className="text-sm font-medium">
                    <T>Decisions made</T>
                  </h2>
                  <p className="text-muted-foreground text-xs">
                    <T>
                      The agents decided these on their own instead of stopping for you. Each is
                      also in the pull request.
                    </T>
                  </p>
                  <ul className="divide-y divide-border/60">
                    {(task.decisions ?? []).map((decision, index) => (
                      <li
                        // Decisions are append-only, so their order is their identity.
                        // oxlint-disable-next-line react/no-array-index-key
                        key={index}
                        className="flex items-start gap-2.5 py-2"
                      >
                        <span className="shrink-0 font-medium text-xs">{decision.stage}</span>
                        <span className="min-w-0 flex-1">{decision.text}</span>
                      </li>
                    ))}
                  </ul>
                </section>
              ) : null}
              {(task.preExistingChecks ?? []).length > 0 ? (
                <section className="flex flex-col gap-1">
                  <h2 className="text-sm font-medium">
                    <T>Checks already failing on the base</T>
                  </h2>
                  <p className="text-muted-foreground text-xs">
                    <T>
                      These fail before this task changes anything, so they did not fail it. A task
                      to fix each is in Backlog.
                    </T>
                  </p>
                  <ul className="divide-y divide-border/60">
                    {(task.preExistingChecks ?? []).map((check) => (
                      <li key={check.name} className="flex flex-col gap-1 py-2">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-medium font-mono text-xs">{check.name}</span>
                          {check.followUp === null ? null : (
                            <span className="text-muted-foreground text-xs">
                              {gt("Follow-up task {key}", { key: check.followUp })}
                            </span>
                          )}
                        </div>
                        {check.tail.trim() === "" ? null : (
                          <Collapsible>
                            <CollapsibleTrigger className="flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground">
                              <ChevronDownIcon className="size-3.5" aria-hidden />
                              <T context="the output of a failing check">Output</T>
                            </CollapsibleTrigger>
                            <CollapsiblePanel>
                              <pre className="mt-2 max-h-40 overflow-auto whitespace-pre-wrap rounded-md bg-muted px-2 py-1.5 font-mono text-xs">
                                {check.tail.trimEnd().split("\n").slice(-15).join("\n")}
                              </pre>
                            </CollapsiblePanel>
                          </Collapsible>
                        )}
                      </li>
                    ))}
                  </ul>
                </section>
              ) : null}
            </>
          ) : tab === "activity" ? (
            <>
              {stages.length > 0 ? (
                <section className="flex flex-col gap-1">
                  <h2 className="text-sm font-medium">
                    <T>Stage results</T>
                  </h2>
                  <ol className="divide-y divide-border/60">
                    {stages.map((stage) => {
                      const asked = modeLabel(stage.requestedRuntimeMode);
                      const ran = modeLabel(stage.runtimeMode);
                      return (
                        <li key={stage.resultId} className="flex flex-col gap-1 py-2">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-medium">{stage.title}</span>
                            <span className="text-muted-foreground text-xs">
                              <T>
                                try <Var>{stage.iteration}</Var>
                              </T>
                            </span>
                            <Badge variant={OUTCOME[stage.outcome].variant}>
                              {resolve(OUTCOME[stage.outcome].label)}
                            </Badge>
                            {stage.threadId === null ? null : (
                              <Button
                                size="xs"
                                variant="ghost-muted"
                                className="ms-auto"
                                onClick={() => openThread(stage.threadId!)}
                              >
                                <MessageSquareTextIcon aria-hidden />
                                <T>Open thread</T>
                              </Button>
                            )}
                          </div>
                          {stage.summary === "" ? null : (
                            <p className="whitespace-pre-line">{stage.summary}</p>
                          )}
                          {ran === null ? null : (
                            <p className="text-muted-foreground text-xs">
                              {asked !== null && asked !== ran
                                ? gt("Asked for {asked}, ran with {ran}", { asked, ran })
                                : gt("Ran with {ran}", { ran })}
                            </p>
                          )}
                        </li>
                      );
                    })}
                  </ol>
                </section>
              ) : null}
              <FactoryTaskOutbound
                addresses={task.outbound ?? []}
                stageTitle={(stage) =>
                  task.pipeline.find((step) => step.stage === stage)?.title ?? stage
                }
              />
              <ol aria-label={gt("Activity")} className="flex flex-col">
                {timeline.toReversed().map((entry) => {
                  const { Icon, className } = TONE_ICON[entry.tone];
                  return (
                    <li
                      key={entry.sequence}
                      className="grid grid-cols-[5.5rem_0.875rem_minmax(0,1fr)] gap-2.5 py-1.5"
                    >
                      <span className="text-end text-muted-foreground text-xs tabular-nums">
                        {formatDayAwareTimestamp(
                          entry.at,
                          timestampFormat,
                          undefined,
                          undefined,
                          m,
                        )}
                      </span>
                      <Icon aria-hidden className={cn("mt-0.5 size-3.5", className)} />
                      <span className="flex flex-wrap items-baseline gap-x-2">
                        {entry.text}
                        {entry.link?.threadId === undefined ? null : (
                          <span className="text-xs">
                            <InlineButton onClick={() => openThread(entry.link!.threadId!)}>
                              <T>Open thread</T>
                            </InlineButton>
                          </span>
                        )}
                        {entry.link?.url === undefined ? null : (
                          <span className="text-xs">
                            <InlineButton
                              render={
                                <a
                                  href={entry.link.url}
                                  target="_blank"
                                  rel="noreferrer noopener"
                                />
                              }
                            >
                              <T>Open link</T>
                              <ExternalLinkIcon aria-hidden className="size-3" />
                            </InlineButton>
                          </span>
                        )}
                      </span>
                    </li>
                  );
                })}
              </ol>
            </>
          ) : null}
        </section>
        <aside
          aria-label={gt("Details")}
          className="max-w-75 flex-[1_1_240px] rounded-xl border border-border/60 bg-card text-sm"
        >
          <dl className="flex flex-col">
            {details.map(([key, value]) => (
              <div
                key={key}
                className="grid grid-cols-[6rem_minmax(0,1fr)] gap-2 border-b border-border/60 px-3 py-2 last:border-b-0"
              >
                <dt className="text-muted-foreground">{key}</dt>
                <dd className="wrap-anywhere">{value}</dd>
              </div>
            ))}
          </dl>
        </aside>
      </div>
    </FactoryPage>
  );
}
