export type ContributorTier = "core" | "active" | "regular" | "community";

export interface ContributorEntry {
  readonly id: number;
  readonly login: string;
  readonly avatar: string;
  readonly url: string;
  readonly contributions: number;
  readonly prs: number;
  readonly firstTag: string;
  readonly firstTagIndex: number;
  readonly firstDate: string;
  readonly tier: ContributorTier;
}

export interface ContributorReleaseTag {
  readonly index: number;
  readonly name: string;
  readonly date: string;
  readonly newContributors: number;
  readonly totalContributors: number;
  readonly weight: number;
}

export interface ContributorsStats {
  readonly contributors: number;
  readonly prs: number;
  readonly commits: number;
  readonly releases: number;
  readonly firstTag: string;
  readonly latestTag: string;
}

export interface ContributorsDataset {
  readonly stats: ContributorsStats;
  readonly tags: readonly ContributorReleaseTag[];
  readonly contributors: readonly ContributorEntry[];
}

export type EvolutionMilestoneId =
  "init" | "public" | "collab" | "crossPlatform" | "groupChat" | "now";

export interface EvolutionMilestoneSpec {
  readonly id: EvolutionMilestoneId;
  readonly tagName: string | null;
  readonly displayTag: string;
  readonly date: string;
  readonly mobileVisible?: boolean;
}

export const CODEXHOST_EVOLUTION_MILESTONES: readonly EvolutionMilestoneSpec[] = Object.freeze([
  { id: "init", tagName: null, displayTag: "07-26", date: "2026-07-26", mobileVisible: true },
  { id: "public", tagName: "v0.1.0", displayTag: "v0.1.0", date: "2026-08-09" },
  { id: "collab", tagName: "v0.4.0", displayTag: "v0.4.0", date: "2026-08-31" },
  {
    id: "crossPlatform",
    tagName: "v0.18.0",
    displayTag: "v0.18.0",
    date: "2026-11-12",
    mobileVisible: true,
  },
  {
    id: "groupChat",
    tagName: "v0.33.0",
    displayTag: "v0.33.0",
    date: "2026-12-03",
    mobileVisible: true,
  },
  { id: "now", tagName: "__latest__", displayTag: "latest", date: "", mobileVisible: true },
]);

export const CONTRIBUTORS_DATA_URL = "https://dl.chost.dev/contributors.json";

const REMOTE_CONTRIBUTORS_CACHE_TTL_MS = 5 * 60 * 1000;
const REMOTE_CONTRIBUTORS_TIMEOUT_MS = 4500;
const VALID_TIERS = new Set<ContributorTier>(["core", "active", "regular", "community"]);

/** Secondary GitHub accounts belonging to the same maintainer, folded into their primary login. */
const CONTRIBUTOR_LOGIN_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  iruriq: "BytePioneer-AI",
});

export function mergeContributorAliases(dataset: ContributorsDataset): ContributorsDataset {
  const byCanonicalLower = new Map<string, ContributorEntry>();
  const order: string[] = [];
  let mergedAny = false;

  for (const entry of dataset.contributors) {
    const rawLower = entry.login.toLowerCase();
    const canonicalLogin = CONTRIBUTOR_LOGIN_ALIASES[rawLower] ?? entry.login;
    const isAlias = rawLower in CONTRIBUTOR_LOGIN_ALIASES;
    const canonicalLower = canonicalLogin.toLowerCase();
    const existing = byCanonicalLower.get(canonicalLower);

    if (!existing) {
      order.push(canonicalLower);
      if (isAlias) {
        mergedAny = true;
        byCanonicalLower.set(canonicalLower, {
          ...entry,
          login: canonicalLogin,
          url: `https://github.com/${encodeURIComponent(canonicalLogin)}`,
        });
      } else {
        byCanonicalLower.set(canonicalLower, entry);
      }
      continue;
    }

    mergedAny = true;
    const primary = isAlias ? existing : entry;
    const secondary = isAlias ? entry : existing;
    const earlier = primary.firstTagIndex <= secondary.firstTagIndex ? primary : secondary;
    const contributions = primary.contributions + secondary.contributions;
    const prs = primary.prs + secondary.prs;

    byCanonicalLower.set(canonicalLower, {
      id: primary.id,
      login: canonicalLogin,
      avatar: primary.avatar,
      url: primary.url,
      contributions,
      prs,
      firstTag: earlier.firstTag,
      firstTagIndex: earlier.firstTagIndex,
      firstDate: earlier.firstDate,
      tier: deriveTier(contributions, undefined),
    });
  }

  if (!mergedAny) return dataset;

  const mergedContributors = order
    .map((key) => byCanonicalLower.get(key)!)
    .sort(
      (a, b) =>
        b.contributions - a.contributions || b.prs - a.prs || a.firstTagIndex - b.firstTagIndex,
    );

  const newCounts = new Array<number>(dataset.tags.length).fill(0);
  for (const c of mergedContributors) {
    const idx = Math.max(0, Math.min(dataset.tags.length - 1, c.firstTagIndex));
    newCounts[idx] = (newCounts[idx] ?? 0) + 1;
  }

  let runningTotal = 0;
  const mergedTags: ContributorReleaseTag[] = dataset.tags.map((tag, idx) => {
    const added = newCounts[idx] ?? 0;
    runningTotal += added;
    return {
      ...tag,
      newContributors: added,
      totalContributors: runningTotal,
    };
  });

  const removedCount = dataset.contributors.length - mergedContributors.length;
  return {
    stats: {
      ...dataset.stats,
      contributors: Math.max(mergedContributors.length, dataset.stats.contributors - removedCount),
    },
    tags: mergedTags,
    contributors: mergedContributors,
  };
}

interface RemoteContributorsCacheEntry {
  readonly url: string;
  readonly fetchedAt: number;
  readonly data: ContributorsDataset;
}

let remoteContributorsCache: RemoteContributorsCacheEntry | null = null;
let remoteContributorsInFlight: {
  readonly url: string;
  readonly promise: Promise<ContributorsDataset | null>;
} | null = null;

export function getCachedRemoteContributorsData(
  url: string,
  now = Date.now(),
): ContributorsDataset | null {
  if (
    remoteContributorsCache &&
    remoteContributorsCache.url === url &&
    now - remoteContributorsCache.fetchedAt < REMOTE_CONTRIBUTORS_CACHE_TTL_MS
  ) {
    return remoteContributorsCache.data;
  }
  return null;
}

export function clearRemoteContributorsCache(): void {
  remoteContributorsCache = null;
  remoteContributorsInFlight = null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asNonNegativeInt(value: unknown, fallback = 0): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.round(value));
}

function asSafeHttpUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      return parsed.toString();
    }
  } catch {
    return null;
  }
  return null;
}

function deriveTier(contributions: number, rawTier: unknown): ContributorTier {
  if (typeof rawTier === "string" && VALID_TIERS.has(rawTier as ContributorTier)) {
    return rawTier as ContributorTier;
  }
  if (contributions >= 100) return "core";
  if (contributions >= 20) return "active";
  if (contributions >= 5) return "regular";
  return "community";
}

export function parseContributorsPayload(payload: unknown): ContributorsDataset | null {
  if (!isRecord(payload)) return null;
  if (!Array.isArray(payload.tags) || !Array.isArray(payload.contributors)) return null;

  const tags: ContributorReleaseTag[] = [];
  for (let i = 0; i < payload.tags.length; i++) {
    const raw = payload.tags[i];
    if (!isRecord(raw) || typeof raw.name !== "string" || !raw.name.trim()) continue;
    tags.push({
      index: tags.length,
      name: raw.name.trim(),
      date: typeof raw.date === "string" ? raw.date.trim() : "",
      newContributors: asNonNegativeInt(raw.newContributors, 0),
      totalContributors: asNonNegativeInt(raw.totalContributors, 0),
      weight: Math.max(1, asNonNegativeInt(raw.weight, 1)),
    });
  }
  if (tags.length === 0) return null;

  const maxTagIndex = tags.length - 1;
  const contributors: ContributorEntry[] = [];
  const seenLogins = new Set<string>();

  for (const raw of payload.contributors) {
    if (!isRecord(raw) || typeof raw.login !== "string") continue;
    const login = raw.login.trim();
    if (!login) continue;
    const lower = login.toLowerCase();
    if (seenLogins.has(lower)) continue;
    seenLogins.add(lower);

    const contributions = Math.max(1, asNonNegativeInt(raw.contributions, 1));
    const prs = asNonNegativeInt(raw.prs, 0);
    const firstTagIndex = Math.min(maxTagIndex, asNonNegativeInt(raw.firstTagIndex, 0));
    const fallbackTag = tags[firstTagIndex];
    const firstTag =
      typeof raw.firstTag === "string" && raw.firstTag.trim()
        ? raw.firstTag.trim()
        : (fallbackTag?.name ?? tags[0]!.name);
    const firstDate =
      typeof raw.firstDate === "string" && raw.firstDate.trim()
        ? raw.firstDate.trim()
        : (fallbackTag?.date ?? "");
    const url = asSafeHttpUrl(raw.url) ?? `https://github.com/${encodeURIComponent(login)}`;
    const avatar =
      asSafeHttpUrl(raw.avatar) ?? `https://github.com/${encodeURIComponent(login)}.png?size=96`;

    contributors.push({
      id: asNonNegativeInt(raw.id, contributors.length + 1) || contributors.length + 1,
      login,
      avatar,
      url,
      contributions,
      prs,
      firstTag,
      firstTagIndex,
      firstDate,
      tier: deriveTier(contributions, raw.tier),
    });
  }

  if (contributors.length === 0) return null;

  const rawStats = isRecord(payload.stats) ? payload.stats : {};
  const totalCommits = asNonNegativeInt(
    rawStats.commits,
    contributors.reduce((sum, entry) => sum + entry.contributions, 0),
  );
  const totalPrs = asNonNegativeInt(
    rawStats.prs,
    contributors.reduce((sum, entry) => sum + entry.prs, 0),
  );

  return mergeContributorAliases({
    stats: {
      contributors: Math.max(contributors.length, asNonNegativeInt(rawStats.contributors, 0)),
      prs: totalPrs,
      commits: totalCommits,
      releases: Math.max(tags.length, asNonNegativeInt(rawStats.releases, 0)),
      firstTag:
        typeof rawStats.firstTag === "string" && rawStats.firstTag.trim()
          ? rawStats.firstTag.trim()
          : tags[0]!.name,
      latestTag:
        typeof rawStats.latestTag === "string" && rawStats.latestTag.trim()
          ? rawStats.latestTag.trim()
          : tags[maxTagIndex]!.name,
    },
    tags,
    contributors,
  });
}

export function contributorsFingerprint(data: ContributorsDataset): string {
  return [
    data.stats.contributors,
    data.stats.prs,
    data.stats.commits,
    data.stats.releases,
    data.stats.latestTag,
    data.contributors.length,
  ].join(":");
}

export async function fetchRemoteContributorsData(
  url: string,
  signal: AbortSignal,
  fetcher?: typeof fetch,
): Promise<ContributorsDataset | null> {
  if (!fetcher) {
    const cached = getCachedRemoteContributorsData(url);
    if (cached) return cached;
    if (remoteContributorsInFlight && remoteContributorsInFlight.url === url) {
      if (signal.aborted) return null;
      return new Promise<ContributorsDataset | null>((resolve) => {
        const onAbort = (): void => resolve(null);
        signal.addEventListener("abort", onAbort, { once: true });
        void remoteContributorsInFlight!.promise.then((data) => {
          signal.removeEventListener("abort", onAbort);
          resolve(signal.aborted ? null : data);
        });
      });
    }
  }

  const runFetch = fetcher ?? (typeof globalThis.fetch === "function" ? globalThis.fetch : null);
  if (!runFetch || signal.aborted) return null;

  const controller = new AbortController();
  const onParentAbort = (): void => {
    if (fetcher) controller.abort();
  };
  signal.addEventListener("abort", onParentAbort, { once: true });
  const timeout = setTimeout(() => controller.abort(), REMOTE_CONTRIBUTORS_TIMEOUT_MS);

  const task: Promise<ContributorsDataset | null> =
    (async (): Promise<ContributorsDataset | null> => {
      try {
        const response = await runFetch(url, {
          method: "GET",
          headers: { Accept: "application/json" },
          signal: controller.signal,
        });
        if (!response.ok) return null;
        const payload: unknown = await response.json();
        const parsed = parseContributorsPayload(payload);
        if (!parsed) return null;
        if (!fetcher) {
          remoteContributorsCache = { url, fetchedAt: Date.now(), data: parsed };
        }
        return parsed;
      } catch {
        return null;
      }
    })();

  const entry = !fetcher ? { url, promise: task } : null;
  if (entry) {
    remoteContributorsInFlight = entry;
  }
  void task.finally(() => {
    clearTimeout(timeout);
    if (entry && remoteContributorsInFlight === entry) {
      remoteContributorsInFlight = null;
    }
  });

  try {
    const result = await task;
    return signal.aborted ? null : result;
  } finally {
    signal.removeEventListener("abort", onParentAbort);
  }
}
