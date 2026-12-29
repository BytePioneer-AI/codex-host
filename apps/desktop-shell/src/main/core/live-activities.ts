import type { NativeNotificationController } from "../../shared/contracts.js";

export function endLocalLiveActivities(
  notifications: NativeNotificationController,
  context: "during hibernation" | "after leaving the local page",
): void {
  void notifications.endLiveActivities?.().catch((error) => {
    console.warn(`CodexHost: could not end Live Activities ${context}`, error);
  });
}
