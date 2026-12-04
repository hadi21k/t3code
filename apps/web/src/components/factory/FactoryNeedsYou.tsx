import { useAtomValue } from "@effect/atom-react";
import { Link } from "@tanstack/react-router";
import type {
  EnvironmentId,
  FactoryAnswerDecision,
  FactoryCard,
  FactoryOpenQuestion,
  FactoryStageResult,
  ThreadId,
} from "@t3tools/contracts";
import { T, useGT, Var } from "gt-react";
import { ClockIcon, InfoIcon, TriangleAlertIcon } from "lucide-react";
import { useRef, useState } from "react";

import { ApprovalText } from "~/components/chat/ApprovalText";
import { ChildApproval } from "~/components/chat/ChildThreadApprovals";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "~/components/ui/alert";
import { Button, InlineButton } from "~/components/ui/button";
import { Textarea } from "~/components/ui/textarea";
import { toastManager } from "~/components/ui/toast";
import { factoryFailureToast } from "./factoryToast";
import { RelativeTime } from "~/components/RelativeTime";
import { requestConfirmDialog } from "~/confirmDialog";
import { factory } from "~/state/factory";
import { environmentThreadDetails } from "~/state/threads";
import { buildThreadRouteParams } from "~/threadRoutes";
import { useAtomCommand } from "~/state/use-atom-command";

import { Field } from "~/components/settings/ScheduledTasksSettings";

import { newFactoryRequestId } from "./factoryBoard.logic";
import {
  factoryAnswerNeedsComment,
  factoryCancelState,
  factoryQuestionChoices,
  factoryQuestionSource,
  factoryQuestionTakesComment,
} from "./factoryTask.logic";

/** Cancel and Resume of a task's run, shared by the page header and the stopped card. */
export function useFactoryRunControls(
  environmentId: EnvironmentId,
  task: { readonly card: FactoryCard; readonly runId: string | null } | null,
  offline: boolean,
): RunControls {
  const gt = useGT();
  const canCancel = useAtomValue(factory.cancelTask.permissionAtom(environmentId));
  const canResume = useAtomValue(factory.resumeTask.permissionAtom(environmentId));
  const cancelTask = useAtomCommand(factory.cancelTask, {
    label: "factory cancel",
    reportFailure: false,
  });
  const resumeTask = useAtomCommand(factory.resumeTask, {
    label: "factory resume",
    reportFailure: false,
  });
  const [busy, setBusy] = useState(false);
  const run = async (action: "cancel" | "resume") => {
    if (task === null) return;
    if (offline) {
      toastManager.add({
        type: "info",
        title: gt("You're offline. Nothing was changed. Try again once you're reconnected."),
      });
      return;
    }
    if (action === "cancel") {
      const confirmed = await requestConfirmDialog(
        gt("Cancel this run?\nThe task goes back to Backlog with its history."),
        { variant: "destructive" },
      );
      if (confirmed !== true) return;
    }
    setBusy(true);
    const input = {
      environmentId,
      input: { requestId: newFactoryRequestId(), taskId: task.card.taskId },
    };
    const result = await (action === "cancel" ? cancelTask(input) : resumeTask(input));
    setBusy(false);
    if (result._tag === "Failure") {
      factoryFailureToast(
        action === "cancel" ? gt("Could not cancel the run") : gt("Could not resume the run"),
        result,
      );
      return;
    }
    toastManager.add({
      type: "info",
      title:
        action === "cancel"
          ? gt("Run cancelled. The task is back in Backlog with its history.")
          : gt("Resumed. The run goes on.", { $context: "a stopped factory run" }),
    });
  };
  return {
    cancelState: task === null ? ("hidden" as const) : factoryCancelState(task.card, task.runId),
    cancelDisabled: busy || offline || !canCancel,
    resumeDisabled: busy || offline || !canResume,
    cancel: () => void run("cancel"),
    resume: () => void run("resume"),
  };
}

export interface RunControls {
  readonly cancelState: ReturnType<typeof factoryCancelState>;
  readonly cancelDisabled: boolean;
  readonly resumeDisabled: boolean;
  readonly cancel: () => void;
  readonly resume: () => void;
}

/** What a stopped run says, and the ways on: Resume and Cancel when the server allows them. */
export function FactoryRunStopped({
  attention,
  controls,
}: {
  readonly attention: NonNullable<FactoryCard["attention"]>;
  readonly controls: RunControls;
}) {
  const showResume = attention.canResume;
  const showCancel = attention.canCancel && controls.cancelState === "allowed";
  // The verifier ending a task before any change is an outcome to decide on, not a failure (D41).
  const outcome = attention.kind === "cannot-reproduce" || attention.kind === "wrong-premise";
  return (
    <Alert variant={outcome ? "warning" : "error"} aria-label={attention.title}>
      {outcome ? <InfoIcon aria-hidden /> : <TriangleAlertIcon aria-hidden />}
      <AlertTitle>{attention.title}</AlertTitle>
      {attention.detail === "" ? null : (
        <AlertDescription className="whitespace-pre-line">{attention.detail}</AlertDescription>
      )}
      {showResume || showCancel ? (
        <AlertAction>
          {showResume ? (
            <Button size="sm" disabled={controls.resumeDisabled} onClick={controls.resume}>
              <T>Resume</T>
            </Button>
          ) : null}
          {showCancel ? (
            <Button
              size="sm"
              variant="outline"
              disabled={controls.cancelDisabled}
              onClick={controls.cancel}
            >
              <T>Cancel and return to Backlog</T>
            </Button>
          ) : null}
        </AlertAction>
      ) : null}
    </Alert>
  );
}

const COMMENT_ID = "factory-answer-comment";

/** The question a run waits on, and the answers it takes. Only the server's answer clears it. */
export function FactoryNeedsYou({
  environmentId,
  card,
  question,
  stages,
  detail,
  offline,
  controls,
  onOpenThread,
}: {
  readonly environmentId: EnvironmentId;
  readonly card: FactoryCard;
  readonly question: FactoryOpenQuestion;
  readonly stages: ReadonlyArray<FactoryStageResult>;
  /** What the server says about the question beyond its title, if anything. */
  readonly detail: string | null;
  readonly offline: boolean;
  readonly controls: RunControls;
  readonly onOpenThread: (threadId: ThreadId) => void;
}) {
  const gt = useGT();
  const canAnswer = useAtomValue(factory.answerApproval.permissionAtom(environmentId));
  const answerApproval = useAtomCommand(factory.answerApproval, {
    label: "factory answer",
    reportFailure: false,
  });
  const [comment, setComment] = useState("");
  const [missing, setMissing] = useState<FactoryAnswerDecision | null>(null);
  const [busy, setBusy] = useState(false);
  const commentRef = useRef<HTMLTextAreaElement>(null);
  const source = factoryQuestionSource(stages);
  const choices = factoryQuestionChoices(question);
  const takesComment = question.kind !== "budget" && factoryQuestionTakesComment(question);
  const disabled = busy || offline || !canAnswer;

  const labels: Record<FactoryAnswerDecision, string> = {
    approve: gt("Approve"),
    "request-changes": gt("Request changes"),
    reject: gt("Reject", { $context: "decline a factory gate" }),
    retry: gt("Resume"),
    answer: gt("Send answer"),
  };
  const missingText: Partial<Record<FactoryAnswerDecision, string>> = {
    "request-changes": gt("Say what should change so the agent can revise it."),
    reject: gt("Say why this should not go ahead. It stays in the task's history."),
    answer: gt("Write your answer so the agent can go on."),
  };
  const doneText: Record<FactoryAnswerDecision, string> = {
    approve: gt("Approved. The run goes on."),
    "request-changes": gt("Sent back to the agent with your comment."),
    reject: gt("Rejected. The task is closed with your reason."),
    retry: gt("Resumed. The run goes on.", { $context: "a stopped factory run" }),
    answer: gt("Answer sent. The run goes on."),
  };

  const decide = async (choice: FactoryOpenQuestion["choices"][number]) => {
    if (offline) {
      toastManager.add({
        type: "info",
        title: gt("You're offline. Your decision was not sent. Try again once you're reconnected."),
      });
      return;
    }
    const text = comment.trim();
    if (factoryAnswerNeedsComment(choice) && text === "") {
      setMissing(choice.value);
      commentRef.current?.focus();
      return;
    }
    setBusy(true);
    const result = await answerApproval({
      environmentId,
      input: {
        requestId: newFactoryRequestId(),
        taskId: card.taskId,
        question: question.name,
        decision: choice.value,
        ...(text === "" ? {} : { comment: text }),
      },
    });
    setBusy(false);
    if (result._tag === "Failure") {
      factoryFailureToast(gt("Could not send your decision"), result);
      return;
    }
    setComment("");
    setMissing(null);
    toastManager.add({ type: "success", title: doneText[choice.value] });
  };

  const why =
    question.kind === "gate"
      ? gt("A gate this project or task added")
      : question.kind === "commands"
        ? gt("New check commands to approve")
        : question.reason === "machine-failed"
          ? gt("The machine kept failing")
          : question.reason === "owner-stopped"
            ? gt("You stopped it")
            : question.kind === "budget"
              ? gt("Retries spent")
              : question.ownerReason === "sign-in"
                ? gt("A sign-in, secret or setting only you hold")
                : question.ownerReason === "visible-action"
                  ? gt("An action other people will see")
                  : question.ownerReason === "business-rule"
                    ? gt("A business rule nobody wrote down")
                    : null;
  const error = missing === null ? undefined : missingText[missing];
  const [primary, ...quiet] = choices;
  return (
    <section
      aria-label={gt("Needs you")}
      className="flex min-w-0 flex-col gap-3 rounded-xl border border-border/60 bg-card p-4"
    >
      <div className="flex min-w-0 flex-col gap-1">
        <h2 className="flex items-center gap-1.5 text-sm font-medium text-foreground">
          <ClockIcon aria-hidden className="size-3.5 shrink-0 text-icon-muted" />
          {question.title}
        </h2>
        <p className="text-xs text-muted-foreground">
          {why === null ? null : (
            <>
              <span data-testid="factory-needs-you-why">{why}</span> ·{" "}
            </>
          )}
          {source === null ? (
            <T>
              Asked{" "}
              <Var>
                <RelativeTime timestamp={question.askedAt} />
              </Var>
            </T>
          ) : (
            <>
              <T>
                <Var>{source.title}</Var> · asked{" "}
                <Var>
                  <RelativeTime timestamp={question.askedAt} />
                </Var>
              </T>{" "}
              ·{" "}
              <InlineButton onClick={() => onOpenThread(source.threadId!)}>
                <T>open its thread</T>
              </InlineButton>
            </>
          )}
        </p>
      </div>
      {detail === null || detail === question.title ? null : (
        <p className="whitespace-pre-line text-sm">{detail}</p>
      )}
      {question.kind === "commands" && question.commands !== undefined ? (
        <div className="flex flex-col gap-1.5">
          <p className="text-sm">
            <T>These commands run exactly as written once you approve:</T>
          </p>
          <ul className="flex flex-col gap-1.5">
            {question.commands.map((command) => (
              <li key={`${command.check}:${command.name}`} className="flex flex-col gap-0.5">
                <span className="text-xs text-muted-foreground">{command.name}</span>
                <ApprovalText text={command.run} label={command.name} />
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {takesComment ? (
        <Field
          htmlFor={COMMENT_ID}
          label={
            question.kind === "question"
              ? gt("Your answer")
              : gt("Comment", { $context: "a comment on a factory gate decision" })
          }
          {...(question.kind === "question"
            ? {}
            : { hint: gt("required to request changes or reject") })}
        >
          <Textarea
            id={COMMENT_ID}
            ref={commentRef}
            rows={3}
            value={comment}
            disabled={disabled}
            aria-invalid={error === undefined ? undefined : true}
            aria-describedby={error === undefined ? undefined : `${COMMENT_ID}-error`}
            placeholder={
              question.kind === "question"
                ? gt("What the agent should know to go on")
                : gt("What should change, or why this should not go ahead")
            }
            onChange={(event) => {
              setComment(event.target.value);
              setMissing(null);
            }}
          />
        </Field>
      ) : null}
      {error === undefined ? null : (
        <p id={`${COMMENT_ID}-error`} role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
      <div className="flex items-center justify-end gap-2">
        {question.kind === "budget" ? (
          <>
            {controls.cancelState === "allowed" ? (
              <Button
                size="sm"
                variant="ghost-muted"
                disabled={controls.cancelDisabled}
                onClick={controls.cancel}
              >
                <T>Cancel and return to Backlog</T>
              </Button>
            ) : null}
            <Button size="sm" disabled={controls.resumeDisabled} onClick={controls.resume}>
              <T>Resume</T>
            </Button>
          </>
        ) : (
          <>
            {quiet.map((choice) => (
              <Button
                key={choice.value}
                size="sm"
                variant="ghost-muted"
                disabled={disabled}
                onClick={() => void decide(choice)}
              >
                {labels[choice.value]}
              </Button>
            ))}
            {primary === undefined ? null : (
              <Button size="sm" disabled={disabled} onClick={() => void decide(primary)}>
                {labels[primary.value]}
              </Button>
            )}
          </>
        )}
      </div>
    </section>
  );
}

/** A write stage's permission request, answered with the chat's own approval card. */
export function FactoryStagePermission({
  environmentId,
  threadId,
  title,
  attention,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly title: string;
  readonly attention: NonNullable<FactoryCard["attention"]>;
}) {
  const thread = { environmentId, threadId };
  const pending = useAtomValue(environmentThreadDetails.pendingRequestsAtom(thread));
  // Nothing until the thread's requests are read, so the chat link does not flash first.
  if (pending === null) return null;
  const approvals = pending.approvals;
  // A question or another request the approval card does not show is answered in the chat.
  if (approvals.length === 0)
    return (
      <Alert variant="warning" aria-label={attention.title}>
        <TriangleAlertIcon aria-hidden />
        <AlertTitle>{attention.title}</AlertTitle>
        <AlertDescription className="whitespace-pre-line">{attention.detail}</AlertDescription>
        <AlertAction>
          <Button
            size="sm"
            variant="outline"
            render={<Link to="/$environmentId/$threadId" params={buildThreadRouteParams(thread)} />}
          >
            <T>Answer in the chat</T>
          </Button>
        </AlertAction>
      </Alert>
    );
  return (
    <div className="flex flex-col gap-2">
      {approvals.map((approval) => (
        <ChildApproval key={approval.requestId} entry={{ thread, title, approval }} />
      ))}
    </div>
  );
}
