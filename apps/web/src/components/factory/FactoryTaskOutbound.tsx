import type { FactoryOutboundAddress } from "@t3tools/contracts";
import { T, useGT } from "gt-react";

import { Badge } from "~/components/ui/badge";
import { useClientSettings } from "~/hooks/useSettings";
import { m } from "~/i18n/messages";
import { formatDayAwareTimestamp } from "~/timestampFormat";

/**
 * Where the task's agents and checks reached out to from its container (D49), listed like the
 * page's stage results: one row per stage and address.
 */
export function FactoryTaskOutbound({
  addresses,
  stageTitle,
}: {
  readonly addresses: ReadonlyArray<FactoryOutboundAddress>;
  readonly stageTitle: (stage: string) => string;
}) {
  const gt = useGT();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const lastAt = (at: string) =>
    formatDayAwareTimestamp(at, timestampFormat, undefined, undefined, m);
  if (addresses.length === 0) return null;
  // Refused addresses are what the owner may need to act on, so they lead.
  const ordered = addresses.toSorted((a, b) => Number(b.blocked > 0) - Number(a.blocked > 0));
  return (
    <section className="flex flex-col gap-1">
      <h2 className="text-sm font-medium">
        <T>Outbound addresses</T>
      </h2>
      <p className="text-muted-foreground text-xs">
        <T>Every address this task's agents and checks reached from its container.</T>
      </p>
      <ol className="divide-y divide-border/60">
        {ordered.map((address) => (
          <li
            key={`${address.kind}:${address.stage}:${address.host}:${address.port}`}
            className="flex flex-col gap-1 py-2"
          >
            <div className="flex flex-wrap items-center gap-2">
              <span className="min-w-0 break-all font-medium font-mono text-xs">
                {address.host}:{address.port}
              </span>
              <span className="text-muted-foreground text-xs">
                {address.kind === "coordinator"
                  ? gt("Coordinator", { $context: "the factory agent that picks the next stage" })
                  : address.kind === "fixer"
                    ? gt("Fixer for {stage}", { stage: stageTitle(address.stage) })
                    : address.kind === "check"
                      ? gt("Check {check}", { check: address.stage })
                      : address.kind === "baseline"
                        ? gt("Check {check} on the base", { check: address.stage })
                        : stageTitle(address.stage)}
              </span>
              {address.blocked === 0 ? null : (
                <Badge variant="warning">
                  {gt("{count, plural, one {Refused once} other {Refused {count} times}}", {
                    count: address.blocked,
                  })}
                </Badge>
              )}
            </div>
            <p className="text-muted-foreground text-xs">
              {address.blocked === 0
                ? gt(
                    "{count, plural, one {{count} connection} other {{count} connections}}, the last at {time}",
                    { count: address.count, time: lastAt(address.lastAt) },
                  )
                : gt(
                    "{count, plural, one {{count} attempt} other {{count} attempts}}, the last at {time}",
                    { count: address.count, time: lastAt(address.lastAt) },
                  )}
            </p>
          </li>
        ))}
      </ol>
    </section>
  );
}
