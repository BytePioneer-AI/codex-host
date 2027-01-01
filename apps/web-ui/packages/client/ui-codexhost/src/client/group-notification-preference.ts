/** Shared client snapshot for the host-persisted group member notification mute toggle. */
import { createSnapshotStore } from "@deepseek-ai/dsh-client-store";
import { callCodexHostPreference } from "./preferences-api.ts";

export interface GroupNotificationPreferenceState {
  readonly muted: boolean;
  readonly available: boolean;
}

const store = createSnapshotStore<GroupNotificationPreferenceState>({
  muted: false,
  available: false,
});

let inflight: Promise<boolean | undefined> | undefined;

export const groupNotificationPreference = {
  getSnapshot: (): GroupNotificationPreferenceState => store.getSnapshot(),
  subscribe: (listener: () => void): (() => void) => store.subscribe(listener),
  isMuted: (): boolean => store.getSnapshot().muted,
};

/** Refresh the global group member notification mute preference from the connected Host. */
export async function refreshGroupNotificationPreference(): Promise<boolean | undefined> {
  if (inflight !== undefined) return inflight;
  const run = callCodexHostPreference<{ muteGroupMemberNotifications?: unknown }>("get", {})
    .then((prefs) => {
      if (typeof prefs?.muteGroupMemberNotifications === "boolean") {
        const muted = prefs.muteGroupMemberNotifications;
        const current = store.getSnapshot();
        if (current.muted !== muted || !current.available) {
          store.set({ muted, available: true });
        }
        return muted;
      }
      return undefined;
    })
    .catch(() => undefined)
    .finally(() => {
      if (inflight === run) inflight = undefined;
    });
  inflight = run;
  return run;
}

/** Persist the global group member notification mute toggle on the connected Host. */
export async function setGroupMemberNotificationsMuted(muted: boolean): Promise<boolean> {
  await callCodexHostPreference("patch", {
    operation: { kind: "groupMemberNotifications", muted },
  });
  store.set({ muted, available: true });
  return muted;
}

/** Reset module state for deterministic unit tests. */
export function resetGroupNotificationPreferenceForTest(): void {
  inflight = undefined;
  store.set({ muted: false, available: false });
}

/** True when a live notification banner should be skipped for a muted group member's routine turn. */
export function shouldMuteShellGroupMemberNotification(
  message: { readonly kind: string; readonly roomId?: string; readonly sessionId?: string },
  isGroupMember: (sessionId: string) => boolean,
): boolean {
  return (
    store.getSnapshot().muted &&
    message.kind === "turn" &&
    message.roomId === undefined &&
    message.sessionId !== undefined &&
    isGroupMember(message.sessionId)
  );
}
