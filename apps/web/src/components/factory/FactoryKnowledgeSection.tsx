import type {
  EnvironmentId,
  FactoryKnowledgeEntry,
  FactoryKnowledgeSource,
  ProjectId,
} from "@t3tools/contracts";
import { T, useGT, Var } from "gt-react";
import { PlusIcon } from "lucide-react";
import { useState } from "react";

import { SettingsRow, SettingsSection } from "~/components/settings/settingsLayout";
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
import { requestConfirmDialog } from "~/confirmDialog";
import { factory } from "~/state/factory";
import { useAtomCommand } from "~/state/use-atom-command";

import { newFactoryRequestId } from "./factoryBoard.logic";
import { FactoryRowMenu, FieldProblem } from "./FactorySetupControls";
import { factoryFailureToast } from "./factoryToast";
import { useUnsavedChangesGuard } from "./useUnsavedChangesGuard";

const TOPIC_LIMIT = 80;
const TEXT_LIMIT = 600;

type Change =
  | {
      readonly kind: "save";
      readonly id: string | null;
      readonly topic: string;
      readonly text: string;
    }
  | { readonly kind: "remove"; readonly id: string };

function useSourceText() {
  const gt = useGT();
  return (source: FactoryKnowledgeSource) =>
    source.kind === "agent"
      ? gt("Saved by {task}, {stage}", { task: source.task, stage: source.stage })
      : source.kind === "owner"
        ? gt("Written by you")
        : gt("From an imported setup");
}

/**
 * What this project's agents keep for the agents after them (D55): every stage receives it at
 * its start. The owner reads and corrects it here, one entry per dialog.
 */
export function FactoryKnowledgeSection({
  environmentId,
  projectId,
  entries,
  readOnly,
  onChanged,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly entries: ReadonlyArray<FactoryKnowledgeEntry>;
  readonly readOnly: boolean;
  readonly onChanged: () => void;
}) {
  const gt = useGT();
  const sourceText = useSourceText();
  const [editing, setEditing] = useState<FactoryKnowledgeEntry | "new" | null>(null);
  const update = useAtomCommand(factory.updateKnowledge, {
    label: "factory update knowledge",
    reportFailure: false,
  });

  const send = async (change: Change) => {
    const result = await update({
      environmentId,
      input: { requestId: newFactoryRequestId(), projectId, change },
    });
    if (result._tag === "Failure") {
      factoryFailureToast(
        change.kind === "remove"
          ? gt("Could not remove the entry")
          : gt("Could not save the entry"),
        result,
      );
      return false;
    }
    onChanged();
    return true;
  };

  const remove = async (entry: FactoryKnowledgeEntry) => {
    const message = gt("Remove {topic}? Agents no longer receive it.", { topic: entry.topic });
    const confirmed =
      (await requestConfirmDialog(message, { variant: "destructive" })) ?? window.confirm(message);
    if (confirmed) await send({ kind: "remove", id: entry.id });
  };

  return (
    <SettingsSection
      title={gt("Project knowledge")}
      headerAction={
        <Button
          size="xs"
          variant="ghost-muted"
          disabled={readOnly}
          onClick={() => setEditing("new")}
        >
          <PlusIcon className="size-3" />
          <T>New entry</T>
        </Button>
      }
    >
      {entries.length === 0 ? (
        <SettingsRow
          title={gt("Nothing kept yet")}
          description={gt(
            "Agents keep here what the next agent on this project needs: how to build and test it, a trap they hit, a fact you gave them. Every stage of every task receives it.",
          )}
        />
      ) : (
        entries.map((entry) => (
          <SettingsRow
            key={entry.id}
            title={entry.topic}
            description={<span className="line-clamp-2">{entry.text}</span>}
            status={sourceText(entry.source)}
            control={
              <FactoryRowMenu
                label={gt("Actions for {topic}", { topic: entry.topic })}
                readOnly={readOnly}
                onEdit={() => setEditing(entry)}
                onRemove={() => void remove(entry)}
              />
            }
          />
        ))
      )}
      {editing === null ? null : (
        <KnowledgeDialog
          key={editing === "new" ? "new" : editing.id}
          entry={editing === "new" ? null : editing}
          readOnly={readOnly}
          sourceText={editing === "new" ? null : sourceText(editing.source)}
          save={(topic, text) =>
            send({ kind: "save", id: editing === "new" ? null : editing.id, topic, text })
          }
          onClose={() => setEditing(null)}
        />
      )}
    </SettingsSection>
  );
}

function KnowledgeDialog({
  entry,
  readOnly,
  sourceText,
  save,
  onClose,
}: {
  readonly entry: FactoryKnowledgeEntry | null;
  readonly readOnly: boolean;
  readonly sourceText: string | null;
  readonly save: (topic: string, text: string) => Promise<boolean>;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const [topic, setTopic] = useState(entry?.topic ?? "");
  const [text, setText] = useState(entry?.text ?? "");
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useUnsavedChangesGuard(!busy && (topic !== (entry?.topic ?? "") || text !== (entry?.text ?? "")));
  const submit = async () => {
    if (topic.trim() === "") {
      setProblem(gt("Give the entry a topic."));
      return;
    }
    if (text.trim() === "") {
      setProblem(gt("Write what agents should know."));
      return;
    }
    setProblem(null);
    setBusy(true);
    const saved = await save(topic.trim(), text.trim());
    setBusy(false);
    if (saved) onClose();
  };
  return (
    <Dialog
      open
      disablePointerDismissal
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogPopup className="max-w-xl">
        <DialogHeader>
          <DialogTitle>
            {entry === null ? <T>New entry</T> : gt("Edit {topic}", { topic: entry.topic })}
          </DialogTitle>
          <DialogDescription>
            {sourceText === null ? (
              <T>
                Every stage of this project's tasks receives it at its start. An entry with the same
                topic replaces this one.
              </T>
            ) : (
              <T>
                <Var>{sourceText}</Var>. Every stage of this project's tasks receives it at its
                start.
              </T>
            )}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            id="factory-knowledge-form"
            onSubmit={(event) => {
              event.preventDefault();
              void submit();
            }}
          >
            <fieldset disabled={readOnly || busy} className="space-y-5">
              <FieldProblem problems={problem === null ? [] : [problem]} />
              <Field label={gt("Topic")} htmlFor="knowledge-topic">
                <Input
                  id="knowledge-topic"
                  value={topic}
                  maxLength={TOPIC_LIMIT}
                  placeholder={gt("Running the tests")}
                  onChange={(event) => setTopic(event.target.value)}
                />
              </Field>
              <Field
                label={gt("What agents should know")}
                hint={gt("{count} of {limit} characters", {
                  count: text.length,
                  limit: TEXT_LIMIT,
                })}
                htmlFor="knowledge-text"
              >
                <Textarea
                  id="knowledge-text"
                  rows={5}
                  value={text}
                  maxLength={TEXT_LIMIT}
                  onChange={(event) => setText(event.target.value)}
                />
              </Field>
            </fieldset>
          </form>
        </DialogPanel>
        <DialogFooter>
          <DialogClose render={<Button variant="outline" size="sm" disabled={busy} />}>
            <T>Cancel</T>
          </DialogClose>
          <Button type="submit" form="factory-knowledge-form" size="sm" disabled={readOnly || busy}>
            {busy ? <Spinner size="sm" /> : null}
            {entry === null ? <T>Add entry</T> : <T>Save</T>}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
