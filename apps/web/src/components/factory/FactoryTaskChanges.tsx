import type { EnvironmentId, FactoryTaskChangesResult, ProjectId } from "@t3tools/contracts";
import { T, useGT, useMessages, Var } from "gt-react";
import { ExternalLinkIcon, FileDiffIcon, RefreshCwIcon } from "lucide-react";

import {
  PullRequestDiffStat,
  resolvePullRequestState,
} from "~/components/pullRequest/pullRequestPresentation";
import { Button } from "~/components/ui/button";
import { Skeleton } from "~/components/ui/skeleton";
import { cn } from "~/lib/utils";
import { factory } from "~/state/factory";
import { useEnvironmentQuery } from "~/state/query";

/** The task's branch, files and pull request, read from git and the forge each time it opens. */
export function useFactoryTaskChanges(
  environmentId: EnvironmentId,
  projectId: ProjectId,
  number: number,
  enabled: boolean,
) {
  return useEnvironmentQuery(
    enabled ? factory.taskChanges({ environmentId, input: { projectId, number } }) : null,
  );
}

export type FactoryTaskPullRequest = NonNullable<FactoryTaskChangesResult["pullRequest"]>;

const ROW =
  "flex min-h-9 w-full items-center gap-2.5 border-b px-3 py-1.5 text-start last:border-b-0";

/**
 * One line each for the task's changes and its pull request. A click opens the full view in
 * T3 Code's right panel, as a chat opens its diff and pull requests.
 */
export function FactoryTaskWork({
  query,
  onOpenChanges,
  onOpenPullRequest,
}: {
  readonly query: ReturnType<typeof useFactoryTaskChanges>;
  readonly onOpenChanges: (() => void) | null;
  readonly onOpenPullRequest: ((pullRequest: FactoryTaskPullRequest) => void) | null;
}) {
  const gt = useGT();
  const data = query.data;
  if (data === null) {
    return query.error === null ? (
      <div role="status" className="flex flex-col gap-2">
        <span className="sr-only">
          <T>Reading the changes…</T>
        </span>
        <Skeleton className="h-9 w-full" />
      </div>
    ) : (
      <section className="flex items-center gap-2 rounded-lg border bg-card px-3 py-2">
        <span className="min-w-0 flex-1 text-destructive-foreground">
          <T>The changes could not be read.</T>
        </span>
        <Button size="xs" variant="outline" onClick={() => query.refresh()}>
          <RefreshCwIcon aria-hidden />
          <T>Try again</T>
        </Button>
      </section>
    );
  }
  if (data.branch === null) return null;
  return (
    <section
      aria-label={gt("Changes and pull request")}
      className="flex flex-col rounded-lg border bg-card"
    >
      <ChangesLine data={data} onOpen={onOpenChanges} />
      <PullRequestLine data={data} onOpen={onOpenPullRequest} />
    </section>
  );
}

function ChangesLine({
  data,
  onOpen,
}: {
  readonly data: FactoryTaskChangesResult;
  readonly onOpen: (() => void) | null;
}) {
  const gt = useGT();
  const additions = data.files.reduce((sum, file) => sum + file.additions, 0);
  const deletions = data.files.reduce((sum, file) => sum + file.deletions, 0);
  const content = (
    <>
      <FileDiffIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
      <span className="min-w-0 flex-1 truncate">
        {data.files.length === 0
          ? gt("No changes yet on {branch}", { branch: data.branch ?? "" })
          : gt("{count, plural, =1 {1 file changed} other {{count} files changed}} on {branch}", {
              count: data.files.length,
              branch: data.branch ?? "",
            })}
      </span>
      {data.files.length === 0 ? null : (
        <PullRequestDiffStat additions={additions} deletions={deletions} />
      )}
    </>
  );
  return onOpen === null || data.files.length === 0 ? (
    <div className={ROW}>{content}</div>
  ) : (
    <button type="button" className={cn(ROW, "hover:bg-accent/40")} onClick={onOpen}>
      {content}
    </button>
  );
}

function PullRequestLine({
  data,
  onOpen,
}: {
  readonly data: FactoryTaskChangesResult;
  readonly onOpen: ((pullRequest: FactoryTaskPullRequest) => void) | null;
}) {
  const resolve = useMessages();
  const pr = data.pullRequest;
  if (pr === null) {
    return (
      <div className={cn(ROW, "text-muted-foreground")}>
        <T>No pull request yet. The factory opens one after review passes.</T>
      </div>
    );
  }
  const state = resolvePullRequestState({ state: pr.state, isDraft: false }, resolve);
  const content = (
    <>
      <state.Icon aria-hidden className={cn("size-4 shrink-0", state.toneClassName)} />
      <span className="min-w-0 flex-1 truncate">
        <T>
          Pull request #<Var>{pr.number}</Var> · <Var>{pr.title}</Var>
        </T>
      </span>
      <span className={cn("shrink-0 text-xs", state.toneClassName)}>{state.label}</span>
    </>
  );
  // A pull request the panel cannot read (no forge repository) still opens where it lives.
  return onOpen === null || pr.repository === undefined ? (
    <a className={cn(ROW, "hover:bg-accent/40")} href={pr.url} target="_blank" rel="noreferrer">
      {content}
      <ExternalLinkIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
    </a>
  ) : (
    <button type="button" className={cn(ROW, "hover:bg-accent/40")} onClick={() => onOpen(pr)}>
      {content}
    </button>
  );
}
