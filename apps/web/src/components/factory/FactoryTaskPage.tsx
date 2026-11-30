import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, FactoryTimelineEntry, ProjectId } from "@t3tools/contracts";
import { Link, useNavigate, useParams, useSearch } from "@tanstack/react-router";
import { FactoryIcon } from "lucide-react";
import { T, useGT, useMessages, Var } from "gt-react";

import { WorkspaceBreadcrumbText } from "~/components/WorkspaceBreadcrumb";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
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
import { ToggleGroup, ToggleGroupItem } from "~/components/ui/toggle-group";
import { useClientSettings } from "~/hooks/useSettings";
import { m } from "~/i18n/messages";
import { cn } from "~/lib/utils";
import { factory } from "~/state/factory";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { formatDayAwareTimestamp } from "~/timestampFormat";

import {
  FACTORY_COLUMNS,
  FACTORY_PRIORITIES,
  factoryFailureMessage,
  newFactoryRequestId,
} from "./factoryBoard.logic";
import { FactoryPage, useFactoryPageTarget } from "./FactoryPage";
import { factoryFailureToast } from "./factoryToast";

export const FACTORY_TASK_TABS = ["overview", "activity", "changes", "pr"] as const;
export type FactoryTaskTab = (typeof FACTORY_TASK_TABS)[number];

const TONE_CLASS: Record<FactoryTimelineEntry["tone"], string> = {
  muted: "bg-muted-foreground",
  info: "bg-info",
  ok: "bg-success",
  warn: "bg-warning",
  err: "bg-destructive",
};

const MARKS = { done: "✓", now: "●", gate: "◆", skipped: "–", failed: "✕", todo: "○" } as const;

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
  const resolve = useMessages();
  const navigate = useNavigate();
  const search = useSearch({ strict: false }) as { readonly tab?: string };
  const tab: FactoryTaskTab = FACTORY_TASK_TABS.includes(search.tab as FactoryTaskTab)
    ? (search.tab as FactoryTaskTab)
    : "overview";
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  // A number no task could have is not asked for; it is shown as not found.
  const page = useEnvironmentQuery(
    number > 0 ? factory.task({ environmentId, input: { projectId, number } }) : null,
  );
  const canOperate = useAtomValue(factory.moveTask.permissionAtom(environmentId));
  const moveTask = useAtomCommand(factory.moveTask, {
    label: "factory start",
    reportFailure: false,
  });
  const crumb = (
    <WorkspaceBreadcrumbText className="font-mono">
      {page.data?.task.card.key ?? `#${number}`}
    </WorkspaceBreadcrumbText>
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
              <FactoryIcon />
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
              <FactoryIcon />
            </EmptyMedia>
            <EmptyHeader>
              <EmptyTitle>
                <T>This task does not exist in this project.</T>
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
        ) : page.error !== null ? (
          <Empty role="alert">
            <EmptyMedia variant="icon">
              <FactoryIcon />
            </EmptyMedia>
            <EmptyHeader>
              <EmptyTitle>
                <T>The task could not be loaded</T>
              </EmptyTitle>
              <EmptyDescription>{page.error}</EmptyDescription>
            </EmptyHeader>
            <EmptyContent>
              <Button size="sm" variant="outline" onClick={() => page.refresh()}>
                <RefreshIcon size="sm" />
                <T>Try again</T>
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
  const column = FACTORY_COLUMNS.find((entry) => entry.id === card.column)!;
  const priority = FACTORY_PRIORITIES.find((entry) => entry.id === card.priority)!;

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
          : gt("Could not move {key} back to Backlog", { key: card.key }),
        factoryFailureMessage(result),
      );
    else
      toastManager.add({
        type: "info",
        title:
          to === "ready"
            ? gt("{key} is Ready.", { key: card.key })
            : gt("{key} is back in Backlog.", { key: card.key }),
      });
  };

  const tabLabels: Record<FactoryTaskTab, string> = {
    overview: gt("Overview", { $context: "task page tab" }),
    activity: gt("Activity", { $context: "task page tab" }),
    changes: gt("Changes", { $context: "task page tab, code changes" }),
    pr: gt("Pull request", { $context: "task page tab" }),
  };
  const pickTab = (next: FactoryTaskTab) =>
    void navigate({
      to: "/projects/$projectKey/factory/$number",
      params: { projectKey, number: String(number) },
      search: { env: environmentId, ...(next === "overview" ? {} : { tab: next }) },
      replace: true,
    });
  const details: ReadonlyArray<readonly [string, string]> = [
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
        : gt("Version {ordinal}", { ordinal: task.definition.ordinal }),
    ],
    [gt("Instance", { $context: "the server that runs the factory" }), task.instanceLabel],
  ];

  return (
    <FactoryPage target={target} page={crumb} width="expanded">
      <div className="flex flex-col gap-3 border-b pb-0">
        <div className="flex flex-wrap items-center gap-2.5">
          <h1 className="text-balance font-semibold text-lg leading-snug">{card.title}</h1>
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
          {task.archived ? (
            <Button
              size="sm"
              variant="outline"
              className="ms-auto"
              disabled={offline || !canOperate}
              onClick={() => void moveTo("backlog")}
            >
              <T>Restore to Backlog</T>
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
          ) : null}
        </div>
        {task.pipeline.length > 0 ? (
          <ol aria-label={gt("Stages")} className="flex flex-wrap gap-1.5">
            {task.pipeline.map((step) => (
              <li
                key={step.stage}
                className="inline-flex h-6.5 items-center gap-1.5 rounded-full border border-dashed px-2.5 text-muted-foreground text-xs"
              >
                <span aria-hidden>{MARKS[step.state]}</span>
                {step.title}
                <span className="sr-only">
                  , <T>not started</T>
                </span>
              </li>
            ))}
          </ol>
        ) : null}
        <ToggleGroup
          aria-label={gt("Task sections")}
          className="self-start"
          value={[tab]}
          onValueChange={(value) => {
            const next = FACTORY_TASK_TABS.find((entry) => entry === value[0]);
            if (next !== undefined) pickTab(next);
          }}
        >
          {FACTORY_TASK_TABS.map((entry) => (
            <ToggleGroupItem key={entry} value={entry}>
              {tabLabels[entry]}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
      </div>
      <div className="flex flex-wrap items-start gap-6">
        <section
          aria-label={tabLabels[tab]}
          className="flex min-w-0 max-w-3xl flex-[999_1_520px] flex-col gap-4 text-sm"
        >
          {tab === "overview" ? (
            <>
              <section className="flex flex-col gap-2">
                <h2 className="font-semibold">
                  <T>Description</T>
                </h2>
                <p className="max-w-[70ch] whitespace-pre-line">
                  {task.description === "" ? gt("No description yet.") : task.description}
                </p>
              </section>
              {task.criteria.length > 0 ? (
                <section className="flex flex-col gap-2">
                  <h2 className="font-semibold">
                    <T>Acceptance criteria</T>{" "}
                    <span className="font-normal text-muted-foreground">
                      <T>
                        <Var>{card.criteria.passed}</Var> of <Var>{card.criteria.total}</Var> passed
                      </T>
                    </span>
                  </h2>
                  <ol className="rounded-lg border bg-card">
                    {task.criteria.map((criterion) => (
                      <li
                        key={criterion.id}
                        className="flex items-start gap-2.5 border-b px-3 py-2 last:border-b-0"
                      >
                        <span className="pt-px font-mono text-muted-foreground text-xs">
                          {criterion.id}
                        </span>
                        <span className="min-w-0 flex-1">{criterion.text}</span>
                        <Badge variant="secondary">
                          <T context="acceptance criterion verdict">Not checked</T>
                        </Badge>
                      </li>
                    ))}
                  </ol>
                </section>
              ) : null}
            </>
          ) : tab === "activity" ? (
            <ol aria-label={gt("Activity")} className="flex flex-col">
              {timeline.toReversed().map((entry) => (
                <li
                  key={entry.sequence}
                  className="grid grid-cols-[5.5rem_0.875rem_minmax(0,1fr)] gap-2.5 py-1.5"
                >
                  <span className="text-end text-muted-foreground text-xs tabular-nums">
                    {formatDayAwareTimestamp(entry.at, timestampFormat, undefined, undefined, m)}
                  </span>
                  <span
                    aria-hidden
                    className={cn("mt-1.5 size-2 rounded-full", TONE_CLASS[entry.tone])}
                  />
                  <span>{entry.text}</span>
                </li>
              ))}
            </ol>
          ) : tab === "changes" ? (
            <p className="rounded-lg border bg-card p-3 text-muted-foreground">
              <T>No changes yet. They appear here once the Build stage starts writing code.</T>
            </p>
          ) : (
            <p className="rounded-lg border bg-card p-3 text-muted-foreground">
              <T>No pull request yet. The factory opens one after review passes.</T>
            </p>
          )}
        </section>
        <aside
          aria-label={gt("Details")}
          className="max-w-75 flex-[1_1_240px] rounded-xl border bg-card text-sm"
        >
          <dl className="flex flex-col">
            {details.map(([key, value]) => (
              <div
                key={key}
                className="grid grid-cols-[6rem_minmax(0,1fr)] gap-2 border-b px-3 py-2 last:border-b-0"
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
