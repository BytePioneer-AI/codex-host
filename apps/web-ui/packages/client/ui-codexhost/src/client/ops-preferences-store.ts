import type { HostObservable } from "@deepseek-ai/dsh-client-ui-slots";

export const CLI_UPDATES_MUTED_KEY = "codexhost.ops.cliUpdatesMuted";
export const QUOTA_ORB_HIDDEN_KEY = "codexhost.ops.quotaOrbHidden";
export const QUOTA_ORB_TOP_RATIO_KEY = "codexhost.ops.quotaOrbTopRatio";

export const DEFAULT_ORB_TOP_RATIO = 0.46;
export const MIN_ORB_TOP_RATIO = 0.14;
export const MAX_ORB_TOP_RATIO = 0.78;

export interface OpsPreferencesSnapshot {
  readonly cliUpdatesMuted: boolean;
  readonly quotaOrbHidden: boolean;
  readonly quotaOrbTopRatio: number;
  readonly hasCustomOrbPosition: boolean;
}

function clampTopRatio(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_ORB_TOP_RATIO;
  return Math.min(MAX_ORB_TOP_RATIO, Math.max(MIN_ORB_TOP_RATIO, value));
}

function readStorage(key: string): string | null {
  try {
    if (typeof window === "undefined" || !window.localStorage) return null;
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStorage(key: string, value: string): void {
  try {
    if (typeof window === "undefined" || !window.localStorage) return;
    window.localStorage.setItem(key, value);
  } catch {
    // Ignore storage errors in restricted browser contexts.
  }
}

function loadInitialSnapshot(): OpsPreferencesSnapshot {
  const rawRatio = readStorage(QUOTA_ORB_TOP_RATIO_KEY);
  const trimmedRatio = rawRatio?.trim() ?? "";
  const hasRawRatio = trimmedRatio.length > 0;
  const parsedRatio = hasRawRatio ? Number(trimmedRatio) : DEFAULT_ORB_TOP_RATIO;
  const hasValidRatio = hasRawRatio && Number.isFinite(parsedRatio);
  return {
    cliUpdatesMuted: readStorage(CLI_UPDATES_MUTED_KEY) === "1",
    quotaOrbHidden: readStorage(QUOTA_ORB_HIDDEN_KEY) === "1",
    quotaOrbTopRatio: clampTopRatio(hasValidRatio ? parsedRatio : DEFAULT_ORB_TOP_RATIO),
    hasCustomOrbPosition: hasValidRatio,
  };
}

let snapshot: OpsPreferencesSnapshot = loadInitialSnapshot();
const listeners = new Set<() => void>();

function updateSnapshot(patch: Partial<OpsPreferencesSnapshot>): void {
  const next: OpsPreferencesSnapshot = {
    cliUpdatesMuted: patch.cliUpdatesMuted ?? snapshot.cliUpdatesMuted,
    quotaOrbHidden: patch.quotaOrbHidden ?? snapshot.quotaOrbHidden,
    quotaOrbTopRatio:
      patch.quotaOrbTopRatio === undefined
        ? snapshot.quotaOrbTopRatio
        : clampTopRatio(patch.quotaOrbTopRatio),
    hasCustomOrbPosition: patch.hasCustomOrbPosition ?? snapshot.hasCustomOrbPosition,
  };
  if (
    next.cliUpdatesMuted === snapshot.cliUpdatesMuted &&
    next.quotaOrbHidden === snapshot.quotaOrbHidden &&
    next.quotaOrbTopRatio === snapshot.quotaOrbTopRatio &&
    next.hasCustomOrbPosition === snapshot.hasCustomOrbPosition
  ) {
    return;
  }
  snapshot = next;
  for (const listener of listeners) listener();
}

/** Reactive browser-local preferences for the floating quota orb and inline CLI reminder. */
export const opsPreferencesStore: HostObservable<OpsPreferencesSnapshot> = {
  getSnapshot: () => snapshot,
  subscribe: (listener) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
};

export function setCliUpdatesMuted(muted: boolean): void {
  writeStorage(CLI_UPDATES_MUTED_KEY, muted ? "1" : "0");
  updateSnapshot({ cliUpdatesMuted: muted });
}

export function setQuotaOrbHidden(hidden: boolean): void {
  writeStorage(QUOTA_ORB_HIDDEN_KEY, hidden ? "1" : "0");
  updateSnapshot({ quotaOrbHidden: hidden });
}

export function setQuotaOrbTopRatio(ratio: number): void {
  const clamped = clampTopRatio(ratio);
  writeStorage(QUOTA_ORB_TOP_RATIO_KEY, clamped.toFixed(4));
  updateSnapshot({ quotaOrbTopRatio: clamped, hasCustomOrbPosition: true });
}

/** Re-sync from localStorage (useful when storage is updated externally or in tests). */
export function reloadOpsPreferences(): void {
  snapshot = loadInitialSnapshot();
  for (const listener of listeners) listener();
}
