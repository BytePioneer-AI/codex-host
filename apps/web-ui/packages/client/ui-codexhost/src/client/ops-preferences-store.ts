import type { HostObservable } from "@deepseek-ai/dsh-client-ui-slots";

export const CLI_UPDATES_MUTED_KEY = "codexhost.ops.cliUpdatesMuted";
export const QUOTA_ORB_HIDDEN_KEY = "codexhost.ops.quotaOrbHidden";
export const QUOTA_ORB_TOP_RATIO_KEY = "codexhost.ops.quotaOrbTopRatio";
export const QUOTA_ORB_POSITION_KEY = "codexhost.ops.quotaOrbPosition";

export const DEFAULT_ORB_TOP_RATIO = 0.46;

export type QuotaOrbEdge = "top" | "right" | "bottom" | "left";

export interface QuotaOrbPosition {
  readonly xRatio: number;
  readonly yRatio: number;
  readonly edge: QuotaOrbEdge | null;
}

export const DEFAULT_ORB_POSITION: QuotaOrbPosition = {
  xRatio: 1,
  yRatio: DEFAULT_ORB_TOP_RATIO,
  edge: "right",
};

export interface OpsPreferencesSnapshot {
  readonly cliUpdatesMuted: boolean;
  readonly quotaOrbHidden: boolean;
  readonly quotaOrbPosition: QuotaOrbPosition;
  readonly hasCustomOrbPosition: boolean;
}

function clampUnitRatio(value: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(1, Math.max(0, value));
}

function isQuotaOrbEdge(value: unknown): value is QuotaOrbEdge {
  return value === "top" || value === "right" || value === "bottom" || value === "left";
}

function normalizeOrbPosition(position: QuotaOrbPosition): QuotaOrbPosition {
  const edge = isQuotaOrbEdge(position.edge) ? position.edge : null;
  return {
    xRatio: clampUnitRatio(position.xRatio, edge === "left" ? 0 : 1),
    yRatio: clampUnitRatio(position.yRatio, DEFAULT_ORB_TOP_RATIO),
    edge,
  };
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

function parseStoredPosition(): {
  readonly position: QuotaOrbPosition;
  readonly hasCustom: boolean;
} {
  const rawPosition = readStorage(QUOTA_ORB_POSITION_KEY)?.trim() ?? "";
  if (rawPosition.length > 0) {
    try {
      const parsed = JSON.parse(rawPosition) as Partial<QuotaOrbPosition> | null;
      if (
        parsed &&
        typeof parsed === "object" &&
        typeof parsed.xRatio === "number" &&
        Number.isFinite(parsed.xRatio) &&
        typeof parsed.yRatio === "number" &&
        Number.isFinite(parsed.yRatio) &&
        (parsed.edge === null || isQuotaOrbEdge(parsed.edge))
      ) {
        return {
          position: normalizeOrbPosition({
            xRatio: parsed.xRatio,
            yRatio: parsed.yRatio,
            edge: parsed.edge,
          }),
          hasCustom: true,
        };
      }
    } catch {
      // Fall through to legacy ratio or default.
    }
  }

  // Legacy migration: previous versions stored only a vertical ratio on the right edge.
  const rawLegacyRatio = readStorage(QUOTA_ORB_TOP_RATIO_KEY)?.trim() ?? "";
  if (rawLegacyRatio.length > 0) {
    const parsedRatio = Number(rawLegacyRatio);
    if (Number.isFinite(parsedRatio)) {
      return {
        position: {
          xRatio: 1,
          yRatio: clampUnitRatio(parsedRatio, DEFAULT_ORB_TOP_RATIO),
          edge: "right",
        },
        hasCustom: true,
      };
    }
  }

  return { position: DEFAULT_ORB_POSITION, hasCustom: false };
}

function loadInitialSnapshot(): OpsPreferencesSnapshot {
  const { position, hasCustom } = parseStoredPosition();
  return {
    cliUpdatesMuted: readStorage(CLI_UPDATES_MUTED_KEY) === "1",
    quotaOrbHidden: readStorage(QUOTA_ORB_HIDDEN_KEY) === "1",
    quotaOrbPosition: position,
    hasCustomOrbPosition: hasCustom,
  };
}

let snapshot: OpsPreferencesSnapshot = loadInitialSnapshot();
const listeners = new Set<() => void>();

function positionsEqual(a: QuotaOrbPosition, b: QuotaOrbPosition): boolean {
  return a.xRatio === b.xRatio && a.yRatio === b.yRatio && a.edge === b.edge;
}

function updateSnapshot(patch: Partial<OpsPreferencesSnapshot>): void {
  const next: OpsPreferencesSnapshot = {
    cliUpdatesMuted: patch.cliUpdatesMuted ?? snapshot.cliUpdatesMuted,
    quotaOrbHidden: patch.quotaOrbHidden ?? snapshot.quotaOrbHidden,
    quotaOrbPosition:
      patch.quotaOrbPosition === undefined
        ? snapshot.quotaOrbPosition
        : normalizeOrbPosition(patch.quotaOrbPosition),
    hasCustomOrbPosition: patch.hasCustomOrbPosition ?? snapshot.hasCustomOrbPosition,
  };
  if (
    next.cliUpdatesMuted === snapshot.cliUpdatesMuted &&
    next.quotaOrbHidden === snapshot.quotaOrbHidden &&
    positionsEqual(next.quotaOrbPosition, snapshot.quotaOrbPosition) &&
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

export function setQuotaOrbPosition(position: QuotaOrbPosition): void {
  const normalized = normalizeOrbPosition({
    xRatio: Number(clampUnitRatio(position.xRatio, 1).toFixed(4)),
    yRatio: Number(clampUnitRatio(position.yRatio, DEFAULT_ORB_TOP_RATIO).toFixed(4)),
    edge: position.edge,
  });
  writeStorage(QUOTA_ORB_POSITION_KEY, JSON.stringify(normalized));
  updateSnapshot({ quotaOrbPosition: normalized, hasCustomOrbPosition: true });
}

/** Re-sync from localStorage (useful when storage is updated externally or in tests). */
export function reloadOpsPreferences(): void {
  snapshot = loadInitialSnapshot();
  for (const listener of listeners) listener();
}
