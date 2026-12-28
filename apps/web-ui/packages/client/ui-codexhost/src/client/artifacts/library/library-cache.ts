/** Synchronous view-cache and optimistic update helpers for the Artifacts library gallery. */
import type { ArtifactKind, ArtifactSummary } from "@codexhost/shared-contracts/artifacts";

export type LibraryKindTab = "all" | ArtifactKind;
export type LibraryTab = LibraryKindTab | "trash";

export interface LibraryPageEntry {
  readonly items: readonly ArtifactSummary[];
  readonly nextCursor: string | null;
  readonly revision: number;
}

export interface LibraryCacheState {
  readonly entries: ReadonlyMap<string, LibraryPageEntry>;
  readonly lastKeyByTab: ReadonlyMap<LibraryTab, string>;
}

export interface LibraryViewResolution {
  readonly status: "hit" | "miss";
  readonly items: readonly ArtifactSummary[];
  readonly nextCursor: string | null;
  readonly needsFetch: boolean;
}

export function createEmptyLibraryCacheState(): LibraryCacheState {
  return {
    entries: new Map(),
    lastKeyByTab: new Map(),
  };
}

export function normalizeLibraryQuery(query: string): string {
  return query.trim().toLowerCase();
}

export function libraryCacheKey(tab: LibraryTab, query: string): string {
  return `${tab}\0${normalizeLibraryQuery(query)}`;
}

function isKindFilterTab(tab: LibraryTab): tab is ArtifactKind {
  return tab !== "all" && tab !== "trash";
}

function areSummariesEquivalent(
  a: readonly ArtifactSummary[],
  b: readonly ArtifactSummary[],
): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i]!;
    const right = b[i]!;
    if (
      left.id !== right.id ||
      left.kind !== right.kind ||
      left.title !== right.title ||
      left.excerpt !== right.excerpt ||
      left.headVersion !== right.headVersion ||
      left.updatedAt !== right.updatedAt ||
      left.deletedAt !== right.deletedAt ||
      left.fileCount !== right.fileCount ||
      left.totalBytes !== right.totalBytes ||
      (left.shares?.length ?? 0) !== (right.shares?.length ?? 0)
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Synchronously resolve the currently displayable library view for `(tab, query)` without waiting
 * for a React effect pass.
 *
 * Resolution order:
 * 1. Exact cache hit for `(tab, normalizedQuery)`.
 * 2. For kind tabs (`document` / `diagram` / `web` / `data` / `image`), derive from cached `("all", normalizedQuery)`:
 *    - When `all` is complete (`nextCursor === null`), the filtered slice is exact (even if empty).
 *    - When `all` is paginated (`nextCursor !== null`), surface non-empty matches immediately while
 *      revalidating in the background; avoid flashing an empty state when local matches are empty.
 * 3. While typing a non-empty search query within the same tab, keep the last settled page of that
 *    tab on screen until the debounced search response arrives.
 */
export function resolveLibraryView(
  state: LibraryCacheState,
  params: {
    readonly tab: LibraryTab;
    readonly query: string;
    readonly currentRevision: number;
  },
): LibraryViewResolution {
  const { tab, query, currentRevision } = params;
  const key = libraryCacheKey(tab, query);
  const exact = state.entries.get(key);
  if (exact !== undefined) {
    return {
      status: "hit",
      items: exact.items,
      nextCursor: exact.nextCursor,
      needsFetch: exact.revision !== currentRevision,
    };
  }

  if (isKindFilterTab(tab)) {
    const allEntry = state.entries.get(libraryCacheKey("all", query));
    if (allEntry !== undefined) {
      const derivedItems = allEntry.items.filter((item) => item.kind === tab);
      if (allEntry.nextCursor === null) {
        return {
          status: "hit",
          items: derivedItems,
          nextCursor: null,
          needsFetch: allEntry.revision !== currentRevision,
        };
      }
      if (derivedItems.length > 0) {
        return {
          status: "hit",
          items: derivedItems,
          nextCursor: null,
          needsFetch: true,
        };
      }
    }
  }

  if (normalizeLibraryQuery(query).length > 0) {
    const previousKey = state.lastKeyByTab.get(tab);
    const previous = previousKey !== undefined ? state.entries.get(previousKey) : undefined;
    if (previous !== undefined) {
      return {
        status: "hit",
        items: previous.items,
        nextCursor: previous.nextCursor,
        needsFetch: true,
      };
    }
    if (isKindFilterTab(tab)) {
      const allUnfiltered = state.entries.get(libraryCacheKey("all", ""));
      if (allUnfiltered !== undefined) {
        return {
          status: "hit",
          items: allUnfiltered.items.filter((item) => item.kind === tab),
          nextCursor: null,
          needsFetch: true,
        };
      }
    }
  }

  return {
    status: "miss",
    items: [],
    nextCursor: null,
    needsFetch: true,
  };
}

export function upsertLibraryCachePage(
  state: LibraryCacheState,
  tab: LibraryTab,
  query: string,
  entry: LibraryPageEntry,
): LibraryCacheState {
  const key = libraryCacheKey(tab, query);
  const prev = state.entries.get(key);
  const unchangedItems =
    prev !== undefined &&
    prev.nextCursor === entry.nextCursor &&
    areSummariesEquivalent(prev.items, entry.items);
  const nextEntry: LibraryPageEntry = unchangedItems
    ? { items: prev.items, nextCursor: prev.nextCursor, revision: entry.revision }
    : entry;

  if (
    prev !== undefined &&
    unchangedItems &&
    prev.revision === entry.revision &&
    state.lastKeyByTab.get(tab) === key
  ) {
    return state;
  }

  const nextEntries = new Map(state.entries);
  nextEntries.set(key, nextEntry);
  const nextLastKeyByTab = new Map(state.lastKeyByTab);
  nextLastKeyByTab.set(tab, key);
  return {
    entries: nextEntries,
    lastKeyByTab: nextLastKeyByTab,
  };
}

export function appendLibraryCachePage(
  state: LibraryCacheState,
  tab: LibraryTab,
  query: string,
  moreItems: readonly ArtifactSummary[],
  nextCursor: string | null,
  revision: number,
): LibraryCacheState {
  const key = libraryCacheKey(tab, query);
  const existing = state.entries.get(key);
  const baseItems = existing?.items ?? [];
  const seen = new Set(baseItems.map((item) => item.id));
  const merged = [...baseItems];
  for (const item of moreItems) {
    if (!seen.has(item.id)) {
      seen.add(item.id);
      merged.push(item);
    }
  }
  return upsertLibraryCachePage(state, tab, query, {
    items: merged,
    nextCursor,
    revision,
  });
}

export function applyRenameToLibraryCache(
  state: LibraryCacheState,
  updated: ArtifactSummary,
): LibraryCacheState {
  let changed = false;
  const nextEntries = new Map(state.entries);
  for (const [key, entry] of state.entries) {
    if (!entry.items.some((item) => item.id === updated.id)) continue;
    changed = true;
    nextEntries.set(key, {
      ...entry,
      items: entry.items.map((item) => (item.id === updated.id ? updated : item)),
    });
  }
  return changed ? { ...state, entries: nextEntries } : state;
}

export function applyDeleteToLibraryCache(
  state: LibraryCacheState,
  artifactId: string,
): LibraryCacheState {
  let changed = false;
  const nextEntries = new Map<string, LibraryPageEntry>();
  const nextLastKeyByTab = new Map(state.lastKeyByTab);

  for (const [key, entry] of state.entries) {
    if (key.startsWith("trash\0")) {
      changed = true;
      continue;
    }
    const filtered = entry.items.filter((item) => item.id !== artifactId);
    if (filtered.length !== entry.items.length) {
      changed = true;
      nextEntries.set(key, { ...entry, items: filtered });
    } else {
      nextEntries.set(key, entry);
    }
  }

  if (nextLastKeyByTab.delete("trash")) changed = true;
  return changed ? { entries: nextEntries, lastKeyByTab: nextLastKeyByTab } : state;
}

export function applyRestoreToLibraryCache(
  state: LibraryCacheState,
  artifactId: string,
): LibraryCacheState {
  let changed = false;
  const nextEntries = new Map(state.entries);
  for (const [key, entry] of state.entries) {
    if (!key.startsWith("trash\0")) continue;
    const filtered = entry.items.filter((item) => item.id !== artifactId);
    if (filtered.length !== entry.items.length) {
      changed = true;
      nextEntries.set(key, { ...entry, items: filtered });
    }
  }
  return changed ? { ...state, entries: nextEntries } : state;
}

export function applyPurgeToLibraryCache(
  state: LibraryCacheState,
  artifactId: string,
): LibraryCacheState {
  let changed = false;
  const nextEntries = new Map(state.entries);
  for (const [key, entry] of state.entries) {
    const filtered = entry.items.filter((item) => item.id !== artifactId);
    if (filtered.length !== entry.items.length) {
      changed = true;
      nextEntries.set(key, { ...entry, items: filtered });
    }
  }
  return changed ? { ...state, entries: nextEntries } : state;
}
