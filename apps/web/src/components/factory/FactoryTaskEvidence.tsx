import {
  type EnvironmentId,
  type FactoryCard,
  type FactoryEvidence,
  type FactoryTaskClass,
  type FactoryTaskType,
  ThreadId,
} from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";

import { Badge } from "~/components/ui/badge";
import { InlineButton } from "~/components/ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { useAssetUrlState } from "~/assets/assetUrls";
import { cn } from "~/lib/utils";
import { factory } from "~/state/factory";
import { useAtomCommand } from "~/state/use-atom-command";

import { newFactoryRequestId } from "./factoryBoard.logic";
import { evidenceKindLabel, evidenceRuns, RISK_LABEL, TASK_TYPES } from "./factoryEvidence.logic";
import { factoryFailureToast } from "./factoryToast";

/**
 * The task's type, which the first stage sets and the owner may change at any time (D41), with
 * the stage's reason under it.
 */
export function FactoryTaskTypeSelect(props: {
  readonly environmentId: EnvironmentId;
  readonly card: FactoryCard;
  readonly taskClass: FactoryTaskClass | null;
  readonly disabled: boolean;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const updateTask = useAtomCommand(factory.updateTask, {
    label: "factory task type",
    reportFailure: false,
  });
  const current = props.taskClass?.type ?? null;
  const choose = async (type: FactoryTaskType) => {
    const result = await updateTask({
      environmentId: props.environmentId,
      input: {
        requestId: newFactoryRequestId(),
        taskId: props.card.taskId,
        expectedRevision: props.card.revision,
        patch: { taskType: type },
      },
    });
    if (result._tag === "Failure") factoryFailureToast(gt("Could not change the type"), result);
  };
  const labelOf = (type: FactoryTaskType) =>
    resolve(TASK_TYPES.find((entry) => entry.id === type)?.label ?? type);
  return (
    <span className="flex flex-col items-start gap-1">
      <Select
        value={current ?? ""}
        disabled={props.disabled}
        onValueChange={(value) => {
          if (value !== null && value !== "" && value !== current)
            void choose(value as FactoryTaskType);
        }}
      >
        <SelectTrigger size="sm" aria-label={gt("Type", { $context: "a factory task's type" })}>
          <SelectValue>{current === null ? gt("Not set yet") : labelOf(current)}</SelectValue>
        </SelectTrigger>
        <SelectPopup align="start" alignItemWithTrigger={false}>
          {TASK_TYPES.map((type) => (
            <SelectItem key={type.id} value={type.id}>
              {resolve(type.label)}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
      {props.taskClass === null ? null : props.taskClass.by === "owner" ? (
        <span className="text-muted-foreground text-xs">
          <T>Set by you</T>
        </span>
      ) : props.taskClass.reason.length > 0 ? (
        <span className="text-muted-foreground text-xs">{props.taskClass.reason}</span>
      ) : null}
    </span>
  );
}

/** The risk a stage gave the task with its type, or that none was given yet. */
export function factoryRiskLabel(
  taskClass: FactoryTaskClass | null,
  resolve: (message: string) => string,
  notYet: string,
): string {
  return taskClass?.risk === null || taskClass?.risk === undefined
    ? notYet
    : resolve(RISK_LABEL[taskClass.risk]);
}

/**
 * Opens a file the verifier kept, in a new tab through the server's signed link, as T3 Code
 * opens an attachment: by what it is, never by its file name.
 */
function EvidenceOpen(props: {
  readonly environmentId: EnvironmentId;
  readonly item: FactoryEvidence;
  readonly label: string;
}) {
  const gt = useGT();
  const { item } = props;
  // Images, video and PDF open in the browser; logs, requests and reports download.
  const opens = /\.(png|jpe?g|gif|webp|svg|webm|mp4|mov|pdf)$/i.test(item.path ?? "");
  const plays = /\.(webm|mp4|mov)$/i.test(item.path ?? "");
  const resource =
    item.path === null || item.threadId === null
      ? null
      : {
          _tag: "media-file" as const,
          threadId: ThreadId.make(item.threadId),
          path: item.path,
          ...(opens ? {} : { disposition: "attachment" as const }),
        };
  const link = useAssetUrlState(props.environmentId, resource);
  // The slot keeps its width while the link loads, so the rows stay in columns.
  if (resource === null || link._tag !== "Success") return <span className="w-10 shrink-0" />;
  return (
    <span className="flex w-10 shrink-0 justify-end">
      <InlineButton
        render={<a href={link.url} target="_blank" rel="noreferrer" />}
        aria-label={
          plays
            ? gt("Play {evidence}", { evidence: props.label })
            : gt("Open {evidence}", { evidence: props.label })
        }
      >
        {plays ? (
          <T context="plays a recording kept as evidence">Play</T>
        ) : (
          <T context="opens a file kept as evidence">Open</T>
        )}
      </InlineButton>
    </span>
  );
}

/** The saved check heads its run: every other piece of evidence came from running it. */
const savedCheckFirst = (a: FactoryEvidence, b: FactoryEvidence) =>
  Number(b.kind === "check") - Number(a.kind === "check");

const VERDICT_VARIANT = {
  pass: "success",
  fail: "error",
  "not-verified": "warning",
} as const;

/** What the verifier saw before and after the change, run by run, each on its own commit. */
export function FactoryTaskEvidence(props: {
  readonly environmentId: EnvironmentId;
  readonly evidence: ReadonlyArray<FactoryEvidence>;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const runs = evidenceRuns(props.evidence);
  if (runs.length === 0) return null;
  const verdictLabel = {
    pass: gt("Passed", { $context: "what a piece of evidence showed" }),
    fail: gt("Failed", { $context: "what a piece of evidence showed" }),
    "not-verified": gt("Not verified", { $context: "what a piece of evidence showed" }),
  } as const;
  return (
    <section className="flex flex-col gap-1">
      <h2 className="text-sm font-medium">
        <T>Evidence</T>
      </h2>
      <p className="text-muted-foreground text-xs">
        <T>
          What the verifier saw when it ran the change. Evidence counts only for the commit it ran
          on.
        </T>
      </p>
      <ul className="divide-y divide-border/60">
        {runs.map((run) => (
          <li key={run.key} className="flex flex-col gap-1 py-2">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-medium">
                {run.phase === "before" ? gt("Before the change") : gt("After the change")}
              </span>
              {run.commit === null ? null : (
                <span className="font-mono text-muted-foreground text-xs">
                  {run.commit.slice(0, 12)}
                </span>
              )}
              {/* Evidence before the change belongs to the commit before it by design. */}
              {run.stale && run.phase === "after" ? (
                <Badge variant="warning">
                  <T>Out of date</T>
                </Badge>
              ) : null}
            </div>
            <ul
              className={cn(
                "flex flex-col gap-1",
                run.stale && run.phase === "after" && "opacity-60",
              )}
            >
              {run.items.toSorted(savedCheckFirst).map((item) => (
                <li key={item.id} className="flex min-w-0 items-center gap-2 text-xs">
                  <span className="w-10 shrink-0 font-mono text-muted-foreground">
                    {item.criterion ?? ""}
                  </span>
                  <span className="w-32 shrink-0 text-muted-foreground">
                    {resolve(evidenceKindLabel(item.kind))}
                  </span>
                  {/* One line per piece; the whole note shows on hover. */}
                  {item.kind !== "check" && item.note !== null ? (
                    <Tooltip>
                      <TooltipTrigger render={<span className="min-w-0 flex-1 truncate" />}>
                        {item.note}
                      </TooltipTrigger>
                      <TooltipPopup className="max-w-96">{item.note}</TooltipPopup>
                    </Tooltip>
                  ) : (
                    <span className="min-w-0 flex-1 truncate">
                      {item.kind === "check"
                        ? gt("The steps the verifier runs again on every new commit.")
                        : resolve(evidenceKindLabel(item.kind))}
                    </span>
                  )}
                  <EvidenceOpen
                    environmentId={props.environmentId}
                    item={item}
                    label={resolve(evidenceKindLabel(item.kind))}
                  />
                  <span className="flex w-24 shrink-0 justify-end">
                    {item.verdict === null ? null : (
                      // Before the change a failure is what the check should show, so it stays quiet.
                      <Badge
                        variant={run.phase === "before" ? "outline" : VERDICT_VARIANT[item.verdict]}
                      >
                        {verdictLabel[item.verdict]}
                      </Badge>
                    )}
                  </span>
                </li>
              ))}
            </ul>
          </li>
        ))}
      </ul>
    </section>
  );
}
