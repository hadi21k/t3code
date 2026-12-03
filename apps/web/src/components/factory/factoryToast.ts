import type * as Cause from "effect/Cause";

import { toastManager } from "~/components/ui/toast";
import { stackedThreadToast } from "~/components/ui/toastHelpers";

import { factoryFailureReason } from "./factoryFailure";

/**
 * A refused factory action, shaped as the app's other failure toasts: what failed, then why.
 * An interrupted action (the page closed, a newer request replaced it) shows nothing.
 */
export function factoryFailureToast(
  title: string,
  result: { readonly cause: Cause.Cause<unknown> } | string,
) {
  const reason = typeof result === "string" ? result : factoryFailureReason(result.cause);
  if (reason === null) return;
  toastManager.add(stackedThreadToast({ type: "error", title, description: reason }));
}
