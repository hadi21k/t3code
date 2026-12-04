import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { useState } from "react";

import { Field } from "~/components/settings/ScheduledTasksSettings";
import { Button } from "~/components/ui/button";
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
import { Input } from "~/components/ui/input";
import { Spinner } from "~/components/ui/spinner";
import { Textarea } from "~/components/ui/textarea";
import { toastManager } from "~/components/ui/toast";
import { factory } from "~/state/factory";
import { useAtomCommand } from "~/state/use-atom-command";

import { factoryCriteriaLines, newFactoryRequestId } from "./factoryBoard.logic";
import { factoryFailureToast } from "./factoryToast";

const TITLE_ID = "factory-objective-title";
const GOAL_ID = "factory-objective-goal";

/**
 * Gives the factory a whole objective, in a dialog as a task is created. The Planner breaks it
 * into tasks; its page opens to follow that.
 */
export function FactoryNewObjectiveDialog({
  environmentId,
  projectId,
  projectKey,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly projectKey: string;
  readonly onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);
  return (
    <Dialog
      open
      // A stray click outside would discard the draft; Escape and Cancel still close it.
      disablePointerDismissal
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup className="max-w-xl">
        <FactoryNewObjectiveForm
          environmentId={environmentId}
          projectId={projectId}
          projectKey={projectKey}
          busy={busy}
          onBusyChange={setBusy}
          onClose={onClose}
        />
      </DialogPopup>
    </Dialog>
  );
}

function FactoryNewObjectiveForm({
  environmentId,
  projectId,
  projectKey,
  busy,
  onBusyChange,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly projectKey: string;
  readonly busy: boolean;
  readonly onBusyChange: (busy: boolean) => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const command = useAtomCommand(factory.objectiveCommand, {
    label: "factory create objective",
    reportFailure: false,
  });
  const [title, setTitle] = useState("");
  const [goal, setGoal] = useState("");
  const [criteria, setCriteria] = useState("");
  const [missing, setMissing] = useState<"title" | "goal" | null>(null);
  // One id per press of Create: a retry of the same press reuses it, so it never adds twice.
  const [requestId, setRequestId] = useState(newFactoryRequestId);

  const submit = async () => {
    if (busy) return;
    if (title.trim() === "" || goal.trim() === "") {
      const first = title.trim() === "" ? "title" : "goal";
      setMissing(first);
      document.getElementById(first === "title" ? TITLE_ID : GOAL_ID)?.focus();
      return;
    }
    onBusyChange(true);
    const result = await command({
      environmentId,
      input: {
        action: "create",
        requestId,
        projectId,
        title: title.trim(),
        goal: goal.trim(),
        criteria: factoryCriteriaLines(criteria),
      },
    });
    onBusyChange(false);
    if (result._tag === "Failure") {
      factoryFailureToast(gt("Could not add the objective"), result);
      document.getElementById(TITLE_ID)?.focus();
      return;
    }
    setRequestId(newFactoryRequestId());
    toastManager.add({
      type: "success",
      title: gt("Objective added. The Planner is breaking it into tasks."),
    });
    onClose();
    void navigate({
      to: "/projects/$projectKey/factory/objectives/$number",
      params: { projectKey, number: String(result.value.number) },
      search: { env: environmentId },
    });
  };

  // Cmd/Ctrl+Enter sends from a text area, as the new task form does.
  const submitOnModEnter = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && !event.shiftKey) {
      event.preventDefault();
      if (!event.repeat) void submit();
    }
  };

  return (
    <form
      aria-label={gt("New objective")}
      className="contents"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <DialogHeader>
        <DialogTitle>
          <T>New objective</T>
        </DialogTitle>
        <DialogDescription>
          <T>
            A whole piece of work. The Planner breaks it into tasks of one pull request each, which
            run in order as their blockers merge.
          </T>
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <fieldset disabled={busy} className="min-w-0 space-y-5">
          <Field label={gt("Title")} htmlFor={TITLE_ID}>
            <Input
              id={TITLE_ID}
              value={title}
              aria-invalid={missing === "title" || undefined}
              aria-describedby={missing === "title" ? `${TITLE_ID}-error` : undefined}
              placeholder={gt("e.g. Customers can export their orders")}
              onChange={(event) => {
                setTitle(event.target.value);
                setMissing(null);
              }}
            />
            {missing === "title" ? (
              <p id={`${TITLE_ID}-error`} role="alert" className="text-xs text-destructive">
                <T>Give the objective a title so you can find it on the board.</T>
              </p>
            ) : null}
          </Field>
          <Field label={gt("Goal")} htmlFor={GOAL_ID}>
            <Textarea
              id={GOAL_ID}
              className="max-h-64 overflow-y-auto"
              value={goal}
              aria-invalid={missing === "goal" || undefined}
              aria-describedby={missing === "goal" ? `${GOAL_ID}-error` : undefined}
              placeholder={gt(
                "What should be true when it is done, who it is for, anything to avoid",
              )}
              onChange={(event) => {
                setGoal(event.target.value);
                setMissing(null);
              }}
              onKeyDown={submitOnModEnter}
            />
            {missing === "goal" ? (
              <p id={`${GOAL_ID}-error`} role="alert" className="text-xs text-destructive">
                <T>Describe the goal so the Planner can break it down.</T>
              </p>
            ) : null}
          </Field>
          <Field
            label={gt("Acceptance criteria")}
            hint={gt("One per line, for the whole objective")}
            htmlFor="factory-objective-criteria"
          >
            <Textarea
              id="factory-objective-criteria"
              className="max-h-64 overflow-y-auto"
              value={criteria}
              placeholder={gt("A customer downloads every order as a CSV file")}
              onChange={(event) => setCriteria(event.target.value)}
              onKeyDown={submitOnModEnter}
            />
          </Field>
        </fieldset>
      </DialogPanel>
      <DialogFooter>
        <DialogClose render={<Button type="button" variant="outline" size="sm" />}>
          <T>Cancel</T>
        </DialogClose>
        <Button type="submit" size="sm" disabled={busy}>
          {busy ? <Spinner size="sm" /> : null}
          <T>Create objective</T>
        </Button>
      </DialogFooter>
    </form>
  );
}
