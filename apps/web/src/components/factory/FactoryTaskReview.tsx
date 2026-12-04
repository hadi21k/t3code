import type { FactoryReview } from "@t3tools/contracts";
import { factoryModelName } from "@t3tools/shared/factoryModelName";
import { T, useGT, useMessages } from "gt-react";

import { ChevronDownIcon } from "lucide-react";

import { Badge } from "~/components/ui/badge";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "~/components/ui/collapsible";
import { cn } from "~/lib/utils";

import { FactoryInlineCode } from "./FactoryInlineCode";
import {
  FINDING_CATEGORY_LABEL,
  PROCESS_FINDING_LABEL,
  processLine,
  REVIEW_OUTCOME_LABEL,
  reviewRiskLabel,
  reviewSeverityLabel,
} from "./factoryReview.logic";

const RISK_VARIANT = { low: "success", medium: "warning", high: "error" } as const;
const SEVERITY_VARIANT = { low: "secondary", medium: "warning", high: "error" } as const;

const ROW = "flex min-w-0 items-start gap-2 py-1.5 text-xs";

function Group(props: { readonly title: string; readonly children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-1">
      <h3 className="font-medium">{props.title}</h3>
      <ul className="divide-y divide-border/60">{props.children}</ul>
    </div>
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
  const effort = review.effort === null || review.effort === "" ? null : review.effort;
  // The task's risk picked the model; the review's own rating is its verdict on the change.
  const taskRisk =
    review.taskRisk === null
      ? model === null
        ? gt("Not rated, so reviewed as high risk")
        : gt("Not rated, so reviewed as high risk on {model}", { model })
      : model === null
        ? resolve(reviewRiskLabel[review.taskRisk])
        : effort === null
          ? gt("{risk}, which picked the review's model: {model}", {
              risk: resolve(reviewRiskLabel[review.taskRisk]),
              model,
            })
          : gt("{risk}, which picked the review's model: {model}, {effort} effort", {
              risk: resolve(reviewRiskLabel[review.taskRisk]),
              model,
              effort,
            });
  const [firstReason, ...otherReasons] = review.reasons;
  return (
    <section className="flex flex-col gap-1">
      <h2 className="text-sm font-medium">
        <T>Review</T>
      </h2>
      <p className="text-muted-foreground text-xs">
        <T>A review of the whole run: what each stage did, its evidence and the change.</T>
      </p>
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <span>{resolve(REVIEW_OUTCOME_LABEL[review.route])}</span>
        {review.stale ? (
          <Badge variant="warning">
            <T>Out of date</T>
          </Badge>
        ) : null}
      </div>
      <div className={cn("flex flex-col gap-3", review.stale && "opacity-60")}>
        <dl className="grid grid-cols-[auto_1fr] items-start gap-x-3 gap-y-1.5 pt-1 text-xs">
          <dt className="text-muted-foreground">
            <T>Task risk</T>
          </dt>
          <dd>{taskRisk}</dd>
          <dt className="text-muted-foreground">
            <T>Review's rating</T>
          </dt>
          <dd className="flex flex-col items-start gap-1">
            <Badge variant={RISK_VARIANT[review.risk]}>
              {resolve(reviewRiskLabel[review.risk])}
            </Badge>
            {firstReason === undefined ? null : (
              <span className="text-muted-foreground">
                <FactoryInlineCode text={firstReason} />
              </span>
            )}
            {otherReasons.length === 0 ? null : (
              <Collapsible>
                <CollapsibleTrigger className="flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground">
                  <ChevronDownIcon className="size-3.5" aria-hidden />
                  <T>Show all reasons</T>
                </CollapsibleTrigger>
                <CollapsiblePanel>
                  <ul className="mt-1 flex flex-col gap-0.5 text-muted-foreground">
                    {otherReasons.map((reason) => (
                      <li key={reason}>
                        <FactoryInlineCode text={reason} />
                      </li>
                    ))}
                  </ul>
                </CollapsiblePanel>
              </Collapsible>
            )}
          </dd>
        </dl>
        {review.findings.length === 0 ? null : (
          <Group title={gt("Findings")}>
            {review.findings.map((finding) => (
              <li
                key={`${finding.severity}:${finding.file}:${finding.line}:${finding.text}`}
                className={ROW}
              >
                <span className="w-10 shrink-0" />
                <span className="flex w-32 shrink-0">
                  <Badge variant={SEVERITY_VARIANT[finding.severity]}>
                    {resolve(reviewSeverityLabel[finding.severity])}
                  </Badge>
                </span>
                <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <FactoryInlineCode text={finding.text} />
                  <span className="text-muted-foreground">
                    {resolve(FINDING_CATEGORY_LABEL[finding.category])}
                    {finding.file === null ? null : (
                      <span className="font-mono">
                        {" · "}
                        {finding.line === null ? finding.file : `${finding.file}:${finding.line}`}
                      </span>
                    )}
                  </span>
                  {finding.fix === "" ? null : (
                    <span className="text-muted-foreground">
                      <T>Fix:</T> <FactoryInlineCode text={finding.fix} />
                    </span>
                  )}
                </span>
              </li>
            ))}
          </Group>
        )}
        {review.process.length === 0 ? null : (
          <Group title={gt("How the run went")}>
            {review.process.map((item) => (
              <li key={`${item.kind}:${item.stage}:${item.text}`} className={ROW}>
                <span className="w-10 shrink-0" />
                <span className="w-32 shrink-0 text-muted-foreground">
                  {resolve(PROCESS_FINDING_LABEL[item.kind])}
                </span>
                <span className="min-w-0 flex-1">
                  <FactoryInlineCode text={processLine(item.stage, item.text)} />
                </span>
              </li>
            ))}
          </Group>
        )}
        {review.missing.length === 0 ? null : (
          <Group title={gt("Missing evidence")}>
            {review.missing.map((item) => (
              <li key={`${item.criterion}:${item.what}`} className={ROW}>
                <span className="w-10 shrink-0 font-mono text-muted-foreground">
                  {item.criterion ?? ""}
                </span>
                <span className="w-32 shrink-0" />
                <span className="min-w-0 flex-1">
                  <FactoryInlineCode text={item.what} />
                </span>
              </li>
            ))}
          </Group>
        )}
      </div>
    </section>
  );
}
