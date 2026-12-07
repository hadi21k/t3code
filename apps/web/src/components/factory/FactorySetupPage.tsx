import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { Navigate } from "@tanstack/react-router";
import { T, useGT, useMessages, Var } from "gt-react";
import { RotateCwIcon, SquareKanbanIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { SettingsPageContainer } from "~/components/settings/settingsLayout";
import { useSettingsScope } from "~/components/settings/SettingsScopeContext";
import { SettingsScopeNotice } from "~/components/settings/SettingsScopeNotice";
import { useSettingsProjectGroups } from "~/components/settings/useSettingsProjectGroups";
import { Button } from "~/components/ui/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "~/components/ui/empty";
import { RefreshIcon } from "~/components/ui/refresh-icon";
import { Skeleton } from "~/components/ui/skeleton";
import { Spinner } from "~/components/ui/spinner";
import { useEnvironment } from "~/state/environments";
import { factory } from "~/state/factory";
import { useAtomCommand } from "~/state/use-atom-command";

import { FactoryAgentsPanel } from "./FactoryAgentsPanel";
import { FactoryBenchSettingsSection } from "./FactoryBenchSettingsSection";
import { FactoryKnowledgeSection } from "./FactoryKnowledgeSection";
import { newFactoryRequestId } from "./factoryBoard.logic";
import { useFactoryQuery } from "./factoryFailure";
import { FactoryOverridesPanel } from "./FactoryOverridesPanel";
import { useFactoryPageTarget } from "./FactoryPage";
import type { FactorySave } from "./FactoryProblemList";
import { FactorySetupHistory, FactorySetupImportButton } from "./FactorySetupHistory";
import {
  FactoryChecksSection,
  FactoryProjectSection,
  FactoryObjectivesSection,
  FactoryMergeSection,
  FactoryReviewSection,
  FactorySkillsSection,
  FactoryWorkflowSection,
} from "./FactorySetupSections";
import { FactoryEvidenceSection } from "./FactoryEvidenceSection";
import { FactoryReviewUpgradeNotice } from "./FactoryReviewUpgradeNotice";
import { FactoryToolRoomSection } from "./FactoryToolRoom";
import { FactorySetupTextButton } from "./FactorySetupTextDialog";
import { factoryAgentsOf, factoryProblemArea, factoryProblemText } from "./factorySetup.logic";
import { FactoryStarterApproval, FactoryStarterButton } from "./FactoryStarterButton";
import { factoryFailureToast } from "./factoryToast";
import { FactoryWarningLine } from "./FactoryWarningLine";
import { useFactoryEnvironmentIds } from "./useFactoryEnvironmentIds";

/** The setup's former address under the board, kept so old links open Settings > Factory. */
/** How often a page waiting on a starter's draft reads the setup again. */
const DRAFT_POLL_MS = 5000;

export function FactorySetupRedirect() {
  const target = useFactoryPageTarget();
  const search = useFactorySetupSearch(
    target.kind === "ready"
      ? { environmentId: target.environmentId, projectId: target.projectId }
      : null,
  );
  if (target.kind === "loading") return null;
  return <Navigate to="/settings/factory" search={search ?? {}} replace />;
}

/** Settings > Factory: the selected project's setup, under T3 Code's own scope sentence. */
export function FactorySettings() {
  const gt = useGT();
  const { scope } = useSettingsScope();
  const factoryEnvironmentIds = useFactoryEnvironmentIds();
  if (factoryEnvironmentIds.length === 0)
    return (
      <SettingsPageContainer>
        <SettingsScopeNotice inline target="all">
          {gt("Turn on the Software Factory in Labs to set it up for a project.")}
        </SettingsScopeNotice>
      </SettingsPageContainer>
    );
  if (scope.kind !== "project" && scope.kind !== "checkout")
    return (
      <SettingsPageContainer>
        <SettingsScopeNotice inline target="project" eligibleEnvironmentIds={factoryEnvironmentIds}>
          {gt("Choose a project to set up its factory.")}
        </SettingsScopeNotice>
        {/* The settings every project shares, with the overrides a project chose (D57). */}
        <FactoryBenchSettingsSection />
      </SettingsPageContainer>
    );
  const members = scope.members.filter((member) =>
    factoryEnvironmentIds.includes(member.environmentId),
  );
  const member = members.length === 1 ? members[0] : undefined;
  if (member === undefined)
    return (
      <SettingsPageContainer>
        <SettingsScopeNotice
          inline
          target="environment"
          eligibleEnvironmentIds={factoryEnvironmentIds}
        >
          {members.length === 0
            ? gt("The factory is off on this project's environment.")
            : gt("Choose the environment whose factory to set up.")}
        </SettingsScopeNotice>
      </SettingsPageContainer>
    );
  return (
    <FactorySetup environmentId={member.environmentId} projectId={member.id} title={member.title} />
  );
}

/** The Settings address of a project's factory setup, with the project selected. */
export function useFactorySetupSearch(
  project: { readonly environmentId: EnvironmentId; readonly projectId: ProjectId } | null,
): { readonly project: string; readonly machine: string } | null {
  const groups = useSettingsProjectGroups();
  if (project === null) return null;
  const group = groups.find((candidate) =>
    candidate.memberProjects.some(
      (member) => member.environmentId === project.environmentId && member.id === project.projectId,
    ),
  );
  return { project: group?.projectKey ?? project.projectId, machine: project.environmentId };
}

const SKELETON_SECTIONS = [
  ["defaults-1", "defaults-2", "defaults-3"],
  ["workflow-1", "workflow-2", "workflow-3", "workflow-4"],
  ["checks-1", "checks-2"],
] as const;

/** Shaped like the settings rows the page shows, as Settings' own row skeleton. */
function FactorySetupLoading() {
  const gt = useGT();
  return (
    <div
      role="status"
      aria-label={gt("Loading the factory setup…")}
      className="flex flex-col gap-8"
    >
      {SKELETON_SECTIONS.map((rows) => (
        <div key={rows[0]} aria-hidden className="space-y-2.5">
          <Skeleton shape="pill" className="mx-3 h-5 w-40 sm:mx-4" />
          <div className="divide-y divide-border/50 rounded-xl border border-border/60">
            {rows.map((row) => (
              <div key={row} className="flex items-center justify-between gap-3 px-3 py-3 sm:px-4">
                <div className="min-w-0 flex-1 space-y-2">
                  <Skeleton shape="pill" className="h-4 w-40" />
                  <Skeleton shape="pill" className="h-3 w-full max-w-sm" />
                </div>
                <Skeleton shape="pill" className="h-5 w-9" />
              </div>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

function FactorySetup({
  environmentId,
  projectId,
  title,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly title: string;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const offline = useEnvironment(environmentId)?.connection.phase !== "connected";
  const definition = useFactoryQuery(factory.definition({ environmentId, input: { projectId } }));
  const refreshHistory = useAtomRefresh(
    factory.definitionHistory({ environmentId, input: { projectId } }),
  );
  const canSave = useAtomValue(factory.saveDefinition.permissionAtom(environmentId));
  const canOverride = useAtomValue(factory.updateProject.permissionAtom(environmentId));
  const saveDefinition = useAtomCommand(factory.saveDefinition, {
    label: "factory save setup",
    reportFailure: false,
  });
  const [conflict, setConflict] = useState(false);
  // Every change is saved over the version shown, so the next one waits for it.
  const [saving, setSaving] = useState(false);
  // When a written save's answer came: until a newer read lands (or a read fails), edits wait.
  const [savedAt, setSavedAt] = useState<number | null>(null);

  const data = definition.data;
  const drafting = data?.starter?.state === "drafting" || data?.starter?.state === "approval";
  const refreshDefinition = definition.refresh;
  // The draft runs on the server for minutes and ends with a stored setup, which nothing pushes.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a timer that reads the setup again while the server drafts it
  useEffect(() => {
    if (!drafting) return;
    const timer = window.setInterval(refreshDefinition, DRAFT_POLL_MS);
    return () => window.clearInterval(timer);
  }, [drafting, refreshDefinition]);
  const failure = definition.failure as { readonly _tag?: string; readonly reason?: string } | null;
  if (data === null) {
    const notEnabled =
      failure?._tag === "FactoryRequestError" &&
      (failure.reason === "project-off" || failure.reason === "project-not-enabled");
    return (
      <SettingsPageContainer>
        {definition.error === null ? (
          <FactorySetupLoading />
        ) : notEnabled ? (
          <Empty>
            <EmptyMedia variant="icon">
              <SquareKanbanIcon />
            </EmptyMedia>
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
          <Empty>
            <EmptyMedia variant="icon">
              <SquareKanbanIcon />
            </EmptyMedia>
            <EmptyHeader>
              <EmptyTitle>
                <T>Could not load the setup</T>
              </EmptyTitle>
              <EmptyDescription>{definition.error}</EmptyDescription>
            </EmptyHeader>
            <EmptyContent>
              <Button
                variant="outline"
                size="sm"
                disabled={definition.isPending}
                onClick={definition.refresh}
              >
                <RefreshIcon size="sm" refreshing={definition.isPending} />
                <T>Retry</T>
              </Button>
            </EmptyContent>
          </Empty>
        )}
      </SettingsPageContainer>
    );
  }

  const setupMissing = data.problems.some((problem) => problem.code === "no-setup");
  const refreshing =
    savedAt !== null && definition.dataUpdatedAt < savedAt && definition.error === null;
  // A change waits for the read after the last one, so it is made over the version shown.
  const readOnly = offline || !canSave || refreshing || saving;
  const reload = () => {
    setSavedAt(Date.now());
    definition.refresh();
    // Every written change is a new version, so the versions list reads again too.
    refreshHistory();
  };
  const save: FactorySave = async (changes) => {
    setSaving(true);
    const result = await saveDefinition({
      environmentId,
      input: {
        requestId: newFactoryRequestId(),
        projectId,
        baseSetupHash: data.setupHash,
        changes: changes.map((change) => ({ path: change.path, content: change.content })),
      },
    });
    setSaving(false);
    if (result._tag === "Failure") {
      const failed = squashAtomCommandFailure(result) as { readonly reason?: string } | null;
      if (failed?.reason === "save-conflict") setConflict(true);
      else factoryFailureToast(gt("Could not save the setup"), result);
      return { kind: "failed" };
    }
    if (!result.value.written) return { kind: "invalid", problems: result.value.problems };
    reload();
    return { kind: "written" };
  };
  const firstError = data.problems.find((problem) => problem.severity === "error");
  const working = data.current !== null;

  return (
    <SettingsPageContainer>
      <div className="flex flex-col gap-8">
        {definition.error === null &&
        !conflict &&
        canSave &&
        (firstError === undefined || setupMissing) ? null : (
          <div className="flex flex-col gap-2">
            {definition.error === null ? null : (
              <FactoryWarningLine refreshing={definition.isPending} onRetry={definition.refresh}>
                <T>
                  <Var>{definition.error}</Var> Showing the setup as it was last loaded.
                </T>
              </FactoryWarningLine>
            )}
            {conflict ? (
              <FactoryWarningLine
                action={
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
                }
              >
                <T>Someone changed this setup since this page loaded it, so nothing was saved.</T>
              </FactoryWarningLine>
            ) : null}
            {firstError === undefined || setupMissing ? null : (
              <FactoryWarningLine
                action={
                  working ? undefined : (
                    <>
                      <Button size="xs" variant="outline" onClick={definition.refresh}>
                        <RotateCwIcon />
                        <T>Reload</T>
                      </Button>
                      <FactorySetupImportButton
                        environmentId={environmentId}
                        projectId={projectId}
                        baseSetupHash={data.setupHash}
                        disabled={readOnly}
                        size="xs"
                        onImported={reload}
                      />
                    </>
                  )
                }
              >
                {working ? (
                  <T>
                    The setup has a problem, so new tasks can't start.{" "}
                    <Var>{`${factoryProblemArea(firstError, resolve)}: ${factoryProblemText(firstError, resolve)}`}</Var>
                  </T>
                ) : (
                  <T>
                    The project's setup in its repository could not be imported, so its tasks can't
                    start. Fix it there and reload, or import a setup from a file.
                  </T>
                )}
              </FactoryWarningLine>
            )}
            {canSave ? null : (
              <p className="px-3 text-muted-foreground text-xs sm:px-4">
                <T>
                  You can look at this setup but not change it: changing it needs permission to run
                  commands on this environment.
                </T>
              </p>
            )}
          </div>
        )}
        {!working && setupMissing && data.starter?.state === "approval" ? (
          <FactoryStarterApproval
            environmentId={environmentId}
            projectId={projectId}
            offline={offline}
            commands={data.starter.commands ?? []}
            onAnswered={definition.refresh}
          />
        ) : !working && setupMissing && data.starter?.state === "drafting" ? (
          <Empty>
            <EmptyMedia variant="icon">
              <Spinner />
            </EmptyMedia>
            <EmptyHeader>
              <EmptyTitle>
                <T>Drafting a setup from the project's own files</T>
              </EmptyTitle>
              <EmptyDescription>
                <T>
                  An agent reads its CI workflows, build files and guides, then each check it finds
                  is tried once on the base branch. Only the checks that pass are offered. This
                  takes a few minutes.
                </T>
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : !working && setupMissing ? (
          <Empty>
            <EmptyMedia variant="icon">
              <SquareKanbanIcon />
            </EmptyMedia>
            <EmptyHeader>
              <EmptyTitle>
                <T>No factory setup yet</T>
              </EmptyTitle>
              <EmptyDescription>
                {data.starter?.state === "failed" ? (
                  <T>The last draft did not finish. Try again, or import a setup.</T>
                ) : (
                  <T>
                    Start from the default workflow with checks taken from this project's own CI and
                    build files, or import a setup.
                  </T>
                )}
              </EmptyDescription>
            </EmptyHeader>
            <EmptyContent className="flex-row flex-wrap justify-center">
              <FactorySetupImportButton
                environmentId={environmentId}
                projectId={projectId}
                baseSetupHash={data.setupHash}
                disabled={readOnly}
                onImported={reload}
              />
              <FactoryStarterButton
                environmentId={environmentId}
                projectId={projectId}
                offline={offline}
                onCreated={reload}
              />
            </EmptyContent>
          </Empty>
        ) : working ? (
          <>
            <FactoryReviewUpgradeNotice files={data.files} readOnly={readOnly} save={save} />
            <FactoryProjectSection
              environmentId={environmentId}
              projectId={projectId}
              files={data.files}
              readOnly={readOnly}
              save={save}
              headerAction={
                <FactorySetupTextButton
                  files={data.files}
                  problems={data.problems}
                  readOnly={readOnly}
                  save={save}
                />
              }
            />
            <FactoryObjectivesSection files={data.files} readOnly={readOnly} save={save} />
            <FactoryWorkflowSection files={data.files} readOnly={readOnly} save={save} />
            <FactoryChecksSection
              files={data.files}
              readOnly={readOnly}
              save={save}
              failedOnBase={data.starter?.failed ?? []}
              foundNothing={
                data.starter?.state === "done" && (data.starter.failed ?? []).length === 0
              }
            />
            <FactoryEvidenceSection files={data.files} readOnly={readOnly} save={save} />
            <FactoryReviewSection
              environmentId={environmentId}
              projectId={projectId}
              files={data.files}
              readOnly={readOnly}
              save={save}
            />
            <FactoryMergeSection files={data.files} readOnly={readOnly} save={save} />
            <FactoryAgentsPanel
              environmentId={environmentId}
              projectId={projectId}
              files={data.files}
              readOnly={readOnly}
              save={save}
            />
            <FactorySkillsSection files={data.files} />
            <FactoryToolRoomSection
              environmentId={environmentId}
              projectId={projectId}
              agents={factoryAgentsOf(data.files).map((agent) => agent.name)}
              readOnly={offline}
            />
            <FactoryKnowledgeSection
              environmentId={environmentId}
              projectId={projectId}
              entries={data.knowledge ?? []}
              readOnly={readOnly}
              onChanged={definition.refresh}
            />
            <FactoryOverridesPanel
              key={`${data.revision}:${data.setupHash}`}
              environmentId={environmentId}
              projectId={projectId}
              data={data}
              readOnly={offline || !canOverride}
              onSaved={definition.refresh}
            />
            <FactoryBenchSettingsSection />
            <FactorySetupHistory
              environmentId={environmentId}
              projectId={projectId}
              title={title}
              files={data.files}
              knowledge={data.knowledge ?? []}
              setupHash={data.setupHash}
              readOnly={readOnly}
              onChanged={reload}
            />
          </>
        ) : null}
      </div>
    </SettingsPageContainer>
  );
}
