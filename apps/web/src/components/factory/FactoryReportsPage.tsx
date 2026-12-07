import {
  type EnvironmentId,
  FACTORY_COORDINATOR_STAGE,
  FACTORY_REPORT_DAYS,
  type FactoryReportDays,
  type FactoryFailureReason,
  type FactoryMergeRecord,
  type FactoryReports,
  type FactoryWaitKind,
  type ProjectId,
} from "@t3tools/contracts";
import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { formatPercent, formatTokens, formatUsd } from "@t3tools/shared/usageFormat";
import { SquareKanbanIcon } from "lucide-react";
import { msg, T, useGT, useLocale, useMessages, Var } from "gt-react";
import { type ReactNode, useState } from "react";

import { figureClass, Metric } from "~/components/usage/Metric";
import { UsagePeriodToggle } from "~/components/usage/UsagePeriodToggle";
import { UsageShareBar } from "~/components/usage/UsageShareBar";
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
import { formatBytes } from "~/lib/formatBytes";
import { cn } from "~/lib/utils";
import { factory } from "~/state/factory";

import { FACTORY_STOP_REASON_WORDS } from "./factoryBoard.logic";
import { type FactoryQueryView, useFactoryQuery } from "./factoryFailure";
import { FactoryPage, type FactoryPageTarget, useFactoryPageTarget } from "./FactoryPage";
import { FactoryWarningLine } from "./FactoryWarningLine";

/** Shades of the foreground, as Usage draws its share bars: state colors stay for state. */
const ink = (percent: number) =>
  `color-mix(in oklab, var(--foreground) ${percent}%, var(--background))`;
const SHADES = [100, 72, 56, 44, 30, 20] as const;
const shade = (index: number) => ink(SHADES[index % SHADES.length] ?? 100);

const WAIT_WORDS: Record<FactoryWaitKind, string> = {
  owner: msg("Waiting for you"),
  queue: msg("Waiting for a run slot"),
  "pull-request": msg("Waiting on the pull request"),
  machine: msg("Machine retries"),
};

const FAILURE_WORDS: Record<FactoryFailureReason, string> = {
  ...FACTORY_STOP_REASON_WORDS,
  rejected: msg("You rejected it"),
  "pr-closed": msg("The pull request was closed"),
  cancelled: msg("You cancelled it"),
  "cannot-reproduce": msg("The bug could not be reproduced"),
  "wrong-premise": msg("It already worked before the change"),
  other: msg("The workflow stopped itself"),
};

/** The factory's reports page, a sibling of T3 Code's Usage page (D40). */
export function FactoryReportsPage() {
  const target = useFactoryPageTarget();
  const crumb = <T context="page title, the software factory's reports">Reports</T>;
  if (target.kind !== "ready")
    return (
      <FactoryPage target={target} page={crumb} width="wide">
        {target.kind === "loading" ? <FactoryReportsLoading /> : null}
      </FactoryPage>
    );
  return (
    <FactoryReportsReady
      target={target}
      crumb={crumb}
      environmentId={target.environmentId}
      projectId={target.projectId}
    />
  );
}

function FactoryReportsReady({
  target,
  crumb,
  environmentId,
  projectId,
}: {
  readonly target: FactoryPageTarget;
  readonly crumb: ReactNode;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
}) {
  const gt = useGT();
  const [days, setDays] = useState<FactoryReportDays>(30);
  const reports = useFactoryQuery(factory.reports({ environmentId, input: { projectId, days } }));
  return (
    <FactoryPage
      target={target}
      page={crumb}
      width="wide"
      headerActions={
        <>
          <UsagePeriodToggle
            label={gt("Reports period")}
            value={days}
            onValueChange={(next) => {
              const known = FACTORY_REPORT_DAYS.find((option) => option === next);
              if (known !== undefined) setDays(known);
            }}
          />
          <Button
            size="icon-sm"
            variant="ghost-muted"
            aria-label={gt("Refresh")}
            onClick={reports.refresh}
            disabled={reports.isPending}
          >
            <RefreshIcon size="md" refreshing={reports.isPending} />
          </Button>
        </>
      }
    >
      <FactoryReportsContent reports={reports} />
    </FactoryPage>
  );
}

function FactoryReportsContent({
  reports,
}: {
  readonly reports: FactoryQueryView<FactoryReports, unknown>;
}) {
  if (reports.data === null) {
    if (reports.error === null) return <FactoryReportsLoading />;
    return (
      <Empty>
        <EmptyMedia variant="icon">
          <SquareKanbanIcon />
        </EmptyMedia>
        <EmptyHeader>
          <EmptyTitle>
            <T>Could not load the reports</T>
          </EmptyTitle>
          <EmptyDescription>{reports.error}</EmptyDescription>
        </EmptyHeader>
        <EmptyContent>
          <Button variant="outline" onClick={reports.refresh} disabled={reports.isPending}>
            <RefreshIcon size="md" refreshing={reports.isPending} />
            <T>Retry</T>
          </Button>
        </EmptyContent>
      </Empty>
    );
  }
  return (
    <>
      {reports.error === null ? null : (
        <FactoryWarningLine refreshing={reports.isPending} onRetry={reports.refresh}>
          <T>
            <Var>{reports.error}</Var> Showing the reports as they last loaded.
          </T>
        </FactoryWarningLine>
      )}
      <FactoryReportsView reports={reports.data} refreshing={reports.isPending} />
    </>
  );
}

function FactoryReportsView({
  reports,
  refreshing,
}: {
  readonly reports: FactoryReports;
  readonly refreshing: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const duration = (ms: number) => formatDuration(ms, m);
  // Coordinator turns are the factory's own, not a stage of the setup with a title.
  const titleOf = (stage: { readonly stage: string; readonly title: string }) =>
    stage.stage === FACTORY_COORDINATOR_STAGE
      ? gt("Coordinator", { $context: "the factory agent that picks each next stage" })
      : stage.title;
  const usd = (value: number) => formatUsd(value, locale);
  const disk =
    reports.disk === null ? null : (
      <Metric
        loading={refreshing}
        label={gt("Free space")}
        value={gt("{free} of {total}", {
          free: formatBytes(reports.disk.freeBytes),
          total: formatBytes(reports.disk.totalBytes),
        })}
      />
    );

  if (reports.runs === 0) {
    return (
      <div className="flex flex-col gap-6">
        <Empty>
          <EmptyMedia variant="icon">
            <SquareKanbanIcon />
          </EmptyMedia>
          <EmptyHeader>
            <EmptyTitle>
              <T>No finished runs</T>
            </EmptyTitle>
            <EmptyDescription>
              {reports.days === 1
                ? gt(
                    "Reports fill in as tasks run. Nothing ended in this project in the past 24 hours.",
                  )
                : gt(
                    "Reports fill in as tasks run. Nothing ended in this project in the last {days} days.",
                    { days: reports.days },
                  )}
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
        {disk === null ? null : <dl className="grid grid-cols-2 gap-x-6 md:grid-cols-5">{disk}</dl>}
      </div>
    );
  }

  // Two stages can share a title (a renamed stage, say); the bar shows each title once.
  const timeByTitle = new Map<string, number>();
  for (const stage of reports.time.stages) {
    timeByTitle.set(titleOf(stage), (timeByTitle.get(titleOf(stage)) ?? 0) + stage.ms);
  }
  const stageSegments = [...timeByTitle].map(([title, ms], index) => ({
    label: title,
    value: ms,
    color: shade(index),
  }));
  const waitSegments = reports.time.waits.map((wait, index) => ({
    label: m(WAIT_WORDS[wait.kind]),
    value: wait.ms,
    color: shade(index),
  }));
  // The share bar grows its segments by their values, so values that add up to less than one
  // (a few cents) leave it short of full width; they go in scaled, and the legend shows dollars.
  const modelTotal = reports.cost.models.reduce((total, model) => total + model.usd, 0);
  const modelScale = modelTotal > 0 && modelTotal < 1 ? 1 / modelTotal : 1;
  const modelSegments = reports.cost.models.map((model, index) => ({
    label: model.model,
    value: model.usd * modelScale,
    color: shade(index),
  }));
  // A stage that spent nothing (checks run no model) has no place in a cost ranking.
  const costedStages = reports.cost.stages.filter((stage) => stage.usd > 0 || stage.tokens > 0);
  const peak = costedStages.reduce((max, stage) => Math.max(max, stage.usd), 0);

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-col gap-1">
        <p
          className={cn(
            "text-4xl font-semibold text-foreground tabular-nums",
            figureClass(refreshing),
          )}
        >
          {usd(reports.cost.usd)}
        </p>
        <p className="text-xs text-muted-foreground">
          {reports.days === 1
            ? gt("{count, plural, one {# task run} other {# task runs}} in the past 24 hours", {
                count: reports.runs,
              })
            : gt("{count, plural, one {# task run} other {# task runs}} in the last {days} days", {
                count: reports.runs,
                days: reports.days,
              })}
          {` · ${gt("API estimate")}`}
          {reports.cost.pending > 0
            ? ` · ${gt(
                "{count, plural, one {# step is} other {# steps are}} still being priced; their tokens are counted.",
                { count: reports.cost.pending },
              )}`
            : null}
        </p>
      </div>

      <section className="flex flex-col gap-2">
        <h2 className="text-sm font-medium text-foreground">
          <T>Totals</T>
        </h2>
        <dl className="grid grid-cols-2 gap-x-6 gap-y-4 py-1 md:grid-cols-5">
          <Metric
            loading={refreshing}
            label={gt("Processed tokens")}
            value={formatTokens(reports.cost.tokens)}
          />
          <Metric
            loading={refreshing}
            label={gt("First pass")}
            value={gt("{share} ({count} of {runs})", {
              share: formatPercent(reports.firstPass / reports.runs),
              count: reports.firstPass,
              runs: reports.runs,
            })}
          />
          {disk}
        </dl>
      </section>

      <section className="grid gap-x-12 gap-y-8 lg:grid-cols-2">
        <UsageShareBar
          label={gt("Time in stages")}
          segments={stageSegments}
          format={duration}
          labelsAreText
        />
        <UsageShareBar
          label={gt("Time waiting")}
          segments={waitSegments}
          format={duration}
          labelsAreText
        />
        <UsageShareBar
          label={gt("Cost by model")}
          segments={modelSegments}
          format={(value) => usd(value / modelScale)}
          labelsAreText
        />
      </section>

      {costedStages.length === 0 ? null : (
        <section className="flex flex-col gap-3">
          <h2 className="text-sm font-medium text-foreground">
            <T>Cost by stage</T>
          </h2>
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-border text-right text-xs text-muted-foreground">
                <th className="py-2 pr-3 pl-2 text-left font-normal">#</th>
                <th className="w-full py-2 text-left font-normal">
                  <T>Stage</T>
                </th>
                <th className="py-2 pl-6 font-normal">
                  <T>Cost</T>
                </th>
                <th className="hidden py-2 pl-6 font-normal sm:table-cell">
                  <T context="column heading, percentage share">Share</T>
                </th>
                <th className="py-2 pr-2 pl-6 font-normal">
                  <T>Tokens</T>
                </th>
              </tr>
            </thead>
            <tbody>
              {costedStages.map((stage, index) => (
                <tr
                  key={stage.stage}
                  className="border-b border-border/50 text-right whitespace-nowrap text-muted-foreground tabular-nums"
                >
                  <td className="py-2.5 pr-3 pl-2 text-left text-xs">{index + 1}</td>
                  <td className="py-2.5 text-left whitespace-normal text-foreground">
                    {titleOf(stage)}
                    {stage.usd > 0 && peak > 0 ? (
                      <div aria-hidden className="mt-1.5 h-0.5 max-w-48">
                        <div
                          className="h-full rounded-full"
                          style={{
                            width: `max(0.5rem, ${(stage.usd / peak) * 100}%)`,
                            backgroundColor: ink(100),
                          }}
                        />
                      </div>
                    ) : null}
                  </td>
                  <td className="py-2.5 pl-6 text-foreground">{usd(stage.usd)}</td>
                  <td className="hidden py-2.5 pl-6 sm:table-cell">
                    {reports.cost.usd > 0 ? formatPercent(stage.usd / reports.cost.usd) : "-"}
                  </td>
                  <td className="py-2.5 pr-2 pl-6">{formatTokens(stage.tokens)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}

      <section className="flex flex-col gap-2">
        <h2 className="text-sm font-medium text-foreground">
          <T>Why tasks stopped</T>
        </h2>
        {reports.failures.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            <T>No task stopped for you or failed in this window.</T>
          </p>
        ) : (
          <dl className="grid grid-cols-2 gap-x-6 gap-y-4 py-1 md:grid-cols-5">
            {reports.failures.map((failure) => (
              <Metric
                key={failure.reason}
                loading={refreshing}
                label={m(FAILURE_WORDS[failure.reason])}
                value={String(failure.count)}
              />
            ))}
          </dl>
        )}
      </section>

      {reports.merges === undefined ? null : (
        <FactoryMergesReport merges={reports.merges} refreshing={refreshing} />
      )}
    </div>
  );
}

const RISK_WORDS: Record<FactoryMergeRecord["risks"][number]["risk"], string> = {
  low: msg("Low", { $context: "a change's risk rating" }),
  medium: msg("Medium", { $context: "a change's risk rating" }),
  high: msg("High", { $context: "a change's risk rating" }),
};

/** Below this many decisions a share says less than the plain count. */
const SHARE_FROM = 5;

/**
 * The project's merge record (D48): whether the factory's "ready" matched the owner's decision,
 * who merged, what broke after, and the reviewer's ratings against how each ended.
 */
function FactoryMergesReport({
  merges,
  refreshing,
}: {
  readonly merges: FactoryMergeRecord;
  readonly refreshing: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const empty =
    merges.decided === 0 &&
    merges.factoryMerges === 0 &&
    merges.ownerMerges === 0 &&
    merges.brokeAfter === 0 &&
    merges.reverts === 0;
  return (
    <section className="flex flex-col gap-2">
      <h2 className="text-sm font-medium text-foreground">
        <T context="report heading: pull requests merged">Merges</T>
      </h2>
      {empty ? (
        <p className="text-sm text-muted-foreground">
          <T>No factory pull request was merged or closed in this window.</T>
        </p>
      ) : (
        <>
          <dl className="grid grid-cols-2 gap-x-6 gap-y-4 py-1 md:grid-cols-5">
            <Metric
              loading={refreshing}
              label={gt("Factory's call matched yours")}
              value={
                merges.decided === 0
                  ? "-"
                  : merges.decided < SHARE_FROM
                    ? gt("{count} of {total}", { count: merges.matched, total: merges.decided })
                    : gt("{share} ({count} of {total})", {
                        share: formatPercent(merges.matched / merges.decided),
                        count: merges.matched,
                        total: merges.decided,
                      })
              }
            />
            <Metric
              loading={refreshing}
              label={gt("Merged by the factory")}
              value={String(merges.factoryMerges)}
            />
            <Metric
              loading={refreshing}
              label={gt("Merged by you")}
              value={String(merges.ownerMerges)}
            />
            <Metric
              loading={refreshing}
              label={gt("Broke the base branch")}
              value={String(merges.brokeAfter)}
            />
            <Metric
              loading={refreshing}
              label={gt("Reverts", { $context: "noun, count of reverted merges" })}
              value={String(merges.reverts)}
            />
          </dl>
          {merges.risks.length === 0 ? null : (
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-border text-right text-xs whitespace-nowrap text-muted-foreground">
                  <th className="w-full py-2 pl-2 text-left font-normal">
                    <T context="column heading, the reviewer's risk rating of a change">Risk</T>
                  </th>
                  <th className="py-2 pl-6 font-normal">
                    <T context="column heading, pull requests merged">Merged</T>
                  </th>
                  <th className="py-2 pl-6 font-normal">
                    <T>Broke the base branch</T>
                  </th>
                  <th className="py-2 pr-2 pl-6 font-normal">
                    <T>Closed unmerged</T>
                  </th>
                </tr>
              </thead>
              <tbody>
                {merges.risks.map((row) => (
                  <tr
                    key={row.risk}
                    className="border-b border-border/50 text-right whitespace-nowrap text-muted-foreground tabular-nums"
                  >
                    <td className="py-2.5 pl-2 text-left text-foreground">
                      {m(RISK_WORDS[row.risk])}
                    </td>
                    <td className="py-2.5 pl-6">{row.merged}</td>
                    <td className="py-2.5 pl-6">{row.brokeAfter}</td>
                    <td className="py-2.5 pr-2 pl-6">{row.closed}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </>
      )}
    </section>
  );
}

function FactoryReportsLoading() {
  const gt = useGT();
  return (
    <div role="status" aria-label={gt("Loading the reports")} className="flex flex-col gap-6">
      <div className="grid grid-cols-2 gap-x-6 gap-y-4 md:grid-cols-5">
        {[0, 1, 2, 3].map((index) => (
          <div key={index} className="flex flex-col gap-1.5">
            <Skeleton className="h-3 w-20" />
            <Skeleton className="h-5 w-16" />
          </div>
        ))}
      </div>
      <Skeleton className="h-2 w-full" />
      <Skeleton className="h-32 w-full" />
    </div>
  );
}
