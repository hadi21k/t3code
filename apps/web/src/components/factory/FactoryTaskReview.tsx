import type { FactoryReview } from "@t3tools/contracts";
import { factoryModelName } from "@t3tools/shared/factoryModelName";
import { T, useGT, useMessages } from "gt-react";

import { Badge } from "~/components/ui/badge";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { cn } from "~/lib/utils";

import {
  FINDING_CATEGORY_LABEL,
  PROCESS_FINDING_LABEL,
  REVIEW_OUTCOME_LABEL,
  reviewRiskLabel,
  reviewRiskWord,
  reviewSeverityLabel,
} from "./factoryReview.logic";

const RISK_VARIANT = { low: "success", medium: "warning", high: "error" } as const;
const SEVERITY_VARIANT = { low: "secondary", medium: "warning", high: "error" } as const;

/** One line that shows its whole text on hover, as the evidence rows do for a note. */
function OneLine(props: { readonly text: string; readonly detail?: string | undefined }) {
  return (
    <Tooltip>
      <TooltipTrigger render={<span className="min-w-0 flex-1 truncate" />}>
        {props.text}
      </TooltipTrigger>
      <TooltipPopup className="max-w-96">
        <p>{props.text}</p>
        {props.detail === undefined ? null : <p className="mt-1">{props.detail}</p>}
      </TooltipPopup>
    </Tooltip>
  );
}

/** The latest review of the whole run: the risk it rated, what it found and where it sent the work. */
export function FactoryTaskReview(props: { readonly review: FactoryReview | null | undefined }) {
  const gt = useGT();
  const resolve = useMessages();
  const review = props.review;
  if (review === null || review === undefined) return null;
  const model =
    review.model === null || review.model === "" ? null : factoryModelName(review.model);
  const modelLine =
    model === null
      ? null
      : review.effort !== null && review.effort !== "" && review.taskRisk !== null
        ? gt("Reviewed on {model}, {effort} effort, for a {risk} risk task", {
            model,
            effort: review.effort,
            risk: resolve(reviewRiskWord[review.taskRisk]),
          })
        : gt("Reviewed on {model}", { model });
  return (
    <section className="flex flex-col gap-1">
      <h2 className="text-sm font-medium">
        <T>Review</T>
      </h2>
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <Badge variant={RISK_VARIANT[review.risk]}>{resolve(reviewRiskLabel[review.risk])}</Badge>
        <span>{resolve(REVIEW_OUTCOME_LABEL[review.route])}</span>
        {review.stale ? (
          <Badge variant="warning">
            <T>Out of date</T>
          </Badge>
        ) : null}
      </div>
      {modelLine === null ? null : <p className="text-muted-foreground text-xs">{modelLine}</p>}
      <div className={cn("flex flex-col gap-3", review.stale && "opacity-60")}>
        {review.reasons.length === 0 ? null : (
          <ul className="flex flex-col gap-0.5 pt-1 text-muted-foreground text-xs">
            {review.reasons.map((reason) => (
              <li key={reason}>{reason}</li>
            ))}
          </ul>
        )}
        {review.findings.length === 0 ? null : (
          <ul className="divide-y divide-border/60">
            {review.findings.map((finding) => (
              <li
                key={`${finding.severity}:${finding.file}:${finding.line}:${finding.text}`}
                className="flex min-w-0 items-center gap-2 py-1.5 text-xs"
              >
                <span className="flex w-16 shrink-0">
                  <Badge variant={SEVERITY_VARIANT[finding.severity]}>
                    {resolve(reviewSeverityLabel[finding.severity])}
                  </Badge>
                </span>
                <span className="w-28 shrink-0 text-muted-foreground">
                  {resolve(FINDING_CATEGORY_LABEL[finding.category])}
                </span>
                {finding.file === null ? null : (
                  <span className="max-w-64 shrink-0 truncate font-mono text-muted-foreground">
                    {finding.line === null ? finding.file : `${finding.file}:${finding.line}`}
                  </span>
                )}
                <OneLine
                  text={finding.text}
                  detail={finding.fix === "" ? undefined : gt("Fix: {fix}", { fix: finding.fix })}
                />
              </li>
            ))}
          </ul>
        )}
        {review.process.length === 0 ? null : (
          <ul className="divide-y divide-border/60">
            {review.process.map((item) => (
              <li
                key={`${item.kind}:${item.stage}:${item.text}`}
                className="flex min-w-0 items-center gap-2 py-1.5 text-xs"
              >
                <span className="w-56 shrink-0 font-medium">
                  {resolve(PROCESS_FINDING_LABEL[item.kind])}
                </span>
                {item.stage === null ? null : (
                  <span className="w-32 shrink-0 truncate text-muted-foreground">{item.stage}</span>
                )}
                <OneLine text={item.text} />
              </li>
            ))}
          </ul>
        )}
        {review.missing.length === 0 ? null : (
          <ul className="divide-y divide-border/60">
            {review.missing.map((item) => (
              <li
                key={`${item.criterion}:${item.what}`}
                className="flex min-w-0 items-center gap-2 py-1.5 text-xs"
              >
                <span className="w-10 shrink-0 font-mono text-muted-foreground">
                  {item.criterion ?? ""}
                </span>
                <OneLine text={item.what} />
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}
