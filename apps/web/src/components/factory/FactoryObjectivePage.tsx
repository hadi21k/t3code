import { useAtomValue } from "@effect/atom-react";
import type {
  EnvironmentId,
  FactoryBreakdownTask,
  FactoryCard,
  FactoryEvidenceKind,
  FactoryObjective,
  FactoryObjectiveCommandInput,
  ProjectId,
} from "@t3tools/contracts";
import { Link, useParams } from "@tanstack/react-router";
import {
  CircleAlertIcon,
  ClockIcon,
  ExternalLinkIcon,
  LinkIcon,
  PencilIcon,
  PlusIcon,
  SquareKanbanIcon,
  TargetIcon,
} from "lucide-react";
import { T, useGT, useMessages, Var } from "gt-react";
import { type ReactNode, useRef, useState } from "react";

import { WorkspaceBreadcrumbText } from "~/components/WorkspaceBreadcrumb";
import { Field } from "~/components/settings/ScheduledTasksSettings";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "~/components/ui/empty";
import { Input } from "~/components/ui/input";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { Skeleton } from "~/components/ui/skeleton";
import { Spinner } from "~/components/ui/spinner";
import { Textarea } from "~/components/ui/textarea";
import { toastManager } from "~/components/ui/toast";
import { requestConfirmDialog } from "~/confirmDialog";
import { factory } from "~/state/factory";
import { useAtomCommand } from "~/state/use-atom-command";

import { FACTORY_COLUMNS, factoryCriteriaLines, newFactoryRequestId } from "./factoryBoard.logic";
import { useFactoryQuery } from "./factoryFailure";
import {
  blockerChoicesOf,
  lastMilestoneOf,
  MILESTONE_STATE,
  nextBreakdownRef,
  OBJECTIVE_STATE,
  objectiveActive,
  objectiveCardsOf,
  objectiveProgressOf,
  type WaitsOn,
  waitsOnOf,
  withBreakdownTask,
  withoutBreakdownTask,
} from "./factoryObjective.logic";
import { FactoryInlineCode } from "./FactoryInlineCode";
import { FactoryPage, useFactoryPageTarget } from "./FactoryPage";
import { factoryFailureToast } from "./factoryToast";
import { FactoryWarningLine } from "./FactoryWarningLine";

export function FactoryObjectivePage() {
  const target = useFactoryPageTarget();
  const params = useParams({ strict: false }) as { readonly number?: string };
  const number = Number(params.number);
  if (target.kind !== "ready")
    return (
      <FactoryPage target={target}>
        {target.kind === "loading" ? <FactoryObjectiveLoading /> : null}
      </FactoryPage>
    );
  return (
    <FactoryObjectiveView
      environmentId={target.environmentId}
      projectId={target.projectId}
      projectKey={target.projectKey}
      offline={target.offline}
      instanceLabel={target.instanceLabel}
      title={target.title}
      number={Number.isInteger(number) && number > 0 ? number : 0}
    />
  );
}

function FactoryObjectiveLoading() {
  return (
    <div role="status" className="flex max-w-3xl flex-col gap-3">
      <span className="sr-only">
        <T>Loading the objective…</T>
      </span>
      <Skeleton className="h-6 w-2/3" />
      <Skeleton className="h-24 w-full" />
      <Skeleton className="h-32 w-full" />
    </div>
  );
}

/** A command as the page writes it; the request id is drawn when it is sent. */
type ObjectiveCommand = FactoryObjectiveCommandInput extends infer C
  ? C extends unknown
    ? Omit<C, "requestId">
    : never
  : never;

function FactoryObjectiveView({
  environmentId,
  projectId,
  projectKey,
  offline,
  instanceLabel,
  title,
  number,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly projectKey: string;
  readonly offline: boolean;
  readonly instanceLabel: string;
  readonly title: string;
  readonly number: number;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const board = useFactoryQuery(factory.board({ environmentId, input: { projectId } }));
  const canOperate = useAtomValue(factory.objectiveCommand.permissionAtom(environmentId));
  const command = useAtomCommand(factory.objectiveCommand, {
    label: "factory objective",
    reportFailure: false,
  });
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState<FactoryBreakdownTask | "new" | null>(null);
  const target = {
    kind: "ready" as const,
    environmentId,
    projectId,
    projectKey,
    title,
    offline,
    instanceLabel,
  };
  const crumb = (
    <WorkspaceBreadcrumbText>{gt("Objective {number}", { number })}</WorkspaceBreadcrumbText>
  );
  const boardLink = (
    <Button
      variant="outline"
      render={
        <Link
          to="/projects/$projectKey/factory"
          params={{ projectKey }}
          search={{ env: environmentId }}
        />
      }
    >
      <T>Back to the board</T>
    </Button>
  );

  const objective = board.data?.objectives.find((entry) => entry.number === number) ?? null;
  if (objective === null) {
    return (
      <FactoryPage target={target} page={crumb} width="expanded">
        {board.data === null && board.error === null ? (
          <FactoryObjectiveLoading />
        ) : board.data === null ? (
          <Empty role="alert">
            <EmptyMedia variant="icon">
              <SquareKanbanIcon />
            </EmptyMedia>
            <EmptyHeader>
              <EmptyTitle>
                <T>Could not load the objective</T>
              </EmptyTitle>
              <EmptyDescription>{board.error}</EmptyDescription>
            </EmptyHeader>
            <EmptyContent>{boardLink}</EmptyContent>
          </Empty>
        ) : (
          <Empty>
            <EmptyMedia variant="icon">
              <TargetIcon />
            </EmptyMedia>
            <EmptyHeader>
              <EmptyTitle>
                <T>Objective not found</T>
              </EmptyTitle>
              <EmptyDescription>
                <T>
                  This project has no objective with that number. Go back to the board to find it.
                </T>
              </EmptyDescription>
            </EmptyHeader>
            <EmptyContent>{boardLink}</EmptyContent>
          </Empty>
        )}
      </FactoryPage>
    );
  }

  const cards = board.data?.cards ?? [];
  const own = objectiveCardsOf(objective, cards);
  const progress = objectiveProgressOf(objective, cards);
  const state = OBJECTIVE_STATE[objective.state];
  const disabled = busy || offline || !canOperate;

  /** Sends one command; true when the server took it. */
  const send = async (input: ObjectiveCommand, failure: string): Promise<boolean> => {
    if (offline) {
      toastManager.add({
        type: "info",
        title: gt("You're offline. Nothing was changed. Try again once you're reconnected."),
      });
      return false;
    }
    setBusy(true);
    const result = await command({
      environmentId,
      input: { ...input, requestId: newFactoryRequestId() } as FactoryObjectiveCommandInput,
    });
    setBusy(false);
    if (result._tag === "Failure") {
      factoryFailureToast(failure, result);
      return false;
    }
    return true;
  };
  const current = { objectiveId: objective.objectiveId, expectedRevision: objective.revision };

  const stop = async () => {
    const confirmed = await requestConfirmDialog(
      gt(
        "Stop this objective?\nIts tasks that have not started are archived. Tasks already running finish on their own.",
      ),
      { variant: "destructive" },
    );
    if (confirmed !== true) return;
    if (await send({ action: "stop", ...current }, gt("Could not stop the objective")))
      toastManager.add({ type: "success", title: gt("Objective stopped.") });
  };

  const saveBreakdown = async (
    breakdown: ReadonlyArray<FactoryBreakdownTask>,
    milestones: ReadonlyArray<string>,
  ) =>
    send(
      { action: "edit", ...current, milestones: [...milestones], breakdown: [...breakdown] },
      gt("Could not change the breakdown"),
    );

  const milestoneTitles = objective.milestones.map((milestone) => milestone.title);
  const firstOpen = objective.milestones.filter((milestone) => milestone.state === "passed").length;
  /** Tasks that wait on one the owner archived: only Adjust lets the work go on (D47). */
  const stuck = own.filter((card) => waitsOnOf(card, cards).archived).map((card) => card.key);
  const details: ReadonlyArray<readonly [string, ReactNode]> = [
    [gt("Base branch"), objective.baseBranch],
    [
      gt("Tasks"),
      progress.total > 0
        ? gt("{merged} of {total} merged", { merged: progress.merged, total: progress.total })
        : objective.state === "breakdown" && objective.breakdown.length > 0
          ? gt("{count} planned", { count: objective.breakdown.length })
          : gt("None yet", { $context: "an objective has no tasks yet" }),
    ],
    [
      gt("Breakdown"),
      objective.checkpoints.approveBreakdown ? gt("You approve it") : gt("Starts on its own"),
    ],
    [
      gt("Milestones"),
      objective.checkpoints.milestoneReview ? gt("You review each") : gt("Each starts on its own"),
    ],
  ];

  return (
    <FactoryPage target={target} page={crumb} width="expanded">
      <div className="flex flex-wrap items-center gap-2.5">
        <h1 className="text-balance text-base font-semibold leading-snug">{objective.title}</h1>
        <Badge variant={state.variant}>{resolve(state.label)}</Badge>
        {objectiveActive(objective) ? (
          <Button
            size="sm"
            variant="outline"
            className="ms-auto"
            disabled={disabled}
            onClick={() => void stop()}
          >
            <T context="ends a factory objective">Stop objective</T>
          </Button>
        ) : null}
      </div>
      <div className="flex flex-wrap items-start gap-6">
        <section
          aria-label={gt("Overview")}
          className="flex min-w-0 max-w-3xl flex-[999_1_520px] flex-col gap-4 text-sm"
        >
          {board.error === null ? null : (
            <FactoryWarningLine refreshing={board.isPending} onRetry={board.refresh}>
              <T>
                <Var>{board.error}</Var> Showing the last version that loaded.
              </T>
            </FactoryWarningLine>
          )}
          {objective.state === "planning" ? (
            <section
              role="status"
              aria-label={gt("Breaking down")}
              className="flex min-w-0 items-start gap-3 rounded-xl border border-border/60 bg-card p-4"
            >
              <Spinner size="sm" className="mt-0.5" />
              <div className="flex min-w-0 flex-col gap-1">
                <h2 className="text-sm font-medium">
                  <T>The Planner is breaking this objective into tasks</T>
                </h2>
                <p className="text-xs text-muted-foreground">
                  {objective.checkpoints.approveBreakdown ? (
                    <T>Its tasks show here for you to approve once it is done.</T>
                  ) : (
                    <T>Its tasks go on the board and start once it is done.</T>
                  )}
                </p>
              </div>
            </section>
          ) : objective.state === "breakdown" ? (
            <FactoryCheckpointCard
              key={`breakdown:${objective.revision}`}
              title={gt("Approve the breakdown")}
              why={
                objective.breakdown.length === 0
                  ? gt("Add the tasks yourself, or plan again with a note.")
                  : gt(
                      "{tasks, plural, one {{tasks} task} other {{tasks} tasks}} in {milestones, plural, one {{milestones} milestone} other {{milestones} milestones}}. Edit any of them below; approving puts them on the board.",
                      {
                        tasks: objective.breakdown.length,
                        milestones: new Set(objective.breakdown.map((task) => task.milestone)).size,
                      },
                    )
              }
              problem={objective.planFailure}
              noteLabel={gt("Note for the Planner")}
              noteHint={gt("needed to plan again")}
              notePlaceholder={gt("What the next breakdown should do differently")}
              disabled={disabled}
              quiet={{
                label: gt("Plan again"),
                needsNote: true,
                missing: gt("Say what the Planner should change."),
                run: async (note) => {
                  if (
                    await send(
                      { action: "plan-again", ...current, note },
                      gt("Could not plan again"),
                    )
                  )
                    toastManager.add({
                      type: "success",
                      title: gt("The Planner is breaking it down again."),
                    });
                },
              }}
              primary={{
                label: gt("Approve and start"),
                disabled: objective.breakdown.length === 0,
                run: async () => {
                  if (
                    await send(
                      { action: "approve", ...current },
                      gt("Could not approve the breakdown"),
                    )
                  )
                    toastManager.add({
                      type: "success",
                      title: gt(
                        "Approved. Its tasks are on the board and start as their blockers merge.",
                      ),
                    });
                },
              }}
            />
          ) : objective.state === "milestone-review" && objective.review !== null ? (
            <FactoryCheckpointCard
              key={`review:${objective.review.milestone}:${objective.revision}`}
              title={gt("Review milestone {number}: {title}", {
                number: objective.review.milestone + 1,
                title: milestoneTitles[objective.review.milestone] ?? "",
              })}
              why={gt(
                "Its tasks are merged. Go on to start the next milestone, or adjust the plan for the rest.",
              )}
              problem={null}
              noteLabel={gt("Note for the Planner")}
              noteHint={gt("needed to adjust")}
              notePlaceholder={gt("What the rest of the work should change")}
              disabled={disabled}
              quiet={{
                label: gt("Adjust", { $context: "replan the rest of a factory objective" }),
                needsNote: true,
                missing: gt("Say what the rest of the work should change."),
                run: async (note) => {
                  if (
                    await send(
                      { action: "adjust", ...current, note },
                      gt("Could not adjust the plan"),
                    )
                  )
                    toastManager.add({
                      type: "success",
                      title: gt("The Planner is breaking down the rest with your note."),
                    });
                },
              }}
              primary={{
                label: gt("Go on", { $context: "continue a factory objective after a review" }),
                disabled: false,
                run: async () => {
                  if (await send({ action: "go-on", ...current }, gt("Could not go on")))
                    toastManager.add({ type: "success", title: gt("The next milestone starts.") });
                },
              }}
            >
              <FactoryMilestoneDemo
                review={objective.review}
                environmentId={environmentId}
                projectKey={projectKey}
              />
            </FactoryCheckpointCard>
          ) : objective.state === "running" && stuck.length > 0 ? (
            <FactoryCheckpointCard
              key={`stuck:${objective.revision}`}
              title={gt("A task waits on a task that was archived")}
              why={gt(
                "{keys} cannot start: a task it waits on was archived and will never merge. Adjust the objective to plan the work left again.",
                { keys: stuck.join(", ") },
              )}
              problem={null}
              noteLabel={gt("Note for the Planner")}
              noteHint={gt("needed to adjust")}
              notePlaceholder={gt("What the rest of the work should change")}
              disabled={disabled}
              quiet={null}
              primary={{
                label: gt("Adjust", { $context: "replan the rest of a factory objective" }),
                disabled: false,
                missing: gt("Say what the rest of the work should change."),
                run: async (note) => {
                  if (
                    await send(
                      { action: "adjust", ...current, note },
                      gt("Could not adjust the plan"),
                    )
                  )
                    toastManager.add({
                      type: "success",
                      title: gt("The Planner is breaking down the rest with your note."),
                    });
                },
              }}
            />
          ) : null}
          <section className="flex flex-col gap-2">
            <h2 className="text-sm font-medium">
              <T>Goal</T>
            </h2>
            <p className="max-w-[70ch] whitespace-pre-line wrap-anywhere">{objective.goal}</p>
          </section>
          {objective.criteria.length > 0 ? (
            <section className="flex flex-col gap-1">
              <h2 className="text-sm font-medium">
                <T>Acceptance criteria</T>
              </h2>
              <ul className="divide-y divide-border/60">
                {objective.criteria.map((criterion, index) => (
                  // The criteria never change after creation, so their order is their identity.
                  // oxlint-disable-next-line react/no-array-index-key
                  <li key={index} className="py-2 wrap-anywhere">
                    {criterion}
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
          <section className="flex flex-col gap-3">
            <div className="flex items-center gap-2">
              <h2 className="text-sm font-medium">
                <T>Milestones and tasks</T>
              </h2>
              {objective.state === "breakdown" ? (
                <Button
                  size="xs"
                  variant="ghost-muted"
                  className="ms-auto"
                  disabled={disabled}
                  onClick={() => setEditing("new")}
                >
                  <PlusIcon />
                  <T>Add task</T>
                </Button>
              ) : null}
            </div>
            {objective.milestones.length === 0 ? (
              <p className="text-muted-foreground">
                {objective.state === "planning" ? (
                  <T>The tasks show here once the Planner is done.</T>
                ) : (
                  <T>No tasks yet.</T>
                )}
              </p>
            ) : (
              objective.milestones.map((milestone, index) => {
                const drafted =
                  objective.state === "breakdown"
                    ? objective.breakdown.filter((task) => task.milestone === index)
                    : [];
                const tasks = own.filter((card) => card.objective?.milestone === index);
                const milestoneState = MILESTONE_STATE[milestone.state];
                return (
                  // Milestones are listed in order and only ever added to, so the place is stable.
                  // oxlint-disable-next-line react/no-array-index-key
                  <div key={index} className="flex flex-col gap-1">
                    <h3 className="flex flex-wrap items-center gap-2 text-xs font-medium text-muted-foreground">
                      <span className="text-pretty">
                        {gt("Milestone {number}: {title}", {
                          number: index + 1,
                          title: milestone.title,
                        })}
                      </span>
                      <Badge variant={milestoneState.variant} size="sm">
                        {resolve(milestoneState.label)}
                      </Badge>
                    </h3>
                    <ul className="divide-y divide-border/60">
                      {tasks.map((card) => (
                        <FactoryObjectiveTaskRow
                          key={card.taskId}
                          card={card}
                          waitsOn={waitsOnOf(card, cards)}
                          environmentId={environmentId}
                          projectKey={projectKey}
                        />
                      ))}
                      {drafted.map((task) => (
                        <FactoryBreakdownTaskRow
                          key={task.ref}
                          task={task}
                          breakdown={objective.breakdown}
                          disabled={disabled}
                          onEdit={() => setEditing(task)}
                        />
                      ))}
                      {tasks.length === 0 && drafted.length === 0 ? (
                        <li className="py-2 text-muted-foreground text-xs">
                          <T>No tasks in this milestone.</T>
                        </li>
                      ) : null}
                    </ul>
                  </div>
                );
              })
            )}
          </section>
          {objective.decisions.length > 0 ? (
            <section className="flex flex-col gap-1">
              <h2 className="text-sm font-medium">
                <T>Decisions made</T>
              </h2>
              <p className="text-muted-foreground text-xs">
                <T>
                  Its tasks' agents decided these on their own instead of stopping for you. Every
                  task of this objective reads them before it starts.
                </T>
              </p>
              <ul className="divide-y divide-border/60">
                {objective.decisions.map((decision, index) => (
                  <li
                    // Decisions are append-only, so their order is their identity.
                    // oxlint-disable-next-line react/no-array-index-key
                    key={index}
                    className="flex items-start gap-2.5 py-2"
                  >
                    <span className="shrink-0 text-muted-foreground text-xs tabular-nums">
                      {decision.taskKey}
                    </span>
                    <span className="shrink-0 font-medium text-xs">{decision.stage}</span>
                    <span className="min-w-0 flex-1 wrap-anywhere">
                      <FactoryInlineCode text={decision.text} />
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
        </section>
        <aside
          aria-label={gt("Details")}
          className="max-w-75 flex-[1_1_240px] rounded-xl border border-border/60 bg-card text-sm"
        >
          <dl className="flex flex-col">
            {details.map(([key, value]) => (
              <div
                key={key}
                className="grid grid-cols-[6rem_minmax(0,1fr)] gap-2 border-b border-border/60 px-3 py-2 last:border-b-0"
              >
                <dt className="text-muted-foreground">{key}</dt>
                <dd className="wrap-anywhere">{value}</dd>
              </div>
            ))}
          </dl>
        </aside>
      </div>
      {editing === null ? null : (
        <FactoryBreakdownTaskDialog
          task={editing === "new" ? null : editing}
          breakdown={objective.breakdown}
          milestones={milestoneTitles}
          firstOpen={firstOpen}
          onClose={() => setEditing(null)}
          onSave={async (breakdown, milestones) => {
            if (await saveBreakdown(breakdown, milestones)) setEditing(null);
          }}
        />
      )}
    </FactoryPage>
  );
}

const NOTE_ID = "factory-objective-note";

/**
 * A checkpoint that waits on the owner (D47): approving the breakdown, or a milestone's review.
 * The task page's gate card: a neutral card, a note, the quiet choice then the primary one.
 */
function FactoryCheckpointCard({
  title,
  why,
  problem,
  noteLabel,
  noteHint,
  notePlaceholder,
  disabled,
  quiet,
  primary,
  children,
}: {
  readonly title: string;
  readonly why: string;
  readonly problem: string | null;
  readonly noteLabel: string;
  readonly noteHint: string;
  readonly notePlaceholder: string;
  readonly disabled: boolean;
  readonly quiet: {
    readonly label: string;
    readonly needsNote: boolean;
    readonly missing: string;
    readonly run: (note: string) => Promise<void>;
  } | null;
  readonly primary: {
    readonly label: string;
    readonly disabled: boolean;
    /** Said when the action needs the note and it is empty; none when it takes no note. */
    readonly missing?: string;
    readonly run: (note: string) => Promise<void>;
  };
  readonly children?: ReactNode;
}) {
  const gt = useGT();
  const [note, setNote] = useState("");
  /** What to say under the note when an action needed it and it was empty. */
  const [missing, setMissing] = useState<string | null>(null);
  const noteRef = useRef<HTMLTextAreaElement>(null);
  /** Runs an action, first asking for the note when it needs one. */
  const act = (run: (note: string) => Promise<void>, needs: string | undefined) => {
    const text = note.trim();
    if (needs !== undefined && text === "") {
      setMissing(needs);
      noteRef.current?.focus();
      return;
    }
    void run(text);
  };
  return (
    <section
      aria-label={gt("Needs you")}
      className="flex min-w-0 flex-col gap-3 rounded-xl border border-border/60 bg-card p-4"
    >
      <div className="flex min-w-0 flex-col gap-1">
        <h2 className="flex items-center gap-1.5 text-pretty text-sm font-medium text-foreground">
          <ClockIcon aria-hidden className="size-3.5 shrink-0 text-icon-muted" />
          {title}
        </h2>
        <p className="text-xs text-muted-foreground">{why}</p>
      </div>
      {problem === null ? null : (
        <p role="alert" className="text-sm text-warning-foreground">
          {problem}
        </p>
      )}
      {children}
      <Field htmlFor={NOTE_ID} label={noteLabel} hint={noteHint}>
        <Textarea
          id={NOTE_ID}
          ref={noteRef}
          rows={2}
          value={note}
          disabled={disabled}
          aria-invalid={missing !== null || undefined}
          aria-describedby={missing !== null ? `${NOTE_ID}-error` : undefined}
          placeholder={notePlaceholder}
          onChange={(event) => {
            setNote(event.target.value);
            setMissing(null);
          }}
        />
      </Field>
      {missing !== null ? (
        <p id={`${NOTE_ID}-error`} role="alert" className="text-xs text-destructive">
          {missing}
        </p>
      ) : null}
      <div className="flex items-center justify-end gap-2">
        {quiet === null ? null : (
          <Button
            size="sm"
            variant="ghost-muted"
            disabled={disabled}
            onClick={() => act(quiet.run, quiet.needsNote ? quiet.missing : undefined)}
          >
            {quiet.label}
          </Button>
        )}
        <Button
          size="sm"
          disabled={disabled || primary.disabled}
          onClick={() => act(primary.run, primary.missing)}
        >
          {primary.label}
        </Button>
      </div>
    </section>
  );
}

/** A milestone's demo: each merged task, what it did, its pull request and its evidence. */
function FactoryMilestoneDemo({
  review,
  environmentId,
  projectKey,
}: {
  readonly review: NonNullable<FactoryObjective["review"]>;
  readonly environmentId: EnvironmentId;
  readonly projectKey: string;
}) {
  const gt = useGT();
  const verdictWords = {
    pass: gt("passed", { $context: "acceptance criterion verdict" }),
    fail: gt("failed", { $context: "acceptance criterion verdict" }),
    "not-verified": gt("not verified", { $context: "acceptance criterion verdict" }),
    pending: gt("checking", { $context: "acceptance criterion verdict" }),
    todo: gt("not checked", { $context: "acceptance criterion verdict" }),
  } as const;
  const kindWords: Record<FactoryEvidenceKind, string> = {
    recording: gt("recording", { $context: "a kind of factory evidence" }),
    screenshot: gt("screenshot", { $context: "a kind of factory evidence" }),
    trace: gt("trace", { $context: "a kind of factory evidence" }),
    log: gt("log", { $context: "a kind of factory evidence" }),
    request: gt("request and response", { $context: "a kind of factory evidence" }),
    query: gt("query result", { $context: "a kind of factory evidence" }),
    "test-report": gt("test report", { $context: "a kind of factory evidence" }),
    "command-output": gt("command output", { $context: "a kind of factory evidence" }),
    proof: gt("proof", { $context: "a kind of factory evidence" }),
  };
  return (
    <ul aria-label={gt("Demo")} className="divide-y divide-border/60 border-y border-border/60">
      {review.tasks.map((task) => {
        const kinds = [...new Set(task.evidence.map((entry) => entry.kind))];
        return (
          <li key={task.taskId} className="flex flex-col gap-1.5 py-2.5">
            <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
              <span className="shrink-0 text-muted-foreground text-xs tabular-nums">
                {task.key}
              </span>
              <Link
                to="/projects/$projectKey/factory/$number"
                params={{ projectKey, number: String(task.number) }}
                search={{ env: environmentId }}
                className="min-w-0 text-pretty font-medium hover:underline"
              >
                {task.title}
              </Link>
              {task.pullRequest === null ? null : (
                <a
                  href={task.pullRequest.url}
                  target="_blank"
                  rel="noreferrer noopener"
                  className="inline-flex items-center gap-1 text-muted-foreground text-xs hover:text-foreground"
                >
                  {gt("Pull request #{number}, merged", { number: task.pullRequest.number })}
                  <ExternalLinkIcon aria-hidden className="size-3" />
                </a>
              )}
            </div>
            <p className="whitespace-pre-line wrap-anywhere">
              <FactoryInlineCode text={task.summary} />
            </p>
            {task.criteria.length === 0 ? null : (
              <ul className="flex flex-col gap-0.5 text-xs">
                {task.criteria.map((criterion) => (
                  <li key={criterion.id} className="flex items-start gap-2">
                    <Badge
                      size="sm"
                      variant={
                        criterion.verdict === "pass"
                          ? "success"
                          : criterion.verdict === "fail"
                            ? "error"
                            : "warning"
                      }
                    >
                      {verdictWords[criterion.verdict]}
                    </Badge>
                    <span className="min-w-0 wrap-anywhere">
                      <FactoryInlineCode text={criterion.text} />
                    </span>
                  </li>
                ))}
              </ul>
            )}
            <p className="text-muted-foreground text-xs">
              {kinds.length === 0
                ? gt("No evidence was kept for its last commit.")
                : gt("Evidence: {kinds}", {
                    kinds: kinds.map((kind) => kindWords[kind]).join(", "),
                  })}
              {" · "}
              <Link
                to="/projects/$projectKey/factory/$number"
                params={{ projectKey, number: String(task.number) }}
                search={{ env: environmentId }}
                className="underline-offset-2 hover:text-foreground hover:underline"
              >
                <T>Open the task</T>
              </Link>
            </p>
          </li>
        );
      })}
    </ul>
  );
}

/** A task of the objective on the board: its key, title, column, what it waits on. */
function FactoryObjectiveTaskRow({
  card,
  waitsOn,
  environmentId,
  projectKey,
}: {
  readonly card: FactoryCard;
  readonly waitsOn: WaitsOn;
  readonly environmentId: EnvironmentId;
  readonly projectKey: string;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const column = FACTORY_COLUMNS.find((entry) => entry.id === card.column);
  const merged = card.pullRequest?.state === "merged";
  return (
    <li className="flex flex-col gap-1 py-2">
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
        <span className="shrink-0 text-muted-foreground text-xs tabular-nums">{card.key}</span>
        <Link
          to="/projects/$projectKey/factory/$number"
          params={{ projectKey, number: String(card.number) }}
          search={{ env: environmentId }}
          className="min-w-0 flex-1 text-pretty hover:underline"
        >
          {card.title}
        </Link>
        <Badge
          size="sm"
          variant={
            merged
              ? "success"
              : card.column === "needs-you"
                ? "warning"
                : card.column === "backlog"
                  ? "outline"
                  : "info"
          }
        >
          {merged
            ? gt("Merged", { $context: "a pull request state" })
            : column === undefined
              ? card.column
              : resolve(column.name)}
        </Badge>
      </div>
      {waitsOn.archived ? (
        <p className="flex items-start gap-1 text-warning-foreground text-xs">
          <CircleAlertIcon aria-hidden className="mt-0.5 size-3 shrink-0" />
          {gt("Waits on a task that was archived. Adjust the objective to plan this work again.")}
        </p>
      ) : null}
      {waitsOn.keys.length === 0 && card.pullRequest === null ? null : (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-muted-foreground text-xs">
          {waitsOn.keys.length === 0 ? null : (
            <span className="inline-flex items-center gap-1">
              <LinkIcon aria-hidden className="size-3 shrink-0" />
              {gt("Waits on {keys}", { keys: waitsOn.keys.join(", ") })}
            </span>
          )}
          {card.pullRequest === null ? null : (
            <a
              href={card.pullRequest.url}
              target="_blank"
              rel="noreferrer noopener"
              className="inline-flex items-center gap-1 hover:text-foreground"
            >
              {gt("Pull request #{number}", { number: card.pullRequest.number })}
              <ExternalLinkIcon aria-hidden className="size-3" />
            </a>
          )}
        </div>
      )}
    </li>
  );
}

/** A task of a breakdown waiting for approval, with what it waits on. */
function FactoryBreakdownTaskRow({
  task,
  breakdown,
  disabled,
  onEdit,
}: {
  readonly task: FactoryBreakdownTask;
  readonly breakdown: ReadonlyArray<FactoryBreakdownTask>;
  readonly disabled: boolean;
  readonly onEdit: () => void;
}) {
  const gt = useGT();
  const waits = task.blockedBy
    .map((ref) => breakdown.find((entry) => entry.ref === ref)?.title)
    .filter((title): title is string => title !== undefined);
  return (
    <li className="flex items-start gap-2 py-2">
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <span className="text-pretty font-medium">
          <FactoryInlineCode text={task.title} />
        </span>
        {task.description === "" ? null : (
          <p className="whitespace-pre-line wrap-anywhere text-muted-foreground">
            <FactoryInlineCode text={task.description} />
          </p>
        )}
        {task.criteria.length === 0 ? null : (
          <ul className="flex list-disc flex-col gap-0.5 ps-4 text-xs">
            {task.criteria.map((criterion, index) => (
              // A draft's criteria are edited as one list, so their order is their identity.
              // oxlint-disable-next-line react/no-array-index-key
              <li key={index} className="wrap-anywhere">
                <FactoryInlineCode text={criterion} />
              </li>
            ))}
          </ul>
        )}
        {waits.length === 0 ? null : (
          <span className="inline-flex items-start gap-1 text-muted-foreground text-xs">
            <LinkIcon aria-hidden className="mt-0.5 size-3 shrink-0" />
            {gt("Waits on {titles}", { titles: waits.join(", ") })}
          </span>
        )}
      </div>
      <Button
        size="xs"
        variant="ghost-muted"
        disabled={disabled}
        aria-label={gt("Edit {title}", { title: task.title })}
        onClick={onEdit}
      >
        <PencilIcon />
        <T context="opens a breakdown task to change it">Edit</T>
      </Button>
    </li>
  );
}

const NEW_MILESTONE = "new";

/** One task of a breakdown in a dialog, as Settings edits one record. */
function FactoryBreakdownTaskDialog({
  task,
  breakdown,
  milestones,
  firstOpen,
  onClose,
  onSave,
}: {
  /** Null for a new task. */
  readonly task: FactoryBreakdownTask | null;
  readonly breakdown: ReadonlyArray<FactoryBreakdownTask>;
  readonly milestones: ReadonlyArray<string>;
  /** Milestones before it were reviewed, so a task cannot go there. */
  readonly firstOpen: number;
  readonly onClose: () => void;
  readonly onSave: (
    breakdown: ReadonlyArray<FactoryBreakdownTask>,
    milestones: ReadonlyArray<string>,
  ) => Promise<void>;
}) {
  const gt = useGT();
  const [title, setTitle] = useState(task?.title ?? "");
  const [description, setDescription] = useState(task?.description ?? "");
  const [criteria, setCriteria] = useState((task?.criteria ?? []).join("\n"));
  const [milestone, setMilestone] = useState<string>(
    String(task?.milestone ?? Math.max(firstOpen, lastMilestoneOf(milestones))),
  );
  const [blockedBy, setBlockedBy] = useState<ReadonlyArray<string>>(task?.blockedBy ?? []);
  const [titleMissing, setTitleMissing] = useState(false);
  const [busy, setBusy] = useState(false);
  const newMilestoneTitle = gt("Milestone {number}", { number: milestones.length + 1 });
  const placed = milestone === NEW_MILESTONE ? milestones.length : Number(milestone);
  const choices = blockerChoicesOf(breakdown, task?.ref ?? null, placed);
  const options = [
    ...milestones.flatMap((name, index) =>
      index < firstOpen
        ? []
        : [
            {
              value: String(index),
              label: gt("Milestone {number}: {title}", { number: index + 1, title: name }),
            },
          ],
    ),
    { value: NEW_MILESTONE, label: gt("A new milestone after the others") },
  ];

  const save = async () => {
    if (title.trim() === "") {
      setTitleMissing(true);
      document.getElementById("factory-breakdown-title")?.focus();
      return;
    }
    const nextMilestones =
      milestone === NEW_MILESTONE ? [...milestones, newMilestoneTitle] : milestones;
    const kept = new Set(choices.map((choice) => choice.ref));
    const next: FactoryBreakdownTask = {
      ref: task?.ref ?? nextBreakdownRef(breakdown),
      title: title.trim(),
      description: description.trim(),
      criteria: [...factoryCriteriaLines(criteria)],
      blockedBy: blockedBy.filter((ref) => kept.has(ref)),
      milestone: placed,
    };
    setBusy(true);
    await onSave(withBreakdownTask(breakdown, next), nextMilestones);
    setBusy(false);
  };
  const remove = async () => {
    if (task === null) return;
    setBusy(true);
    await onSave(withoutBreakdownTask(breakdown, task.ref), milestones);
    setBusy(false);
  };

  return (
    <Dialog
      open
      disablePointerDismissal
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup className="max-w-xl">
        <form
          aria-label={
            task === null ? gt("New task in the breakdown") : gt("Edit a task of the breakdown")
          }
          className="contents"
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
        >
          <DialogHeader>
            <DialogTitle>{task === null ? <T>New task</T> : <T>Edit task</T>}</DialogTitle>
            <DialogDescription>
              <T>
                One pull request's worth of the objective. It starts once the tasks it waits on are
                merged.
              </T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <fieldset disabled={busy} className="min-w-0 space-y-5">
              <Field label={gt("Title")} htmlFor="factory-breakdown-title">
                <Input
                  id="factory-breakdown-title"
                  value={title}
                  aria-invalid={titleMissing || undefined}
                  aria-describedby={titleMissing ? "factory-breakdown-title-error" : undefined}
                  onChange={(event) => {
                    setTitle(event.target.value);
                    setTitleMissing(false);
                  }}
                />
                {titleMissing ? (
                  <p
                    id="factory-breakdown-title-error"
                    role="alert"
                    className="text-xs text-destructive"
                  >
                    <T>Give the task a title.</T>
                  </p>
                ) : null}
              </Field>
              <Field label={gt("Description")} htmlFor="factory-breakdown-description">
                <Textarea
                  id="factory-breakdown-description"
                  className="max-h-64 overflow-y-auto"
                  value={description}
                  onChange={(event) => setDescription(event.target.value)}
                />
              </Field>
              <Field
                label={gt("Acceptance criteria")}
                hint={gt("One per line, each checked on its own")}
                htmlFor="factory-breakdown-criteria"
              >
                <Textarea
                  id="factory-breakdown-criteria"
                  className="max-h-48 overflow-y-auto"
                  value={criteria}
                  onChange={(event) => setCriteria(event.target.value)}
                />
              </Field>
              <Field label={gt("Milestone")} htmlFor="factory-breakdown-milestone">
                <Select
                  value={milestone}
                  onValueChange={(value) => {
                    if (value !== null) setMilestone(value);
                  }}
                >
                  <SelectTrigger id="factory-breakdown-milestone" className="w-full">
                    <SelectValue>
                      {milestone === NEW_MILESTONE
                        ? gt("A new milestone after the others")
                        : gt("Milestone {number}", { number: placed + 1 })}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    {options.map((option) => (
                      <SelectItem key={option.value} value={option.value}>
                        {option.label}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
                {/* A milestone's title can be long: it wraps here rather than being cut above. */}
                {milestone === NEW_MILESTONE ? null : (
                  <p className="text-pretty text-muted-foreground text-xs">{milestones[placed]}</p>
                )}
              </Field>
              <fieldset className="flex min-w-0 flex-col gap-1.5">
                <legend className="mb-1.5 text-sm font-medium">
                  <T>Waits on</T>
                </legend>
                {choices.length === 0 ? (
                  <p className="text-muted-foreground text-xs">
                    <T>No other task of this or an earlier milestone it could wait on.</T>
                  </p>
                ) : (
                  <div className="flex flex-col rounded-lg border">
                    {choices.map((choice) => (
                      <label
                        key={choice.ref}
                        className="flex cursor-pointer items-start gap-2 px-2.5 py-1.5 text-sm not-last:border-b has-disabled:cursor-not-allowed has-disabled:opacity-64"
                      >
                        <Checkbox
                          className="mt-0.5"
                          checked={blockedBy.includes(choice.ref)}
                          onCheckedChange={(checked) =>
                            setBlockedBy((current) =>
                              checked
                                ? [...current, choice.ref]
                                : current.filter((ref) => ref !== choice.ref),
                            )
                          }
                        />
                        <span className="min-w-0 flex-1 text-pretty">{choice.title}</span>
                      </label>
                    ))}
                  </div>
                )}
              </fieldset>
            </fieldset>
          </DialogPanel>
          <DialogFooter>
            {task === null ? null : (
              <Button
                type="button"
                variant="ghost-muted"
                size="sm"
                className="me-auto"
                disabled={busy}
                onClick={() => void remove()}
              >
                <T>Remove from the breakdown</T>
              </Button>
            )}
            <DialogClose render={<Button type="button" variant="outline" size="sm" />}>
              <T>Cancel</T>
            </DialogClose>
            <Button type="submit" size="sm" disabled={busy}>
              {busy ? <Spinner size="sm" /> : null}
              {task === null ? <T>Add task</T> : <T>Save task</T>}
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
