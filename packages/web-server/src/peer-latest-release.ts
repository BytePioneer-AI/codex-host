/**
 * Cached latest formal release version resolver for remote peer version checks.
 *
 * Avoids per-peer fanout against GitHub/npm APIs by coalescing in-flight checks
 * and caching the latest stable release version with TTL + ETag revalidation.
 */
import * as c from "@codexhost/shared-contracts";
import {
  CODEXHOST_LATEST_RELEASE_URL,
  compareSemanticVersions,
  fetchLatestCnbRelease,
  raceReleaseDiscoveryDetailed,
} from "@codexhost/update-manager";

const DEFAULT_TTL_MS = 10 * 60_000;
const DEFAULT_FAILURE_TTL_MS = 60_000;
const DEFAULT_FORCE_COOLDOWN_MS = 30_000;
const DEFAULT_FETCH_TIMEOUT_MS = 8_000;
const DEFAULT_CNB_FRESHNESS_WAIT_MS = 1_500;

function normalizeStableVersion(raw: string | null | undefined): string | null {
  const parsed = c.parseStrictSemver(raw);
  if (!parsed) return null;
  if (parsed.prerelease.length > 0) return null;
  if (parsed.major === 0 && parsed.minor === 0 && parsed.patch === 0) return null;
  return parsed.normalized;
}

export interface PeerLatestReleaseCacheOptions {
  /** Reuse local Host Runtime's `codexhost/update/check` result when available. */
  checkLocalUpdate?: () => Promise<c.UpdateCheckResult | null | undefined>;
  /** Optional custom fetch for GitHub Release fallback (used in tests). */
  fetchImpl?: typeof fetch;
  /** Disable network GitHub Release fallback (used in hermetic tests). */
  disableGitHubFallback?: boolean;
  /** Cache TTL after a successful resolution (ms). */
  ttlMs?: number;
  /** Cooldown before retrying after a failed resolution (ms). */
  failureTtlMs?: number;
  /** Minimum interval between explicit forced refreshes (ms). */
  forceCooldownMs?: number;
  /** Clock override for tests. */
  now?: () => number;
  /** Maximum wait (ms) for GitHub when CNB responds first (defaults to 1500ms). */
  freshnessWaitMs?: number;
  /** Invoked whenever an asynchronous refresh resolves a different `latestVersion`. */
  onUpdated?: (latestVersion: string | null) => void;
}

export class PeerLatestReleaseCache {
  private cachedVersion: string | null = null;
  private confirmedVersion: string | null = null;
  private localInstalledVersion: string | null = null;
  private lastResolvedAt = 0;
  private lastAttemptAt = 0;
  private lastSucceeded = false;
  private lastEtag: string | null = null;
  private lastGitHubVersion: string | null = null;
  private inFlight: Promise<string | null> | undefined;
  private closed = false;

  private readonly ttlMs: number;
  private readonly failureTtlMs: number;
  private readonly forceCooldownMs: number;
  private readonly now: () => number;

  constructor(private readonly options: PeerLatestReleaseCacheOptions = {}) {
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.failureTtlMs = options.failureTtlMs ?? DEFAULT_FAILURE_TTL_MS;
    this.forceCooldownMs = options.forceCooldownMs ?? DEFAULT_FORCE_COOLDOWN_MS;
    this.now = options.now ?? Date.now;
  }

  /** Return the currently cached latest stable version without performing I/O. */
  peek(): string | null {
    return this.cachedVersion;
  }

  /**
   * Resolve the latest stable version, bounding synchronous wait time so callers
   * like `remote-peers/list` never stall on slow upstream APIs.
   */
  async resolve(options: { waitMs?: number; force?: boolean } = {}): Promise<string | null> {
    if (this.closed) return this.cachedVersion;
    let pending = this.inFlight;
    if (!pending) {
      const now = this.now();
      const age = now - this.lastAttemptAt;
      const isFresh =
        this.lastAttemptAt > 0 && (this.lastSucceeded ? age < this.ttlMs : age < this.failureTtlMs);
      const shouldRefresh = options.force
        ? this.lastAttemptAt === 0 || age >= this.forceCooldownMs
        : !isFresh;

      if (!shouldRefresh) {
        return this.cachedVersion;
      }

      pending = this.refresh().finally(() => {
        if (this.inFlight === pending) {
          this.inFlight = undefined;
        }
      });
      this.inFlight = pending;
    }

    const waitMs = options.waitMs ?? 1_200;
    if (waitMs <= 0) {
      return this.cachedVersion;
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        pending,
        new Promise<string | null>((resolveWait) => {
          timer = setTimeout(() => resolveWait(this.cachedVersion), waitMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  close(): void {
    this.closed = true;
  }

  private async refresh(): Promise<string | null> {
    const previous = this.cachedVersion;
    this.lastAttemptAt = this.now();
    let resolved: string | null = null;
    let succeeded = false;

    // 1. Primary source: reuse local Host Runtime's update check (shares gh auth, ETag, npm fallback).
    if (this.options.checkLocalUpdate) {
      try {
        const local = await this.options.checkLocalUpdate();
        if (local) {
          if (local.installation !== null) {
            const installed = normalizeStableVersion(local.currentVersion);
            if (installed !== null) {
              this.localInstalledVersion = installed;
            }
          }
          const latest = normalizeStableVersion(local.latestVersion);
          if (latest !== null) {
            resolved = latest;
            this.confirmedVersion = latest;
            succeeded = true;
          }
        }
      } catch {
        // Fall through to cached GitHub Release lookup.
      }
    }

    // 2. Fallback: dual-source GitHub Releases + CNB manifest race (covers source checkouts / legacy local host).
    if (resolved === null && !this.options.disableGitHubFallback) {
      try {
        const fetched = await this.fetchRemoteLatestVersion();
        if (fetched !== null) {
          const isStaleCnbDowngrade =
            fetched.source === "cnb" &&
            this.confirmedVersion !== null &&
            compareSemanticVersions(fetched.value, this.confirmedVersion) < 0;
          if (!isStaleCnbDowngrade) {
            resolved = fetched.value;
            this.confirmedVersion = fetched.value;
            succeeded = true;
          }
        }
      } catch {
        // Fall through to local installed version lower bound.
      }
    }

    // 3. Offline fallback: if no confirmed version is cached yet and local host is a genuine
    //    installed stable release, use it as an initial baseline without downgrading confirmed cache.
    if (resolved === null && this.cachedVersion === null && this.localInstalledVersion !== null) {
      resolved = this.localInstalledVersion;
    }

    this.lastSucceeded = succeeded;
    if (resolved !== null) {
      this.cachedVersion = resolved;
      this.lastResolvedAt = this.now();
    }

    if (!this.closed && this.cachedVersion !== previous) {
      this.options.onUpdated?.(this.cachedVersion);
    }
    return this.cachedVersion;
  }

  private async fetchRemoteLatestVersion(): Promise<{
    value: string;
    source: "github" | "cnb";
  } | null> {
    const fetchImpl = this.options.fetchImpl ?? fetch;
    try {
      const result = await raceReleaseDiscoveryDetailed<string>({
        timeoutMs: DEFAULT_FETCH_TIMEOUT_MS,
        freshnessWaitMs: this.options.freshnessWaitMs ?? DEFAULT_CNB_FRESHNESS_WAIT_MS,
        getVersion: (version) => version,
        fetchGitHub: async (signal) => {
          const version = await this.fetchGitHubLatestVersion(fetchImpl, signal);
          if (version === null) {
            throw new Error("GitHub latest release returned no usable stable version");
          }
          return version;
        },
        fetchCnb: async (signal) => {
          const release = await fetchLatestCnbRelease({ fetch: fetchImpl, signal });
          const version = normalizeStableVersion(release.version);
          if (version === null) {
            throw new Error("CNB latest release returned no usable stable version");
          }
          return version;
        },
      });
      return { value: result.value, source: result.source };
    } catch {
      return null;
    }
  }

  private async fetchGitHubLatestVersion(
    fetchImpl: typeof fetch,
    signal: AbortSignal,
  ): Promise<string | null> {
    const headers: Record<string, string> = {
      accept: "application/vnd.github+json",
      "user-agent": "codexhost-remote-peers",
      "x-github-api-version": "2022-11-28",
    };
    if (this.lastEtag && this.lastGitHubVersion) {
      headers["if-none-match"] = this.lastEtag;
    }
    const response = await fetchImpl(CODEXHOST_LATEST_RELEASE_URL, {
      headers,
      redirect: "error",
      signal,
    });
    if (response.status === 304 && this.lastGitHubVersion) {
      const nextEtag = response.headers.get("etag");
      if (nextEtag) this.lastEtag = nextEtag;
      return this.lastGitHubVersion;
    }
    if (!response.ok) return null;
    const payload = (await response.json()) as Record<string, unknown> | null;
    if (!payload || typeof payload !== "object") return null;
    if (payload.draft !== false || payload.prerelease !== false) return null;
    if (typeof payload.tag_name !== "string" || !payload.tag_name.startsWith("v")) return null;
    const version = normalizeStableVersion(payload.tag_name.slice(1));
    if (version === null) return null;
    this.lastEtag = response.headers.get("etag");
    this.lastGitHubVersion = version;
    return version;
  }
}
