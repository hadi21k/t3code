import type { EnvironmentId, FactoryTaskChangesResult, ProjectId } from "@t3tools/contracts";
import { T, useGT, useMessages, Var } from "gt-react";
import { ExternalLinkIcon, RefreshCwIcon, TriangleAlertIcon } from "lucide-react";
import type { ReactNode } from "react";

import { StyledDiffCodeView } from "~/components/diffs/StyledDiffCodeView";
import {
  PullRequestCheckStatusIcon,
  PullRequestDiffStat,
  pullRequestCheckStatusLabel,
  resolvePullRequestState,
} from "~/components/pullRequest/pullRequestPresentation";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "~/components/ui/alert";
import { Button } from "~/components/ui/button";
import { Skeleton } from "~/components/ui/skeleton";
import { useRenderedAppearance } from "~/hooks/useTheme";
import { cn } from "~/lib/utils";
import {
  fnv1a32,
  getRenderablePatch,
  resolveDiffThemeName,
  resolveFileDiffPath,
} from "~/lib/diffRendering";
import { PREFERRED_HIGHLIGHTER } from "~/lib/syntaxHighlighting";
import { factory } from "~/state/factory";
import { useEnvironmentQuery } from "~/state/query";

/** The Changes and Pull request tabs read git and the forge once each time they open. */
function useFactoryTaskChanges(environmentId: EnvironmentId, projectId: ProjectId, number: number) {
  return useEnvironmentQuery(factory.taskChanges({ environmentId, input: { projectId, number } }));
}

function ChangesFrame({
  query,
  children,
}: {
  readonly query: ReturnType<typeof useFactoryTaskChanges>;
  readonly children: (data: FactoryTaskChangesResult) => ReactNode;
}) {
  if (query.data === null) {
    return query.error === null ? (
      <div role="status" className="flex flex-col gap-2">
        <span className="sr-only">
          <T>Reading the changes…</T>
        </span>
        <Skeleton className="h-9 w-full" />
        <Skeleton className="h-24 w-full" />
      </div>
    ) : (
      <Alert variant="error">
        <TriangleAlertIcon aria-hidden />
        <AlertTitle>
          <T>The changes could not be read.</T>
        </AlertTitle>
        <AlertDescription>{query.error}</AlertDescription>
        <AlertAction>
          <Button size="sm" variant="outline" onClick={() => query.refresh()}>
            <T>Try again</T>
          </Button>
        </AlertAction>
      </Alert>
    );
  }
  return (
    <div className="flex flex-col gap-3">
      <div className="flex justify-end">
        <Button
          size="xs"
          variant="ghost-muted"
          disabled={query.isPending}
          onClick={() => query.refresh()}
        >
          <RefreshCwIcon aria-hidden />
          <T>Read again</T>
        </Button>
      </div>
      {children(query.data)}
    </div>
  );
}

export function FactoryTaskChanges({
  environmentId,
  projectId,
  number,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly number: number;
}) {
  const query = useFactoryTaskChanges(environmentId, projectId, number);
  return <ChangesFrame query={query}>{(data) => <ChangesBody data={data} />}</ChangesFrame>;
}

function ChangesBody({ data }: { readonly data: FactoryTaskChangesResult }) {
  const gt = useGT();
  const resolve = useMessages();
  const appearance = useRenderedAppearance();
  const additions = data.files.reduce((sum, file) => sum + file.additions, 0);
  const deletions = data.files.reduce((sum, file) => sum + file.deletions, 0);
  const patch =
    data.files.length === 0 ? null : getRenderablePatch(data.patch, "factory-task", {}, resolve);
  const patchVersion = fnv1a32(data.patch);
  return (
    <>
      <section className="rounded-lg border bg-card">
        <div className="flex flex-wrap items-center gap-2.5 border-b px-3 py-2.5 last:border-b-0">
          <span className="font-mono font-semibold text-xs">
            {data.branch ?? gt("No branch yet")}
          </span>
          <span className="text-muted-foreground">
            <T>
              against <Var>{data.baseBranch}</Var>
            </T>
          </span>
          {data.files.length > 0 ? (
            <span
              className="ms-auto"
              aria-label={gt("{additions} lines added, {deletions} removed", {
                additions,
                deletions,
              })}
            >
              <PullRequestDiffStat additions={additions} deletions={deletions} />
            </span>
          ) : null}
        </div>
        {data.files.length === 0 ? (
          <p className="p-3 text-muted-foreground">
            <T>No changes yet. They appear here once the Build stage starts writing code.</T>
          </p>
        ) : (
          <ul aria-label={gt("Changed files")}>
            {data.files.map((file) => (
              <li
                key={file.path}
                className="flex gap-2.5 border-b px-3 py-1.5 font-mono text-xs last:border-b-0"
              >
                <span className="min-w-0 wrap-anywhere">{file.path}</span>
                <PullRequestDiffStat
                  className="ms-auto shrink-0"
                  additions={file.additions}
                  deletions={file.deletions}
                />
              </li>
            ))}
          </ul>
        )}
      </section>
      {data.truncated ? (
        <Alert variant="warning">
          <TriangleAlertIcon aria-hidden />
          <AlertDescription>
            <T>The patch is too large to show whole; it is cut short. The file list is complete.</T>
          </AlertDescription>
        </Alert>
      ) : null}
      {patch?.kind === "files" ? (
        <div className="h-[70vh] min-h-96 overflow-hidden rounded-lg border">
          {/* The viewer must own its scroll element to position virtual rows within it. */}
          <StyledDiffCodeView
            className="h-full overflow-auto"
            items={patch.files.map((fileDiff) => ({
              id: resolveFileDiffPath(fileDiff),
              type: "diff" as const,
              fileDiff,
              version: patchVersion,
            }))}
            options={{
              diffStyle: "unified",
              theme: resolveDiffThemeName(appearance),
              themeType: appearance,
              preferredHighlighter: PREFERRED_HIGHLIGHTER,
              stickyHeaders: true,
            }}
          />
        </div>
      ) : patch?.kind === "raw" ? (
        <div className="flex flex-col gap-1.5">
          <p className="text-muted-foreground text-xs">{patch.reason}</p>
          <pre className="overflow-x-auto rounded-lg border bg-card p-3 font-mono text-xs">
            {patch.text}
          </pre>
        </div>
      ) : null}
    </>
  );
}

export function FactoryTaskPullRequest({
  environmentId,
  projectId,
  number,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly number: number;
}) {
  const query = useFactoryTaskChanges(environmentId, projectId, number);
  return <ChangesFrame query={query}>{(data) => <PullRequestBody data={data} />}</ChangesFrame>;
}

function PullRequestBody({ data }: { readonly data: FactoryTaskChangesResult }) {
  const gt = useGT();
  const resolve = useMessages();
  const pr = data.pullRequest;
  if (pr === null) {
    return (
      <p className="rounded-lg border bg-card p-3 text-muted-foreground">
        <T>No pull request yet. The factory opens one after review passes.</T>
      </p>
    );
  }
  const state = resolvePullRequestState({ state: pr.state, isDraft: false }, resolve);
  return (
    <section className="flex flex-col gap-3 rounded-lg border bg-card p-3.5">
      <div className="flex flex-wrap items-center gap-2">
        <state.Icon aria-hidden className={cn("size-4 shrink-0", state.toneClassName)} />
        <h2 className="min-w-0 font-semibold">
          #{pr.number} · {pr.title}
        </h2>
        <span className={cn("text-xs", state.toneClassName)}>{state.label}</span>
        <Button
          size="xs"
          variant="outline"
          className="ms-auto"
          render={<a href={pr.url} target="_blank" rel="noreferrer" />}
        >
          <ExternalLinkIcon aria-hidden />
          <T>Open pull request</T>
        </Button>
      </div>
      {pr.checks.length === 0 ? (
        <p className="text-muted-foreground">
          <T>No checks reported</T>
        </p>
      ) : (
        <ul aria-label={gt("Checks")} className="flex flex-col rounded-md border">
          {pr.checks.map((check) => (
            <li
              key={check.name}
              className="flex items-center gap-2.5 border-b px-3 py-1.5 last:border-b-0"
            >
              <PullRequestCheckStatusIcon status={check.status} />
              <span className="min-w-0 flex-1 wrap-anywhere">{check.name}</span>
              <span className="shrink-0 text-muted-foreground text-xs">
                {pullRequestCheckStatusLabel({ status: check.status, url: null }, resolve)}
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
