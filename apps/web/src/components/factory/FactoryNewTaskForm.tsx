import type { EnvironmentId, FactoryPriority, ProjectId } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { type ReactNode, useState } from "react";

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
import { Label } from "~/components/ui/label";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { Spinner } from "~/components/ui/spinner";
import { Textarea } from "~/components/ui/textarea";
import { toastManager } from "~/components/ui/toast";
import { factory } from "~/state/factory";
import { useAtomCommand } from "~/state/use-atom-command";

import { FactoryTaskFilesField, pastedFiles, useFactoryTaskFiles } from "./FactoryTaskFiles";
import { factoryFailureToast } from "./factoryToast";
import {
  FACTORY_PRIORITIES,
  factoryCriteriaLines,
  factoryFailureMessage,
  newFactoryRequestId,
} from "./factoryBoard.logic";

/** A label with its hint on the right, as the scheduled task editor lays out its fields. */
function Field({
  label,
  hint,
  htmlFor,
  children,
}: {
  readonly label: string;
  readonly hint?: string;
  readonly htmlFor: string;
  readonly children: ReactNode;
}) {
  return (
    <div className="space-y-1.5">
      <Label className="flex items-baseline justify-between" htmlFor={htmlFor}>
        <span>{label}</span>
        {hint ? (
          <span className="font-normal text-2xs text-muted-foreground/80">{hint}</span>
        ) : null}
      </Label>
      {children}
    </div>
  );
}

/** Creates a task in a dialog, as T3 Code creates a scheduled task; the board stays in view. */
export function FactoryNewTaskDialog({
  environmentId,
  projectId,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);
  return (
    <Dialog
      open
      // A stray click outside would discard the draft; Escape and Cancel still close it, even while
      // a create is in flight: its request id makes the task appear once, whatever happens next.
      disablePointerDismissal
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      {/* The form owns the draft so a keystroke re-renders it, not the dialog chrome. */}
      <DialogPopup className="max-w-xl">
        <FactoryNewTaskForm
          environmentId={environmentId}
          projectId={projectId}
          busy={busy}
          onBusyChange={setBusy}
          onClose={onClose}
        />
      </DialogPopup>
    </Dialog>
  );
}

function FactoryNewTaskForm({
  environmentId,
  projectId,
  busy,
  onBusyChange,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly busy: boolean;
  readonly onBusyChange: (busy: boolean) => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const createTask = useAtomCommand(factory.createTask, {
    label: "factory create task",
    reportFailure: false,
  });
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [criteria, setCriteria] = useState("");
  const [priority, setPriority] = useState<FactoryPriority>("normal");
  const [titleError, setTitleError] = useState(false);
  const files = useFactoryTaskFiles(environmentId);
  const [filesError, setFilesError] = useState<string | null>(null);
  // One id per press of Create: a retry of the same press reuses it, so it never adds twice.
  const [requestId, setRequestId] = useState(newFactoryRequestId);

  const submit = async () => {
    if (busy) return;
    if (title.trim() === "") {
      setTitleError(true);
      document.getElementById("factory-task-title")?.focus();
      return;
    }
    onBusyChange(true);
    const lines = factoryCriteriaLines(criteria);
    const attachments = files.files.length === 0 ? [] : await files.uploaded();
    if (attachments === null) {
      onBusyChange(false);
      setFilesError(gt("A file did not upload. Remove it or add it again."));
      return;
    }
    const result = await createTask({
      environmentId,
      input: {
        requestId,
        projectId,
        title: title.trim(),
        ...(description.trim() === "" ? {} : { description: description.trim() }),
        ...(lines.length === 0 ? {} : { acceptanceCriteria: lines }),
        ...(attachments.length === 0 ? {} : { attachments: [...attachments] }),
        priority,
      },
    });
    onBusyChange(false);
    if (result._tag === "Failure") {
      factoryFailureToast(gt("Could not add the task"), factoryFailureMessage(result));
      // The disabled fieldset dropped focus; put it back so a retry is one keystroke away.
      document.getElementById("factory-task-title")?.focus();
      return;
    }
    setRequestId(newFactoryRequestId());
    files.clear();
    toastManager.add({
      type: "success",
      title:
        result.value.column === "ready"
          ? gt("{key} added to Ready.", { key: result.value.key })
          : gt("{key} added to Backlog.", { key: result.value.key }),
    });
    onClose();
  };

  // Cmd/Ctrl+Enter sends from a text area, as the pull request comment form does.
  const submitOnModEnter = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && !event.shiftKey) {
      event.preventDefault();
      if (!event.repeat) void submit();
    }
  };

  return (
    <form
      aria-label={gt("New task")}
      className="contents"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <DialogHeader>
        <DialogTitle>
          <T>New task</T>
        </DialogTitle>
        <DialogDescription>
          <T>One change for the factory to take to a pull request.</T>
        </DialogDescription>
      </DialogHeader>

      <DialogPanel
        onPaste={(event) => {
          const pasted = pastedFiles(event);
          if (pasted.length > 0 && !busy) void files.add(pasted);
        }}
      >
        {/* Fieldsets default to min-width: min-content, which lets one wide control widen the form past the dialog. */}
        <fieldset disabled={busy} className="min-w-0 space-y-5">
          <Field label={gt("Title")} htmlFor="factory-task-title">
            <Input
              id="factory-task-title"
              value={title}
              aria-invalid={titleError || undefined}
              aria-describedby={titleError ? "factory-task-title-error" : undefined}
              placeholder={gt("e.g. Export orders as CSV")}
              onChange={(event) => {
                setTitle(event.target.value);
                setTitleError(false);
              }}
            />
            {titleError ? (
              <p
                id="factory-task-title-error"
                role="alert"
                className="text-destructive-foreground text-xs"
              >
                <T>Give the task a title so you can find it on the board.</T>
              </p>
            ) : null}
          </Field>
          <Field label={gt("Description")} htmlFor="factory-task-description">
            <Textarea
              id="factory-task-description"
              className="max-h-64 overflow-y-auto"
              value={description}
              placeholder={gt("Context the agents need: where, why, anything to avoid")}
              onChange={(event) => setDescription(event.target.value)}
              onKeyDown={submitOnModEnter}
            />
          </Field>
          <Field
            label={gt("Acceptance criteria")}
            hint={gt("One per line, each checked on its own")}
            htmlFor="factory-task-criteria"
          >
            <Textarea
              id="factory-task-criteria"
              className="max-h-64 overflow-y-auto"
              value={criteria}
              placeholder={gt("The orders table has an Export button")}
              onChange={(event) => setCriteria(event.target.value)}
              onKeyDown={submitOnModEnter}
            />
          </Field>
          <Field
            label={gt("Files")}
            hint={gt("Screenshots, mockups, recordings: every stage gets them")}
            htmlFor="factory-task-files"
          >
            <FactoryTaskFilesField
              id="factory-task-files"
              files={files.files}
              error={filesError ?? files.error}
              disabled={busy}
              onAdd={(picked) => {
                setFilesError(null);
                void files.add(picked);
              }}
              onRemove={(id) => {
                setFilesError(null);
                files.remove(id);
              }}
            />
          </Field>
          <Field label={gt("Priority")} htmlFor="factory-task-priority">
            <Select
              value={priority}
              onValueChange={(value) => {
                if (value !== null) setPriority(value as FactoryPriority);
              }}
            >
              <SelectTrigger id="factory-task-priority" className="w-40">
                <SelectValue>
                  {resolve(
                    (
                      FACTORY_PRIORITIES.find((entry) => entry.id === priority) ??
                      FACTORY_PRIORITIES[2]!
                    ).label,
                  )}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {FACTORY_PRIORITIES.map((entry) => (
                  <SelectItem key={entry.id} value={entry.id}>
                    {resolve(entry.label)}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          </Field>
        </fieldset>
      </DialogPanel>

      <DialogFooter>
        <DialogClose render={<Button type="button" variant="outline" size="sm" />}>
          <T>Cancel</T>
        </DialogClose>
        <Button type="submit" size="sm" disabled={busy}>
          {busy ? <Spinner size="sm" /> : null}
          <T>Create task</T>
        </Button>
      </DialogFooter>
    </form>
  );
}
