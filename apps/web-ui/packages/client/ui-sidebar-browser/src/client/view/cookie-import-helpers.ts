/** Pure site-matching, selection, and grouping helpers for sidebar browser cookie import. */
import type { SidebarCookieBrowserSource, SidebarCookieSiteSummary } from "../tauri/bridge.ts";

/** Shorten verbose local browser names for compact cards and address-bar chips. */
export function shortBrowserLabel(label: string): string {
  const trimmed = label.trim();
  if (trimmed === "Google Chrome") return "Chrome";
  if (trimmed === "Microsoft Edge") return "Edge";
  return trimmed;
}

/**
 * Pick the preferred browser source to highlight: the first available source with at least one
 * profile, falling back to the first present source (or `undefined` when none exist).
 */
export function pickPreferredBrowserSource(
  sources: readonly SidebarCookieBrowserSource[],
): SidebarCookieBrowserSource | undefined {
  return sources.find((source) => source.available && source.profiles.length > 0) ?? sources[0];
}

export interface OrderedCookieSiteGroups {
  readonly pinnedCurrent: SidebarCookieSiteSummary | undefined;
  readonly recent: readonly SidebarCookieSiteSummary[];
  readonly sensitive: readonly SidebarCookieSiteSummary[];
  readonly older: readonly SidebarCookieSiteSummary[];
  readonly totalMatching: number;
}

function normalizeHost(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/^\.+|\.+$/gu, "");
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
