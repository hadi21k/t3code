import { useDraggable } from "@dnd-kit/core";
import type {
  EnvironmentId,
  FactoryCard as FactoryCardData,
  FactoryColumn,
} from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { ClockIcon, EllipsisIcon, XIcon } from "lucide-react";
import { T, useGT, useMessages } from "gt-react";

import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "~/components/ui/menu";
import { useClientSettings } from "~/hooks/useSettings";
import { cn } from "~/lib/utils";
import { formatUpcomingTimestamp } from "~/timestampFormat";

import { FACTORY_PRIORITIES, FACTORY_STOP_REASON_WORDS } from "./factoryBoard.logic";

/** Three bars, as the issue lists show priority; the label carries it, never the colour alone. */
function FactoryPriorityBars({ priority }: { readonly priority: FactoryCardData["priority"] }) {
  const m = useMessages();
  const gt = useGT();
  const entry = FACTORY_PRIORITIES.find((item) => item.id === priority) ?? FACTORY_PRIORITIES[2]!;
  const label = gt("Priority: {priority}", { priority: m(entry.label) });
  return (
    <span
      role="img"
      aria-label={label}
      className={cn(
        "inline-flex shrink-0",
        priority === "urgent" ? "text-destructive-foreground" : "text-foreground",
      )}
    >
      <FactoryPriorityBarsIcon bars={entry.bars} />
    </span>
  );
}

/** The bars alone, for places that name the priority in text beside them (menus). */
export function FactoryPriorityBarsIcon({
  bars,
  className,
}: {
  readonly bars: number;
  readonly className?: string;
}) {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden className={className}>
      {[0, 1, 2].map((bar) => (
        <rect
          key={bar}
          x={2 + bar * 4.5}
          y={9 - bar * 3}
          width="3"
          height={5 + bar * 3}
          rx="1"
          fill="currentColor"
          opacity={bar < bars ? 1 : 0.25}
        />
      ))}
    </svg>
  );
}

/** What follows the pointer during a drag; the card itself stays in its column, dimmed. */
export function FactoryCardPreview({ card }: { readonly card: FactoryCardData }) {
  return (
    <div className="flex w-64 cursor-grabbing flex-col gap-1.5 rounded-lg border bg-card px-2.5 py-2 text-sm shadow-lg">
      <div className="flex items-center gap-1.5">
        <FactoryPriorityBars priority={card.priority} />
        <span className="font-mono text-muted-foreground text-xs">{card.key}</span>
      </div>
      <span className="font-medium leading-snug">{card.title}</span>
    </div>
  );
}

export function FactoryCard({
  card,
  environmentId,
  projectKey,
  pending,
  disabled,
  onMove,
  onArchive,
}: {
  readonly card: FactoryCardData;
  readonly environmentId: EnvironmentId;
  readonly projectKey: string;
  /** A move of this card waits for the server. */
  readonly pending: boolean;
  readonly disabled: boolean;
  readonly onMove: (card: FactoryCardData, to: FactoryColumn) => void;
  readonly onArchive: (card: FactoryCardData) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  // A task at rest can be put away; its page stays readable by number.
  const archivable = card.column === "backlog" || card.column === "done";
  const { attributes, listeners, setNodeRef, isDragging } = useDraggable({
    id: card.taskId,
    data: { card },
    disabled,
  });
  const movable = card.column === "backlog" || card.column === "ready";
  // The title link is the card's one tab stop and moving by keyboard is the menu below, so the
  // card keeps its own role instead of the drag library's button.
  const { role: _role, tabIndex: _tabIndex, ...dragAttributes } = attributes;
  return (
    <article
      ref={setNodeRef}
      {...dragAttributes}
      {...listeners}
      aria-roledescription={gt("Task card")}
      data-testid={`factory-card-${card.key}`}
      className={cn(
        "flex flex-col gap-1.5 rounded-lg border bg-card px-2.5 py-2 text-sm shadow-xs/5 [content-visibility:auto] [contain-intrinsic-size:auto_84px]",
        movable && !disabled ? "cursor-grab" : "cursor-default",
        (isDragging || pending) && "opacity-45",
      )}
    >
      <div className="flex items-center gap-1.5">
        <FactoryPriorityBars priority={card.priority} />
        <span className="font-mono text-muted-foreground text-xs">{card.key}</span>
        {card.failed ? (
          <Badge variant="error" size="sm" className="ms-auto">
            <XIcon aria-hidden />
            <T context="task marker: the run failed">Failed</T>
          </Badge>
        ) : null}
        {movable || archivable ? (
          <Menu>
            <MenuTrigger
              render={
                <Button
                  size="icon-micro"
                  variant="ghost-muted"
                  className={card.failed ? undefined : "ms-auto"}
                  disabled={disabled}
                  aria-label={gt("Actions for {key}", { key: card.key })}
                />
              }
            >
              <EllipsisIcon />
            </MenuTrigger>
            <MenuPopup align="end">
              {card.column === "backlog" ? (
                <MenuItem onClick={() => onMove(card, "ready")}>
                  <T>Move to Ready</T>
                </MenuItem>
              ) : card.column === "ready" ? (
                <MenuItem onClick={() => onMove(card, "backlog")}>
                  <T>Move back to Backlog</T>
                </MenuItem>
              ) : null}
              {archivable ? (
                <MenuItem onClick={() => onArchive(card)}>
                  <T>Archive</T>
                </MenuItem>
              ) : null}
            </MenuPopup>
          </Menu>
        ) : null}
      </div>
      <Link
        to="/projects/$projectKey/factory/$number"
        params={{ projectKey, number: String(card.number) }}
        search={{ env: environmentId }}
        className="font-medium leading-snug text-foreground hover:underline"
      >
        {card.title}
      </Link>
      {card.stageLabel === null ? null : (
        <div className="flex items-center gap-1.5 text-primary text-xs">
          <span aria-hidden className="size-1.5 rounded-full bg-current" />
          {card.stageLabel}
        </div>
      )}
      {card.attention?.reason === undefined ? null : (
        <div className="text-muted-foreground text-xs">
          {gt("Why: {reason}", { reason: m(FACTORY_STOP_REASON_WORDS[card.attention.reason]) })}
        </div>
      )}
      {card.waitingUntil === null ? null : (
        <div className="flex items-center gap-1.5 text-muted-foreground text-xs">
          <ClockIcon aria-hidden className="size-3" />
          {gt("Paused until {time}", {
            time: formatUpcomingTimestamp(
              card.waitingUntil,
              timestampFormat,
              undefined,
              undefined,
              m,
            ),
          })}
        </div>
      )}
      {card.labels.length > 0 || card.criteria.total > 0 ? (
        <div className="flex flex-wrap items-center gap-1">
          {card.labels.map((label) => (
            <Badge key={label} variant="outline" size="sm">
              {label}
            </Badge>
          ))}
          {card.criteria.total > 0 ? (
            <span
              aria-label={gt("{passed} of {total} acceptance criteria passed", {
                passed: card.criteria.passed,
                total: card.criteria.total,
              })}
              className="ms-auto text-muted-foreground text-xs tabular-nums"
            >
              {card.criteria.passed}/{card.criteria.total}
            </span>
          ) : null}
        </div>
      ) : null}
    </article>
  );
}
