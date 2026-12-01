import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { lazy, Suspense, use, useEffect, useEffectEvent, useRef } from "react";

import { ChatRightPanel } from "~/components/chat/ChatRightPanel";
import type { DiffPanelCheckout } from "~/components/DiffPanel";
import { PullRequestDetailPanel } from "~/components/pullRequest/PullRequestDetailPanel";
import type { RightPanelTabsHandle } from "~/components/RightPanelTabs";
import { isCommandPaletteOpen } from "~/commandPaletteBus";
import { isElectron } from "~/env";
import { useMediaQuery } from "~/hooks/useMediaQuery";
import { resolveShortcutCommand } from "~/keybindings";
import { isTerminalFocused } from "~/lib/terminalFocus";
import { usePanelAnimationSettings, usePanelPresence } from "~/panelAnimations";
import { RIGHT_PANEL_INLINE_LAYOUT_MEDIA_QUERY } from "~/rightPanelLayout";
import {
  factoryTaskPanelRef,
  type RightPanelSurface,
  selectSelectedRightPanelSurface,
  selectThreadRightPanelState,
  useRightPanelStore,
} from "~/rightPanelStore";
import { primaryServerKeybindingsAtom } from "~/state/server";

import { FactoryPageLayout } from "./FactoryPage";
import { FactoryStageThread } from "./FactoryStageThread";

const DiffPanel = lazy(() => import("~/components/DiffPanel"));

const EMPTY_SET: ReadonlySet<string> = new Set();
const EMPTY_RECORD = {} as const;
const EMPTY_MAP = new Map<string, string>();
const none = () => undefined;

function getShortcutContext() {
  return {
    terminalFocus: isTerminalFocused(),
    terminalOpen: false,
    previewFocus: false,
    previewOpen: false,
    modelPickerOpen: false,
    isWeb: !isElectron,
    isDesktop: isElectron,
  };
}

/** Opens the task's changes in its task page's right panel, as T3 Code's diff panel. */
export function openFactoryTaskChanges(
  environmentId: EnvironmentId,
  projectKey: string,
  number: number,
) {
  const ref = factoryTaskPanelRef(environmentId, projectKey, number);
  const panels = useRightPanelStore.getState();
  panels.open(ref, "diff");
  panels.show(ref);
}

export interface FactoryTaskPullRequestTarget {
  readonly projectId: string;
  readonly repository: string;
  readonly host?: string;
  readonly number: number;
}

/** Opens the task's pull request in its task page's right panel, as any pull request opens. */
export function openFactoryTaskPullRequest(
  environmentId: EnvironmentId,
  projectKey: string,
  number: number,
  pullRequest: FactoryTaskPullRequestTarget,
) {
  const ref = factoryTaskPanelRef(environmentId, projectKey, number);
  const panels = useRightPanelStore.getState();
  panels.openPullRequest(ref, pullRequest);
  panels.show(ref);
}

/** Opens a stage's thread in its task page's right panel, as a chat opens a side thread. */
export function openFactoryStageThread(
  environmentId: EnvironmentId,
  projectKey: string,
  number: number,
  threadId: ThreadId,
) {
  const ref = factoryTaskPanelRef(environmentId, projectKey, number);
  const panels = useRightPanelStore.getState();
  panels.openThread(ref, threadId);
  panels.show(ref);
}

/**
 * A factory task's stage threads, changes and pull request in T3 Code's right panel: tabs beside
 * the task page on a wide window and a sheet on a narrow one, so the task reads beside them.
 */
export function FactoryTaskThreadPanel({
  environmentId,
  projectKey,
  number,
  titleOf,
  checkout,
  pullRequest,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectKey: string;
  readonly number: number;
  readonly titleOf: (threadId: ThreadId) => string | null;
  /** The task's worktree for its changes; null before it has one. */
  readonly checkout: DiffPanelCheckout | null;
  /** The task's pull request on its forge; null before it has one. */
  readonly pullRequest: FactoryTaskPullRequestTarget | null;
}) {
  const layout = use(FactoryPageLayout);
  const ref = factoryTaskPanelRef(environmentId, projectKey, number);
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const state = useRightPanelStore((store) => selectThreadRightPanelState(store.byThreadKey, ref));
  const selected = useRightPanelStore((store) =>
    selectSelectedRightPanelSurface(store.byThreadKey, ref),
  );
  const surface =
    selected?.kind === "thread" ||
    selected?.kind === "pull-request" ||
    (selected?.kind === "diff" && checkout !== null)
      ? selected
      : null;
  const sheet = useMediaQuery(RIGHT_PANEL_INLINE_LAYOUT_MEDIA_QUERY);
  const { active: animated, durationMs } = usePanelAnimationSettings();
  const presence = usePanelPresence(
    state.isOpen && surface !== null,
    { activeSurface: surface, surfaces: state.surfaces },
    animated,
    ref.threadId,
    durationMs,
  );
  const tabs = useRef<RightPanelTabsHandle>(null);
  const store = () => useRightPanelStore.getState();
  const closeSurfaces = (surfaces: ReadonlyArray<RightPanelSurface>) =>
    store().closeSurfaces(
      ref,
      surfaces.map((entry) => entry.id),
    );

  const onKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (event.defaultPrevented || isCommandPaletteOpen() || surface === null) return;
    const command = resolveShortcutCommand(event, keybindings, {
      context: { ...getShortcutContext(), rightPanelOpen: state.isOpen },
    });
    if (command === "rightPanel.close" && !state.isOpen) return;
    if (command !== "rightPanel.toggle" && command !== "rightPanel.close") return;
    event.preventDefault();
    event.stopPropagation();
    if (event.repeat) return;
    if (command === "rightPanel.close") {
      if (!tabs.current?.closeSelectedTabs()) closeSurfaces([surface]);
    } else if (state.isOpen) store().close(ref);
    else store().show(ref);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to the document right panel shortcut
  useEffect(() => {
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, []);

  const rendered = presence.value?.activeSurface ?? null;
  if (!presence.present || rendered === null) return null;
  return (
    <ChatRightPanel
      ref={tabs}
      sheet={sheet}
      maximized={false}
      workspaceLayoutElement={layout}
      widthStorageKey="t3code:factory-task-panel-width"
      sheetAnimationDurationMs={animated ? durationMs : 0}
      onCloseSheet={() => store().close(ref)}
      open={state.isOpen}
      keybindings={keybindings}
      getShortcutContext={getShortcutContext}
      surfaces={presence.value?.surfaces ?? []}
      environmentId={environmentId}
      activeSurfaceId={rendered.id}
      pendingSurfaceIds={EMPTY_SET}
      previewSessions={EMPTY_RECORD}
      desktopByTabId={EMPTY_RECORD}
      terminalLabelsById={EMPTY_MAP}
      onActivate={(entry) => store().activateSurface(ref, entry.id)}
      onCloseSurface={(entry) => closeSurfaces([entry])}
      onCloseSelectedSurfaces={closeSurfaces}
      onCloseOtherSurfaces={(entry) => store().closeOtherSurfaces(ref, entry.id)}
      onCloseSurfacesToRight={(entry) => store().closeSurfacesToRight(ref, entry.id)}
      onCloseAllSurfaces={() => store().closeAllSurfaces(ref)}
      onMoveSurfaces={(ids, target) => store().moveSurfaces(ref, ids, target)}
      onCopyFilePath={none}
      onAddBrowser={none}
      onAddBrowserInProfile={none}
      onAddTerminal={none}
      onAddDiff={() => openFactoryTaskChanges(environmentId, projectKey, number)}
      onAddFiles={none}
      onAddPullRequest={() => {
        if (pullRequest !== null) {
          openFactoryTaskPullRequest(environmentId, projectKey, number, pullRequest);
        }
      }}
      onAddPullRequests={none}
      onAddDevice={none}
      browserAvailable={false}
      terminalAvailable={false}
      diffAvailable={checkout !== null}
      filesAvailable={false}
      pullRequestAvailable={pullRequest !== null}
      pullRequestsAvailable={false}
      deviceAvailable={false}
    >
      {rendered.kind === "thread" ? (
        <FactoryStageThread
          key={rendered.id}
          environmentId={environmentId}
          threadId={rendered.threadId}
          title={titleOf(rendered.threadId)}
        />
      ) : rendered.kind === "diff" && checkout !== null ? (
        <Suspense fallback={null}>
          <DiffPanel
            mode="embedded"
            composerDraftTarget={ref}
            workspaceMutationId={null}
            visible={state.isOpen}
            checkout={checkout}
          />
        </Suspense>
      ) : rendered.kind === "pull-request" ? (
        <PullRequestDetailPanel
          key={rendered.id}
          environmentId={environmentId}
          shortcutsEnabled={state.isOpen}
          getShortcutContext={getShortcutContext}
          reference={{
            projectId: rendered.projectId as ProjectId,
            ...(rendered.host === undefined ? {} : { host: rendered.host }),
            repository: rendered.repository,
            number: rendered.number,
          }}
          initialTab={rendered.detailTab ?? "summary"}
          onTabChange={(tab) => store().setPullRequestDetailTab(ref, rendered.id, tab)}
          revealUrl={rendered.revealUrl}
          onRevealSettled={(revealUrl) =>
            store().settlePullRequestReveal(ref, rendered.id, revealUrl)
          }
        />
      ) : null}
    </ChatRightPanel>
  );
}
