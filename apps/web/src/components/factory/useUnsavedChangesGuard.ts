import { useBlocker } from "@tanstack/react-router";
import { useGT } from "gt-react";

import { requestConfirmDialog } from "~/confirmDialog";

/** Leaving the page with unsaved setup edits, by a link in the app or by closing the tab, asks first. */
export function useUnsavedChangesGuard(dirty: boolean) {
  const gt = useGT();
  useBlocker({
    shouldBlockFn: async () => {
      if (!dirty) return false;
      const message = gt("Leave without saving? Your changes to the setup are lost.");
      const leave =
        (await requestConfirmDialog(message, { variant: "destructive" })) ??
        window.confirm(message);
      return !leave;
    },
    enableBeforeUnload: () => dirty,
  });
}
