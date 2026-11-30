import { useAtomValue } from "@effect/atom-react";
import type {
  EnvironmentId,
  FactoryAnswerDecision,
  FactoryCard,
  FactoryOpenQuestion,
  FactoryStageResult,
  ThreadId,
} from "@t3tools/contracts";
import { T, useGT, Var } from "gt-react";
import { ClockIcon, TriangleAlertIcon } from "lucide-react";
import { useRef, useState } from "react";

import { Button, InlineButton } from "~/components/ui/button";
import { Label } from "~/components/ui/label";
import { Textarea } from "~/components/ui/textarea";
import { toastManager } from "~/components/ui/toast";
import { useClientSettings } from "~/hooks/useSettings";
import { m } from "~/i18n/messages";
import { factory } from "~/state/factory";
import { useAtomCommand } from "~/state/use-atom-command";
import { formatDayAwareTimestamp } from "~/timestampFormat";

import { factoryFailureMessage, newFactoryRequestId } from "./factoryBoard.logic";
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
    setBusy(true);
    const input = {
      environmentId,
      input: { requestId: newFactoryRequestId(), taskId: task.card.taskId },
    };
    const result = await (action === "cancel" ? cancelTask(input) : resumeTask(input));
    setBusy(false);
    if (result._tag === "Failure") {
      toastManager.add({ type: "error", title: factoryFailureMessage(result) });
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
  return (
    <section
      aria-label={attention.title}
      className="flex flex-col gap-2 rounded-xl border border-destructive/24 bg-destructive/4 p-3.5"
    >
      <h2 className="flex items-center gap-2 font-semibold text-destructive-foreground">
        <TriangleAlertIcon aria-hidden className="size-4" />
        {attention.title}
      </h2>
      {attention.detail === "" ? null : <p className="whitespace-pre-line">{attention.detail}</p>}
      {showResume || showCancel ? (
        <div className="flex flex-wrap gap-2">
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
        </div>
      ) : null}
    </section>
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
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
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
      toastManager.add({ type: "error", title: factoryFailureMessage(result) });
      return;
    }
    setComment("");
    setMissing(null);
    toastManager.add({ type: "success", title: doneText[choice.value] });
  };

  const error = missing === null ? undefined : missingText[missing];
  return (
    <section
      aria-label={gt("Needs you")}
      className="overflow-hidden rounded-xl border border-warning/32 bg-card"
    >
      <h2 className="flex items-center gap-2 bg-warning/8 px-3.5 py-3 font-semibold text-warning-foreground">
        <ClockIcon aria-hidden className="size-4" />
        {question.title}
      </h2>
      <div className="flex flex-col gap-2.5 p-3.5">
        <p className="text-muted-foreground text-xs">
          {source === null ? (
            <T>
              Asked{" "}
              <Var>
                {formatDayAwareTimestamp(
                  question.askedAt,
                  timestampFormat,
                  undefined,
                  undefined,
                  m,
                )}
              </Var>
            </T>
          ) : (
            <>
              <T>
                <Var>{source.title}</Var> · asked{" "}
                <Var>
                  {formatDayAwareTimestamp(
                    question.askedAt,
                    timestampFormat,
                    undefined,
                    undefined,
                    m,
                  )}
                </Var>
              </T>{" "}
              ·{" "}
              <InlineButton onClick={() => onOpenThread(source.threadId!)}>
                <T>open its thread</T>
              </InlineButton>
            </>
          )}
        </p>
        {detail === null || detail === question.title ? null : (
          <p className="whitespace-pre-line">{detail}</p>
        )}
        {question.kind === "commands" && question.commands !== undefined ? (
          <div className="flex flex-col gap-1.5">
            <p>
              <T>These commands run exactly as written once you approve:</T>
            </p>
            <ul className="flex flex-col gap-1.5">
              {question.commands.map((command) => (
                <li key={`${command.check}:${command.name}`} className="flex flex-col gap-0.5">
                  <span className="text-muted-foreground text-xs">{command.name}</span>
                  <code className="wrap-anywhere whitespace-pre-wrap rounded-md bg-muted px-2 py-1 font-mono text-xs">
                    {command.run}
                  </code>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        {takesComment ? (
          <div className="flex flex-col gap-1.5">
            <Label htmlFor={COMMENT_ID}>
              {question.kind === "question" ? (
                <T>Your answer</T>
              ) : (
                <>
                  <T context="a comment on a factory gate decision">Comment</T>{" "}
                  <span className="font-normal text-muted-foreground">
                    <T>required to request changes or reject</T>
                  </span>
                </>
              )}
            </Label>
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
            {error === undefined ? null : (
              <p id={`${COMMENT_ID}-error`} className="text-destructive-foreground text-xs">
                {error}
              </p>
            )}
          </div>
        ) : null}
        <div className="flex flex-wrap gap-2">
          {question.kind === "budget" ? (
            <>
              <Button size="sm" disabled={controls.resumeDisabled} onClick={controls.resume}>
                <T>Resume</T>
              </Button>
              {controls.cancelState === "allowed" ? (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={controls.cancelDisabled}
                  onClick={controls.cancel}
                >
                  <T>Cancel and return to Backlog</T>
                </Button>
              ) : null}
            </>
          ) : (
            choices.map((choice, index) => (
              <Button
                key={choice.value}
                size="sm"
                variant={
                  index === 0
                    ? "default"
                    : choice.value === "reject"
                      ? "destructive-outline"
                      : "outline"
                }
                className={choice.value === "reject" ? "ms-auto" : undefined}
                disabled={disabled}
                onClick={() => void decide(choice)}
              >
                {labels[choice.value]}
              </Button>
            ))
          )}
        </div>
      </div>
    </section>
  );
}
