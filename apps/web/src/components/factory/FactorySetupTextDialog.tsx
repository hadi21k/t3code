import type { FactoryDefinitionFile, FactoryDefinitionProblem } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { FileCodeIcon } from "lucide-react";
import { lazy, Suspense, useState } from "react";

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
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { Spinner } from "~/components/ui/spinner";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";

import { type FactorySave, FactoryProblemList } from "./FactoryProblemList";
import { factorySetupFileLabel } from "./factorySetup.logic";
import { useUnsavedChangesGuard } from "./useUnsavedChangesGuard";

const FactoryFileEditor = lazy(() => import("./FactoryFileEditor"));

/**
 * The setup as text, behind one icon button, as Settings offers the raw keybindings file. The
 * screens above edit the same setup with fields; this is the escape hatch.
 */
export function FactorySetupTextButton({
  files,
  problems,
  readOnly,
  save,
}: {
  readonly files: ReadonlyArray<FactoryDefinitionFile>;
  readonly problems: ReadonlyArray<FactoryDefinitionProblem>;
  readonly readOnly: boolean;
  readonly save: FactorySave;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  return (
    <>
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              variant="outline"
              size="icon-sm"
              aria-label={gt("Edit the setup as text")}
              onClick={() => setOpen(true)}
            >
              <FileCodeIcon aria-hidden />
            </Button>
          }
        />
        <TooltipPopup side="bottom">{gt("Edit the setup as text")}</TooltipPopup>
      </Tooltip>
      {open ? (
        <SetupTextDialog
          files={files}
          problems={problems}
          readOnly={readOnly}
          save={save}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </>
  );
}

function SetupTextDialog({
  files,
  problems: loadedProblems,
  readOnly,
  save,
  onClose,
}: {
  readonly files: ReadonlyArray<FactoryDefinitionFile>;
  readonly problems: ReadonlyArray<FactoryDefinitionProblem>;
  readonly readOnly: boolean;
  readonly save: FactorySave;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const sorted = files.toSorted((a, b) => (a.path < b.path ? -1 : 1));
  const [path, setPath] = useState(sorted[0]?.path ?? "");
  const [edits, setEdits] = useState<ReadonlyMap<string, string>>(new Map());
  const [problems, setProblems] = useState<ReadonlyArray<FactoryDefinitionProblem>>([]);
  const [busy, setBusy] = useState(false);
  const file = sorted.find((entry) => entry.path === path);
  const text = edits.get(path) ?? file?.content ?? "";
  const changed = [...edits.entries()].filter(
    ([at, content]) => sorted.find((entry) => entry.path === at)?.content !== content,
  );
  useUnsavedChangesGuard(!busy && changed.length > 0);
  const plainLabels = sorted.map((entry) => factorySetupFileLabel(entry.path, resolve));
  // Two files of one part (a skill's extra file, a second checks file) also show their file name.
  const labelOf = (at: string) => {
    const label = factorySetupFileLabel(at, resolve);
    return plainLabels.filter((other) => other === label).length > 1
      ? `${label}: ${at.split("/").at(-1) ?? at}`
      : label;
  };
  const submit = async () => {
    if (changed.length === 0) return;
    setBusy(true);
    const outcome = await save(changed.map(([at, content]) => ({ path: at, content })));
    setBusy(false);
    if (outcome.kind === "written") onClose();
    else if (outcome.kind === "invalid")
      setProblems(outcome.problems.filter((problem) => problem.severity === "error"));
  };
  return (
    <Dialog
      open
      disablePointerDismissal
      onOpenChange={(next) => {
        if (!next && !busy) onClose();
      }}
    >
      <DialogPopup className="max-w-4xl">
        <DialogHeader>
          <DialogTitle>
            <T>Edit the setup as text</T>
          </DialogTitle>
          <DialogDescription>
            <T>The same setup the sections above edit. Saving checks the whole setup first.</T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="space-y-3">
            <Select value={path} onValueChange={(value) => value && setPath(value)}>
              <SelectTrigger size="sm" className="w-64" aria-label={gt("Part of the setup")}>
                <SelectValue>{labelOf(path)}</SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {sorted.map((entry) => (
                  <SelectItem key={entry.path} value={entry.path}>
                    {labelOf(entry.path)}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
            {problems.length > 0 ? <FactoryProblemList problems={problems} asWritten /> : null}
            <Suspense
              fallback={
                <p className="p-6 text-muted-foreground text-sm" role="status">
                  <T>Loading the editor…</T>
                </p>
              }
            >
              <FactoryFileEditor
                key={path}
                path={path}
                text={text}
                readOnly={readOnly || busy}
                dirty={edits.has(path) && edits.get(path) !== file?.content}
                problems={[
                  ...problems,
                  ...loadedProblems.filter((problem) => problem.file === path),
                ]}
                onChange={(next) => setEdits(new Map(edits).set(path, next))}
                onSave={() => {
                  if (!readOnly && !busy) void submit();
                }}
              />
            </Suspense>
          </div>
        </DialogPanel>
        <DialogFooter>
          <DialogClose render={<Button variant="outline" size="sm" disabled={busy} />}>
            <T>Cancel</T>
          </DialogClose>
          <Button
            size="sm"
            disabled={readOnly || busy || changed.length === 0}
            onClick={() => void submit()}
          >
            {busy ? <Spinner size="sm" /> : null}
            <T>Save</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
