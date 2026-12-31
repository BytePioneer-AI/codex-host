/** Pure site-matching, selection, tile monogram, and grouping helpers for sidebar browser cookie import. */
import type {
  SidebarCookieBrowserId,
  SidebarCookieBrowserProfile,
  SidebarCookieBrowserSource,
  SidebarCookieSiteSummary,
} from "../tauri/bridge.ts";

const TWO_PART_PUBLIC_SUFFIX_SLDS = new Set(["ac", "co", "com", "edu", "gov", "net", "org"]);

const DEFAULT_KEYCHAIN_ITEMS: Record<SidebarCookieBrowserId, string> = {
  chrome: "Chrome Safe Storage",
  arc: "Arc Safe Storage",
  edge: "Microsoft Edge Safe Storage",
  brave: "Brave Safe Storage",
  "ego-lite": "ego safe storage",
  firefox: "Firefox Safe Storage",
  safari: "Safari Safe Storage",
};

/** Shorten verbose local browser names for compact cards and address-bar chips. */
export function shortBrowserLabel(label: string): string {
  const trimmed = label.trim();
  if (trimmed === "Google Chrome") return "Chrome";
  if (trimmed === "Microsoft Edge") return "Edge";
  return trimmed;
}

/** Validate a browser icon data URL before passing it to an `<img>` element. */
export function isValidIconDataUrl(url: string | undefined): url is string {
  return typeof url === "string" && /^data:image\/[a-z0-9.+-]+(?:;[^,]*)?,/iu.test(url.trim());
}

/** Resolve the macOS Keychain item name, falling back to the standard name for `browserId`. */
export function defaultKeychainItem(browserId: SidebarCookieBrowserId, explicit?: string): string {
  const trimmed = explicit?.trim();
  if (trimmed !== undefined && trimmed !== "") return trimmed;
  return DEFAULT_KEYCHAIN_ITEMS[browserId];
}

/** Return true when a browser source can be imported from at least one discovered profile. */
export function isUsableBrowserSource(source: SidebarCookieBrowserSource): boolean {
  return source.available && source.profiles.length > 0;
}

/** Return true when at least one local browser source is ready to import from. */
export function hasUsableBrowserSource(sources: readonly SidebarCookieBrowserSource[]): boolean {
  return sources.some(isUsableBrowserSource);
}

/**
 * Return true for browser sources blocked by app/OS-level encryption that has no user-grantable
 * system permission toggle (`windows_locked` on Windows, `linux_keyring` on Linux).
 */
export function isPlatformLockedUnavailableSource(source: SidebarCookieBrowserSource): boolean {
  return (
    !isUsableBrowserSource(source) &&
    (source.unavailableReason === "windows_locked" || source.unavailableReason === "linux_keyring")
  );
}

/** Return the summed site count across profiles when at least one profile reports `siteCount`. */
export function totalSourceSiteCount(source: SidebarCookieBrowserSource): number | undefined {
  let sum = 0;
  let hasCount = false;
  for (const profile of source.profiles) {
    if (
      typeof profile.siteCount === "number" &&
      Number.isFinite(profile.siteCount) &&
      profile.siteCount >= 0
    ) {
      sum += profile.siteCount;
      hasCount = true;
    }
  }
  return hasCount ? sum : undefined;
}

/**
 * Sort browser sources for the step-1 picker: available sources first (by total `siteCount`
 * descending when provided), followed by unavailable sources. Ties keep original order.
 */
export function sortBrowserSourcesForDisplay(
  sources: readonly SidebarCookieBrowserSource[],
): readonly SidebarCookieBrowserSource[] {
  return sources
    .map((source, index) => ({
      source,
      index,
      usable: source.available && source.profiles.length > 0,
      count: totalSourceSiteCount(source),
    }))
    .sort((a, b) => {
      if (a.source.available !== b.source.available) return a.source.available ? -1 : 1;
      if (a.usable !== b.usable) return a.usable ? -1 : 1;
      if (a.source.available && b.source.available) {
        if (a.count !== undefined && b.count !== undefined) {
          if (a.count !== b.count) return b.count - a.count;
        } else if (a.count !== undefined || b.count !== undefined) {
          return a.count !== undefined ? -1 : 1;
        }
      }
      return a.index - b.index;
    })
    .map((entry) => entry.source);
}

/**
 * Pick the preferred browser source to highlight: the available source with profiles that has
 * the highest total `siteCount` (preserving original order when `siteCount` is absent or tied),
 * falling back to the first present source (or `undefined` when none exist).
 */
export function pickPreferredBrowserSource(
  sources: readonly SidebarCookieBrowserSource[],
): SidebarCookieBrowserSource | undefined {
  const usable = sources.filter((source) => source.available && source.profiles.length > 0);
  if (usable.length === 0) return sources[0];

  let best = usable[0];
  let bestCount = best === undefined ? undefined : totalSourceSiteCount(best);
  for (let i = 1; i < usable.length; i += 1) {
    const candidate = usable[i];
    if (candidate === undefined) continue;
    const candidateCount = totalSourceSiteCount(candidate);
    if (candidateCount === undefined) continue;
    if (bestCount === undefined || candidateCount > bestCount) {
      best = candidate;
      bestCount = candidateCount;
    }
  }
  return best;
}

/** Pick the best initial profile for a browser source: explicit match, default, or highest siteCount. */
export function pickDefaultProfile(
  source: SidebarCookieBrowserSource | undefined,
  preferredProfileId?: string,
): SidebarCookieBrowserProfile | undefined {
  if (source === undefined || source.profiles.length === 0) return undefined;
  if (preferredProfileId !== undefined && preferredProfileId !== "") {
    const matched = source.profiles.find((profile) => profile.id === preferredProfileId);
    if (matched !== undefined) return matched;
  }
  const defaultProfile = source.profiles.find((profile) => profile.isDefault);
  const richest = source.profiles.reduce<SidebarCookieBrowserProfile | undefined>(
    (best, candidate) => {
      if (candidate.siteCount === undefined) return best;
      if (best === undefined || (best.siteCount ?? -1) < candidate.siteCount) return candidate;
      return best;
    },
    undefined,
  );
  if (defaultProfile !== undefined) {
    if (defaultProfile.siteCount === 0 && richest !== undefined && (richest.siteCount ?? 0) > 0) {
      return richest;
    }
    return defaultProfile;
  }
  return richest ?? source.profiles[0];
}

function normalizeHost(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/^\.+|\.+$/gu, "");
}

/** Extract the uppercase monogram letter for a site's primary domain (skipping `www.` and subdomains). */
export function siteTileLetter(site: string): string {
  const cleaned = normalizeHost(site).replace(/^www\./u, "");
  if (cleaned === "") return "?";
  const parts = cleaned.split(".").filter((part) => part !== "");
  if (parts.length === 0) return "?";

  let label = parts[0] ?? "";
  if (parts.length >= 2) {
    const last = parts[parts.length - 1] ?? "";
    const secondLast = parts[parts.length - 2] ?? "";
    const allNumeric = parts.every((part) => /^\d+$/u.test(part));
    if (allNumeric) {
      label = parts[0] ?? "";
    } else if (
      parts.length >= 3 &&
      last.length === 2 &&
      TWO_PART_PUBLIC_SUFFIX_SLDS.has(secondLast)
    ) {
      label = parts[parts.length - 3] ?? secondLast;
    } else {
      label = secondLast;
    }
  }

  const alphaNum = /[a-z0-9]/u.exec(label);
  const ch = alphaNum?.[0] ?? label.charAt(0);
  return ch === "" ? "?" : ch.toUpperCase();
}

/** Deterministically map a site domain to a palette bucket index in `[0, bucketCount)`. */
export function siteTileToneIndex(site: string, bucketCount = 8): number {
  const normalized = normalizeHost(site);
  let hash = 2166136261;
  for (let i = 0; i < normalized.length; i += 1) {
    hash ^= normalized.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) % bucketCount;
}

export type RelativeUsageLabel =
  | { readonly kind: "today" }
  | { readonly kind: "yesterday" }
  | { readonly kind: "days"; readonly n: number }
  | { readonly kind: "lastWeek" }
  | { readonly kind: "weeks"; readonly n: number }
  | { readonly kind: "months"; readonly n: number }
  | { readonly kind: "years"; readonly n: number };

function startOfLocalDay(epochMs: number): number {
  const date = new Date(epochMs);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

/** Classify a last-used timestamp into a clean human-friendly relative usage bucket. */
export function formatRelativeUsageLabel(epochMs: number, now: number): RelativeUsageLabel | null {
  if (!Number.isFinite(epochMs) || epochMs <= 0 || !Number.isFinite(now)) return null;
  if (epochMs >= now) return { kind: "today" };
  const dayDiff = Math.round((startOfLocalDay(now) - startOfLocalDay(epochMs)) / 86_400_000);
  if (dayDiff <= 0) return { kind: "today" };
  if (dayDiff === 1) return { kind: "yesterday" };
  if (dayDiff < 7) return { kind: "days", n: dayDiff };
  if (dayDiff < 14) return { kind: "lastWeek" };
  if (dayDiff < 30) return { kind: "weeks", n: Math.floor(dayDiff / 7) };
  if (dayDiff < 365) return { kind: "months", n: Math.max(1, Math.floor(dayDiff / 30)) };
  return { kind: "years", n: Math.max(1, Math.floor(dayDiff / 365)) };
}

export interface OrderedCookieSiteGroups {
  readonly pinnedCurrent: SidebarCookieSiteSummary | undefined;
  readonly recent: readonly SidebarCookieSiteSummary[];
  readonly sensitive: readonly SidebarCookieSiteSummary[];
  readonly older: readonly SidebarCookieSiteSummary[];
  readonly totalMatching: number;
}

/**
 * Match a candidate site domain against a tab URL's hostname (exact match or `.site` suffix),
 * preferring the longest matching candidate.
 */
export function extractSiteFromUrl(
  url: string | undefined,
  candidates: readonly string[],
): string | undefined {
  if (url === undefined || url.trim() === "" || candidates.length === 0) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
  const hostname = normalizeHost(parsed.hostname);
  if (hostname === "") return undefined;

  let bestSite: string | undefined;
  let bestLength = -1;
  for (const candidate of candidates) {
    const normalized = normalizeHost(candidate);
    if (normalized === "") continue;
    const matched = hostname === normalized || hostname.endsWith(`.${normalized}`);
    if (matched && normalized.length > bestLength) {
      bestSite = candidate;
      bestLength = normalized.length;
    }
  }
  return bestSite;
}

/**
 * Build the default checked site set: all `recent` sites, plus `currentSite` when it is
 * present and not classified as `sensitive`.
 */
export function buildInitialSelection(
  sites: readonly SidebarCookieSiteSummary[],
  currentSite?: string,
): ReadonlySet<string> {
  const normalizedCurrent = currentSite === undefined ? undefined : normalizeHost(currentSite);
  const selected = new Set<string>();
  for (const item of sites) {
    if (item.group === "recent") {
      selected.add(item.site);
      continue;
    }
    if (
      normalizedCurrent !== undefined &&
      normalizedCurrent !== "" &&
      item.group !== "sensitive" &&
      normalizeHost(item.site) === normalizedCurrent
    ) {
      selected.add(item.site);
    }
  }
  return selected;
}

/**
 * Filter sites by search query, pin `currentSite` to the top when present, and partition the
 * remaining sites into `recent`, `sensitive`, and `older` groups.
 */
export function orderSitesForDisplay(
  sites: readonly SidebarCookieSiteSummary[],
  currentSite?: string,
  query = "",
): OrderedCookieSiteGroups {
  const normalizedQuery = query.trim().toLowerCase();
  const normalizedCurrent = currentSite === undefined ? undefined : normalizeHost(currentSite);

  let pinnedCurrent: SidebarCookieSiteSummary | undefined;
  const recent: SidebarCookieSiteSummary[] = [];
  const sensitive: SidebarCookieSiteSummary[] = [];
  const older: SidebarCookieSiteSummary[] = [];
  let totalMatching = 0;

  for (const item of sites) {
    if (normalizedQuery !== "" && !item.site.toLowerCase().includes(normalizedQuery)) {
      continue;
    }
    totalMatching += 1;
    if (
      pinnedCurrent === undefined &&
      normalizedCurrent !== undefined &&
      normalizedCurrent !== "" &&
      normalizeHost(item.site) === normalizedCurrent
    ) {
      pinnedCurrent = item;
      continue;
    }
    if (item.group === "recent") {
      recent.push(item);
    } else if (item.group === "sensitive") {
      sensitive.push(item);
    } else {
      older.push(item);
    }
  }

  return {
    pinnedCurrent,
    recent,
    sensitive,
    older,
    totalMatching,
  };
}
