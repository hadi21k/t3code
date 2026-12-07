import { useDraggable } from "@dnd-kit/core";
import type {
  ContextMenuItem,
  EnvironmentId,
  FactoryCard as FactoryCardData,
  FactoryColumn,
} from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import {
  CheckIcon,
  CircleAlertIcon,
  CirclePlayIcon,
  ClockIcon,
  EllipsisIcon,
  LinkIcon,
  XIcon,
} from "lucide-react";
import { T, useGT, useMessages } from "gt-react";

import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "~/components/ui/menu";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { contextMenuSourceOf } from "~/contextMenuSource";
import { useClientSettings } from "~/hooks/useSettings";
import { cn } from "~/lib/utils";
import { readLocalApi } from "~/localApi";
import { formatUpcomingTimestamp } from "~/timestampFormat";

import { FACTORY_PRIORITIES, FACTORY_STOP_REASON_WORDS } from "./factoryBoard.logic";
import type { WaitsOn } from "./factoryObjective.logic";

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
    <div className="flex w-64 cursor-grabbing flex-col gap-1 rounded-md bg-accent px-3 py-2.5 text-sm">
      <span className="leading-snug">{card.title}</span>
      <div className="flex items-center gap-2 text-muted-foreground text-xs">
        <span className="tabular-nums">{card.key}</span>
        <FactoryPriorityBars priority={card.priority} />
      </div>
    </div>
  );
}

/** The menu button rests hidden and shows on row hover or focus, above the row's link. */
const MENU_SLOT_CLASS =
  "relative z-10 inline-flex shrink-0 opacity-0 transition-opacity focus-within:opacity-100 group-hover/factory-card:opacity-100 has-[[data-popup-open]]:opacity-100 pointer-coarse:opacity-100";

type FactoryCardAction = "move-ready" | "move-backlog" | "archive";

export function FactoryCard({
  card,
  environmentId,
  projectKey,
  waitsOn,
  pending,
  disabled,
  offline,
  onMove,
  onArchive,
}: {
  readonly card: FactoryCardData;
  readonly environmentId: EnvironmentId;
  readonly projectKey: string;
  /** What it still waits on among its objective's tasks (D47). */
  readonly waitsOn: WaitsOn;
  /** A move of this card waits for the server. */
  readonly pending: boolean;
  readonly disabled: boolean;
  /** The connection is down: the actions wait, and say why. */
  readonly offline: boolean;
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
  // An objective moves its own tasks to Ready as their blockers merge (D47).
  const movable =
    card.objective === undefined && (card.column === "backlog" || card.column === "ready");
  const hasActions = movable || archivable;
  // The title link is the card's one tab stop and moving by keyboard is the menu below, so the
  // card keeps its own role instead of the drag library's button.
  const { role: _role, tabIndex: _tabIndex, ...dragAttributes } = attributes;

  const run = (action: FactoryCardAction) => {
    if (action === "move-ready") onMove(card, "ready");
    else if (action === "move-backlog") onMove(card, "backlog");
    else onArchive(card);
  };
  const showContextMenu = async (event: React.MouseEvent) => {
    const api = readLocalApi();
    if (!hasActions || disabled || api === undefined) return;
    event.preventDefault();
    const items: Array<ContextMenuItem<FactoryCardAction>> = [];
    if (movable && card.column === "backlog")
      items.push({ id: "move-ready", label: gt("Move to Ready") });
    if (movable && card.column === "ready")
      items.push({ id: "move-backlog", label: gt("Move back to Backlog") });
    if (archivable) items.push({ id: "archive", label: gt("Archive") });
    const action = await api.contextMenu
      .show(items, { x: event.clientX, y: event.clientY }, contextMenuSourceOf(event))
      .catch(() => null);
    if (action !== null) run(action);
  };

  const menuButton = (
    <Menu>
      <MenuTrigger
        render={
          <Button
            size="icon-micro"
            variant="ghost-muted"
            disabled={disabled}
            aria-label={gt("Actions for {key}", { key: card.key })}
          />
        }
      >
        <EllipsisIcon />
      </MenuTrigger>
      <MenuPopup align="end">
        {!movable ? null : card.column === "backlog" ? (
          <MenuItem onClick={() => run("move-ready")}>
            <T>Move to Ready</T>
          </MenuItem>
        ) : card.column === "ready" ? (
          <MenuItem onClick={() => run("move-backlog")}>
            <T>Move back to Backlog</T>
          </MenuItem>
        ) : null}
        {archivable ? (
          <MenuItem onClick={() => run("archive")}>
            <T>Archive</T>
          </MenuItem>
        ) : null}
      </MenuPopup>
    </Menu>
  );

  return (
    <article
      ref={setNodeRef}
      {...dragAttributes}
      {...listeners}
      aria-roledescription={gt("Task card")}
      data-testid={`factory-card-${card.key}`}
      onContextMenu={(event) => void showContextMenu(event)}
      className={cn(
        "group/factory-card relative flex flex-col gap-1 rounded-md px-3 py-2.5 text-sm [contain-intrinsic-size:auto_64px] [content-visibility:auto] hover:bg-accent/60 has-[a:focus-visible]:ring-1 has-[a:focus-visible]:ring-inset has-[a:focus-visible]:ring-ring",
        movable && !disabled ? "cursor-grab" : "cursor-default",
        (isDragging || pending) && "opacity-45",
      )}
    >
      <Link
        to="/projects/$projectKey/factory/$number"
        params={{ projectKey, number: String(card.number) }}
        search={{ env: environmentId }}
        className="min-w-0 text-foreground leading-snug outline-none after:absolute after:inset-0"
      >
        {card.title}
      </Link>
      {/* Over the corner, so the title keeps the row's full width as in the issue rows. */}
      <div className="absolute end-1.5 top-1.5 z-10">
        {hasActions ? (
          offline ? (
            <Tooltip>
              <TooltipTrigger render={<span className={MENU_SLOT_CLASS} />}>
                {menuButton}
              </TooltipTrigger>
              <TooltipPopup>
                <T>Reconnect this environment to change tasks.</T>
              </TooltipPopup>
            </Tooltip>
          ) : (
            <span className={MENU_SLOT_CLASS}>{menuButton}</span>
          )
        ) : null}
      </div>
      <div className="flex items-start gap-2 text-muted-foreground text-xs">
        {/* Under the title, never beside it; a state too long for a narrow column goes on. */}
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1">
          <span className="shrink-0 tabular-nums">{card.key}</span>
          <FactoryPriorityBars priority={card.priority} />
          {/* A failed run's own state ("Rejected") already says so in red with its X. */}
          {card.failed && card.stageLabel === null ? (
            <Badge variant="error" size="sm">
              <XIcon aria-hidden />
              <T context="task marker: the run failed">Failed</T>
            </Badge>
          ) : null}
          {card.stageLabel === null ? null : (
            <Badge
              variant={
                card.failed
                  ? "error"
                  : card.column === "done"
                    ? "success"
                    : card.column === "needs-you"
                      ? "warning"
                      : "info"
              }
              size="sm"
            >
              {card.failed ? (
                <XIcon aria-hidden />
              ) : card.column === "done" ? (
                <CheckIcon aria-hidden />
              ) : (
                <CirclePlayIcon aria-hidden />
              )}
              {card.stageLabel}
            </Badge>
          )}
          {card.labels.map((label) => (
            <Badge key={label} variant="outline" size="sm">
              {label}
            </Badge>
          ))}
        </div>
        {card.criteria.total > 0 ? (
          <span
            aria-label={gt("{passed} of {total} acceptance criteria passed", {
              passed: card.criteria.passed,
              total: card.criteria.total,
            })}
            className="shrink-0 pt-px tabular-nums"
          >
            {card.criteria.passed}/{card.criteria.total}
          </span>
        ) : null}
      </div>
      {waitsOn.keys.length === 0 ? null : (
        <div className="flex items-center gap-1.5 text-muted-foreground text-xs">
          <LinkIcon aria-hidden className="size-3 shrink-0" />
          {gt("Waits on {keys}", { keys: waitsOn.keys.join(", ") })}
        </div>
      )}
      {waitsOn.archived ? (
        <div className="flex items-start gap-1.5 text-warning-foreground text-xs">
          <CircleAlertIcon aria-hidden className="mt-0.5 size-3 shrink-0" />
          {gt("Waits on a task that was archived. Adjust the objective to plan this work again.")}
        </div>
      ) : null}
      {card.attention?.reason === undefined ? null : (
        <div className="flex items-center gap-1.5 text-warning-foreground text-xs">
          <CircleAlertIcon aria-hidden className="size-3 shrink-0" />
          {gt("Why: {reason}", { reason: m(FACTORY_STOP_REASON_WORDS[card.attention.reason]) })}
        </div>
      )}
      {card.waitingUntil === null ? null : (
        <div className="flex items-center gap-1.5 text-muted-foreground text-xs">
          <ClockIcon aria-hidden className="size-3 shrink-0" />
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
    </article>
  );
}
