/**
 * Startup retry and foreground/online recovery for Group Chat listing and sidebar preferences.
 */
import type { GroupStore } from "./store.ts";

export const INITIAL_GROUP_LOAD_RETRY_DELAY_MS = 2_500;

export interface GroupListRecoveryOptions {
  readonly groupStore: Pick<
    GroupStore,
    "store" | "loadRooms" | "refreshRooms" | "setShowInSidebar"
  >;
  readonly fetchPreferences: () => Promise<{ showGroupChatsInSidebar?: unknown }>;
  readonly retryDelayMs?: number;
  readonly doc?: Pick<Document, "visibilityState" | "addEventListener" | "removeEventListener">;
  readonly win?: Pick<Window, "addEventListener" | "removeEventListener">;
  readonly nav?: Pick<Navigator, "onLine">;
}

export interface GroupListRecoveryHandle {
  readonly syncPreferences: () => void;
  readonly dispose: () => void;
}

export function startGroupListRecovery({
  groupStore,
  fetchPreferences,
  retryDelayMs = INITIAL_GROUP_LOAD_RETRY_DELAY_MS,
  doc = typeof document === "undefined" ? undefined : document,
  win = typeof window === "undefined" ? undefined : window,
  nav = typeof navigator === "undefined" ? undefined : navigator,
}: GroupListRecoveryOptions): GroupListRecoveryHandle {
  let disposed = false;
  let preferencesSynced = false;
  let initialRetryTimer: ReturnType<typeof setTimeout> | undefined;

  const clearInitialRetry = (): void => {
    if (initialRetryTimer !== undefined) {
      clearTimeout(initialRetryTimer);
      initialRetryTimer = undefined;
    }
  };

  const syncPreferences = (): void => {
    try {
      void fetchPreferences()
        .then((prefs) => {
          if (disposed) return;
          preferencesSynced = true;
          if (typeof prefs?.showGroupChatsInSidebar === "boolean") {
            groupStore.setShowInSidebar(prefs.showGroupChatsInSidebar, { fromSync: true });
          }
        })
        .catch(() => undefined);
    } catch {
      // Never allow preference sync failures to block Group Chat slot registration.
    }
  };

  const recoverIfNeeded = (): void => {
    if (disposed) return;
    if (!preferencesSynced) {
      syncPreferences();
    }
    const snap = groupStore.store.getSnapshot();
    if (snap.listStatus === "error" || snap.failedHostIds.length > 0) {
      clearInitialRetry();
      void groupStore.refreshRooms().catch(() => undefined);
    }
  };

  const onVisibilityChange = (): void => {
    if (doc?.visibilityState === "visible") {
      recoverIfNeeded();
    }
  };

  const onOnline = (): void => {
    recoverIfNeeded();
  };

  doc?.addEventListener("visibilitychange", onVisibilityChange);
  win?.addEventListener("online", onOnline);

  syncPreferences();
  void groupStore.loadRooms().catch(() => {
    if (disposed) return;
    if (nav !== undefined && nav.onLine === false) return;
    clearInitialRetry();
    initialRetryTimer = setTimeout(() => {
      initialRetryTimer = undefined;
      if (disposed) return;
      if (nav !== undefined && nav.onLine === false) return;
      const snap = groupStore.store.getSnapshot();
      if (snap.listStatus === "error") {
        void groupStore.refreshRooms().catch(() => undefined);
      }
    }, retryDelayMs);
  });

  return {
    syncPreferences,
    dispose: () => {
      if (disposed) return;
      disposed = true;
      clearInitialRetry();
      doc?.removeEventListener("visibilitychange", onVisibilityChange);
      win?.removeEventListener("online", onOnline);
    },
  };
}
