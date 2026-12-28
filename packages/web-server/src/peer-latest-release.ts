/**
 * Cached latest formal release version resolver for remote peer version checks.
 *
 * Avoids per-peer fanout against upstream hosts by coalescing in-flight checks
 * and caching the latest stable release version with TTL + monotonic version tracking.
 */
import * as c from "@codexhost/shared-contracts";
import {
  compareSemanticVersions,
  fetchLatestCnbRelease,
  fetchLatestGitHubManifestRelease,
  fetchLatestR2Release,
  raceReleaseDiscovery,
} from "@codexhost/update-manager";

const DEFAULT_TTL_MS = 10 * 60_000;
const DEFAULT_FAILURE_TTL_MS = 60_000;
const DEFAULT_FORCE_COOLDOWN_MS = 30_000;
const DEFAULT_FETCH_TIMEOUT_MS = 8_000;
const DEFAULT_FRESHNESS_WAIT_MS = 1_500;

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

    const acceptConfirmedCandidate = (candidate: string): void => {
      if (
        this.confirmedVersion !== null &&
        compareSemanticVersions(candidate, this.confirmedVersion) < 0
      ) {
        return;
      }
      resolved = candidate;
      this.confirmedVersion = candidate;
      succeeded = true;
    };

    // 1. Primary source: reuse local Host Runtime's update check.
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
            acceptConfirmedCandidate(latest);
          }
        }
      } catch {
        // Fall through to cached GitHub Release lookup.
      }
    }

    // 2. Fallback: three-way GitHub + CNB + R2 manifest race (covers source checkouts / legacy local host).
    if (resolved === null && !this.options.disableGitHubFallback) {
      try {
        const fetched = await this.fetchRemoteLatestVersion();
        if (fetched !== null) {
          acceptConfirmedCandidate(fetched);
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

  private async fetchRemoteLatestVersion(): Promise<string | null> {
    const fetchImpl = this.options.fetchImpl ?? fetch;
    const resolveFrom =
      (
        label: string,
        fetcher: (opts: {
          fetch: typeof fetch;
          signal: AbortSignal;
        }) => Promise<{ version: string }>,
      ) =>
      async (signal: AbortSignal): Promise<string> => {
        const release = await fetcher({ fetch: fetchImpl, signal });
        const version = normalizeStableVersion(release.version);
        if (version === null) {
          throw new Error(`${label} latest release returned no usable stable version`);
        }
        return version;
      };
    try {
      return await raceReleaseDiscovery<string>({
        timeoutMs: DEFAULT_FETCH_TIMEOUT_MS,
        freshnessWaitMs: this.options.freshnessWaitMs ?? DEFAULT_FRESHNESS_WAIT_MS,
        getVersion: (version) => version,
        fetchGitHub: resolveFrom("GitHub", fetchLatestGitHubManifestRelease),
        fetchCnb: resolveFrom("CNB", fetchLatestCnbRelease),
        fetchR2: resolveFrom("R2", fetchLatestR2Release),
      });
    } catch {
      return null;
    }
  }
}
