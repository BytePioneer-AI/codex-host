import type {
  UpdateCheckResult,
  UpdateInstallation,
  UpdateReleaseHistoryEntry,
  UpdateReleaseHistoryResult,
} from "@codexhost/shared-contracts";

export const DEFAULT_UPDATE_CACHE_STORAGE_KEY = "codexhost.settings.updates.swr.v1";
const MAX_PERSISTED_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const VALID_INSTALLATIONS = new Set<UpdateInstallation>([
  "npm",
  "windows-installer",
  "macos-dmg",
  "linux-archive",
]);

export interface RendererUpdatePageCacheOptions {
  /** Persist sanitized SWR snapshot in `localStorage` across page reloads. Defaults to `false`. */
  readonly persist?: boolean | undefined;
  /** Custom `Storage` backend (primarily for tests); implies `persist: true` when provided. */
  readonly storage?: Storage | null | undefined;
  readonly storageKey?: string | undefined;
  readonly now?: (() => number) | undefined;
}

export interface RendererUpdatePageCache {
  getCheck(): UpdateCheckResult | null;
  setCheck(result: UpdateCheckResult | null): void;
  getHistory(): UpdateReleaseHistoryResult | null;
  setHistory(result: UpdateReleaseHistoryResult | null): void;
  clear(): void;
}

interface PersistedUpdateSnapshot {
  readonly version: 1;
  readonly savedAt: number;
  readonly check: UpdateCheckResult | null;
  readonly history: UpdateReleaseHistoryResult | null;
}

function resolveStorage(options: RendererUpdatePageCacheOptions): Storage | null {
  if (options.storage !== undefined) return options.storage;
  if (!options.persist) return null;
  try {
    return typeof globalThis.localStorage !== "undefined" ? globalThis.localStorage : null;
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sanitizeCheckForPersistence(result: UpdateCheckResult | null): UpdateCheckResult | null {
  if (!result || result.error || !result.currentVersion) return null;
  return {
    currentVersion: result.currentVersion,
    installation: result.installation,
    latestVersion: result.latestVersion,
    updateAvailable: result.updateAvailable,
    installationAvailable: result.installationAvailable,
    releaseNotes: result.releaseNotes,
    releaseNotesUrl: result.releaseNotesUrl,
    status: null,
    error: null,
    ...(result.checkedAt !== undefined ? { checkedAt: result.checkedAt } : {}),
    stale: true,
  };
}

function parsePersistedCheck(raw: unknown): UpdateCheckResult | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.currentVersion !== "string" || !raw.currentVersion.trim()) return null;
  const installation =
    raw.installation === null
      ? null
      : typeof raw.installation === "string" &&
          VALID_INSTALLATIONS.has(raw.installation as UpdateInstallation)
        ? (raw.installation as UpdateInstallation)
        : null;
  if (raw.latestVersion !== null && typeof raw.latestVersion !== "string") return null;
  if (typeof raw.updateAvailable !== "boolean" || typeof raw.installationAvailable !== "boolean") {
    return null;
  }
  if (raw.releaseNotes !== null && typeof raw.releaseNotes !== "string") return null;
  if (raw.releaseNotesUrl !== null && typeof raw.releaseNotesUrl !== "string") return null;
  const checkedAt =
    typeof raw.checkedAt === "number" && Number.isFinite(raw.checkedAt) ? raw.checkedAt : undefined;
  return {
    currentVersion: raw.currentVersion,
    installation,
    latestVersion: raw.latestVersion,
    updateAvailable: raw.updateAvailable,
    installationAvailable: raw.installationAvailable,
    releaseNotes: raw.releaseNotes,
    releaseNotesUrl: raw.releaseNotesUrl,
    status: null,
    error: null,
    ...(checkedAt !== undefined ? { checkedAt } : {}),
    stale: true,
  };
}

function parsePersistedHistory(raw: unknown): UpdateReleaseHistoryResult | null {
  if (!isRecord(raw) || !Array.isArray(raw.releases)) return null;
  const releases: UpdateReleaseHistoryEntry[] = [];
  for (const item of raw.releases) {
    if (!isRecord(item) || typeof item.version !== "string" || !item.version.trim()) continue;
    releases.push({
      version: item.version,
      publishedAt: typeof item.publishedAt === "string" ? item.publishedAt : null,
      releaseNotes: typeof item.releaseNotes === "string" ? item.releaseNotes : null,
      releaseNotesUrl: typeof item.releaseNotesUrl === "string" ? item.releaseNotesUrl : null,
    });
  }
  if (releases.length === 0) return null;
  const fetchedAt =
    typeof raw.fetchedAt === "number" && Number.isFinite(raw.fetchedAt) ? raw.fetchedAt : null;
  return { releases, fetchedAt };
}

function readPersistedSnapshot(
  storage: Storage | null,
  storageKey: string,
  now: () => number,
): { check: UpdateCheckResult | null; history: UpdateReleaseHistoryResult | null } {
  if (!storage) return { check: null, history: null };
  try {
    const raw = storage.getItem(storageKey);
    if (!raw) return { check: null, history: null };
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || parsed.version !== 1) return { check: null, history: null };
    if (
      typeof parsed.savedAt !== "number" ||
      !Number.isFinite(parsed.savedAt) ||
      now() - parsed.savedAt > MAX_PERSISTED_AGE_MS
    ) {
      return { check: null, history: null };
    }
    return {
      check: parsePersistedCheck(parsed.check),
      history: parsePersistedHistory(parsed.history),
    };
  } catch {
    return { check: null, history: null };
  }
}

/**
 * In-memory (and optionally `localStorage`-backed SWR) cache scoped to a settings shell / Web
 * page session so reopening or cold-opening Settings -> Updates renders immediately without
 * skeleton flicker while fresh metadata loads in the background.
 */
export function createRendererUpdatePageCache(
  options: RendererUpdatePageCacheOptions = {},
): RendererUpdatePageCache {
  const storage = resolveStorage(options);
  const storageKey = options.storageKey ?? DEFAULT_UPDATE_CACHE_STORAGE_KEY;
  const now = options.now ?? (() => Date.now());
  const hydrated = readPersistedSnapshot(storage, storageKey, now);
  let checkResult: UpdateCheckResult | null = hydrated.check;
  let historyResult: UpdateReleaseHistoryResult | null = hydrated.history;

  const persist = (): void => {
    if (!storage) return;
    try {
      const persistedCheck = sanitizeCheckForPersistence(checkResult);
      const persistedHistory =
        historyResult && historyResult.releases.length > 0 && !historyResult.degraded
          ? { releases: historyResult.releases, fetchedAt: historyResult.fetchedAt }
          : null;
      if (!persistedCheck && !persistedHistory) {
        storage.removeItem(storageKey);
        return;
      }
      const payload: PersistedUpdateSnapshot = {
        version: 1,
        savedAt: now(),
        check: persistedCheck,
        history: persistedHistory,
      };
      storage.setItem(storageKey, JSON.stringify(payload));
    } catch {
      // Ignore storage quota or privacy-mode errors.
    }
  };

  return {
    getCheck() {
      return checkResult;
    },
    setCheck(result) {
      checkResult = result;
      persist();
    },
    getHistory() {
      return historyResult;
    },
    setHistory(result) {
      historyResult = result;
      persist();
    },
    clear() {
      checkResult = null;
      historyResult = null;
      if (storage) {
        try {
          storage.removeItem(storageKey);
        } catch {
          // Ignore storage cleanup errors.
        }
      }
    },
  };
}
