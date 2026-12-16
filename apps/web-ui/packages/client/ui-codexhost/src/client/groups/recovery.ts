/**
 * Startup retry, silent background backoff, and foreground/online recovery
 * for Group Chat listing and sidebar preferences.
 */
import type { GroupStore } from "./store.ts";

export const INITIAL_GROUP_LOAD_RETRY_DELAY_MS = 2_500;
export const GROUP_LIST_RECOVERY_RETRY_DELAYS_MS = [3_000, 6_000, 15_000, 30_000] as const;

export interface GroupListRecoveryOptions {
  readonly groupStore: Pick<
    GroupStore,
    "store" | "loadRooms" | "refreshRooms" | "setShowInSidebar"
  >;
  readonly fetchPreferences: () => Promise<{ showGroupChatsInSidebar?: unknown }>;
  readonly retryDelayMs?: number;
  readonly backgroundRetryDelaysMs?: readonly number[];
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
  backgroundRetryDelaysMs = GROUP_LIST_RECOVERY_RETRY_DELAYS_MS,
  doc = typeof document === "undefined" ? undefined : document,
  win = typeof window === "undefined" ? undefined : window,
  nav = typeof navigator === "undefined" ? undefined : navigator,
}: GroupListRecoveryOptions): GroupListRecoveryHandle {
  let disposed = false;
  let preferencesSynced = false;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let retryAttempt = 0;

  const isVisible = (): boolean => doc === undefined || doc.visibilityState === "visible";
  const isOnline = (): boolean => nav === undefined || nav.onLine !== false;

  const needsListRecovery = (): boolean => {
    const snap = groupStore.store.getSnapshot();
    return snap.listStatus === "error" || snap.failedHostIds.length > 0;
  };

  const clearRetry = (): void => {
    if (retryTimer !== undefined) {
      clearTimeout(retryTimer);
      retryTimer = undefined;
    }
  };

  const nextBackoffDelayMs = (): number => {
    if (backgroundRetryDelaysMs.length === 0) return retryDelayMs;
    const index = Math.min(retryAttempt, backgroundRetryDelaysMs.length - 1);
    return backgroundRetryDelaysMs[index]!;
  };

  const scheduleBackgroundRetry = (): void => {
    if (disposed || retryTimer !== undefined) return;
    if (!isVisible() || !isOnline()) return;
    const snap = groupStore.store.getSnapshot();
    if (snap.listStatus === "loading") return;
    if (snap.listStatus !== "error" && snap.failedHostIds.length === 0) {
      retryAttempt = 0;
      return;
    }
    const delayMs = nextBackoffDelayMs();
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      if (disposed || !isVisible() || !isOnline()) return;
      if (!needsListRecovery()) {
        retryAttempt = 0;
        return;
      }
      retryAttempt += 1;
      void groupStore
        .refreshRooms()
        .catch(() => undefined)
        .finally(() => {
          if (disposed) return;
          if (!needsListRecovery()) {
            retryAttempt = 0;
          } else {
            scheduleBackgroundRetry();
          }
        });
    }, delayMs);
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
    if (needsListRecovery()) {
      clearRetry();
      retryAttempt = 0;
      void groupStore
        .refreshRooms()
        .catch(() => undefined)
        .finally(() => {
          if (!disposed) scheduleBackgroundRetry();
        });
    }
  };

  const onVisibilityChange = (): void => {
    if (doc?.visibilityState === "visible") {
      recoverIfNeeded();
    } else {
      clearRetry();
    }
  };

  const onOnline = (): void => {
    recoverIfNeeded();
  };

  const onOffline = (): void => {
    clearRetry();
  };

  const unsubscribeStore = groupStore.store.subscribe(() => {
    if (disposed) return;
    if (!needsListRecovery()) {
      clearRetry();
      retryAttempt = 0;
      return;
    }
    scheduleBackgroundRetry();
  });

  doc?.addEventListener("visibilitychange", onVisibilityChange);
  win?.addEventListener("online", onOnline);
  win?.addEventListener("offline", onOffline);

  syncPreferences();
  void groupStore
    .loadRooms()
    .then(() => {
      if (!disposed) scheduleBackgroundRetry();
    })
    .catch(() => {
      if (disposed || !isOnline()) return;
      clearRetry();
      retryTimer = setTimeout(() => {
        retryTimer = undefined;
        if (disposed || !isOnline()) return;
        const snap = groupStore.store.getSnapshot();
        if (snap.listStatus === "error" || snap.failedHostIds.length > 0) {
          retryAttempt = 1;
          void groupStore
            .refreshRooms()
            .catch(() => undefined)
            .finally(() => {
              if (!disposed) scheduleBackgroundRetry();
            });
        }
      }, retryDelayMs);
    });

  return {
    syncPreferences,
    dispose: () => {
      if (disposed) return;
      disposed = true;
      clearRetry();
      unsubscribeStore();
      doc?.removeEventListener("visibilitychange", onVisibilityChange);
      win?.removeEventListener("online", onOnline);
      win?.removeEventListener("offline", onOffline);
    },
  };
}
