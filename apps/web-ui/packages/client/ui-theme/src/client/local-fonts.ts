/**
 * On-demand local font enumeration, shared in-memory session caching, and
 * search/ranking utilities for the settings font pickers.
 *
 * Enumeration is strictly user-triggered (zero startup or settings-open cost)
 * and prefers the Tauri desktop bridge (`window.__codexhostFonts.listFamilies`)
 * before falling back to the browser Local Font Access API (`window.queryLocalFonts`).
 */
import {
  buildCodeFontFamilyStack,
  buildUiFontFamilyStack,
  normalizeFontName,
  parseFontNameInput,
} from "../theme-settings.ts";

/** Tauri desktop shell bridge contract attached to `window.__codexhostFonts`. */
export interface CodexHostFontsBridge {
  /** Return installed local font family names from the host OS. */
  listFamilies(): Promise<string[]>;
}

/** Minimal shape of one browser `FontData` record returned by `window.queryLocalFonts()`. */
export interface BrowserFontData {
  readonly family?: unknown;
}

/** Injectable environment for local font enumeration (defaults to `window`). */
export interface LocalFontsEnvironment {
  readonly codexhostFonts?: Partial<CodexHostFontsBridge> | undefined;
  readonly queryLocalFonts?: (() => Promise<readonly BrowserFontData[]>) | undefined;
}

/** Source that fulfilled a local font scan. */
export type LocalFontSource = "bridge" | "browser";

/** Failure category when an available font source rejects. */
export type LocalFontErrorReason = "denied" | "failed";

/** Result of one on-demand local font enumeration attempt. */
export type LocalFontScanResult =
  | {
      readonly status: "loaded";
      readonly source: LocalFontSource;
      readonly families: readonly string[];
    }
  | {
      readonly status: "unsupported";
      readonly families: readonly [];
    }
  | {
      readonly status: "error";
      readonly source: LocalFontSource;
      readonly reason: LocalFontErrorReason;
    };

/** Shared reactive snapshot exposed by the in-memory font session cache. */
export interface LocalFontsCacheSnapshot {
  readonly status: "idle" | "loading" | "loaded" | "unsupported" | "error";
  readonly source: LocalFontSource | null;
  readonly families: readonly string[];
  readonly errorReason: LocalFontErrorReason | null;
}

/** Reactive in-memory session cache shared across both font pickers. */
export interface LocalFontsSessionCache {
  readonly getSnapshot: () => LocalFontsCacheSnapshot;
  readonly subscribe: (listener: () => void) => () => void;
  readonly scan: () => Promise<LocalFontsCacheSnapshot>;
}

/** Input options for {@link filterFontFamilies}. */
export interface FilterFontFamiliesOptions {
  readonly families: readonly string[];
  readonly query: string;
  readonly limit?: number | undefined;
  readonly selectedFont?: string | undefined;
}

/** Ranked and capped font candidates for one search query. */
export interface FilterFontFamiliesResult {
  readonly items: readonly string[];
  readonly totalMatches: number;
  readonly truncated: boolean;
  readonly customOption: string | null;
  readonly queryInvalid: boolean;
}

/** Maximum candidate font rows rendered at once inside a dropdown menu. */
export const DEFAULT_FONT_VISIBLE_LIMIT = 80;

const FONT_COLLATOR = new Intl.Collator(undefined, {
  sensitivity: "base",
  numeric: true,
});

const INITIAL_CACHE_SNAPSHOT: LocalFontsCacheSnapshot = Object.freeze({
  status: "idle",
  source: null,
  families: Object.freeze([]),
  errorReason: null,
});

/**
 * Normalize, filter, deduplicate (case-insensitively), and sort raw font family names.
 * Drops invalid entries, blank names, and private system families prefixed with `.`.
 */
export function normalizeFontFamilies(raw: readonly unknown[]): string[] {
  const seen = new Set<string>();
  const families: string[] = [];
  for (const entry of raw) {
    const normalized = normalizeFontName(entry);
    if (normalized === "" || normalized.startsWith(".")) continue;
    const key = normalized.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    families.push(normalized);
  }
  families.sort((left, right) => FONT_COLLATOR.compare(left, right));
  return families;
}

function classifyScanError(error: unknown): LocalFontErrorReason {
  if (error instanceof Error) {
    if (error.name === "NotAllowedError" || error.name === "SecurityError") {
      return "denied";
    }
  }
  if (typeof error === "object" && error !== null && "name" in error) {
    const name = (error as { name?: unknown }).name;
    if (name === "NotAllowedError" || name === "SecurityError") {
      return "denied";
    }
  }
  return "failed";
}

function defaultLocalFontsEnvironment(): LocalFontsEnvironment {
  if (typeof window === "undefined") return {};
  const win = window as Window & {
    __codexhostFonts?: Partial<CodexHostFontsBridge>;
    queryLocalFonts?: () => Promise<readonly BrowserFontData[]>;
  };
  return {
    codexhostFonts: win.__codexhostFonts,
    queryLocalFonts:
      typeof win.queryLocalFonts === "function" ? () => win.queryLocalFonts!() : undefined,
  };
}

/**
 * Enumerate local font families on demand:
 * 1. `window.__codexhostFonts.listFamilies()` (Tauri desktop bridge)
 * 2. `window.queryLocalFonts()` (Chromium Local Font Access API)
 * 3. `{ status: "unsupported" }` when neither API is present
 */
export async function enumerateLocalFonts(
  env: LocalFontsEnvironment = defaultLocalFontsEnvironment(),
): Promise<LocalFontScanResult> {
  let bridgeError: LocalFontScanResult | null = null;
  if (typeof env.codexhostFonts?.listFamilies === "function") {
    try {
      const raw = await env.codexhostFonts.listFamilies();
      const families = normalizeFontFamilies(Array.isArray(raw) ? raw : []);
      return { status: "loaded", source: "bridge", families };
    } catch (error) {
      bridgeError = { status: "error", source: "bridge", reason: classifyScanError(error) };
    }
  }

  if (typeof env.queryLocalFonts === "function") {
    try {
      const records = await env.queryLocalFonts();
      const raw = Array.isArray(records) ? records.map((record) => record?.family) : [];
      const families = normalizeFontFamilies(raw);
      return { status: "loaded", source: "browser", families };
    } catch (error) {
      return { status: "error", source: "browser", reason: classifyScanError(error) };
    }
  }

  return bridgeError ?? { status: "unsupported", families: [] };
}

/**
 * Create a reactive in-memory session cache for on-demand local font scans.
 * Never scans on creation; concurrent `scan()` calls share one in-flight request.
 */
export function createLocalFontsSessionCache(
  getEnv: () => LocalFontsEnvironment = defaultLocalFontsEnvironment,
): LocalFontsSessionCache {
  let snapshot: LocalFontsCacheSnapshot = INITIAL_CACHE_SNAPSHOT;
  let inFlight: Promise<LocalFontsCacheSnapshot> | null = null;
  const listeners = new Set<() => void>();

  const publish = (next: LocalFontsCacheSnapshot): LocalFontsCacheSnapshot => {
    snapshot = Object.freeze({
      ...next,
      families: Object.freeze([...next.families]),
    });
    for (const listener of listeners) {
      listener();
    }
    return snapshot;
  };

  const scan = (): Promise<LocalFontsCacheSnapshot> => {
    if (inFlight !== null) return inFlight;
    publish({
      status: "loading",
      source: snapshot.source,
      families: snapshot.families,
      errorReason: null,
    });
    const run = enumerateLocalFonts(getEnv())
      .then((result) => {
        if (result.status === "loaded") {
          return publish({
            status: "loaded",
            source: result.source,
            families: result.families,
            errorReason: null,
          });
        }
        if (result.status === "unsupported") {
          return publish({
            status: "unsupported",
            source: null,
            families: [],
            errorReason: null,
          });
        }
        return publish({
          status: "error",
          source: result.source,
          families: snapshot.families,
          errorReason: result.reason,
        });
      })
      .finally(() => {
        if (inFlight === run) inFlight = null;
      });
    inFlight = run;
    return run;
  };

  return {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    scan,
  };
}

/** Module-scoped in-memory session cache shared by the interface and code font pickers. */
export const sharedLocalFontsCache: LocalFontsSessionCache = createLocalFontsSessionCache();

/**
 * Find the canonical family name matching `fontName` case-insensitively.
 */
export function findMatchingFamily(
  families: readonly string[],
  fontName: string,
): string | undefined {
  const normalized = normalizeFontName(fontName);
  if (normalized === "") return undefined;
  const needle = normalized.toLowerCase();
  return families.find((family) => family.toLowerCase() === needle);
}

/**
 * Filter and rank candidate font families for a search query.
 * Ranks exact matches first, then prefix matches, then substring matches
 * (all case-insensitive), caps rendered results to `limit`, and surfaces a
 * validated custom font option when the query is non-empty and not an exact match.
 */
export function filterFontFamilies({
  families,
  query,
  limit = DEFAULT_FONT_VISIBLE_LIMIT,
  selectedFont = "",
}: FilterFontFamiliesOptions): FilterFontFamiliesResult {
  const cap = Math.max(1, limit);
  const trimmed = query.trim();

  if (trimmed === "") {
    const ordered = reorderWithSelectedFirst(families, selectedFont);
    return {
      items: ordered.slice(0, cap),
      totalMatches: ordered.length,
      truncated: ordered.length > cap,
      customOption: null,
      queryInvalid: false,
    };
  }

  const parsed = parseFontNameInput(query);
  if (!parsed.ok) {
    return {
      items: [],
      totalMatches: 0,
      truncated: false,
      customOption: null,
      queryInvalid: true,
    };
  }

  if (parsed.value === "") {
    const ordered = reorderWithSelectedFirst(families, selectedFont);
    return {
      items: ordered.slice(0, cap),
      totalMatches: ordered.length,
      truncated: ordered.length > cap,
      customOption: null,
      queryInvalid: false,
    };
  }

  const needle = parsed.value.toLowerCase();
  const exact: string[] = [];
  const prefix: string[] = [];
  const substring: string[] = [];

  for (const family of families) {
    const lower = family.toLowerCase();
    if (lower === needle) {
      exact.push(family);
    } else if (lower.startsWith(needle)) {
      prefix.push(family);
    } else if (lower.includes(needle)) {
      substring.push(family);
    }
  }

  const matched = [...exact, ...prefix, ...substring];
  return {
    items: matched.slice(0, cap),
    totalMatches: matched.length,
    truncated: matched.length > cap,
    customOption: exact.length > 0 ? null : parsed.value,
    queryInvalid: false,
  };
}

function reorderWithSelectedFirst(
  families: readonly string[],
  selectedFont: string,
): readonly string[] {
  const active = findMatchingFamily(families, selectedFont);
  if (active === undefined) return families;
  const index = families.indexOf(active);
  if (index <= 0) return families;
  return [active, ...families.slice(0, index), ...families.slice(index + 1)];
}

/**
 * Build a safely quoted CSS `fontFamily` preview value for one candidate font.
 * Rejects unsafe characters via {@link buildUiFontFamilyStack} / {@link buildCodeFontFamilyStack}.
 */
export function buildFontPreviewFamily(family: string, kind: "ui" | "code"): string | undefined {
  return kind === "code" ? buildCodeFontFamilyStack(family) : buildUiFontFamilyStack(family);
}
