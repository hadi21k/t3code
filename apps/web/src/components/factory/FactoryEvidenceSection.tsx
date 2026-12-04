import type { FactoryDefinitionFile } from "@t3tools/contracts";
import {
  editFactoryYaml,
  FACTORY_EVIDENCE_PATH,
  type FactoryEvidenceRule,
  readFactoryEvidence,
} from "@t3tools/shared/factorySetupFile";
import { T, useGT, useMessages } from "gt-react";
import { PlusIcon } from "lucide-react";
import { useState } from "react";

import { SettingsRow, SettingsSection } from "~/components/settings/settingsLayout";
import { Field } from "~/components/settings/ScheduledTasksSettings";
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
import { Spinner } from "~/components/ui/spinner";
import { Textarea } from "~/components/ui/textarea";
import { requestConfirmDialog } from "~/confirmDialog";

import { EVIDENCE_KINDS, evidenceKindLabel } from "./factoryEvidence.logic";
import type { FactorySave, FactorySaveOutcome } from "./FactoryProblemList";
import { FactoryRowMenu, FieldProblem } from "./FactorySetupControls";
import { factoryProblemArea, factoryProblemText } from "./factorySetup.logic";
import { factoryFailureToast } from "./factoryToast";
import { useUnsavedChangesGuard } from "./useUnsavedChangesGuard";

/** A rule's name in the setup, made from its words: the screen never shows it. */
const ruleNameOf = (when: string, taken: ReadonlyArray<string>) => {
  const base =
    when
      .toLowerCase()
      .replaceAll(/[^a-z0-9]+/g, "-")
      .replaceAll(/^-+|-+$/g, "")
      .replace(/^[^a-z]+/, "")
      .slice(0, 30)
      .replace(/-+$/, "") || "rule";
  let name = base;
  for (let n = 2; taken.includes(name); n++) name = `${base}-${n}`;
  return name;
};

/**
 * The project's evidence policy (D41): what proof each kind of change needs. The verifier and
 * the reviewer read it; with no rule, the verifier picks the evidence itself.
 */
export function FactoryEvidenceSection(props: {
  readonly files: ReadonlyArray<FactoryDefinitionFile>;
  readonly readOnly: boolean;
  readonly save: FactorySave;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const content = props.files.find((file) => file.path === FACTORY_EVIDENCE_PATH)?.content ?? null;
  const rules = readFactoryEvidence(content);
  const [editing, setEditing] = useState<{ readonly index: number | null } | null>(null);
  const write = async (rule: FactoryEvidenceRule | undefined, index: number) => {
    const next = editFactoryYaml(content ?? "rules: []\n", [
      { path: ["rules", index], value: rule },
    ]);
    if (next === null) {
      factoryFailureToast(
        gt("Could not change the evidence policy"),
        gt("This part of the setup could not be read. Open the setup as text to fix it."),
      );
      return { kind: "failed" } satisfies FactorySaveOutcome;
    }
    const outcome = await props.save([{ path: FACTORY_EVIDENCE_PATH, content: next }]);
    if (outcome.kind === "invalid") {
      const first = outcome.problems.find((problem) => problem.severity === "error");
      factoryFailureToast(
        gt("Could not change the evidence policy"),
        first === undefined
          ? gt("The setup would not work with this change.")
          : `${factoryProblemArea(first, resolve)}: ${factoryProblemText(first, resolve)}`,
      );
    }
    return outcome;
  };
  const remove = async (index: number, rule: FactoryEvidenceRule) => {
    const message = gt("Remove the rule for “{when}”? The verifier no longer has to meet it.", {
      when: rule.when,
    });
    const confirmed =
      (await requestConfirmDialog(message, { variant: "destructive" })) ?? window.confirm(message);
    if (confirmed) await write(undefined, index);
  };
  const needsText = (needs: ReadonlyArray<string>) =>
    needs.map((kind) => resolve(evidenceKindLabel(kind as never))).join(", ");
  const editingRule = editing?.index === null ? null : (rules[editing?.index ?? -1] ?? null);
  return (
    <SettingsSection
      title={gt("Evidence policy")}
      headerAction={
        <Button
          size="xs"
          variant="ghost-muted"
          disabled={props.readOnly}
          onClick={() => setEditing({ index: null })}
        >
          <PlusIcon className="size-3" />
          <T>New rule</T>
        </Button>
      }
    >
      {rules.length === 0 ? (
        <SettingsRow
          title={gt("No rules yet")}
          description={gt(
            "The verifier picks the evidence that best shows each criterion. A rule makes a kind of evidence required for a kind of change, such as a recording for a change to a page.",
          )}
        />
      ) : (
        rules.map((rule, index) => (
          <SettingsRow
            key={rule.name}
            title={rule.when}
            description={gt("Needs: {kinds}", { kinds: needsText(rule.needs) })}
            control={
              <FactoryRowMenu
                label={gt("Actions for the rule “{when}”", { when: rule.when })}
                readOnly={props.readOnly}
                onEdit={() => setEditing({ index })}
                onRemove={() => void remove(index, rule)}
              />
            }
          />
        ))
      )}
      {editing === null ? null : (
        <RuleDialog
          key={editing.index ?? "new"}
          rule={editingRule}
          readOnly={props.readOnly}
          apply={(when, needs) =>
            write(
              {
                name:
                  editingRule?.name ??
                  ruleNameOf(
                    when,
                    rules.map((entry) => entry.name),
                  ),
                when,
                needs,
              },
              editing.index ?? rules.length,
            )
          }
          onClose={() => setEditing(null)}
        />
      )}
    </SettingsSection>
  );
}

function RuleDialog(props: {
  readonly rule: FactoryEvidenceRule | null;
  readonly readOnly: boolean;
  readonly apply: (when: string, needs: ReadonlyArray<string>) => Promise<FactorySaveOutcome>;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const [when, setWhen] = useState(props.rule?.when ?? "");
  const [needs, setNeeds] = useState<ReadonlyArray<string>>(props.rule?.needs ?? []);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useUnsavedChangesGuard(
    !busy &&
      (when !== (props.rule?.when ?? "") || needs.join() !== (props.rule?.needs ?? []).join()),
  );
  const submit = async () => {
    if (when.trim() === "") {
      setProblem(gt("Say which changes the rule is for."));
      return;
    }
    if (needs.length === 0) {
      setProblem(gt("Pick at least one kind of evidence."));
      return;
    }
    setProblem(null);
    setBusy(true);
    const outcome = await props.apply(
      when.trim(),
      EVIDENCE_KINDS.map((kind) => kind.id).filter((kind) => needs.includes(kind)),
    );
    setBusy(false);
    if (outcome.kind === "written") props.onClose();
  };
  return (
    <Dialog
      open
      disablePointerDismissal
      onOpenChange={(open) => {
        if (!open && !busy) props.onClose();
      }}
    >
      <DialogPopup className="max-w-xl">
        <DialogHeader>
          <DialogTitle>
            {props.rule === null ? <T>New evidence rule</T> : <T>Edit evidence rule</T>}
          </DialogTitle>
          <DialogDescription>
            <T>
              What the verifier must show for a kind of change. The reviewer holds every task to it.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            id="factory-evidence-form"
            onSubmit={(event) => {
              event.preventDefault();
              void submit();
            }}
          >
            <fieldset disabled={props.readOnly || busy} className="space-y-5">
              <FieldProblem problems={problem === null ? [] : [problem]} />
              <Field label={gt("For which changes")} htmlFor="evidence-when">
                <Textarea
                  id="evidence-when"
                  value={when}
                  placeholder={gt("A change a person sees on a page")}
                  onChange={(event) => setWhen(event.target.value)}
                />
              </Field>
              <fieldset className="space-y-1.5">
                <legend className="font-medium text-sm">
                  <T>Evidence it needs</T>
                </legend>
                <div className="grid grid-cols-2 gap-x-4 gap-y-1.5">
                  {EVIDENCE_KINDS.map((kind) => (
                    <label
                      key={kind.id}
                      className="flex cursor-pointer items-center gap-2 text-sm has-data-disabled:cursor-default"
                    >
                      <Checkbox
                        checked={needs.includes(kind.id)}
                        onCheckedChange={(on) =>
                          setNeeds((held) =>
                            on === true
                              ? [...held, kind.id]
                              : held.filter((entry) => entry !== kind.id),
                          )
                        }
                      />
                      {resolve(kind.label)}
                    </label>
                  ))}
                </div>
              </fieldset>
            </fieldset>
          </form>
        </DialogPanel>
        <DialogFooter>
          <DialogClose render={<Button variant="outline" size="sm" disabled={busy} />}>
            <T>Cancel</T>
          </DialogClose>
          <Button
            type="submit"
            form="factory-evidence-form"
            size="sm"
            disabled={props.readOnly || busy}
          >
            {busy ? <Spinner size="sm" /> : null}
            <T>Save</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
