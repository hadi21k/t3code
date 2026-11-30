import { useAtomValue } from "@effect/atom-react";
import type {
  EnvironmentId,
  FactoryDefinitionProblem,
  FactoryDefinitionReadResult,
  ProjectId,
} from "@t3tools/contracts";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { Link } from "@tanstack/react-router";
import { T, useGT, Var } from "gt-react";
import { ChevronLeftIcon, RotateCwIcon, TriangleAlertIcon } from "lucide-react";
import { useState } from "react";

import {
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbSeparator,
} from "~/components/WorkspaceBreadcrumb";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "~/components/ui/alert";
import { Button } from "~/components/ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "~/components/ui/empty";
import { Skeleton } from "~/components/ui/skeleton";
import { Textarea } from "~/components/ui/textarea";
import { toastManager } from "~/components/ui/toast";
import { ToggleGroup, ToggleGroupItem } from "~/components/ui/toggle-group";
import { factory } from "~/state/factory";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";

import { factoryFailureMessage, newFactoryRequestId } from "./factoryBoard.logic";
import { FactoryAgentsPanel } from "./FactoryAgentsPanel";
import { FactoryOverridesPanel } from "./FactoryOverridesPanel";
import { FactoryPage, useFactoryPageTarget } from "./FactoryPage";
import { type FactorySave, FactoryProblemList } from "./FactoryProblemList";
import { factoryTextFilesOf } from "./factorySetup.logic";

type SetupTab = "agents" | "files" | "instance";

export function FactorySetupPage() {
  const target = useFactoryPageTarget();
  if (target.kind !== "ready")
    return (
      <FactoryPage target={target}>
        {target.kind === "loading" ? <FactorySetupLoading /> : null}
      </FactoryPage>
    );
  return (
    <FactorySetup
      environmentId={target.environmentId}
      projectId={target.projectId}
      projectKey={target.projectKey}
      title={target.title}
      offline={target.offline}
      instanceLabel={target.instanceLabel}
    />
  );
}

function FactorySetupLoading() {
  return (
    <div role="status" className="flex max-w-5xl flex-col gap-3">
      <span className="sr-only">
        <T>Loading the factory setup…</T>
      </span>
      <Skeleton className="h-7 w-72" />
      <div className="grid grid-cols-[16rem_1fr] gap-4">
        <Skeleton className="h-64" />
        <Skeleton className="h-96" />
      </div>
    </div>
  );
}

function FactorySetup({
  environmentId,
  projectId,
  projectKey,
  title,
  offline,
  instanceLabel,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly projectKey: string;
  readonly title: string;
  readonly offline: boolean;
  readonly instanceLabel: string;
}) {
  const gt = useGT();
  const definition = useEnvironmentQuery(
    factory.definition({ environmentId, input: { projectId } }),
  );
  const canSave = useAtomValue(factory.saveDefinition.permissionAtom(environmentId));
  const canOverride = useAtomValue(factory.updateProject.permissionAtom(environmentId));
  const saveDefinition = useAtomCommand(factory.saveDefinition, {
    label: "factory save setup",
    reportFailure: false,
  });
  const [tab, setTab] = useState<SetupTab>("agents");
  const [conflict, setConflict] = useState(false);
  // Kept here, above the panels a save remounts, so the same agent or file stays open.
  const [chosenAgent, setChosenAgent] = useState<string | null>(null);
  const [chosenFile, setChosenFile] = useState<string | null>(null);
  // When a written save's answer came: until a newer read lands (or a read fails), the panels wait.
  const [savedAt, setSavedAt] = useState<number | null>(null);

  const target = {
    kind: "ready" as const,
    environmentId,
    projectId,
    projectKey,
    title,
    offline,
    instanceLabel,
  };
  const crumbs = (
    <>
      <WorkspaceBreadcrumbItem>
        <Link
          to="/projects/$projectKey/factory"
          params={{ projectKey }}
          search={{ env: environmentId }}
          className="inline-flex items-center gap-1 text-muted-foreground hover:text-foreground"
        >
          <ChevronLeftIcon aria-hidden className="size-3.5" />
          <T context="link back to the factory board">Factory</T>
        </Link>
      </WorkspaceBreadcrumbItem>
      <WorkspaceBreadcrumbSeparator />
      <WorkspaceBreadcrumbItem current>
        <h1 className="truncate">
          <T context="page title, the factory setup screens">Setup</T>
        </h1>
      </WorkspaceBreadcrumbItem>
    </>
  );

  const data = definition.data;
  const failure = definition.failure as { readonly _tag?: string; readonly reason?: string } | null;
  if (data === null) {
    const notEnabled =
      failure?._tag === "FactoryRequestError" &&
      (failure.reason === "project-off" || failure.reason === "project-not-enabled");
    return (
      <FactoryPage target={target} crumbs={crumbs}>
        {definition.error === null ? (
          <FactorySetupLoading />
        ) : notEnabled ? (
          <Empty>
            <EmptyHeader>
              <EmptyTitle>
                <T>The factory is off in this project</T>
              </EmptyTitle>
              <EmptyDescription>
                <T>Turn it on from the board to set it up.</T>
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : (
          <Alert variant="error" className="max-w-3xl">
            <TriangleAlertIcon />
            <AlertTitle>
              <T>The factory setup could not be read.</T>
            </AlertTitle>
            <AlertDescription>{definition.error}</AlertDescription>
            <AlertAction>
              <Button size="xs" variant="outline" onClick={definition.refresh}>
                <T>Try again</T>
              </Button>
            </AlertAction>
          </Alert>
        )}
      </FactoryPage>
    );
  }

  const readOnly = offline || !canSave;
  const save: FactorySave = async (changes) => {
    if (offline) {
      toastManager.add({
        type: "info",
        title: gt("You're offline. Nothing was saved. Try again once you're reconnected."),
      });
      return { kind: "failed" };
    }
    const result = await saveDefinition({
      environmentId,
      input: {
        requestId: newFactoryRequestId(),
        projectId,
        baseDiskHash: data.diskHash,
        changes: changes.map((change) => ({ path: change.path, content: change.content })),
      },
    });
    if (result._tag === "Failure") {
      const failed = squashAtomCommandFailure(result) as { readonly reason?: string } | null;
      if (failed?.reason === "save-conflict") setConflict(true);
      else toastManager.add({ type: "error", title: factoryFailureMessage(result) });
      return { kind: "failed" };
    }
    if (!result.value.written) return { kind: "invalid", problems: result.value.problems };
    toastManager.add({
      type: "success",
      title: gt("Saved to {folder}/. Not committed.", { folder: data.folder }),
      description: result.value.current
        ? gt("Version {ordinal} is now in use for new tasks.", {
            ordinal: result.value.current.ordinal,
          })
        : undefined,
    });
    setSavedAt(Date.now());
    definition.refresh();
    return { kind: "written" };
  };
  const refreshing =
    savedAt !== null && definition.dataUpdatedAt < savedAt && definition.error === null;

  return (
    <FactoryPage target={target} crumbs={crumbs}>
      <div className="flex max-w-6xl flex-col gap-4">
        <SetupHeader data={data} tab={tab} onTab={setTab} />
        {definition.error === null ? null : (
          <Alert variant="error">
            <TriangleAlertIcon />
            <AlertTitle>
              <T>The setup could not be read again. What is shown may be out of date.</T>
            </AlertTitle>
            <AlertDescription>{definition.error}</AlertDescription>
            <AlertAction>
              <Button size="xs" variant="outline" onClick={definition.refresh}>
                <T>Try again</T>
              </Button>
            </AlertAction>
          </Alert>
        )}
        {conflict ? (
          <Alert variant="warning">
            <TriangleAlertIcon />
            <AlertTitle>
              <T>Files changed on disk</T>
            </AlertTitle>
            <AlertDescription>
              <T>
                Someone changed <Var>{data.folder}/</Var> since this page loaded it, so nothing was
                saved. Reload to see their changes, then make yours again.
              </T>
            </AlertDescription>
            <AlertAction>
              <Button
                size="xs"
                variant="outline"
                onClick={() => {
                  setConflict(false);
                  definition.refresh();
                }}
              >
                <RotateCwIcon />
                <T>Reload</T>
              </Button>
            </AlertAction>
          </Alert>
        ) : null}
        {!canSave ? (
          <p role="status" className="text-muted-foreground text-sm">
            <T>
              You can look at this setup but not change it: saving needs permission to run commands
              on this environment, since the files hold the commands the factory runs.
            </T>
          </p>
        ) : null}
        {!data.exists ? (
          <Empty>
            <EmptyHeader>
              <EmptyTitle>
                <T>
                  This project has no <Var>{`${data.folder}/`}</Var> folder yet
                </T>
              </EmptyTitle>
              <EmptyDescription>
                <T>
                  Add one to the repository with factory.yaml, a workflow and its agents. This page
                  edits it once it is there.
                </T>
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : tab === "agents" ? (
          <FactoryAgentsPanel
            // A save or a reload brings new files; the open editor starts over from them.
            key={data.diskHash}
            environmentId={environmentId}
            projectId={projectId}
            folder={data.folder}
            files={data.files}
            readOnly={readOnly}
            save={save}
            chosen={chosenAgent}
            onChoose={setChosenAgent}
            refreshing={refreshing}
          />
        ) : tab === "files" ? (
          <FactoryFilesPanel
            key={data.diskHash}
            data={data}
            readOnly={readOnly}
            save={save}
            chosen={chosenFile}
            onChoose={setChosenFile}
            refreshing={refreshing}
          />
        ) : (
          <FactoryOverridesPanel
            key={`${data.revision}:${data.diskHash}`}
            environmentId={environmentId}
            projectId={projectId}
            data={data}
            readOnly={offline || !canOverride}
            onSaved={definition.refresh}
          />
        )}
      </div>
    </FactoryPage>
  );
}

function SetupHeader({
  data,
  tab,
  onTab,
}: {
  readonly data: FactoryDefinitionReadResult;
  readonly tab: SetupTab;
  readonly onTab: (tab: SetupTab) => void;
}) {
  const gt = useGT();
  const firstError = data.problems.find((problem) => problem.severity === "error");
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-3">
        <ToggleGroup
          aria-label={gt("Setup sections")}
          value={[tab]}
          onValueChange={(value) => {
            const next = value[0];
            if (next !== undefined) onTab(next as SetupTab);
          }}
        >
          <ToggleGroupItem value="agents">
            <T context="setup section listing the project's agents">Agents</T>
          </ToggleGroupItem>
          <ToggleGroupItem value="files">
            <T context="setup section editing workflow and check files">Workflow and checks</T>
          </ToggleGroupItem>
          <ToggleGroupItem value="instance">
            <T context="setup section of personal overrides">Only on this instance</T>
          </ToggleGroupItem>
        </ToggleGroup>
        <p className="ms-auto text-muted-foreground text-xs">
          {data.current === null ? (
            <T>
              Saves to{" "}
              <code className="font-mono">
                <Var>{`${data.folder}/`}</Var>
              </code>{" "}
              · no working version yet
            </T>
          ) : (
            <T>
              Saves to{" "}
              <code className="font-mono">
                <Var>{`${data.folder}/`}</Var>
              </code>{" "}
              · version <Var>{data.current.ordinal}</Var> in use
            </T>
          )}
        </p>
      </div>
      {data.uncommitted.length > 0 ? (
        <div
          role="status"
          className="rounded-lg border border-dashed px-3 py-2 text-xs text-muted-foreground"
        >
          <p className="font-medium text-foreground">
            <T>Not committed. Review the diff and commit it yourself; the app never commits.</T>
          </p>
          <ul className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 font-mono">
            {data.uncommitted.map((path) => (
              <li key={path}>{path}</li>
            ))}
          </ul>
        </div>
      ) : null}
      {firstError === undefined ? null : (
        <Alert variant="error">
          <TriangleAlertIcon />
          <AlertTitle>
            <T>The files on disk have a problem, so new tasks use the last working version.</T>
          </AlertTitle>
          <AlertDescription>{firstError.message}</AlertDescription>
        </Alert>
      )}
    </div>
  );
}

function FactoryFilesPanel({
  data,
  readOnly,
  save,
  chosen,
  onChoose,
  refreshing,
}: {
  readonly data: FactoryDefinitionReadResult;
  readonly readOnly: boolean;
  readonly save: FactorySave;
  readonly chosen: string | null;
  readonly onChoose: (path: string) => void;
  readonly refreshing: boolean;
}) {
  const gt = useGT();
  const files = factoryTextFilesOf(data.files);
  const path = files.find((entry) => entry.path === chosen)?.path ?? files[0]?.path ?? "";
  const setPath = onChoose;
  const [edits, setEdits] = useState<ReadonlyMap<string, string>>(new Map());
  const [problems, setProblems] = useState<ReadonlyArray<FactoryDefinitionProblem>>([]);
  const [busy, setBusy] = useState(false);
  const file = files.find((entry) => entry.path === path);
  const text = edits.get(path) ?? file?.content ?? "";
  const changed = [...edits.entries()].filter(
    ([at, content]) => files.find((entry) => entry.path === at)?.content !== content,
  );
  const submit = async () => {
    setBusy(true);
    const outcome = await save(changed.map(([at, content]) => ({ path: at, content })));
    setBusy(false);
    // Warnings never stop a save, so only errors are listed as why it was refused.
    setProblems(
      outcome.kind === "invalid"
        ? outcome.problems.filter((problem) => problem.severity === "error")
        : [],
    );
  };
  return (
    <div className="grid gap-4 md:grid-cols-[16rem_minmax(0,1fr)]">
      <nav aria-label={gt("Setup files")} className="flex flex-col gap-0.5">
        {files.map((entry) => (
          <Button
            key={entry.path}
            variant={entry.path === path ? "secondary" : "ghost"}
            size="sm"
            className="justify-start"
            onClick={() => setPath(entry.path)}
          >
            <span className="font-mono text-xs">
              {entry.path}
              {edits.has(entry.path) && edits.get(entry.path) !== entry.content ? " •" : ""}
            </span>
          </Button>
        ))}
      </nav>
      <div className="flex min-w-0 flex-col gap-3">
        {problems.length > 0 ? <FactoryProblemList problems={problems} /> : null}
        <Textarea
          aria-label={gt("Contents of {path}", { path })}
          className="min-h-96"
          value={text}
          readOnly={readOnly || refreshing}
          onChange={(event) => setEdits(new Map(edits).set(path, event.target.value))}
        />
        <div className="flex justify-end gap-2">
          <Button
            variant="outline"
            size="sm"
            disabled={changed.length === 0 || busy}
            onClick={() => {
              setEdits(new Map());
              setProblems([]);
            }}
          >
            <T>Discard changes</T>
          </Button>
          <Button
            size="sm"
            disabled={readOnly || refreshing || changed.length === 0 || busy}
            onClick={() => void submit()}
          >
            <T>Save</T>
          </Button>
        </div>
      </div>
    </div>
  );
}
