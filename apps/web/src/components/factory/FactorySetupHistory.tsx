import { useAtomValue } from "@effect/atom-react";
import { parseDiffFromFile } from "@pierre/diffs";
import { FileDiff } from "@pierre/diffs/react";
import type {
  EnvironmentId,
  FactoryDefinitionFile,
  FactorySetupHistoryEntry,
  ProjectId,
} from "@t3tools/contracts";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import { DownloadIcon, HistoryIcon, UploadIcon } from "lucide-react";
import { useRef, useState } from "react";

import { RelativeTime } from "~/components/RelativeTime";
import { SettingsRow, SettingsSection } from "~/components/settings/settingsLayout";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Skeleton } from "~/components/ui/skeleton";
import { Spinner } from "~/components/ui/spinner";
import { toastManager } from "~/components/ui/toast";
import { useRenderedAppearance } from "~/hooks/useTheme";
import { resolveDiffThemeName } from "~/lib/diffRendering";
import { PREFERRED_HIGHLIGHTER } from "~/lib/syntaxHighlighting";
import { factory } from "~/state/factory";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";

import { factoryFailureMessage, newFactoryRequestId } from "./factoryBoard.logic";
import {
  factorySetupChanges,
  factorySetupExportFileName,
  factorySetupExportOf,
  readFactorySetupExport,
} from "./factorySetupFile.logic";
import { factoryFailureToast } from "./factoryToast";

const DIFFS_AT_ONCE = 5;

/** How a version became current; an import or a kept version is the factory's, the rest the owner's. */
const HOW = {
  import: msg("Imported by the factory from the project's {folder} folder"),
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
  onImported,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly baseSetupHash: string;
  readonly disabled: boolean;
  readonly size?: "xs" | "sm";
  readonly onImported: () => void;
}) {
  const gt = useGT();
  const allowed = useAtomValue(factory.importDefinition.permissionAtom(environmentId));
  const importDefinition = useAtomCommand(factory.importDefinition, {
    label: "factory import setup",
    reportFailure: false,
  });
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);

  const importFile = async (file: File) => {
    const files = readFactorySetupExport(await file.text());
    if (files === null) {
      factoryFailureToast(
        gt("Could not import the setup"),
        gt("{name} is not a factory setup exported from T3 Code.", { name: file.name }),
      );
      return;
    }
    setBusy(true);
    const result = await importDefinition({
      environmentId,
      input: { requestId: newFactoryRequestId(), projectId, baseSetupHash, files },
    });
    setBusy(false);
    if (result._tag === "Failure") {
      factoryFailureToast(gt("Could not import the setup"), factoryFailureMessage(result));
      return;
    }
    if (!result.value.written) {
      const first = result.value.problems.find((problem) => problem.severity === "error");
      factoryFailureToast(gt("The setup in that file does not load"), first?.message ?? "");
      return;
    }
    toastManager.add({
      type: "success",
      title: gt("Setup imported"),
      description: result.value.current
        ? gt("Version {ordinal} is now in use for new tasks.", {
            ordinal: result.value.current.ordinal,
          })
        : undefined,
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
        variant="outline"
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
  setupHash,
  readOnly,
  onChanged,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly title: string;
  readonly files: ReadonlyArray<FactoryDefinitionFile>;
  readonly setupHash: string;
  readonly readOnly: boolean;
  /** Runs after a return or an import made another version current. */
  readonly onChanged: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const history = useEnvironmentQuery(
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
        gt("Could not return to version {ordinal}", { ordinal: entry.version.ordinal }),
        failed?.reason === "save-conflict"
          ? gt("The setup changed since this page loaded it. Reload, then try again.")
          : factoryFailureMessage(result),
      );
      if (failed?.reason === "save-conflict") changed();
      return;
    }
    toastManager.add({
      type: "success",
      title: gt("Version {ordinal} is now in use for new tasks.", {
        ordinal: entry.version.ordinal,
      }),
      description: gt("Tasks already started keep the version they started with."),
    });
    setChosen(null);
    changed();
  };

  const exportSetup = () => {
    const blob = new Blob([factorySetupExportOf(files)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = factorySetupExportFileName(title);
    anchor.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 0);
  };

  return (
    <div className="flex flex-col gap-6">
      <SettingsSection
        title={gt("Versions")}
        icon={<HistoryIcon className="size-4 text-muted-foreground" />}
        headerAction={
          <div className="flex items-center gap-2">
            <Button variant="outline" size="sm" disabled={files.length === 0} onClick={exportSetup}>
              <DownloadIcon />
              <T>Export</T>
            </Button>
            <FactorySetupImportButton
              environmentId={environmentId}
              projectId={projectId}
              baseSetupHash={setupHash}
              disabled={readOnly}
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
                <T>The versions could not be read.</T>
              )
            }
            description={history.error ?? undefined}
            control={
              history.error === null ? null : (
                <Button size="xs" variant="outline" onClick={history.refresh}>
                  <T>Try again</T>
                </Button>
              )
            }
          />
        ) : (
          entries.map((entry) => (
            <SettingsRow
              key={entry.number}
              className={entry.number === shown?.number ? "bg-accent/50" : undefined}
              title={
                <span className="inline-flex items-center gap-2">
                  <T>
                    Version <Var>{entry.version.ordinal}</Var>
                  </T>
                  {entry === current ? (
                    <Badge variant="success">
                      <T context="the setup version new tasks start with">In use</T>
                    </Badge>
                  ) : null}
                </span>
              }
              description={
                <span>
                  {m(HOW[entry.kind], { folder: ".factory" })} ·{" "}
                  <RelativeTime timestamp={entry.at} />
                </span>
              }
              control={
                <div className="flex shrink-0 items-center gap-2">
                  <Button
                    variant={entry.number === shown?.number ? "secondary" : "ghost"}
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
    </div>
  );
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
  const resolvedTheme = useRenderedAppearance();
  const version = useEnvironmentQuery(
    factory.definitionVersion({ environmentId, input: { projectId, number: entry.number } }),
  );
  // A first version adds every file; diffs are drawn a few at a time so a large setup stays light.
  const [shown, setShown] = useState(DIFFS_AT_ONCE);
  const data = version.data;
  const changes = data === null ? [] : factorySetupChanges(data.previousFiles, data.files);
  const more = Math.min(DIFFS_AT_ONCE, changes.length - shown);
  const title = gt("Changes in version {ordinal}", { ordinal: entry.version.ordinal });
  return (
    <SettingsSection title={title} variant="plain">
      {data === null ? (
        version.error === null ? (
          <div role="status" className="flex flex-col gap-2">
            <span className="sr-only">
              <T>Reading the changes…</T>
            </span>
            <Skeleton className="h-24 w-full" />
          </div>
        ) : (
          <p className="text-destructive-foreground text-sm">{version.error}</p>
        )
      ) : changes.length === 0 ? (
        <p className="text-muted-foreground text-sm">
          <T>The same files as the version before it.</T>
        </p>
      ) : (
        <div className="flex flex-col gap-3">
          {changes.slice(0, shown).map((change) => (
            <div
              key={change.path}
              className="overflow-auto rounded-lg border text-xs"
              aria-label={gt("Changes to {path}", { path: change.path })}
            >
              <FileDiff
                fileDiff={parseDiffFromFile(
                  { name: change.path, contents: change.before ?? "" },
                  { name: change.path, contents: change.after ?? "" },
                )}
                options={{
                  diffStyle: "unified",
                  theme: resolveDiffThemeName(resolvedTheme),
                  overflow: "wrap",
                  preferredHighlighter: PREFERRED_HIGHLIGHTER,
                }}
              />
            </div>
          ))}
          {more > 0 ? (
            <Button
              variant="outline"
              size="sm"
              className="self-start"
              onClick={() => setShown((count) => count + DIFFS_AT_ONCE)}
            >
              {gt("{count, plural, =1 {Show the next file} other {Show the next {count} files}}", {
                count: more,
              })}
            </Button>
          ) : null}
        </div>
      )}
    </SettingsSection>
  );
}
