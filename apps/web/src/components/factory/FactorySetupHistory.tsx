import { useAtomValue } from "@effect/atom-react";
import type {
  EnvironmentId,
  FactoryDefinitionFile,
  FactoryKnowledgeExport,
  FactorySetupHistoryEntry,
  ProjectId,
} from "@t3tools/contracts";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import { DownloadIcon, RefreshCwIcon, UploadIcon } from "lucide-react";
import { useRef, useState } from "react";

import { RelativeTime } from "~/components/RelativeTime";
import { SettingsRow, SettingsSection } from "~/components/settings/settingsLayout";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Skeleton } from "~/components/ui/skeleton";
import { Spinner } from "~/components/ui/spinner";
import { toastManager } from "~/components/ui/toast";
import { cn } from "~/lib/utils";
import { factory } from "~/state/factory";
import { useAtomCommand } from "~/state/use-atom-command";

import { newFactoryRequestId } from "./factoryBoard.logic";
import { useFactoryQuery } from "./factoryFailure";
import {
  factoryProblemArea,
  factoryProblemText,
  factorySetupFileLabel,
  setupVersionNumber,
} from "./factorySetup.logic";
import {
  factorySetupChanges,
  factorySetupExportFileName,
  factorySetupExportOf,
  readFactorySetupExport,
} from "./factorySetupFile.logic";
import { factoryFailureToast } from "./factoryToast";
import { useFactoryRoom } from "./FactoryToolRoom";
import { type FactoryRoomImport, factoryRoomImport } from "./factoryToolRoom.logic";

/** How a version became current; an import or a kept version is the factory's, the rest the owner's. */
const HOW = {
  import: msg("Imported by the factory from the project's repository"),
  kept: msg("Kept by the factory from the version tasks last ran with"),
  starter: msg("Starter setup made by you"),
  save: msg("Saved by you"),
  restore: msg("Brought back by you from an earlier version"),
  file: msg("Imported by you from a file"),
} as const;

/** Picks a setup file and stores it as the project's setup; offered with or without one. */
export function FactorySetupImportButton({
  environmentId,
  projectId,
  baseSetupHash,
  disabled,
  size = "sm",
  variant = "outline",
  onImported,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly baseSetupHash: string;
  readonly disabled: boolean;
  readonly size?: "xs" | "sm";
  /** In a section header it is a quiet action, as T3 Code's other section actions. */
  readonly variant?: "outline" | "ghost-muted";
  readonly onImported: () => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const allowed = useAtomValue(factory.importDefinition.permissionAtom(environmentId));
  const importDefinition = useAtomCommand(factory.importDefinition, {
    label: "factory import setup",
    reportFailure: false,
  });
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const { serverNames, save: saveRoom } = useFactoryRoom(environmentId, projectId);

  const importFile = async (file: File) => {
    const exported = readFactorySetupExport(await file.text());
    if (exported === null) {
      factoryFailureToast(
        gt("Could not import the setup"),
        gt("{name} is not a factory setup exported from T3 Code.", { name: file.name }),
      );
      return;
    }
    setBusy(true);
    const result = await importDefinition({
      environmentId,
      input: {
        requestId: newFactoryRequestId(),
        projectId,
        baseSetupHash,
        files: exported.files,
        ...(exported.knowledge.length === 0 ? {} : { knowledge: exported.knowledge }),
      },
    });
    setBusy(false);
    if (result._tag === "Failure") {
      factoryFailureToast(gt("Could not import the setup"), result);
      return;
    }
    if (!result.value.written) {
      const first = result.value.problems.find((problem) => problem.severity === "error");
      factoryFailureToast(
        gt("Could not import the setup"),
        first === undefined
          ? gt("The setup in that file does not work.")
          : `${factoryProblemArea(first, resolve)}: ${factoryProblemText(first, resolve)}`,
      );
      return;
    }
    // The file's tools join the project's room, each checked, without their keys' values.
    const tools = exported.tools ?? {};
    let outcome: FactoryRoomImport | null = null;
    const toolsSaved =
      Object.keys(tools).length === 0 ||
      (await saveRoom((latest) => {
        outcome = factoryRoomImport(latest, tools, serverNames);
        return outcome.room;
      }));
    const imported = outcome as FactoryRoomImport | null;
    toastManager.add({
      type: "success",
      title: gt("Setup imported"),
      description:
        toolsSaved && imported !== null && imported.keysToSet.length > 0
          ? gt("Set these keys in its Tool Room before agents can use them: {keys}", {
              keys: imported.keysToSet.join(", "),
            })
          : result.value.current
            ? gt("New tasks start with the imported setup.")
            : undefined,
    });
    if (toolsSaved && imported !== null && imported.refused.length > 0)
      toastManager.add({
        type: "warning",
        title: gt("Some tools were not imported"),
        description: imported.refused
          .map((entry) => `${entry.name}: ${resolve(entry.problem)}`)
          .join("\n"),
      });
    onImported();
  };

  return (
    <>
      <input
        ref={input}
        type="file"
        accept="application/json,.json"
        className="hidden"
        aria-hidden
        tabIndex={-1}
        onChange={(event) => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = "";
          if (file !== undefined) void importFile(file);
        }}
      />
      <Button
        variant={variant}
        size={size}
        disabled={disabled || !allowed || busy}
        onClick={() => input.current?.click()}
      >
        {busy ? <Spinner size="sm" /> : <UploadIcon />}
        <T>Import from a file</T>
      </Button>
    </>
  );
}

export function FactorySetupHistory({
  environmentId,
  projectId,
  title,
  files,
  knowledge,
  setupHash,
  readOnly,
  onChanged,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly title: string;
  readonly files: ReadonlyArray<FactoryDefinitionFile>;
  /** The project's knowledge, which an export carries beside the setup (D55). */
  readonly knowledge: ReadonlyArray<FactoryKnowledgeExport>;
  readonly setupHash: string;
  readonly readOnly: boolean;
  /** Runs after a return or an import made another version current. */
  readonly onChanged: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { room } = useFactoryRoom(environmentId, projectId);
  const history = useFactoryQuery(
    factory.definitionHistory({ environmentId, input: { projectId } }),
  );
  const canRestore = useAtomValue(factory.restoreDefinition.permissionAtom(environmentId));
  const restoreDefinition = useAtomCommand(factory.restoreDefinition, {
    label: "factory restore setup",
    reportFailure: false,
  });
  const [chosen, setChosen] = useState<number | null>(null);
  const [restoring, setRestoring] = useState<number | null>(null);
  const entries = history.data?.entries ?? [];
  const current = entries[0];
  const shown = entries.find((entry) => entry.number === chosen) ?? current;

  const changed = () => {
    history.refresh();
    onChanged();
  };

  const restore = async (entry: FactorySetupHistoryEntry) => {
    setRestoring(entry.number);
    const result = await restoreDefinition({
      environmentId,
      input: {
        requestId: newFactoryRequestId(),
        projectId,
        number: entry.number,
        baseSetupHash: setupHash,
      },
    });
    setRestoring(null);
    if (result._tag === "Failure") {
      const failed = squashAtomCommandFailure(result) as { readonly reason?: string } | null;
      factoryFailureToast(
        gt("Could not return to version {number}", { number: entry.number }),
        failed?.reason === "save-conflict"
          ? gt("The setup changed since this page loaded it. Reload, then try again.")
          : result,
      );
      if (failed?.reason === "save-conflict") changed();
      return;
    }
    toastManager.add({
      type: "success",
      title: gt("New tasks start with the setup of version {number}.", {
        number: entry.number,
      }),
      description: gt("Tasks already started keep the version they started with."),
    });
    setChosen(null);
    changed();
  };

  const exportSetup = () => {
    const blob = new Blob([factorySetupExportOf(files, room, knowledge)], {
      type: "application/json",
    });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = factorySetupExportFileName(title);
    anchor.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 0);
  };

  return (
    <>
      <SettingsSection
        title={gt("Versions")}
        headerAction={
          <div className="flex items-center gap-1">
            <Button
              variant="ghost-muted"
              size="xs"
              disabled={files.length === 0}
              onClick={exportSetup}
            >
              <DownloadIcon className="size-3" />
              <T>Export</T>
            </Button>
            <FactorySetupImportButton
              environmentId={environmentId}
              projectId={projectId}
              baseSetupHash={setupHash}
              disabled={readOnly}
              size="xs"
              variant="ghost-muted"
              onImported={changed}
            />
          </div>
        }
      >
        {history.data === null ? (
          <SettingsRow
            title={
              history.error === null ? (
                <span role="status" className="inline-flex items-center gap-2">
                  <Spinner size="sm" tone="muted" />
                  <T>Loading the versions…</T>
                </span>
              ) : (
                <T>Could not load the versions</T>
              )
            }
            description={history.error ?? undefined}
            control={
              history.error === null ? null : (
                <Button size="xs" variant="outline" onClick={history.refresh}>
                  <RefreshCwIcon className={cn(history.isPending && "animate-spin")} />
                  <T>Retry</T>
                </Button>
              )
            }
          />
        ) : (
          entries.map((entry) => (
            <SettingsRow
              key={entry.number}
              title={
                <span className="inline-flex items-center gap-2">
                  <T>
                    Version <Var>{entry.number}</Var>
                  </T>
                  {entry === current ? (
                    <Badge variant="success">
                      <T context="the setup version new tasks start with">In use</T>
                    </Badge>
                  ) : null}
                </span>
              }
              status={(() => {
                const first = firstWithSetup(entries, entry);
                return first === entry.number
                  ? undefined
                  : gt("The same setup as version {number}.", { number: first });
              })()}
              description={
                <span>
                  {m(HOW[entry.kind])} · <RelativeTime timestamp={entry.at} />
                </span>
              }
              control={
                <div className="flex shrink-0 items-center gap-2">
                  <Button
                    variant={entry.number === shown?.number ? "secondary" : "ghost-muted"}
                    size="sm"
                    aria-pressed={entry.number === shown?.number}
                    onClick={() => setChosen(entry.number)}
                  >
                    <T>Show changes</T>
                  </Button>
                  {entry === current ? null : (
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={readOnly || !canRestore || restoring !== null}
                      onClick={() => void restore(entry)}
                    >
                      {restoring === entry.number ? <Spinner size="sm" /> : null}
                      <T>Return to this version</T>
                    </Button>
                  )}
                </div>
              }
            />
          ))
        )}
      </SettingsSection>
      {shown === undefined ? null : (
        <FactorySetupVersionChanges
          key={shown.number}
          environmentId={environmentId}
          projectId={projectId}
          entry={shown}
        />
      )}
    </>
  );
}

/**
 * The first version that had this version's setup. Every save is a version of its own; one that
 * brings back an earlier setup (a switch flipped back, a return) says which.
 */
function firstWithSetup(
  entries: ReadonlyArray<FactorySetupHistoryEntry>,
  entry: Pick<FactorySetupHistoryEntry, "number" | "version">,
): number {
  return setupVersionNumber(entries, entry.version) ?? entry.number;
}

/** A version's changed files as the parts of the setup they belong to, one row per part. */
function changesByPart(
  changes: ReadonlyArray<{
    readonly path: string;
    readonly before: string | null;
    readonly after: string | null;
  }>,
  labelOf: (path: string) => string,
): ReadonlyArray<{ readonly label: string; readonly kind: "added" | "removed" | "changed" }> {
  const parts = new Map<string, "added" | "removed" | "changed">();
  for (const change of changes) {
    const label = labelOf(change.path);
    const kind = change.before === null ? "added" : change.after === null ? "removed" : "changed";
    const seen = parts.get(label);
    parts.set(label, seen === undefined || seen === kind ? kind : "changed");
  }
  return [...parts].map(([label, kind]) => ({ label, kind }));
}

function FactorySetupVersionChanges({
  environmentId,
  projectId,
  entry,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly entry: FactorySetupHistoryEntry;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const version = useFactoryQuery(
    factory.definitionVersion({ environmentId, input: { projectId, number: entry.number } }),
  );
  const data = version.data;
  const changes = data === null ? [] : factorySetupChanges(data.previousFiles, data.files);
  const title = gt("Changes in version {number}", { number: entry.number });
  return (
    <SettingsSection title={title}>
      {data === null ? (
        version.error === null ? (
          <div role="status" className="px-3 py-3 sm:px-4">
            <span className="sr-only">
              <T>Reading the changes…</T>
            </span>
            <Skeleton className="h-10 w-full" />
          </div>
        ) : (
          <SettingsRow
            title={gt("Could not load the changes")}
            description={version.error}
            control={
              <Button size="xs" variant="outline" onClick={version.refresh}>
                <RefreshCwIcon className={cn(version.isPending && "animate-spin")} />
                <T>Retry</T>
              </Button>
            }
          />
        )
      ) : changes.length === 0 ? (
        <SettingsRow
          title={gt("No changes")}
          description={gt("The same as the version before it.")}
        />
      ) : (
        changesByPart(changes, (path) => factorySetupFileLabel(path, resolve)).map((part) => (
          <SettingsRow
            key={part.label}
            title={part.label}
            description={
              part.kind === "added"
                ? gt("Added in this version")
                : part.kind === "removed"
                  ? gt("Removed in this version")
                  : gt("Changed in this version")
            }
          />
        ))
      )}
    </SettingsSection>
  );
}
