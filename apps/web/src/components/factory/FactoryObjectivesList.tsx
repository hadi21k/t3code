import type { EnvironmentId, FactoryCard, FactoryObjective } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { TargetIcon } from "lucide-react";
import { useGT, useMessages } from "gt-react";

import { Badge } from "~/components/ui/badge";

import { OBJECTIVE_STATE, objectiveProgressOf } from "./factoryObjective.logic";

/**
 * The project's objectives above the board's columns, as the issues list groups its rows: a
 * small heading, then one row per objective with its state and how many of its tasks merged.
 */
export function FactoryObjectivesList({
  objectives,
  cards,
  environmentId,
  projectKey,
}: {
  readonly objectives: ReadonlyArray<FactoryObjective>;
  readonly cards: ReadonlyArray<FactoryCard>;
  readonly environmentId: EnvironmentId;
  readonly projectKey: string;
}) {
  const gt = useGT();
  const resolve = useMessages();
  if (objectives.length === 0) return null;
  return (
    <section aria-label={gt("Objectives")} className="flex flex-col gap-1">
      <h2 className="flex min-w-0 items-center gap-1.5 px-3 text-xs font-medium text-muted-foreground">
        <TargetIcon aria-hidden className="size-3.5 shrink-0" />
        {gt("Objectives")}
      </h2>
      <ul className="flex flex-col">
        {objectives.map((objective) => {
          const progress = objectiveProgressOf(objective, cards);
          const state = OBJECTIVE_STATE[objective.state];
          return (
            <li key={objective.objectiveId}>
              <Link
                to="/projects/$projectKey/factory/objectives/$number"
                params={{ projectKey, number: String(objective.number) }}
                search={{ env: environmentId }}
                data-testid={`factory-objective-${objective.number}`}
                className="flex flex-col gap-1 rounded-md px-3 py-2.5 text-sm outline-none hover:bg-accent/60 focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
              >
                <span className="text-pretty text-foreground leading-snug">{objective.title}</span>
                <span className="flex flex-wrap items-center gap-x-2 gap-y-1 text-muted-foreground text-xs">
                  <Badge variant={state.variant} size="sm">
                    {resolve(state.label)}
                  </Badge>
                  {progress.total === 0 ? null : (
                    <span>
                      {gt("{merged} of {total} tasks merged", {
                        merged: progress.merged,
                        total: progress.total,
                      })}
                    </span>
                  )}
                  {objective.milestones.length > 1 ? (
                    <span>
                      {gt("{count, plural, one {{count} milestone} other {{count} milestones}}", {
                        count: objective.milestones.length,
                      })}
                    </span>
                  ) : null}
                </span>
              </Link>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
