import { toastManager } from "~/components/ui/toast";
import { stackedThreadToast } from "~/components/ui/toastHelpers";

/** A refused factory action, shaped as the app's other failure toasts: what failed, then why. */
export function factoryFailureToast(title: string, reason: string) {
  toastManager.add(stackedThreadToast({ type: "error", title, description: reason }));
}
