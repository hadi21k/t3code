import {
  type EnvironmentId,
  type FactoryMergeCheck,
  type FactoryMergeState,
  type PullRequestCheckStatus,
  type PullRequestRef,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { msg, T, useGT, useMessages } from "gt-react";
import { ExternalLinkIcon } from "lucide-react";
import { useId } from "react";

import { Button, InlineButton } from "~/components/ui/button";
import { Spinner } from "~/components/ui/spinner";
import { m } from "~/i18n/messages";
import { pullRequestEnvironment } from "~/state/pullRequests";
import { useUiStateStore } from "~/uiStateStore";

import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { PullRequestCheckStatusIcon } from "../pullRequest/pullRequestPresentation";
import { resolvePullRequestMergeMethod } from "../pullRequest/pullRequestDetail.logic";
import { useInlineActionConfirm } from "../pullRequest/useInlineActionConfirm";
import {
  usePullRequestActionRunner,
  usePullRequestDefaultMergeMethodResolver,
} from "../pullRequest/usePullRequestActions";

const STATUS: Record<FactoryMergeCheck["state"], PullRequestCheckStatus> = {
  met: "success",
  unmet: "failure",
  waiting: "pending",
};

const CONDITION = {
  ci: msg("CI passed on the head commit"),
  proof: msg("Checks, verification and review passed on this commit"),
  evidence: msg("Evidence is complete for the project's evidence policy"),
  findings: msg("The review found nothing of high severity"),
  risk: msg("Allowed to merge on its own"),
  protection: msg("The repository's branch rules allow the merge"),
} as const satisfies Record<FactoryMergeCheck["condition"], string>;

const CAUSE = {
  "ci-failed": msg("CI failed"),
  "ci-changed": msg("The change rewrites the CI that would vouch for it"),
  "ci-running": msg("CI is still running"),
  "ci-none": msg("No CI ran on this commit"),
  "proof-stale": msg("Not yet passed on this commit"),
  "review-missing": msg("No review of the run yet"),
  "review-not-passed": msg("The review sent the work back"),
  "evidence-missing": msg("Evidence is missing"),
  "high-finding": msg("High-severity findings"),
  "risk-unrated": msg("Not rated yet"),
  "risk-not-allowed": msg("Not a risk this project lets the factory merge"),
  "protection-blocked": msg("The branch rules block it"),
  "protection-conflict": msg("It conflicts with the base branch"),
  "protection-behind": msg("It is behind the base branch"),
  "protection-draft": msg("It is a draft"),
  "protection-unknown": msg("The repository's host cannot say"),
  "head-moved": msg("The branch has a commit the factory did not check"),
} as const satisfies Record<NonNullable<FactoryMergeCheck["cause"]>, string>;

const RISK = {
  low: msg("Low", { $context: "a change's risk rating" }),
  medium: msg("Medium", { $context: "a change's risk rating" }),
  high: msg("High", { $context: "a change's risk rating" }),
} as const;

/**
 * The pull request's readiness to merge (D48): every condition with its state, as T3 lists a pull
 * request's checks, and at level 2 the owner's merge through T3's own merge action.
 */
export function FactoryTaskMerge(props: {
  readonly environmentId: EnvironmentId;
  readonly merge: FactoryMergeState | null | undefined;
  readonly pullRequest: (PullRequestRef & { readonly url: string; readonly state: string }) | null;
  readonly offline: boolean;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const headingId = useId();
  const merge = props.merge;
  // A viewer without the right to act on pull requests sees the report, not the button.
  const canWrite = useAtomValue(
    pullRequestEnvironment.runAction.permissionAtom(props.environmentId),
  );
  const reference =
    props.pullRequest === null
      ? null
      : {
          projectId: props.pullRequest.projectId,
          repository: props.pullRequest.repository,
          ...(props.pullRequest.host === undefined ? {} : { host: props.pullRequest.host }),
          number: props.pullRequest.number,
        };
  const terminology = (
    sourceControlClients.findByChangeRequestUrl(props.pullRequest?.url ?? "") ??
    sourceControlClients.get(null)
  ).changeRequest;
  const resolveProjectDefault = usePullRequestDefaultMergeMethodResolver(
    props.environmentId,
    reference?.projectId ?? null,
  );
  const readiness = merge?.readiness ?? null;
  // As T3's own Merge now: a second click within a moment confirms, Escape or a click away disarms.
  const inlineConfirm = useInlineActionConfirm(props.pullRequest?.url ?? "");
  const { actionPending, perform } = usePullRequestActionRunner({
    environmentId: props.environmentId,
    reference,
    headSha: readiness?.commit ?? undefined,
    terminology,
    resolveMergeMethod: (detail) => {
      const allowed = detail.capabilities.mergeMethods.filter(
        (method) => detail.mergeCapabilities[method],
      );
      if (allowed.length === 0)
        throw new Error(m(msg("No merge method is available for this repository.")));
      return resolvePullRequestMergeMethod(
        allowed,
        null,
        resolveProjectDefault(),
        useUiStateStore.getState().pullRequestMergeMethod,
      );
    },
  });
  if (merge === null || merge === undefined) return null;

  // At level 2 the owner merges whatever the rating, which the details already show.
  const checks = (readiness?.checks ?? []).filter(
    (check) => readiness?.level === 3 || check.condition !== "risk",
  );
  const riskOff = checks.find((check) => check.cause === "risk-not-allowed") !== undefined;
  const conditionLabel = (check: FactoryMergeCheck) => resolve(CONDITION[check.condition]);
  const stateLabel = (check: FactoryMergeCheck) => {
    if (check.state === "met") {
      return check.condition === "risk" && readiness?.risk !== null && readiness?.risk !== undefined
        ? resolve(RISK[readiness.risk])
        : gt("Met", { $context: "a merge condition that holds" });
    }
    if (check.cause === "risk-not-allowed" && readiness?.risk != null) {
      return gt("{risk} risk is off in Settings", { risk: resolve(RISK[readiness.risk]) });
    }
    const cause =
      check.cause === null
        ? gt("Not met", { $context: "a merge condition that does not hold" })
        : resolve(CAUSE[check.cause]);
    // A CI change is named by file paths, which stay in the pull request, not on this page.
    return check.names.length === 0 || check.cause === "ci-changed"
      ? cause
      : `${cause}: ${check.names.join(", ")}`;
  };

  // The owner may merge at level 2, and at level 3 whatever the factory waits for.
  const canMerge =
    canWrite &&
    readiness !== null &&
    readiness.level >= 2 &&
    merge.merged === null &&
    props.pullRequest?.state === "open" &&
    reference !== null;
  const confirmLabel =
    readiness?.ready === true
      ? gt("Confirm merge?")
      : gt("Not every condition holds. Merge anyway?");

  const intro =
    merge.merged !== null
      ? merge.merged.by === "factory"
        ? gt("The factory merged this pull request.")
        : gt("You merged this pull request.")
      : readiness === null
        ? null
        : readiness.level === 3
          ? readiness.ready
            ? gt("Every condition holds. The factory merges it at its next look.")
            : riskOff
              ? gt(
                  "The factory does not merge changes of this risk on its own. Merge it yourself, or switch the risk on in Settings.",
                )
              : gt("The factory merges this pull request once every condition holds.")
          : readiness.ready
            ? gt("Every condition holds. Ready for you to merge.")
            : gt("Not every condition holds yet. You decide whether to merge.");

  const after =
    merge.after === "watching"
      ? gt("Watching the base branch after the merge.")
      : merge.after === "healthy"
        ? gt("The base branch passed after the merge.")
        : merge.after === "unknown"
          ? merge.unsure === "ci-unread"
            ? gt("The factory could not read the base branch's CI after the merge.")
            : merge.unsure === "checks-unrun"
              ? gt("The project's checks could not run on the base branch after the merge.")
              : merge.unsure === "stopped"
                ? gt("The watch of the base branch was stopped after the merge.")
                : gt("The base branch's CI did not finish after the merge.")
          : merge.after === "broken" && merge.broke !== null
            ? merge.broke.cause === "ci"
              ? gt("The base branch's CI failed after the merge: {names}", {
                  names: merge.broke.names.join(", "),
                })
              : gt("The project's checks failed on the base branch after the merge: {names}", {
                  names: merge.broke.names.join(", "),
                })
            : null;

  return (
    <section className="flex flex-col gap-1" aria-labelledby={headingId}>
      <h2 id={headingId} className="text-sm font-medium">
        <T context="heading: how a pull request gets merged">Merging</T>
      </h2>
      {intro === null && after === null ? null : (
        <p className="text-muted-foreground text-xs">
          {intro}
          {after === null ? null : (
            <span className={merge.after === "broken" ? "text-destructive" : undefined}>
              {intro === null ? null : " "}
              {after}
            </span>
          )}
        </p>
      )}
      {readiness === null || merge.merged !== null ? null : (
        <ul
          aria-labelledby={headingId}
          className="grid grid-cols-[auto_minmax(0,1fr)_auto] gap-x-2 gap-y-1.5 pt-1"
        >
          {checks.map((check) => (
            <li
              key={check.condition}
              className="col-span-full grid grid-cols-subgrid items-start text-xs"
            >
              <span className="pt-px">
                <PullRequestCheckStatusIcon status={STATUS[check.state]} />
              </span>
              <span className="min-w-0">{conditionLabel(check)}</span>
              <span className="max-w-72 justify-self-end text-end text-muted-foreground">
                {stateLabel(check)}
              </span>
            </li>
          ))}
        </ul>
      )}
      {merge.revert === null ? null : (
        <p className="text-xs">
          {merge.revert.merged
            ? gt("The factory merged the revert #{number} and put the task back to rework.", {
                number: merge.revert.number,
              })
            : gt("The factory proposed the revert #{number} for you to merge.", {
                number: merge.revert.number,
              })}{" "}
          <InlineButton
            render={<a href={merge.revert.url} target="_blank" rel="noreferrer noopener" />}
          >
            <T>Open link</T>
            <ExternalLinkIcon aria-hidden className="size-3" />
          </InlineButton>
        </p>
      )}
      {canMerge ? (
        <div className="flex justify-end pt-1">
          <Button
            size="sm"
            disabled={props.offline || actionPending}
            aria-label={inlineConfirm.isArmed("merge") ? confirmLabel : gt("Merge now")}
            {...inlineConfirm.props("merge", () => void perform("merge"))}
          >
            {actionPending ? (
              <Spinner className="size-3.5" />
            ) : (
              <PullRequestGlyph.merged className="size-3.5" />
            )}
            {inlineConfirm.isArmed("merge") ? confirmLabel : gt("Merge now")}
          </Button>
        </div>
      ) : null}
    </section>
  );
}
