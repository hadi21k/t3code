import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { formatUsd } from "@t3tools/shared/usageFormat";
import { Link } from "@tanstack/react-router";
import { useGT, useLocale } from "gt-react";

import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { factory } from "~/state/factory";

import { useFactoryQuery } from "./factoryFailure";

/**
 * What benchmarks have spent against their caps (D44), beside the board's owner-stops line. Shown
 * only once a cap is set or a benchmark spends; a read that fails shows nothing, as the line is
 * a summary of the Benchmarks page.
 */
export function FactoryBenchUsage({
  environmentId,
  projectId,
  projectKey,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly projectKey: string;
}) {
  const gt = useGT();
  const locale = useLocale();
  const list = useFactoryQuery(factory.benchList({ environmentId, input: { projectId } }));
  if (list.data === null || list.data === undefined) return null;
  const { usage, settings } = list.data;
  const usd = (value: number) => formatUsd(value, locale);
  const night =
    !settings.nightly && usage.night.spentUsd === 0
      ? null
      : usage.night.capUsd === null
        ? usage.night.spentUsd > 0
          ? gt("Nightly benchmark {spent} spent", { spent: usd(usage.night.spentUsd) })
          : null
        : gt("Nightly benchmark {spent} of {cap} spent", {
            spent: usd(usage.night.spentUsd),
            cap: usd(usage.night.capUsd),
          });
  const running =
    usage.candidates.running === 0
      ? null
      : usage.candidates.capUsd === null
        ? gt("{count, plural, one {# benchmark} other {# benchmarks}} running, {spent} spent", {
            count: usage.candidates.running,
            spent: usd(usage.candidates.spentUsd),
          })
        : gt(
            "{count, plural, one {# benchmark} other {# benchmarks}} running, {spent} of {cap} spent",
            {
              count: usage.candidates.running,
              spent: usd(usage.candidates.spentUsd),
              cap: usd(usage.candidates.capUsd),
            },
          );
  const parts = [night, running].filter((part): part is string => part !== null);
  if (parts.length === 0) return null;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Link
            to="/projects/$projectKey/factory/benchmarks"
            params={{ projectKey }}
            search={{ env: environmentId }}
            data-testid="factory-bench-usage"
            className="text-muted-foreground text-xs transition-colors hover:text-foreground"
          />
        }
      >
        {parts.join(" · ")}
      </TooltipTrigger>
      <TooltipPopup>
        {gt("Benchmarks spend real model usage at API prices; each stops at its cap.")}
      </TooltipPopup>
    </Tooltip>
  );
}
