/**
 * Event-driven fetcher and 24-hour in-memory cache for the authoritative latest
 * self-hosted Relay v2 version published at `https://dl.chost.dev/relay-v2/latest.json`.
 *
 * Uses zero background timers (`setInterval`): callers invoke `ensure()` only on
 * concrete self-hosted Relay v2 events (connected `/v2/info` or Settings `accessTokenGet`).
 */

export const DEFAULT_RELAY_V2_LATEST_MANIFEST_URL = "https://dl.chost.dev/relay-v2/latest.json";
export const DEFAULT_RELAY_V2_LATEST_TTL_MS = 24 * 60 * 60 * 1_000;
export const DEFAULT_RELAY_V2_LATEST_TIMEOUT_MS = 5_000;

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

export function parseLatestRelayV2Version(raw: unknown): string | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  const candidate =
    typeof record.version === "string"
      ? record.version.trim()
      : typeof record.tagName === "string"
        ? record.tagName.trim()
        : "";
  if (!candidate || !SEMVER_RE.test(candidate)) return undefined;
  return candidate.replace(/^v/u, "");
}

export interface FetchLatestRelayV2VersionOptions {
  url?: string | undefined;
  timeoutMs?: number | undefined;
  fetchImpl?: typeof fetch | undefined;
}

/**
 * Fetches `https://dl.chost.dev/relay-v2/latest.json` over HTTPS with a 5s timeout
 * and returns the validated semver string, or `undefined` silently on any error.
 */
export async function fetchLatestRelayV2Version(
  options: FetchLatestRelayV2VersionOptions = {},
): Promise<string | undefined> {
  const url = options.url ?? DEFAULT_RELAY_V2_LATEST_MANIFEST_URL;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "https:") return undefined;

  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") return undefined;

  const timeoutMs = options.timeoutMs ?? DEFAULT_RELAY_V2_LATEST_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const response = await fetchImpl(parsed.href, {
      method: "GET",
      headers: { accept: "application/json" },
      signal: controller.signal,
    });
    if (!response.ok) return undefined;
    const payload: unknown = await response.json();
    return parseLatestRelayV2Version(payload);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

export interface RelayV2LatestVersionCacheOptions {
  fetcher?: (() => Promise<string | undefined>) | undefined;
  now?: (() => number) | undefined;
  ttlMs?: number | undefined;
}

/**
 * Single-flight, 24h-TTL in-memory cache for the latest Relay v2 release version.
 */
export class RelayV2LatestVersionCache {
  private cachedVersion: string | undefined;
  private fetchedAt = 0;
  private inFlight: Promise<string | undefined> | undefined;
  private readonly fetcher: () => Promise<string | undefined>;
  private readonly now: () => number;
  private readonly ttlMs: number;

  constructor(options: RelayV2LatestVersionCacheOptions = {}) {
    this.fetcher = options.fetcher ?? (() => fetchLatestRelayV2Version());
    this.now = options.now ?? Date.now;
    this.ttlMs = options.ttlMs ?? DEFAULT_RELAY_V2_LATEST_TTL_MS;
  }

  get current(): string | undefined {
    return this.cachedVersion;
  }

  async ensure(): Promise<string | undefined> {
    const now = this.now();
    if (this.cachedVersion !== undefined && now - this.fetchedAt < this.ttlMs) {
      return this.cachedVersion;
    }
    if (this.inFlight !== undefined) {
      return this.inFlight;
    }

    const request = Promise.resolve()
      .then(() => this.fetcher())
      .then((version) => {
        if (typeof version === "string") {
          const trimmed = version.trim();
          if (SEMVER_RE.test(trimmed)) {
            this.cachedVersion = trimmed.replace(/^v/u, "");
            this.fetchedAt = this.now();
          }
        }
        return this.cachedVersion;
      })
      .catch(() => this.cachedVersion)
      .finally(() => {
        if (this.inFlight === request) {
          this.inFlight = undefined;
        }
      });

    this.inFlight = request;
    return request;
  }
}
