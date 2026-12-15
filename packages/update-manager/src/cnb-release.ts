import {
  CODEXHOST_CNB_LATEST_MANIFEST_URL,
  OFFICIAL_CNB_REPO,
  OFFICIAL_GITHUB_REPO,
  cnbAssetDownloadUrl,
  cnbLatestManifestUrl,
  compareSemanticVersions,
  fetchLatestGitHubRelease,
  githubAssetDownloadUrl,
  githubReleaseNotesUrl,
  validateRepoSlug,
  type CodexhostLatestRelease,
  type CodexhostReleaseAsset,
} from "./github-release.js";
import {
  fetchLatestGitHubManifestRelease,
  fetchManifestJson,
  parseReleaseManifest,
} from "./release-manifest.js";
import { SEMVER_PATTERN } from "./status.js";

export {
  CODEXHOST_CNB_LATEST_MANIFEST_URL,
  OFFICIAL_CNB_REPO,
  OFFICIAL_GITHUB_REPO,
  cnbAssetDownloadUrl,
  cnbLatestManifestUrl,
  githubAssetDownloadUrl,
  githubReleaseNotesUrl,
  validateRepoSlug,
};

const DEFAULT_FRESHNESS_WAIT_MS = 1_500;

export interface CnbMirrorOptions {
  /** CNB repository slug (`owner/repo`). Defaults to `BytePioneer-AI/codex-host`. */
  repo?: string;
  /** Override manifest URL (must still satisfy the CNB HTTPS host allowlist). */
  manifestUrl?: string;
}

export interface CnbReleaseParseOptions {
  cnbRepo?: string;
  githubRepo?: string;
}

export interface CnbReleaseFetchOptions extends CnbReleaseParseOptions {
  fetch?: typeof fetch;
  signal?: AbortSignal;
  manifestUrl?: string;
}

export interface RaceReleaseDiscoveryOptions<T> {
  fetchGitHub: (signal: AbortSignal) => Promise<T>;
  fetchCnb?: (signal: AbortSignal) => Promise<T>;
  getVersion: (value: T) => string;
  /** Retained for caller compatibility; symmetric discovery waits up to `freshnessWaitMs` for the second source. */
  currentVersion?: string | null;
  /** Caller-initiated cancellation signal. Aborting this rejects immediately. */
  signal?: AbortSignal;
  /** Overall discovery deadline (ms). Reaching this deadline preserves an already-received valid candidate. */
  timeoutMs?: number;
  /** Wait window (ms) for the second source after the first succeeds (default 1500ms). */
  freshnessWaitMs?: number;
}

export interface RaceReleaseDiscoveryResult<T> {
  readonly value: T;
  readonly source: "github" | "cnb";
}

export interface LatestReleaseFetchOptions {
  fetch?: typeof fetch;
  /** Caller-initiated cancellation signal. */
  signal?: AbortSignal;
  /** Overall discovery deadline (ms); never discards an already-received valid candidate. */
  timeoutMs?: number;
  /** Current installed SemVer (retained for compatibility). */
  currentVersion?: string | null;
  /** Target GitHub repository (`owner/repo`). Non-official repos disable CNB unless `cnbMirror` is set. */
  githubRepo?: string;
  /** Explicit CNB mirror configuration, or `false` to disable CNB completely. */
  cnbMirror?: CnbMirrorOptions | false;
  /** Custom GitHub branch fetcher (e.g. gh CLI + HTTP fallback) for the GitHub side of the race. */
  fetchGitHub?: (signal: AbortSignal) => Promise<CodexhostLatestRelease>;
  /** Custom CNB branch fetcher (primarily for tests / caller injection). */
  fetchCnb?: (signal: AbortSignal) => Promise<CodexhostLatestRelease>;
  etag?: string | null;
  cachedRelease?: CodexhostLatestRelease | null;
  onEtag?(etag: string | null): void;
  /** Wait window (ms) for the second source after the first succeeds (default 1500ms). */
  freshnessWaitMs?: number;
}

export function parseCnbReleaseManifest(
  value: unknown,
  options: CnbReleaseParseOptions = {},
): CodexhostLatestRelease {
  return parseReleaseManifest(value, {
    primarySource: "cnb",
    ...(options.cnbRepo ? { cnbRepo: options.cnbRepo } : {}),
    ...(options.githubRepo ? { githubRepo: options.githubRepo } : {}),
  });
}

export async function fetchLatestCnbRelease(
  options: CnbReleaseFetchOptions = {},
): Promise<CodexhostLatestRelease> {
  const cnbRepo = validateRepoSlug(options.cnbRepo ?? OFFICIAL_CNB_REPO, "CNB repository");
  const manifestUrl = options.manifestUrl ?? cnbLatestManifestUrl(cnbRepo);
  const { status, payload } = await fetchManifestJson(manifestUrl, {
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    policy: "cnb",
    label: "CNB latest release manifest",
  });
  if (status < 200 || status >= 300) {
    throw new Error(`CNB latest release manifest request failed with HTTP ${status}`);
  }
  return parseCnbReleaseManifest(payload, {
    cnbRepo,
    ...(options.githubRepo ? { githubRepo: options.githubRepo } : {}),
  });
}

export function attachMirrorDownloadCandidates(
  release: CodexhostLatestRelease,
  options: {
    githubRepo: string;
    cnbRepo: string;
    excludeAssetNames?: ReadonlySet<string>;
  },
): CodexhostLatestRelease {
  const tagName = release.tagName ?? `v${release.version}`;
  const assets = release.assets.map((asset) => {
    if (options.excludeAssetNames?.has(asset.name)) {
      if (!asset.alternateDownloadUrls?.length) return asset;
      const { alternateDownloadUrls: _removed, ...withoutAlternates } = asset;
      return Object.freeze(withoutAlternates);
    }
    const expectedGitHub = githubAssetDownloadUrl(options.githubRepo, tagName, asset.name);
    const expectedCnb = cnbAssetDownloadUrl(options.cnbRepo, tagName, asset.name);
    const alternates = new Set<string>(asset.alternateDownloadUrls ?? []);
    if (asset.downloadUrl === expectedGitHub) {
      alternates.add(expectedCnb);
    } else if (asset.downloadUrl === expectedCnb) {
      alternates.add(expectedGitHub);
    }
    alternates.delete(asset.downloadUrl);
    if (alternates.size === 0) return asset;
    return Object.freeze({
      ...asset,
      alternateDownloadUrls: Object.freeze([...alternates]),
    });
  });
  return Object.freeze({
    ...release,
    assets: Object.freeze(assets),
  });
}

function linkAbortSignal(parent: AbortSignal | undefined, child: AbortController): () => void {
  if (!parent) return () => undefined;
  if (parent.aborted) {
    child.abort(parent.reason);
    return () => undefined;
  }
  const onAbort = (): void => {
    child.abort(parent.reason);
  };
  parent.addEventListener("abort", onAbort, { once: true });
  return () => {
    parent.removeEventListener("abort", onAbort);
  };
}

function normalizeOptionalSemver(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim().replace(/^v/u, "");
  return SEMVER_PATTERN.test(trimmed) ? trimmed : null;
}

function isTimeoutReason(reason: unknown): boolean {
  return (
    typeof reason === "object" &&
    reason !== null &&
    "name" in reason &&
    (reason as { name?: unknown }).name === "TimeoutError"
  );
}

function createTimeoutError(timeoutMs: number): Error {
  return new DOMException(`Release discovery timed out after ${timeoutMs}ms`, "TimeoutError");
}

/**
 * Symmetrically races GitHub and CNB release discovery:
 * - Whichever source succeeds first, waits up to `freshnessWaitMs` for the other source
 *   to settle so `check()` and `start()` converge to the highest SemVer across both sources
 *   (breaking ties in favor of GitHub).
 * - Failure or timeout of either source falls back seamlessly to the other.
 * - Distinguishes overall `timeoutMs` (and `TimeoutError` signals) from user cancellation:
 *   an already-received valid candidate is returned if the deadline expires while waiting
 *   for the second source, whereas user cancellation always rejects immediately.
 */
export async function raceReleaseDiscoveryDetailed<T>(
  options: RaceReleaseDiscoveryOptions<T>,
): Promise<RaceReleaseDiscoveryResult<T>> {
  options.signal?.throwIfAborted();
  const githubController = new AbortController();
  const unlinkGitHub = linkAbortSignal(options.signal, githubController);
  const cnbController = options.fetchCnb ? new AbortController() : null;
  const unlinkCnb = cnbController
    ? linkAbortSignal(options.signal, cnbController)
    : () => undefined;

  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  let deadlineError: Error | null = null;
  const onDeadlineListeners: Array<() => void> = [];

  if (options.timeoutMs !== undefined && Number.isFinite(options.timeoutMs)) {
    const ms = Math.max(1, options.timeoutMs);
    deadlineTimer = setTimeout(() => {
      deadlineError = createTimeoutError(ms);
      githubController.abort(deadlineError);
      cnbController?.abort(deadlineError);
      for (const listener of onDeadlineListeners.splice(0)) listener();
    }, ms);
    deadlineTimer.unref?.();
  }

  const isUserAborted = (): boolean =>
    Boolean(options.signal?.aborted && !isTimeoutReason(options.signal.reason));

  const isTimedOut = (): boolean =>
    Boolean(
      deadlineError !== null || (options.signal?.aborted && isTimeoutReason(options.signal.reason)),
    );

  const cleanupTimersAndLinks = (): void => {
    if (deadlineTimer !== undefined) {
      clearTimeout(deadlineTimer);
      deadlineTimer = undefined;
    }
    unlinkGitHub();
    unlinkCnb();
  };

  if (!options.fetchCnb || !cnbController) {
    try {
      const value = await options.fetchGitHub(githubController.signal);
      return { value, source: "github" };
    } finally {
      cleanupTimersAndLinks();
    }
  }

  const freshnessWaitMs = Math.max(0, options.freshnessWaitMs ?? DEFAULT_FRESHNESS_WAIT_MS);

  type Outcome = { ok: true; value: T } | { ok: false; error: unknown };
  const settle = (promise: Promise<T>): Promise<Outcome> =>
    promise.then(
      (value): Outcome => ({ ok: true, value }),
      (error): Outcome => ({ ok: false, error }),
    );

  const githubPromise = settle(
    Promise.resolve().then(() => options.fetchGitHub(githubController.signal)),
  );
  const cnbPromise = settle(Promise.resolve().then(() => options.fetchCnb!(cnbController.signal)));

  let freshnessTimer: ReturnType<typeof setTimeout> | undefined;
  const cleanup = (): void => {
    if (freshnessTimer !== undefined) {
      clearTimeout(freshnessTimer);
      freshnessTimer = undefined;
    }
    cleanupTimersAndLinks();
  };

  const pickBest = (ghValue: T, cnbValue: T): RaceReleaseDiscoveryResult<T> => {
    const ghVersion = normalizeOptionalSemver(options.getVersion(ghValue));
    const cnbVersion = normalizeOptionalSemver(options.getVersion(cnbValue));
    if (ghVersion !== null && cnbVersion !== null) {
      return compareSemanticVersions(ghVersion, cnbVersion) >= 0
        ? { value: ghValue, source: "github" }
        : { value: cnbValue, source: "cnb" };
    }
    return { value: ghValue, source: "github" };
  };

  try {
    const first = await Promise.race([
      githubPromise.then((outcome) => ({ source: "github" as const, outcome })),
      cnbPromise.then((outcome) => ({ source: "cnb" as const, outcome })),
    ]);

    if (!first.outcome.ok) {
      const otherController = first.source === "github" ? cnbController : githubController;
      const otherPromise = first.source === "github" ? cnbPromise : githubPromise;
      const otherSource = first.source === "github" ? ("cnb" as const) : ("github" as const);
      if (isUserAborted()) {
        otherController.abort(options.signal?.reason);
        throw options.signal?.reason ?? first.outcome.error;
      }
      const otherOutcome = await otherPromise;
      if (otherOutcome.ok) {
        return {
          value: otherOutcome.value,
          source: otherSource,
        };
      }
      if (isUserAborted()) {
        throw options.signal?.reason ?? first.outcome.error;
      }
      throw first.source === "github" ? first.outcome.error : otherOutcome.error;
    }

    const firstValue = first.outcome.value;
    const otherController = first.source === "github" ? cnbController : githubController;
    const otherPromise = first.source === "github" ? cnbPromise : githubPromise;

    if (freshnessWaitMs === 0 || isTimedOut()) {
      otherController.abort();
      return {
        value: firstValue,
        source: first.source,
      };
    }

    const waitSecond = await new Promise<
      | { kind: "settled"; outcome: Outcome }
      | { kind: "timeout" }
      | { kind: "user-abort"; reason: unknown }
    >((resolve) => {
      let done = false;
      const finish = (
        result:
          | { kind: "settled"; outcome: Outcome }
          | { kind: "timeout" }
          | { kind: "user-abort"; reason: unknown },
      ): void => {
        if (done) return;
        done = true;
        if (freshnessTimer !== undefined) {
          clearTimeout(freshnessTimer);
          freshnessTimer = undefined;
        }
        options.signal?.removeEventListener("abort", onSignalAbort);
        resolve(result);
      };

      const onSignalAbort = (): void => {
        if (isTimeoutReason(options.signal?.reason)) {
          finish({ kind: "timeout" });
        } else {
          finish({ kind: "user-abort", reason: options.signal?.reason });
        }
      };

      if (options.signal?.aborted) {
        onSignalAbort();
        return;
      }
      options.signal?.addEventListener("abort", onSignalAbort, { once: true });
      onDeadlineListeners.push(() => finish({ kind: "timeout" }));

      freshnessTimer = setTimeout(() => {
        finish({ kind: "timeout" });
      }, freshnessWaitMs);
      freshnessTimer.unref?.();

      void otherPromise.then((outcome) => {
        finish({ kind: "settled", outcome });
      });
    });

    if (waitSecond.kind === "user-abort") {
      otherController.abort(waitSecond.reason);
      throw waitSecond.reason ?? new DOMException("Aborted", "AbortError");
    }

    if (waitSecond.kind === "timeout") {
      const timeoutErr =
        deadlineError ??
        (options.signal?.aborted ? options.signal.reason : undefined) ??
        createTimeoutError(freshnessWaitMs);
      otherController.abort(timeoutErr);
      return {
        value: firstValue,
        source: first.source,
      };
    }

    if (waitSecond.outcome.ok) {
      return first.source === "github"
        ? pickBest(firstValue, waitSecond.outcome.value)
        : pickBest(waitSecond.outcome.value, firstValue);
    }

    if (isUserAborted()) {
      throw options.signal?.reason ?? waitSecond.outcome.error;
    }

    return {
      value: firstValue,
      source: first.source,
    };
  } finally {
    cleanup();
  }
}

export async function raceReleaseDiscovery<T>(options: RaceReleaseDiscoveryOptions<T>): Promise<T> {
  const result = await raceReleaseDiscoveryDetailed(options);
  return result.value;
}

export async function fetchLatestRelease(
  options: LatestReleaseFetchOptions = {},
): Promise<CodexhostLatestRelease> {
  const githubRepo = validateRepoSlug(
    options.githubRepo ?? OFFICIAL_GITHUB_REPO,
    "GitHub repository",
  );
  const cnbEnabled =
    options.cnbMirror === false
      ? false
      : options.cnbMirror !== undefined
        ? true
        : githubRepo === OFFICIAL_GITHUB_REPO;

  const cnbRepo = cnbEnabled
    ? validateRepoSlug(
        options.cnbMirror && options.cnbMirror.repo ? options.cnbMirror.repo : OFFICIAL_CNB_REPO,
        "CNB repository",
      )
    : null;

  let githubCandidate: CodexhostLatestRelease | null = null;
  let cnbCandidate: CodexhostLatestRelease | null = null;

  const fetchGitHub = async (githubSignal: AbortSignal): Promise<CodexhostLatestRelease> => {
    const release = options.fetchGitHub
      ? await options.fetchGitHub(githubSignal)
      : githubRepo === OFFICIAL_GITHUB_REPO
        ? await fetchLatestGitHubManifestRelease({
            ...(options.fetch ? { fetch: options.fetch } : {}),
            signal: githubSignal,
            githubRepo,
            cnbRepo,
          })
        : await fetchLatestGitHubRelease({
            ...(options.fetch ? { fetch: options.fetch } : {}),
            signal: githubSignal,
            githubRepo,
            ...(options.etag !== undefined ? { etag: options.etag } : {}),
            ...(options.cachedRelease !== undefined
              ? { cachedRelease: options.cachedRelease }
              : {}),
            ...(options.onEtag ? { onEtag: options.onEtag } : {}),
          });
    githubCandidate = release;
    return release;
  };

  if (!cnbEnabled || cnbRepo === null) {
    const result = await raceReleaseDiscoveryDetailed({
      fetchGitHub,
      getVersion: (release) => release.version,
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    });
    return Object.freeze({
      ...result.value,
      discoverySource: result.source,
    });
  }

  const cnbManifestUrl =
    options.cnbMirror && options.cnbMirror.manifestUrl
      ? options.cnbMirror.manifestUrl
      : cnbLatestManifestUrl(cnbRepo);

  const fetchCnb = async (cnbSignal: AbortSignal): Promise<CodexhostLatestRelease> => {
    const release = options.fetchCnb
      ? await options.fetchCnb(cnbSignal)
      : await fetchLatestCnbRelease({
          ...(options.fetch ? { fetch: options.fetch } : {}),
          signal: cnbSignal,
          cnbRepo,
          githubRepo,
          manifestUrl: cnbManifestUrl,
        });
    cnbCandidate = release;
    return release;
  };

  const result = await raceReleaseDiscoveryDetailed({
    fetchGitHub,
    fetchCnb,
    getVersion: (release) => release.version,
    ...(options.currentVersion !== undefined ? { currentVersion: options.currentVersion } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.freshnessWaitMs !== undefined ? { freshnessWaitMs: options.freshnessWaitMs } : {}),
  });

  const conflictingAssetNames = new Set<string>();
  const ghResolved = githubCandidate as CodexhostLatestRelease | null;
  const cnbResolved = cnbCandidate as CodexhostLatestRelease | null;
  if (ghResolved && cnbResolved && ghResolved.version === cnbResolved.version) {
    const cnbDigests = new Map<string, string>();
    for (const asset of cnbResolved.assets) {
      if (asset.digest) cnbDigests.set(asset.name, asset.digest);
    }
    for (const asset of ghResolved.assets) {
      const otherDigest = cnbDigests.get(asset.name);
      if (asset.digest && otherDigest && asset.digest !== otherDigest) {
        conflictingAssetNames.add(asset.name);
      }
    }
  }

  const enriched = attachMirrorDownloadCandidates(result.value, {
    githubRepo,
    cnbRepo,
    ...(conflictingAssetNames.size > 0 ? { excludeAssetNames: conflictingAssetNames } : {}),
  });
  return Object.freeze({
    ...enriched,
    discoverySource: result.source,
  });
}
