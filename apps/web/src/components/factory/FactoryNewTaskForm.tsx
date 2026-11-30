import type { EnvironmentId, FactoryPriority, ProjectId } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { Button } from "~/components/ui/button";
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

import { factoryFailureToast } from "./factoryToast";
import {
  FACTORY_PRIORITIES,
  factoryCriteriaLines,
  factoryFailureMessage,
  newFactoryRequestId,
} from "./factoryBoard.logic";

/** The new task form opens under the page header, never in a dialog. */
export function FactoryNewTaskForm({
  environmentId,
  projectId,
  onDone,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly onDone: () => void;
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
  const [busy, setBusy] = useState(false);
  // One id per press of Add: a retry of the same press reuses it, so it never adds twice.
  const [requestId, setRequestId] = useState(newFactoryRequestId);

  const submit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) return;
    if (title.trim() === "") {
      setTitleError(true);
      document.getElementById("factory-task-title")?.focus();
      return;
    }
    setBusy(true);
    const lines = factoryCriteriaLines(criteria);
    const result = await createTask({
      environmentId,
      input: {
        requestId,
        projectId,
        title: title.trim(),
        ...(description.trim() === "" ? {} : { description: description.trim() }),
        ...(lines.length === 0 ? {} : { acceptanceCriteria: lines }),
        priority,
      },
    });
    setBusy(false);
    if (result._tag === "Failure") {
      factoryFailureToast(gt("Could not add the task"), factoryFailureMessage(result));
      return;
    }
    setRequestId(newFactoryRequestId());
    toastManager.add({
      type: "success",
      title:
        result.value.column === "ready"
          ? gt("{key} added to Ready.", { key: result.value.key })
          : gt("{key} added to Backlog.", { key: result.value.key }),
    });
    onDone();
  };

  return (
    <form
      aria-label={gt("New task")}
      onSubmit={(event) => void submit(event)}
      className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,280px),1fr))] gap-3 rounded-xl border bg-card p-3.5 text-sm"
    >
      <div className="flex flex-col gap-2">
        <Label htmlFor="factory-task-title">
          <T>Title</T>
        </Label>
        <Input
          id="factory-task-title"
          autoFocus
          value={title}
          aria-invalid={titleError || undefined}
          aria-describedby={titleError ? "factory-task-title-error" : undefined}
          placeholder={gt("What should change")}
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
        <Label htmlFor="factory-task-description">
          <T>Description</T>
        </Label>
        <Textarea
          id="factory-task-description"
          rows={4}
          value={description}
          placeholder={gt("Context the agents need: where, why, anything to avoid")}
          onChange={(event) => setDescription(event.target.value)}
        />
      </div>
      <div className="flex flex-col gap-2">
        <Label htmlFor="factory-task-criteria">
          <T>Acceptance criteria</T>{" "}
          <span className="font-normal text-muted-foreground">
            <T>one per line, each checked on its own</T>
          </span>
        </Label>
        <Textarea
          id="factory-task-criteria"
          rows={5}
          value={criteria}
          placeholder={gt("The orders table has an Export button")}
          onChange={(event) => setCriteria(event.target.value)}
        />
        <div className="flex flex-wrap items-end gap-2">
          <div className="flex flex-col gap-1.5">
            <Label>
              <T>Priority</T>
            </Label>
            <Select
              value={priority}
              onValueChange={(value) => {
                if (value !== null) setPriority(value as FactoryPriority);
              }}
            >
              <SelectTrigger size="sm" className="w-32" aria-label={gt("Priority")}>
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
          </div>
          <div className="ms-auto flex gap-2">
            <Button type="button" variant="outline" size="sm" onClick={onDone}>
              <T>Cancel</T>
            </Button>
            <Button type="submit" size="sm" disabled={busy}>
              {busy ? <Spinner size="sm" /> : null}
              <T>Add to Backlog</T>
            </Button>
          </div>
        </div>
      </div>
    </form>
  );
}
