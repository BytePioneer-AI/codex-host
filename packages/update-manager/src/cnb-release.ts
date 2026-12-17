import {
  CODEXHOST_CNB_LATEST_MANIFEST_URL,
  CODEXHOST_R2_LATEST_MANIFEST_URL,
  OFFICIAL_CNB_REPO,
  OFFICIAL_GITHUB_REPO,
  OFFICIAL_R2_MIRROR_ORIGIN,
  cnbAssetDownloadUrl,
  cnbLatestManifestUrl,
  compareSemanticVersions,
  fetchLatestGitHubRelease,
  githubAssetDownloadUrl,
  githubReleaseNotesUrl,
  r2AssetDownloadUrl,
  r2LatestManifestUrl,
  validateRepoSlug,
  type CodexhostLatestRelease,
} from "./github-release.js";
import {
  fetchLatestGitHubManifestRelease,
  fetchManifestJson,
  parseReleaseManifest,
} from "./release-manifest.js";
import { formatUpdateError } from "./error-format.js";
import { SEMVER_PATTERN } from "./status.js";

export {
  CODEXHOST_CNB_LATEST_MANIFEST_URL,
  CODEXHOST_R2_LATEST_MANIFEST_URL,
  OFFICIAL_CNB_REPO,
  OFFICIAL_GITHUB_REPO,
  OFFICIAL_R2_MIRROR_ORIGIN,
  cnbAssetDownloadUrl,
  cnbLatestManifestUrl,
  githubAssetDownloadUrl,
  githubReleaseNotesUrl,
  r2AssetDownloadUrl,
  r2LatestManifestUrl,
  validateRepoSlug,
};

const DEFAULT_FRESHNESS_WAIT_MS = 1_500;

export type ReleaseDiscoverySource = "github" | "cnb" | "r2";

export interface CnbMirrorOptions {
  /** CNB repository slug (`owner/repo`). Defaults to `BytePioneer-AI/codex-host`. */
  repo?: string;
  /** Override manifest URL (must still satisfy the CNB HTTPS host allowlist). */
  manifestUrl?: string;
}

export interface R2MirrorOptions {
  /** Override manifest URL (must still satisfy the R2 HTTPS host allowlist). */
  manifestUrl?: string;
}

export interface CnbReleaseParseOptions {
  cnbRepo?: string;
  githubRepo?: string;
  r2Mirror?: boolean;
}

export interface CnbReleaseFetchOptions extends CnbReleaseParseOptions {
  fetch?: typeof fetch;
  signal?: AbortSignal;
  manifestUrl?: string;
}

export interface R2ReleaseFetchOptions {
  fetch?: typeof fetch;
  signal?: AbortSignal;
  manifestUrl?: string;
  githubRepo?: string;
  cnbRepo?: string | null;
}

export interface RaceReleaseDiscoveryOptions<T> {
  fetchGitHub: (signal: AbortSignal) => Promise<T>;
  fetchCnb?: (signal: AbortSignal) => Promise<T>;
  fetchR2?: (signal: AbortSignal) => Promise<T>;
  getVersion: (value: T) => string;
  /** Retained for caller compatibility; symmetric discovery waits up to `freshnessWaitMs` for remaining sources. */
  currentVersion?: string | null;
  /** Caller-initiated cancellation signal. Aborting this rejects immediately. */
  signal?: AbortSignal;
  /** Overall discovery deadline (ms). Reaching this deadline preserves an already-received valid candidate. */
  timeoutMs?: number;
  /** Wait window (ms) for remaining sources after the first succeeds (default 1500ms). */
  freshnessWaitMs?: number;
}

export interface RaceReleaseDiscoveryResult<T> {
  readonly value: T;
  readonly source: ReleaseDiscoverySource;
}

export interface LatestReleaseFetchOptions {
  fetch?: typeof fetch;
  /** Caller-initiated cancellation signal. */
  signal?: AbortSignal;
  /** Overall discovery deadline (ms); never discards an already-received valid candidate. */
  timeoutMs?: number;
  /** Current installed SemVer (retained for compatibility). */
  currentVersion?: string | null;
  /** Target GitHub repository (`owner/repo`). Non-official repos disable CNB and R2 mirrors. */
  githubRepo?: string;
  /** Explicit CNB mirror configuration, or `false` to disable CNB completely. */
  cnbMirror?: CnbMirrorOptions | false;
  /** Explicit R2 mirror configuration (official repo only), or `false` to disable R2 completely. */
  r2Mirror?: R2MirrorOptions | false;
  /** Custom GitHub branch fetcher (e.g. gh CLI + HTTP fallback) for the GitHub side of the race. */
  fetchGitHub?: (signal: AbortSignal) => Promise<CodexhostLatestRelease>;
  /** Custom CNB branch fetcher (primarily for tests / caller injection). */
  fetchCnb?: (signal: AbortSignal) => Promise<CodexhostLatestRelease>;
  /** Custom R2 branch fetcher (primarily for tests / caller injection). */
  fetchR2?: (signal: AbortSignal) => Promise<CodexhostLatestRelease>;
  etag?: string | null;
  cachedRelease?: CodexhostLatestRelease | null;
  onEtag?(etag: string | null): void;
  /** Wait window (ms) for remaining sources after the first succeeds (default 1500ms). */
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
    ...(options.r2Mirror !== undefined ? { r2Mirror: options.r2Mirror } : {}),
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
    ...(options.r2Mirror !== undefined ? { r2Mirror: options.r2Mirror } : {}),
  });
}

export async function fetchLatestR2Release(
  options: R2ReleaseFetchOptions = {},
): Promise<CodexhostLatestRelease> {
  const githubRepo = validateRepoSlug(
    options.githubRepo ?? OFFICIAL_GITHUB_REPO,
    "GitHub repository",
  );
  if (githubRepo !== OFFICIAL_GITHUB_REPO) {
    throw new Error("R2 mirror is only supported for the official codexhost repository");
  }
  const manifestUrl = options.manifestUrl ?? CODEXHOST_R2_LATEST_MANIFEST_URL;
  const { status, payload } = await fetchManifestJson(manifestUrl, {
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    policy: "r2",
    label: "R2 latest release manifest",
  });
  if (status < 200 || status >= 300) {
    throw new Error(`R2 latest release manifest request failed with HTTP ${status}`);
  }
  return parseReleaseManifest(payload, {
    primarySource: "r2",
    githubRepo,
    ...(options.cnbRepo !== undefined ? { cnbRepo: options.cnbRepo } : {}),
    r2Mirror: true,
  });
}

export function attachMirrorDownloadCandidates(
  release: CodexhostLatestRelease,
  options: {
    githubRepo: string;
    cnbRepo?: string | null;
    r2Mirror?: boolean;
    excludeAssetNames?: ReadonlySet<string>;
  },
): CodexhostLatestRelease {
  const tagName = release.tagName ?? `v${release.version}`;
  const r2Enabled = options.githubRepo === OFFICIAL_GITHUB_REPO && options.r2Mirror !== false;
  const assets = release.assets.map((asset) => {
    if (options.excludeAssetNames?.has(asset.name)) {
      if (!asset.alternateDownloadUrls?.length) return asset;
      const { alternateDownloadUrls: _removed, ...withoutAlternates } = asset;
      return Object.freeze(withoutAlternates);
    }
    const expectedGitHub = githubAssetDownloadUrl(options.githubRepo, tagName, asset.name);
    const expectedCnb = options.cnbRepo
      ? cnbAssetDownloadUrl(options.cnbRepo, tagName, asset.name)
      : null;
    const expectedR2 = r2Enabled ? r2AssetDownloadUrl(tagName, asset.name) : null;
    const knownUrls = [expectedR2, expectedCnb, expectedGitHub].filter(
      (url): url is string => url !== null,
    );
    const alternates = new Set<string>(asset.alternateDownloadUrls ?? []);
    if (knownUrls.includes(asset.downloadUrl)) {
      for (const candidate of knownUrls) {
        alternates.add(candidate);
      }
    }
    if (!r2Enabled && expectedR2 === null) {
      for (const url of [...alternates]) {
        if (url.startsWith(`${OFFICIAL_R2_MIRROR_ORIGIN}/`)) {
          alternates.delete(url);
        }
      }
    }
    alternates.delete(asset.downloadUrl);
    if (alternates.size === 0) {
      if (!asset.alternateDownloadUrls?.length) return asset;
      const { alternateDownloadUrls: _removed, ...withoutAlternates } = asset;
      return Object.freeze(withoutAlternates);
    }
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

const SOURCE_TIEBREAK_RANK: Readonly<Record<ReleaseDiscoverySource, number>> = {
  github: 2,
  r2: 1,
  cnb: 0,
};

const RELEASE_DISCOVERY_SOURCE_ORDER: readonly ReleaseDiscoverySource[] = ["github", "cnb", "r2"];
const RELEASE_DISCOVERY_SOURCE_LABELS: Readonly<Record<ReleaseDiscoverySource, string>> = {
  github: "GitHub",
  cnb: "CNB",
  r2: "R2",
};

function combineReleaseDiscoveryErrors(
  errors: ReadonlyMap<ReleaseDiscoverySource, unknown>,
  fallback: unknown,
): unknown {
  if (errors.size <= 1) return errors.get("github") ?? fallback;
  const perSourceMax = errors.size >= 3 ? 140 : 210;
  const parts: string[] = [];
  for (const source of RELEASE_DISCOVERY_SOURCE_ORDER) {
    if (!errors.has(source)) continue;
    const summary = formatUpdateError(errors.get(source), {
      maxLength: perSourceMax,
      fallback: "request failed",
    });
    parts.push(`${RELEASE_DISCOVERY_SOURCE_LABELS[source]}: ${summary}`);
  }
  if (parts.length === 0) return errors.get("github") ?? fallback;
  return new Error(
    formatUpdateError(`Release check failed across all sources (${parts.join("; ")})`),
  );
}

/**
 * Symmetrically races GitHub, CNB, and R2 release discovery:
 * - Whichever source succeeds first, waits up to `freshnessWaitMs` for remaining sources
 *   to settle so `check()` and `start()` converge to the highest SemVer across all sources
 *   (breaking ties in favor of GitHub, then R2, then CNB).
 * - Failure or timeout of any source falls back seamlessly to the surviving sources.
 * - Distinguishes overall `timeoutMs` (and `TimeoutError` signals) from user cancellation:
 *   an already-received valid candidate is returned if the deadline expires while waiting
 *   for remaining sources, whereas user cancellation always rejects immediately.
 */
export async function raceReleaseDiscoveryDetailed<T>(
  options: RaceReleaseDiscoveryOptions<T>,
): Promise<RaceReleaseDiscoveryResult<T>> {
  options.signal?.throwIfAborted();

  const branches: Array<{
    source: ReleaseDiscoverySource;
    fetcher: (signal: AbortSignal) => Promise<T>;
  }> = [{ source: "github", fetcher: options.fetchGitHub }];
  if (options.fetchCnb) branches.push({ source: "cnb", fetcher: options.fetchCnb });
  if (options.fetchR2) branches.push({ source: "r2", fetcher: options.fetchR2 });

  const controllers = branches.map(() => new AbortController());
  const unlinks = controllers.map((controller) => linkAbortSignal(options.signal, controller));

  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  let deadlineError: Error | null = null;
  let onDeadline: (() => void) | undefined;

  const abortAll = (reason?: unknown): void => {
    for (const controller of controllers) controller.abort(reason);
  };

  if (options.timeoutMs !== undefined && Number.isFinite(options.timeoutMs)) {
    const ms = Math.max(1, options.timeoutMs);
    deadlineTimer = setTimeout(() => {
      deadlineError = createTimeoutError(ms);
      abortAll(deadlineError);
      onDeadline?.();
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
    for (const unlink of unlinks) unlink();
  };

  if (branches.length === 1) {
    try {
      const value = await branches[0]!.fetcher(controllers[0]!.signal);
      return { value, source: "github" };
    } finally {
      cleanupTimersAndLinks();
    }
  }

  const freshnessWaitMs = Math.max(0, options.freshnessWaitMs ?? DEFAULT_FRESHNESS_WAIT_MS);

  const pickBest = (
    candidates: readonly RaceReleaseDiscoveryResult<T>[],
  ): RaceReleaseDiscoveryResult<T> => {
    let best = candidates[0]!;
    let bestVersion = normalizeOptionalSemver(options.getVersion(best.value));
    for (let index = 1; index < candidates.length; index += 1) {
      const candidate = candidates[index]!;
      const candidateVersion = normalizeOptionalSemver(options.getVersion(candidate.value));
      if (bestVersion !== null && candidateVersion !== null) {
        const cmp = compareSemanticVersions(candidateVersion, bestVersion);
        if (
          cmp > 0 ||
          (cmp === 0 && SOURCE_TIEBREAK_RANK[candidate.source] > SOURCE_TIEBREAK_RANK[best.source])
        ) {
          best = candidate;
          bestVersion = candidateVersion;
        }
      } else if (candidateVersion !== null && bestVersion === null) {
        best = candidate;
        bestVersion = candidateVersion;
      } else if (
        bestVersion === null &&
        candidateVersion === null &&
        SOURCE_TIEBREAK_RANK[candidate.source] > SOURCE_TIEBREAK_RANK[best.source]
      ) {
        best = candidate;
      }
    }
    return best;
  };

  let freshnessTimer: ReturnType<typeof setTimeout> | undefined;
  let settled = false;
  const successes: RaceReleaseDiscoveryResult<T>[] = [];
  const errors = new Map<ReleaseDiscoverySource, unknown>();
  let pendingCount = branches.length;

  try {
    return await new Promise<RaceReleaseDiscoveryResult<T>>((resolve, reject) => {
      const clearFreshness = (): void => {
        if (freshnessTimer !== undefined) {
          clearTimeout(freshnessTimer);
          freshnessTimer = undefined;
        }
      };

      const resolveOnce = (result: RaceReleaseDiscoveryResult<T>): void => {
        if (settled) return;
        settled = true;
        clearFreshness();
        options.signal?.removeEventListener("abort", onParentAbort);
        resolve(result);
      };

      const rejectOnce = (error: unknown): void => {
        if (settled) return;
        settled = true;
        clearFreshness();
        options.signal?.removeEventListener("abort", onParentAbort);
        reject(error);
      };

      const finishOnTimeout = (): void => {
        if (settled || successes.length === 0) return;
        const timeoutErr =
          deadlineError ??
          (options.signal?.aborted ? options.signal.reason : undefined) ??
          createTimeoutError(freshnessWaitMs);
        abortAll(timeoutErr);
        resolveOnce(pickBest(successes));
      };

      onDeadline = finishOnTimeout;

      const onParentAbort = (): void => {
        if (settled) return;
        if (isTimeoutReason(options.signal?.reason)) {
          finishOnTimeout();
          return;
        }
        abortAll(options.signal?.reason);
        rejectOnce(options.signal?.reason ?? new DOMException("Aborted", "AbortError"));
      };

      if (options.signal?.aborted) {
        onParentAbort();
        return;
      }
      options.signal?.addEventListener("abort", onParentAbort, { once: true });

      branches.forEach((branch, index) => {
        const controller = controllers[index]!;
        void Promise.resolve()
          .then(() => branch.fetcher(controller.signal))
          .then(
            (value) => {
              if (settled) return;
              pendingCount -= 1;
              successes.push({ value, source: branch.source });
              if (pendingCount === 0 || freshnessWaitMs === 0 || isTimedOut()) {
                if (pendingCount > 0) abortAll();
                resolveOnce(pickBest(successes));
                return;
              }
              if (freshnessTimer === undefined) {
                freshnessTimer = setTimeout(() => {
                  finishOnTimeout();
                }, freshnessWaitMs);
                freshnessTimer.unref?.();
              }
            },
            (error) => {
              if (settled) return;
              pendingCount -= 1;
              errors.set(branch.source, error);
              if (pendingCount === 0) {
                if (successes.length > 0) {
                  if (isUserAborted()) {
                    rejectOnce(options.signal?.reason ?? error);
                    return;
                  }
                  resolveOnce(pickBest(successes));
                  return;
                }
                if (isUserAborted()) {
                  rejectOnce(options.signal?.reason ?? error);
                  return;
                }
                rejectOnce(combineReleaseDiscoveryErrors(errors, error));
              }
            },
          );
      });
    });
  } finally {
    if (freshnessTimer !== undefined) {
      clearTimeout(freshnessTimer);
      freshnessTimer = undefined;
    }
    cleanupTimersAndLinks();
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

  const r2Enabled = githubRepo === OFFICIAL_GITHUB_REPO && options.r2Mirror !== false;

  let githubCandidate: CodexhostLatestRelease | null = null;
  let cnbCandidate: CodexhostLatestRelease | null = null;
  let r2Candidate: CodexhostLatestRelease | null = null;

  const fetchGitHub = async (githubSignal: AbortSignal): Promise<CodexhostLatestRelease> => {
    const release = options.fetchGitHub
      ? await options.fetchGitHub(githubSignal)
      : githubRepo === OFFICIAL_GITHUB_REPO
        ? await fetchLatestGitHubManifestRelease({
            ...(options.fetch ? { fetch: options.fetch } : {}),
            signal: githubSignal,
            githubRepo,
            cnbRepo,
            r2Mirror: r2Enabled,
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

  if (!cnbEnabled && !r2Enabled) {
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
    cnbEnabled && cnbRepo !== null
      ? options.cnbMirror && options.cnbMirror.manifestUrl
        ? options.cnbMirror.manifestUrl
        : cnbLatestManifestUrl(cnbRepo)
      : null;

  const fetchCnb =
    cnbEnabled && cnbRepo !== null && cnbManifestUrl !== null
      ? async (cnbSignal: AbortSignal): Promise<CodexhostLatestRelease> => {
          const release = options.fetchCnb
            ? await options.fetchCnb(cnbSignal)
            : await fetchLatestCnbRelease({
                ...(options.fetch ? { fetch: options.fetch } : {}),
                signal: cnbSignal,
                cnbRepo,
                githubRepo,
                r2Mirror: r2Enabled,
                manifestUrl: cnbManifestUrl,
              });
          cnbCandidate = release;
          return release;
        }
      : undefined;

  const r2ManifestUrl =
    r2Enabled && options.r2Mirror && options.r2Mirror.manifestUrl
      ? options.r2Mirror.manifestUrl
      : CODEXHOST_R2_LATEST_MANIFEST_URL;

  const fetchR2 = r2Enabled
    ? async (r2Signal: AbortSignal): Promise<CodexhostLatestRelease> => {
        const release = options.fetchR2
          ? await options.fetchR2(r2Signal)
          : await fetchLatestR2Release({
              ...(options.fetch ? { fetch: options.fetch } : {}),
              signal: r2Signal,
              githubRepo,
              cnbRepo,
              manifestUrl: r2ManifestUrl,
            });
        r2Candidate = release;
        return release;
      }
    : undefined;

  const result = await raceReleaseDiscoveryDetailed({
    fetchGitHub,
    ...(fetchCnb ? { fetchCnb } : {}),
    ...(fetchR2 ? { fetchR2 } : {}),
    getVersion: (release) => release.version,
    ...(options.currentVersion !== undefined ? { currentVersion: options.currentVersion } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.freshnessWaitMs !== undefined ? { freshnessWaitMs: options.freshnessWaitMs } : {}),
  });

  const conflictingAssetNames = new Set<string>();
  const resolvedCandidates: CodexhostLatestRelease[] = [];
  if (githubCandidate) resolvedCandidates.push(githubCandidate);
  if (cnbCandidate) resolvedCandidates.push(cnbCandidate);
  if (r2Candidate) resolvedCandidates.push(r2Candidate);
  const sameVersionCandidates = resolvedCandidates.filter(
    (candidate) => candidate.version === result.value.version,
  );
  if (sameVersionCandidates.length >= 2) {
    const digestsByAsset = new Map<string, Set<string>>();
    for (const candidate of sameVersionCandidates) {
      for (const asset of candidate.assets) {
        if (!asset.digest) continue;
        let digests = digestsByAsset.get(asset.name);
        if (!digests) {
          digests = new Set<string>();
          digestsByAsset.set(asset.name, digests);
        }
        digests.add(asset.digest);
      }
    }
    for (const [assetName, digests] of digestsByAsset) {
      if (digests.size > 1) {
        conflictingAssetNames.add(assetName);
      }
    }
  }

  const enriched = attachMirrorDownloadCandidates(result.value, {
    githubRepo,
    cnbRepo,
    r2Mirror: r2Enabled,
    ...(conflictingAssetNames.size > 0 ? { excludeAssetNames: conflictingAssetNames } : {}),
  });
  return Object.freeze({
    ...enriched,
    discoverySource: result.source,
  });
}
