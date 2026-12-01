import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { use, useEffect, useEffectEvent, useRef } from "react";

import { ChatRightPanel } from "~/components/chat/ChatRightPanel";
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
 * A factory task's stage threads in T3 Code's right panel: tabs beside the task page on a wide
 * window and a sheet on a narrow one, so the task and a thread read side by side.
 */
export function FactoryTaskThreadPanel({
  environmentId,
  projectKey,
  number,
  titleOf,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectKey: string;
  readonly number: number;
  readonly titleOf: (threadId: ThreadId) => string | null;
}) {
  const layout = use(FactoryPageLayout);
  const ref = factoryTaskPanelRef(environmentId, projectKey, number);
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const state = useRightPanelStore((store) => selectThreadRightPanelState(store.byThreadKey, ref));
  const selected = useRightPanelStore((store) =>
    selectSelectedRightPanelSurface(store.byThreadKey, ref),
  );
  const surface = selected?.kind === "thread" ? selected : null;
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
      onAddDiff={none}
      onAddFiles={none}
      onAddPullRequest={none}
      onAddPullRequests={none}
      onAddDevice={none}
      browserAvailable={false}
      terminalAvailable={false}
      diffAvailable={false}
      filesAvailable={false}
      pullRequestAvailable={false}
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
      ) : null}
    </ChatRightPanel>
  );
}
