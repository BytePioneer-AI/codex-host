import type {
  HOST_EXTENSIONS_RPC,
  HostExtensionCatalogEntry,
  HostExtensionsRpcParams,
  HostExtensionsRpcResult,
} from "@codexhost/shared-contracts";
import { parseSafeExtensionIconUrl } from "./desktop-extensions-shared.js";

export type ReadHostExtensionCatalogIconFn = (
  input: HostExtensionsRpcParams<typeof HOST_EXTENSIONS_RPC.catalogIcon>,
) => Promise<HostExtensionsRpcResult<typeof HOST_EXTENSIONS_RPC.catalogIcon>>;

export type ReadHostExtensionCatalogScreenshotFn = (
  input: HostExtensionsRpcParams<typeof HOST_EXTENSIONS_RPC.catalogScreenshot>,
) => Promise<HostExtensionsRpcResult<typeof HOST_EXTENSIONS_RPC.catalogScreenshot>>;

export interface DesktopCatalogIconLoader {
  readonly isAvailable: () => boolean;
  readonly getCached: (entry: HostExtensionCatalogEntry) => string | undefined;
  readonly load: (entry: HostExtensionCatalogEntry) => Promise<string | null>;
}

export interface DesktopCatalogScreenshotLoader {
  readonly isAvailable: () => boolean;
  readonly getCached: (entry: HostExtensionCatalogEntry, index: number) => string | undefined;
  readonly load: (entry: HostExtensionCatalogEntry, index: number) => Promise<string | null>;
}

const MAX_CACHE_ENTRIES = 200;
const MAX_SCREENSHOT_CACHE_ENTRIES = 64;
const MAX_CONCURRENT_MEDIA_LOADS = 3;
const FAILED_RETRY_DELAY_MS = 60_000;
const SAFE_SCREENSHOT_DATA_URL_PATTERN =
  /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/u;

function createBoundedConcurrencyRunner(maxConcurrent = MAX_CONCURRENT_MEDIA_LOADS) {
  let active = 0;
  const queue: Array<() => void> = [];

  const next = (): void => {
    while (active < maxConcurrent && queue.length > 0) {
      const start = queue.shift();
      if (!start) break;
      active += 1;
      start();
    }
  };

  return function run<T>(task: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      queue.push(() => {
        Promise.resolve()
          .then(task)
          .then(resolve, reject)
          .finally(() => {
            active = Math.max(0, active - 1);
            next();
          });
      });
      next();
    });
  };
}

function iconCacheKey(entry: HostExtensionCatalogEntry): string {
  return `${entry.id}@${entry.version}`;
}

function screenshotCacheKey(entry: HostExtensionCatalogEntry, index: number): string {
  return `${entry.id}@${entry.version}#${index}`;
}

function setBounded<K, V>(map: Map<K, V>, key: K, value: V, limit = MAX_CACHE_ENTRIES): void {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > limit) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

/**
 * In-memory cache and single-flight deduplicator for `codexhost/extensions/catalogIcon` RPCs.
 * Keyed by `${id}@${version}` so marketplace cards, community rows, and detail modals share
 * the same proxied `data:` URL without duplicate Host requests.
 */
export function createDesktopCatalogIconLoader(
  getReader: () => ReadHostExtensionCatalogIconFn | undefined,
  maxConcurrent = MAX_CONCURRENT_MEDIA_LOADS,
): DesktopCatalogIconLoader {
  const resolved = new Map<string, string>();
  const failedAt = new Map<string, number>();
  const inFlight = new Map<string, Promise<string | null>>();
  const schedule = createBoundedConcurrencyRunner(maxConcurrent);

  return {
    isAvailable: () => typeof getReader() === "function",
    getCached(entry) {
      return resolved.get(iconCacheKey(entry));
    },
    async load(entry) {
      if (!entry.icon) return null;
      const key = iconCacheKey(entry);
      const cached = resolved.get(key);
      if (cached) return cached;

      const lastFailure = failedAt.get(key);
      if (lastFailure !== undefined && Date.now() - lastFailure < FAILED_RETRY_DELAY_MS) {
        return null;
      }

      const existing = inFlight.get(key);
      if (existing) return existing;

      const reader = getReader();
      if (!reader) return null;

      const task = schedule(async (): Promise<string | null> => {
        try {
          const result = await reader({ id: entry.id });
          const dataUrl = `data:${result.mimeType};base64,${result.base64}`;
          const safe = parseSafeExtensionIconUrl(dataUrl);
          if (!safe) {
            setBounded(failedAt, key, Date.now());
            return null;
          }
          failedAt.delete(key);
          setBounded(resolved, key, safe);
          return safe;
        } catch {
          setBounded(failedAt, key, Date.now());
          return null;
        } finally {
          inFlight.delete(key);
        }
      });

      inFlight.set(key, task);
      return task;
    },
  };
}

/**
 * In-memory cache and single-flight deduplicator for `codexhost/extensions/catalogScreenshot` RPCs.
 * Keyed by `${id}@${version}#${index}` so reopening a detail modal reuses proxied `data:` URLs.
 */
export function createDesktopCatalogScreenshotLoader(
  getReader: () => ReadHostExtensionCatalogScreenshotFn | undefined,
  maxConcurrent = MAX_CONCURRENT_MEDIA_LOADS,
): DesktopCatalogScreenshotLoader {
  const resolved = new Map<string, string>();
  const failedAt = new Map<string, number>();
  const inFlight = new Map<string, Promise<string | null>>();
  const schedule = createBoundedConcurrencyRunner(maxConcurrent);

  return {
    isAvailable: () => typeof getReader() === "function",
    getCached(entry, index) {
      return resolved.get(screenshotCacheKey(entry, index));
    },
    async load(entry, index) {
      if (!entry.screenshots?.[index]) return null;
      const key = screenshotCacheKey(entry, index);
      const cached = resolved.get(key);
      if (cached) return cached;

      const lastFailure = failedAt.get(key);
      if (lastFailure !== undefined && Date.now() - lastFailure < FAILED_RETRY_DELAY_MS) {
        return null;
      }

      const existing = inFlight.get(key);
      if (existing) return existing;

      const reader = getReader();
      if (!reader) return null;

      const task = schedule(async (): Promise<string | null> => {
        try {
          const result = await reader({ id: entry.id, index });
          const dataUrl = `data:${result.mimeType};base64,${result.base64}`;
          if (!SAFE_SCREENSHOT_DATA_URL_PATTERN.test(dataUrl)) {
            setBounded(failedAt, key, Date.now(), MAX_SCREENSHOT_CACHE_ENTRIES);
            return null;
          }
          failedAt.delete(key);
          setBounded(resolved, key, dataUrl, MAX_SCREENSHOT_CACHE_ENTRIES);
          return dataUrl;
        } catch {
          setBounded(failedAt, key, Date.now(), MAX_SCREENSHOT_CACHE_ENTRIES);
          return null;
        } finally {
          inFlight.delete(key);
        }
      });

      inFlight.set(key, task);
      return task;
    },
  };
}
