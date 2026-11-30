import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { ChevronLeftIcon, EyeIcon } from "lucide-react";
import { useState } from "react";

import { ComposerSurface } from "~/components/chat/ComposerSurface";
import {
  ReadOnlyComposerBar,
  ReadOnlyComposerLead,
  ReadOnlyComposerStatus,
} from "~/components/chat/ReadOnlyComposerBar";
import { ReadOnlyThreadTimeline } from "~/components/chat/ReadOnlyThreadTimeline";
import type { TurnItemSource } from "~/components/chat/timelineRowContext";
import { Button } from "~/components/ui/button";
import { Spinner } from "~/components/ui/spinner";
import { useThreadProjection, useThreadStatus } from "~/state/entities";
import { orchestrationEnvironment } from "~/state/orchestration";

const NO_ATTACHMENT_URLS: ReadonlyMap<string, string> = new Map();
const noAttachmentUrls = () => NO_ATTACHMENT_URLS;
const ignore = () => {};

/**
 * A stage's agent thread, read-only. T3's own thread view offers a composer on a workflow step's
 * thread, and a factory stage's agent must only hear from the run, so the page draws the thread
 * the way the guest page does: the timeline with nothing that writes to it.
 */
export function FactoryStageThread({
  environmentId,
  threadId,
  title,
  onBack,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly title: string | null;
  readonly onBack: () => void;
}) {
  const gt = useGT();
  const ref = { environmentId, threadId };
  const thread = useThreadProjection(ref);
  const gone = useThreadStatus(ref) === "deleted";
  const [turnItemSource] = useState((): TurnItemSource => ({
    detail: (input) => orchestrationEnvironment.turnItem({ environmentId, input }),
  }));
  const projection = thread?.projection ?? null;
  const renderHtmlRender = () => (
    <p className="chat-content-lane text-muted-foreground text-xs">
      <T>Open this thread in T3 Code to see this visual.</T>
    </p>
  );
  return (
    <section
      aria-label={gt("Stage thread")}
      className="flex h-[70vh] min-h-96 flex-col overflow-hidden rounded-xl border bg-background"
    >
      <header className="flex shrink-0 items-center gap-2 border-b px-2 py-1.5">
        <Button size="sm" variant="ghost" onClick={onBack}>
          <ChevronLeftIcon aria-hidden />
          <T>Activity</T>
        </Button>
        <h2 className="min-w-0 flex-1 truncate font-medium text-sm">
          {title ?? projection?.thread.title ?? gt("Agent thread")}
        </h2>
      </header>
      {projection === null ? (
        <div role="status" className="flex items-center gap-2 p-4 text-muted-foreground text-sm">
          {gone ? (
            <T>This thread is no longer there.</T>
          ) : (
            <>
              <Spinner size="sm" />
              <T>Loading the thread…</T>
            </>
          )}
        </div>
      ) : (
        // `data-chat-canvas` gives the timeline the side gutters it has in a thread's own chat.
        <div
          data-chat-canvas
          className="flex min-h-0 flex-1 flex-col [--chat-lane-inset-end:0px] [--chat-lane-inset-start:0px] [--chat-timeline-gutter:0px]"
        >
          <ReadOnlyThreadTimeline
            // No ":" so the timeline finds no environment thread behind the key.
            threadKey={`factory-${environmentId}-${threadId}`.replaceAll(":", "-")}
            projection={projection}
            historyControls={undefined}
            turnItemSource={turnItemSource}
            attachmentUrls={noAttachmentUrls}
            onImageExpand={ignore}
            onFileOpen={ignore}
            renderHtmlRender={renderHtmlRender}
          >
            {() => (
              <div className="chat-composer-lane shrink-0 pt-1.5 pb-3">
                <ComposerSurface.Shell>
                  <ComposerSurface.Host>
                    <div className="relative z-10">
                      <ReadOnlyComposerBar>
                        <ReadOnlyComposerLead>
                          <EyeIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                          <span className="min-w-0 truncate font-medium text-foreground">
                            <T>Read-only</T>
                          </span>
                        </ReadOnlyComposerLead>
                        <ReadOnlyComposerStatus>
                          <T>The factory talks to this agent; answer it on the task.</T>
                        </ReadOnlyComposerStatus>
                      </ReadOnlyComposerBar>
                    </div>
                  </ComposerSurface.Host>
                </ComposerSurface.Shell>
              </div>
            )}
          </ReadOnlyThreadTimeline>
        </div>
      )}
    </section>
  );
}
