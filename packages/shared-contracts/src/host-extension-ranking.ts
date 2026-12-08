import type { DesktopExtensionCategory } from "./desktop-extensions.js";
import type { HostExtensionTarget } from "./host-extensions.js";
import type { HostExtensionCatalogEntry } from "./host-extension-management.js";

export const HOST_EXTENSION_MARKETPLACE_SORT_MODES = [
  "recommended",
  "downloads",
  "likes",
  "newest",
  "updated",
] as const;

export type HostExtensionMarketplaceSortMode =
  (typeof HOST_EXTENSION_MARKETPLACE_SORT_MODES)[number];

export const HOST_EXTENSION_FEATURED_LIMIT = 3;

const DAY_MS = 24 * 60 * 60 * 1000;
const NEW_BOOST_WINDOW_DAYS = 10;
const NEW_BOOST_MAX = 0.5;
const UPDATE_BOOST_WINDOW_DAYS = 14;
const UPDATE_BOOST_MAX = 0.15;
const FALLBACK_VELOCITY_DEFAULT_AGE_DAYS = 30;
const TOP_DIVERSITY_WINDOW = 6;
const TOP_DIVERSITY_MAX_PER_GROUP = 2;

const CATEGORY_SEARCH_LABELS: Readonly<Record<DesktopExtensionCategory, readonly string[]>> =
  Object.freeze({
    appearance: ["appearance", "外观主题"],
    interface: ["interface", "界面增强"],
    workflow: ["workflow", "效率与协作"],
    analytics: ["analytics", "数据与统计"],
    integrations: ["integrations", "外部集成"],
    tools: ["tools", "实用工具"],
  });

function parseTimestampMs(raw: string | undefined): number | null {
  if (!raw) return null;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : null;
}

function daysSince(raw: string | undefined, nowMs: number): number | null {
  const timestamp = parseTimestampMs(raw);
  if (timestamp === null) return null;
  return Math.max(0, (nowMs - timestamp) / DAY_MS);
}

/**
 * Determine whether a catalog entry is natively usable on the given host surface.
 * Appearance themes that inject only into one host (`apis.web` without `apis.desktop`,
 * or `apis.desktop` without `apis.web`) are treated as non-compatible on the opposite
 * host surface for marketplace ranking even when they also declare a
 * cross-platform `page` or `widget`.
 */
export function isHostExtensionCompatibleWithHost(
  entry: Pick<HostExtensionCatalogEntry, "targets" | "apis" | "categories">,
  host: HostExtensionTarget,
): boolean {
  if (!entry.targets.includes(host)) return false;
  if (entry.categories?.includes("appearance")) {
    if (host === "desktop" && Boolean(entry.apis.web) && !entry.apis.desktop) {
      return false;
    }
    if (host === "web" && Boolean(entry.apis.desktop) && !entry.apis.web) {
      return false;
    }
  }
  return true;
}

/**
 * Compute the dynamic "Recommended" marketplace score:
 * - Primary trend term uses 7-day rolling installs (`downloads7d`) when available,
 *   gracefully falling back to age-decayed install velocity from `downloads` + `publishedAt`.
 * - Adds logarithmic historical popularity (`downloads`), GitHub stars (`stars`),
 *   a 10-day newcomer boost gated on icon + screenshots, a strictly capped 14-day update boost,
 *   and metadata completeness (`icon` + `screenshots`).
 */
export function scoreHostExtensionForRecommended(
  entry: HostExtensionCatalogEntry,
  nowMs: number = Date.now(),
): number {
  const downloads = Math.max(0, entry.downloads ?? 0);
  const stars = Math.max(0, entry.stars ?? 0);
  const publishedAgeDays = daysSince(entry.publishedAt, nowMs);
  const updatedAgeDays = daysSince(entry.updatedAt, nowMs);

  let trendTerm: number;
  if (
    typeof entry.downloads7d === "number" &&
    Number.isFinite(entry.downloads7d) &&
    entry.downloads7d >= 0
  ) {
    trendTerm = 0.55 * Math.log10(entry.downloads7d + 1);
  } else {
    const effectiveAge = publishedAgeDays ?? FALLBACK_VELOCITY_DEFAULT_AGE_DAYS;
    const velocity = downloads / Math.pow(effectiveAge + 3, 0.75);
    trendTerm = 0.5 * Math.log10(velocity + 1);
  }

  const historyTerm = 0.25 * Math.log10(downloads + 1);
  const starsTerm = 0.2 * Math.log10(stars + 1);

  const hasIcon = Boolean(entry.icon);
  const hasScreenshots = (entry.screenshots?.length ?? 0) > 0;
  const newBoost =
    hasIcon &&
    hasScreenshots &&
    publishedAgeDays !== null &&
    publishedAgeDays < NEW_BOOST_WINDOW_DAYS
      ? NEW_BOOST_MAX * Math.max(0, 1 - publishedAgeDays / NEW_BOOST_WINDOW_DAYS)
      : 0;

  const updBoost =
    updatedAgeDays !== null && updatedAgeDays < UPDATE_BOOST_WINDOW_DAYS
      ? UPDATE_BOOST_MAX * Math.max(0, 1 - updatedAgeDays / UPDATE_BOOST_WINDOW_DAYS)
      : 0;

  const qualityScore = (hasIcon ? 0.15 : 0) + (hasScreenshots ? 0.15 : 0);

  const score = trendTerm + historyTerm + starsTerm + newBoost + updBoost + qualityScore;
  return Number.isFinite(score) ? score : 0;
}

/**
 * Score how relevant a catalog entry is to a normalized search query.
 * Returns 0 when not all whitespace-separated tokens match.
 * Higher tiers: exact id/name > prefix id/name > substring id/name > author/categories > description > details.
 */
export function scoreHostExtensionSearchRelevance(
  entry: HostExtensionCatalogEntry,
  rawQuery: string,
): number {
  const query = rawQuery.trim().toLowerCase();
  if (!query) return 0;
  const tokens = query.split(/\s+/u).filter(Boolean);
  if (tokens.length === 0) return 0;

  const idText = entry.id.toLowerCase();
  const nameEn = entry.name.en.toLowerCase();
  const nameZh = entry.name["zh-CN"].toLowerCase();
  const titleFields = [idText, nameEn, nameZh];
  const titleJoined = titleFields.join("\n");

  const authorText = entry.author.toLowerCase();
  const categoryTerms: string[] = [];
  for (const cat of entry.categories ?? []) {
    categoryTerms.push(...CATEGORY_SEARCH_LABELS[cat]);
  }
  const metaJoined = [authorText, ...categoryTerms].join("\n");

  const descJoined = `${entry.description.en}\n${entry.description["zh-CN"]}`.toLowerCase();
  const detailsJoined = entry.details
    ? `${entry.details.en}\n${entry.details["zh-CN"]}`.toLowerCase()
    : "";
  const fullHaystack = `${titleJoined}\n${metaJoined}\n${descJoined}\n${detailsJoined}`;

  if (!tokens.every((token) => fullHaystack.includes(token))) return 0;

  if (titleFields.some((field) => field === query)) return 1000;
  if (titleFields.some((field) => field.startsWith(query))) return 750;

  let score = 0;
  if (titleFields.some((field) => field.includes(query))) {
    score = 500;
  } else if (tokens.every((token) => titleJoined.includes(token))) {
    score = 450;
  } else if (tokens.every((token) => `${titleJoined}\n${metaJoined}`.includes(token))) {
    score = 260;
  } else if (
    tokens.every((token) => `${titleJoined}\n${metaJoined}\n${descJoined}`.includes(token))
  ) {
    score = 130;
  } else {
    score = 40;
  }

  // Reward individual tokens hitting higher-priority fields so partial title/author hits beat pure details hits.
  for (const token of tokens) {
    if (titleFields.some((field) => field === token || field.startsWith(token))) score += 30;
    else if (titleJoined.includes(token)) score += 20;
    else if (metaJoined.includes(token)) score += 10;
    else if (descJoined.includes(token)) score += 4;
  }

  return score;
}

function compareByRecommendedScore(
  left: HostExtensionCatalogEntry,
  right: HostExtensionCatalogEntry,
  scores: ReadonlyMap<string, number>,
): number {
  const leftScore = scores.get(left.id) ?? 0;
  const rightScore = scores.get(right.id) ?? 0;
  if (rightScore !== leftScore) return rightScore - leftScore;
  const downloadsDelta = (right.downloads ?? 0) - (left.downloads ?? 0);
  if (downloadsDelta !== 0) return downloadsDelta;
  const starsDelta = (right.stars ?? 0) - (left.stars ?? 0);
  if (starsDelta !== 0) return starsDelta;
  return left.id.localeCompare(right.id, "en");
}

function uniqueEntrySlots(entry: HostExtensionCatalogEntry): readonly string[] {
  const slots = entry.slots;
  if (!slots || slots.length <= 1) return slots ?? [];
  return [...new Set(slots)];
}

function recordDiversityCounts(
  entry: HostExtensionCatalogEntry,
  authorCounts: Map<string, number>,
  slotCounts: Map<string, number>,
): void {
  const authorKey = entry.author.trim().toLowerCase();
  if (authorKey !== "") {
    authorCounts.set(authorKey, (authorCounts.get(authorKey) ?? 0) + 1);
  }
  for (const slot of uniqueEntrySlots(entry)) {
    slotCounts.set(slot, (slotCounts.get(slot) ?? 0) + 1);
  }
}

function computeDiversityViolation(
  entry: HostExtensionCatalogEntry,
  authorCounts: ReadonlyMap<string, number>,
  slotCounts: ReadonlyMap<string, number>,
  maxPerGroup: number,
): { readonly totalExcess: number; readonly maxCount: number } {
  const authorKey = entry.author.trim().toLowerCase();
  const authorNext = authorKey !== "" ? (authorCounts.get(authorKey) ?? 0) + 1 : 0;
  let totalExcess = authorNext > maxPerGroup ? authorNext - maxPerGroup : 0;
  let maxCount = authorNext;

  for (const slot of uniqueEntrySlots(entry)) {
    const slotNext = (slotCounts.get(slot) ?? 0) + 1;
    if (slotNext > maxPerGroup) {
      totalExcess += slotNext - maxPerGroup;
    }
    if (slotNext > maxCount) {
      maxCount = slotNext;
    }
  }

  return { totalExcess, maxCount };
}

function applyTopWindowDiversity(
  entries: readonly HostExtensionCatalogEntry[],
  windowSize = TOP_DIVERSITY_WINDOW,
  maxPerGroup = TOP_DIVERSITY_MAX_PER_GROUP,
): HostExtensionCatalogEntry[] {
  if (windowSize <= 0 || entries.length <= maxPerGroup) return [...entries];
  const topWindow: HostExtensionCatalogEntry[] = [];
  const deferred: HostExtensionCatalogEntry[] = [];
  const authorCounts = new Map<string, number>();
  const slotCounts = new Map<string, number>();

  let index = 0;
  for (; index < entries.length && topWindow.length < windowSize; index += 1) {
    const entry = entries[index]!;
    const { totalExcess } = computeDiversityViolation(entry, authorCounts, slotCounts, maxPerGroup);

    if (totalExcess > 0) {
      deferred.push(entry);
      continue;
    }

    topWindow.push(entry);
    recordDiversityCounts(entry, authorCounts, slotCounts);
  }

  // If fewer than `windowSize` fully compliant entries existed (e.g. dual-slot extensions
  // saturated multiple slot quotas early), backfill remaining top-window slots with the
  // least-violating deferred candidates instead of blindly dumping over-cap entries in order.
  while (topWindow.length < windowSize && deferred.length > 0) {
    let bestIndex = 0;
    let bestCost = computeDiversityViolation(deferred[0]!, authorCounts, slotCounts, maxPerGroup);

    for (let i = 1; i < deferred.length; i += 1) {
      const candidateCost = computeDiversityViolation(
        deferred[i]!,
        authorCounts,
        slotCounts,
        maxPerGroup,
      );
      if (
        candidateCost.totalExcess < bestCost.totalExcess ||
        (candidateCost.totalExcess === bestCost.totalExcess &&
          candidateCost.maxCount < bestCost.maxCount)
      ) {
        bestIndex = i;
        bestCost = candidateCost;
      }
    }

    const [picked] = deferred.splice(bestIndex, 1);
    topWindow.push(picked!);
    recordDiversityCounts(picked!, authorCounts, slotCounts);
  }

  return [...topWindow, ...deferred, ...entries.slice(index)];
}

export interface SelectFeaturedHostExtensionsOptions {
  readonly host?: HostExtensionTarget | undefined;
  readonly limit?: number | undefined;
  readonly nowMs?: number | undefined;
}

/**
 * Select curated Featured entries for the Marketplace home showcase:
 * - When any entry in the catalog explicitly sets `featured: true`, returns all
 *   explicitly featured entries ordered by ascending `featuredOrder` (then dynamic score),
 *   regardless of host surface and without truncating them to `limit`.
 * - Otherwise falls back to the top `limit` entries (default 3), preferring host-compatible
 *   entries when `host` is provided, then official tier and dynamic recommended score.
 */
export function selectFeaturedHostExtensions(
  entries: readonly HostExtensionCatalogEntry[],
  options: SelectFeaturedHostExtensionsOptions = {},
): HostExtensionCatalogEntry[] {
  if (entries.length === 0) return [];
  const fallbackLimit = Math.max(0, Math.floor(options.limit ?? HOST_EXTENSION_FEATURED_LIMIT));
  const nowMs = options.nowMs ?? Date.now();
  const host = options.host;

  const scores = new Map<string, number>();
  for (const entry of entries) {
    scores.set(entry.id, scoreHostExtensionForRecommended(entry, nowMs));
  }

  const explicitFeatured = entries.filter((entry) => entry.featured === true);
  if (explicitFeatured.length > 0) {
    return explicitFeatured.sort((left, right) => {
      const leftOrder = left.featuredOrder ?? Number.POSITIVE_INFINITY;
      const rightOrder = right.featuredOrder ?? Number.POSITIVE_INFINITY;
      if (leftOrder !== rightOrder) return leftOrder - rightOrder;
      return compareByRecommendedScore(left, right, scores);
    });
  }

  if (fallbackLimit === 0) return [];

  return [...entries]
    .sort((left, right) => {
      if (host) {
        const compatDelta =
          Number(isHostExtensionCompatibleWithHost(right, host)) -
          Number(isHostExtensionCompatibleWithHost(left, host));
        if (compatDelta !== 0) return compatDelta;
      }
      const officialDelta =
        Number(right.trustTier === "official") - Number(left.trustTier === "official");
      if (officialDelta !== 0) return officialDelta;
      return compareByRecommendedScore(left, right, scores);
    })
    .slice(0, fallbackLimit);
}

export interface RankHostExtensionCatalogOptions {
  readonly host?: HostExtensionTarget | undefined;
  readonly sortMode?: HostExtensionMarketplaceSortMode | undefined;
  readonly query?: string | undefined;
  readonly applyDiversity?: boolean | undefined;
  readonly nowMs?: number | undefined;
}

/**
 * Rank Marketplace entries across Web, Desktop, and Console:
 * - Always keeps host-compatible entries ahead of incompatible ones when `host` is set.
 * - When a search query is active, ranks by field relevance (id/name > author/category > description > details)
 *   with recommended score as tie-breaker.
 * - Otherwise applies the selected sort mode (`recommended`, `downloads`, `likes`, `newest`, `updated`),
 *   optionally applying the top-6 author/slot diversity guardrail for the default All-view feed.
 */
export function rankHostExtensionCatalogEntries(
  entries: readonly HostExtensionCatalogEntry[],
  options: RankHostExtensionCatalogOptions = {},
): HostExtensionCatalogEntry[] {
  if (entries.length <= 1) return [...entries];
  const nowMs = options.nowMs ?? Date.now();
  const host = options.host;
  const sortMode = options.sortMode ?? "recommended";
  const normalizedQuery = options.query?.trim().toLowerCase() ?? "";

  const scores = new Map<string, number>();
  const relevance = new Map<string, number>();
  for (const entry of entries) {
    scores.set(entry.id, scoreHostExtensionForRecommended(entry, nowMs));
    if (normalizedQuery) {
      relevance.set(entry.id, scoreHostExtensionSearchRelevance(entry, normalizedQuery));
    }
  }

  const compareCore = (
    left: HostExtensionCatalogEntry,
    right: HostExtensionCatalogEntry,
  ): number => {
    if (normalizedQuery) {
      const relDelta = (relevance.get(right.id) ?? 0) - (relevance.get(left.id) ?? 0);
      if (relDelta !== 0) return relDelta;
      return compareByRecommendedScore(left, right, scores);
    }

    switch (sortMode) {
      case "downloads": {
        const downloadsDelta = (right.downloads ?? 0) - (left.downloads ?? 0);
        if (downloadsDelta !== 0) return downloadsDelta;
        const downloads7dDelta = (right.downloads7d ?? 0) - (left.downloads7d ?? 0);
        if (downloads7dDelta !== 0) return downloads7dDelta;
        const starsDelta = (right.stars ?? 0) - (left.stars ?? 0);
        if (starsDelta !== 0) return starsDelta;
        return left.id.localeCompare(right.id, "en");
      }
      case "likes": {
        const likesDelta = (right.likes ?? 0) - (left.likes ?? 0);
        if (likesDelta !== 0) return likesDelta;
        const downloadsDelta = (right.downloads ?? 0) - (left.downloads ?? 0);
        if (downloadsDelta !== 0) return downloadsDelta;
        return compareByRecommendedScore(left, right, scores);
      }
      case "newest": {
        const leftPublished = parseTimestampMs(left.publishedAt) ?? -1;
        const rightPublished = parseTimestampMs(right.publishedAt) ?? -1;
        if (rightPublished !== leftPublished) return rightPublished - leftPublished;
        const leftUpdated = parseTimestampMs(left.updatedAt) ?? -1;
        const rightUpdated = parseTimestampMs(right.updatedAt) ?? -1;
        if (rightUpdated !== leftUpdated) return rightUpdated - leftUpdated;
        const downloadsDelta = (right.downloads ?? 0) - (left.downloads ?? 0);
        if (downloadsDelta !== 0) return downloadsDelta;
        return left.id.localeCompare(right.id, "en");
      }
      case "updated": {
        const leftUpdated = parseTimestampMs(left.updatedAt ?? left.publishedAt) ?? -1;
        const rightUpdated = parseTimestampMs(right.updatedAt ?? right.publishedAt) ?? -1;
        if (rightUpdated !== leftUpdated) return rightUpdated - leftUpdated;
        const downloadsDelta = (right.downloads ?? 0) - (left.downloads ?? 0);
        if (downloadsDelta !== 0) return downloadsDelta;
        return left.id.localeCompare(right.id, "en");
      }
      case "recommended":
      default:
        return compareByRecommendedScore(left, right, scores);
    }
  };

  if (!host) {
    const sorted = [...entries].sort(compareCore);
    if (options.applyDiversity && !normalizedQuery && sortMode === "recommended") {
      return applyTopWindowDiversity(sorted);
    }
    return sorted;
  }

  const compatible: HostExtensionCatalogEntry[] = [];
  const incompatible: HostExtensionCatalogEntry[] = [];
  for (const entry of entries) {
    if (isHostExtensionCompatibleWithHost(entry, host)) {
      compatible.push(entry);
    } else {
      incompatible.push(entry);
    }
  }

  compatible.sort(compareCore);
  incompatible.sort(compareCore);

  const orderedCompatible =
    options.applyDiversity && !normalizedQuery && sortMode === "recommended"
      ? applyTopWindowDiversity(compatible)
      : compatible;

  return [...orderedCompatible, ...incompatible];
}
