import { T } from "gt-react";
import type { ReactNode } from "react";

import { Button } from "~/components/ui/button";
import { RefreshIcon } from "~/components/ui/refresh-icon";

/**
 * One compact warning line above data that is still shown, as the issues list says a source
 * failed: what happened, then Retry or the one action that fixes it.
 */
export function FactoryWarningLine({
  children,
  refreshing = false,
  onRetry,
  action,
}: {
  readonly children: ReactNode;
  readonly refreshing?: boolean;
  readonly onRetry?: () => void;
  readonly action?: ReactNode;
}) {
  return (
    <div
      role="status"
      className="flex items-center justify-between gap-3 rounded-lg border border-warning/30 bg-warning-surface px-3 py-2 text-xs"
    >
      <span className="min-w-0">{children}</span>
      {onRetry === undefined && action === undefined ? null : (
        <span className="flex shrink-0 items-center gap-2">
          {action}
          {onRetry === undefined ? null : (
            <Button size="xs" variant="outline" disabled={refreshing} onClick={onRetry}>
              <RefreshIcon size="xs" refreshing={refreshing} />
              <T>Retry</T>
            </Button>
          )}
        </span>
      )}
    </div>
  );
}
