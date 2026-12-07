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

import { useOpenLink } from "~/browser/useOpenLink";
import { Button } from "~/components/ui/button";
import { requestConfirmDialog } from "~/confirmDialog";
import { m } from "~/i18n/messages";
import { pullRequestEnvironment } from "~/state/pullRequests";
import { useUiStateStore } from "~/uiStateStore";

import { PullRequestCheckStatusIcon } from "../pullRequest/pullRequestPresentation";
import { resolvePullRequestMergeMethod } from "../pullRequest/pullRequestDetail.logic";
import {
  usePullRequestActionRunner,
  usePullRequestDefaultMergeMethodResolver,
} from "../pullRequest/usePullRequestActions";
import { factoryFailureToast } from "./factoryToast";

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
  risk: msg("The factory may merge this risk"),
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
  const openLink = useOpenLink(null);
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

  const conditionLabel = (check: FactoryMergeCheck) =>
    check.condition === "risk" && readiness?.level === 2
      ? gt("The reviewer's risk rating")
      : resolve(CONDITION[check.condition]);
  const stateLabel = (check: FactoryMergeCheck) => {
    if (check.state === "met") {
      return check.condition === "risk" && readiness?.risk !== null && readiness?.risk !== undefined
        ? resolve(RISK[readiness.risk])
        : gt("Met", { $context: "a merge condition that holds" });
    }
    const cause =
      check.cause === null
        ? gt("Not met", { $context: "a merge condition that does not hold" })
        : resolve(CAUSE[check.cause]);
    return check.names.length === 0 ? cause : `${cause}: ${check.names.join(", ")}`;
  };

  const canMerge =
    canWrite &&
    readiness !== null &&
    readiness.level === 2 &&
    merge.merged === null &&
    props.pullRequest?.state === "open" &&
    reference !== null;
  const mergeNow = async () => {
    if (readiness === null) return;
    if (!readiness.ready) {
      const message = gt("Not every condition holds. Merge this pull request anyway?");
      if (!((await requestConfirmDialog(message)) ?? window.confirm(message))) return;
    }
    await perform("merge");
  };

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
          ? gt("The base branch's CI did not finish. The project's checks passed on it.")
          : merge.after === "broken" && merge.broke !== null
            ? merge.broke.cause === "ci"
              ? gt("The base branch's CI failed after the merge: {names}", {
                  names: merge.broke.names.join(", "),
                })
              : gt("The project's checks failed on the base branch after the merge: {names}", {
                  names: merge.broke.names.join(", "),
                })
            : null;

  const openRevert = (url: string) =>
    void openLink(url).catch(() =>
      factoryFailureToast(gt("Could not open the pull request"), gt("Try again from the board.")),
    );

  return (
    <section className="flex flex-col gap-1">
      <h2 className="text-sm font-medium">
        <T context="heading: how a pull request gets merged">Merging</T>
      </h2>
      {intro === null ? null : <p className="text-muted-foreground text-xs">{intro}</p>}
      {readiness === null || merge.merged !== null ? null : (
        <ul className="grid grid-cols-[auto_minmax(0,1fr)_auto] gap-x-2 gap-y-1.5 pt-1">
          {readiness.checks.map((check) => (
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
      {after === null ? null : (
        <p className={merge.after === "broken" ? "text-xs text-destructive" : "text-xs"}>{after}</p>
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
          <button
            type="button"
            className="text-primary hover:underline"
            onClick={() => openRevert(merge.revert!.url)}
          >
            <T>Open the revert</T>
          </button>
        </p>
      )}
      {canMerge ? (
        <div className="flex justify-end pt-1">
          <Button
            size="sm"
            disabled={props.offline || actionPending}
            onClick={() => void mergeNow()}
          >
            <T context="verb, merges the pull request">Merge</T>
          </Button>
        </div>
      ) : null}
    </section>
  );
}
