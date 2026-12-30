/** Pure client-side filtering, project extraction, and last-visit tracking helpers for the Artifacts library. */
import type { ArtifactSummary } from "@codexhost/shared-contracts/artifacts";

export const ARTIFACTS_LAST_VISIT_STORAGE_KEY = "codexhost:artifacts:last-visit-at";
export const ARTIFACTS_LAYOUT_STORAGE_KEY = "codexhost.artifacts.libraryLayout";
export const ARTIFACTS_TEMPLATES_DISMISSED_STORAGE_KEY = "codexhost.artifacts.templatesDismissed";

export type LibraryLayoutMode = "grid" | "list";

export interface ArtifactLibraryFilters {
  readonly projects: readonly string[];
  readonly hasComments: boolean;
  readonly hasShares: boolean;
}

export interface LibraryProjectOption {
  readonly path: string;
  readonly label: string;
}

export const EMPTY_LIBRARY_FILTERS: ArtifactLibraryFilters = {
  projects: [],
  hasComments: false,
  hasShares: false,
};

/** Extract a concise folder/project display name from a workspace path. */
export function projectDisplayName(projectPath: string): string {
  const trimmed = projectPath.trim().replace(/[\\/]+$/u, "");
  if (trimmed.length === 0) return projectPath.trim();
  const segments = trimmed.split(/[\\/]/u).filter((segment) => segment.length > 0);
  return segments[segments.length - 1] ?? trimmed;
}

/** Collect unique project filter options from library items, sorted alphabetically by display label. */
export function extractLibraryProjects(
  items: readonly ArtifactSummary[],
): readonly LibraryProjectOption[] {
  const seen = new Set<string>();
  const options: LibraryProjectOption[] = [];
  for (const item of items) {
    const raw = item.projectPath?.trim();
    if (!raw || seen.has(raw)) continue;
    seen.add(raw);
    options.push({ path: raw, label: projectDisplayName(raw) });
  }
  options.sort((a, b) => a.label.localeCompare(b.label) || a.path.localeCompare(b.path));
  return options;
}

export function countActiveLibraryFilters(filters: ArtifactLibraryFilters): number {
  return filters.projects.length + (filters.hasComments ? 1 : 0) + (filters.hasShares ? 1 : 0);
}

export function hasArtifactActiveShares(
  item: ArtifactSummary,
  activeShareArtifactIds?: ReadonlySet<string>,
): boolean {
  return (item.shares?.length ?? 0) > 0 || (activeShareArtifactIds?.has(item.id) ?? false);
}

export function filterLibraryItems(
  items: readonly ArtifactSummary[],
  options: {
    readonly filters: ArtifactLibraryFilters;
    readonly activeShareArtifactIds?: ReadonlySet<string> | undefined;
    readonly showChangedOnly?: boolean | undefined;
    readonly changedIds?: ReadonlySet<string> | undefined;
  },
): readonly ArtifactSummary[] {
  const { filters, activeShareArtifactIds, showChangedOnly = false, changedIds } = options;
  const projectSet = filters.projects.length > 0 ? new Set(filters.projects) : null;
  if (projectSet === null && !filters.hasComments && !filters.hasShares && !showChangedOnly) {
    return items;
  }

  return items.filter((item) => {
    if (projectSet !== null) {
      const normalized = item.projectPath?.trim() ?? "";
      if (!projectSet.has(normalized)) return false;
    }
    if (filters.hasComments && (item.sentCommentCount ?? 0) <= 0) return false;
    if (filters.hasShares && !hasArtifactActiveShares(item, activeShareArtifactIds)) return false;
    if (showChangedOnly && !(changedIds?.has(item.id) ?? false)) return false;
    return true;
  });
}

export interface KeyValueStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function resolveBrowserStorage(storage?: KeyValueStorageLike | null): KeyValueStorageLike | null {
  if (storage !== undefined) return storage;
  try {
    return typeof window !== "undefined" ? window.localStorage : null;
  } catch {
    return null;
  }
}

/** Read the persisted last-visit epoch timestamp (ms), or `null` when absent or invalid. */
export function readLastVisitAt(storage?: KeyValueStorageLike | null): number | null {
  const target = resolveBrowserStorage(storage);
  if (target === null) return null;
  try {
    const raw = target.getItem(ARTIFACTS_LAST_VISIT_STORAGE_KEY);
    if (!raw) return null;
    const numeric = Number(raw);
    if (Number.isFinite(numeric) && numeric > 0) return numeric;
    const parsed = Date.parse(raw);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  } catch {
    return null;
  }
}

/** Persist the current visit timestamp as an ISO datetime string. */
export function writeLastVisitAt(
  timestampMs: number = Date.now(),
  storage?: KeyValueStorageLike | null,
): void {
  const target = resolveBrowserStorage(storage);
  if (target === null || !Number.isFinite(timestampMs) || timestampMs <= 0) return;
  try {
    target.setItem(ARTIFACTS_LAST_VISIT_STORAGE_KEY, new Date(timestampMs).toISOString());
  } catch {
    // Ignore storage quota or privacy-mode failures.
  }
}

/** Return true when an artifact's `updatedAt` timestamp is strictly newer than `lastVisitAtMs`. */
export function isArtifactUpdatedSince(updatedAt: string, lastVisitAtMs: number | null): boolean {
  if (lastVisitAtMs === null || !Number.isFinite(lastVisitAtMs)) return false;
  const updatedMs = Date.parse(updatedAt);
  return Number.isFinite(updatedMs) && updatedMs > lastVisitAtMs;
}

/** Read the persisted library layout mode (`grid` or `list`), defaulting to `grid`. */
export function readLibraryLayout(storage?: KeyValueStorageLike | null): LibraryLayoutMode {
  const target = resolveBrowserStorage(storage);
  if (target === null) return "grid";
  try {
    return target.getItem(ARTIFACTS_LAYOUT_STORAGE_KEY) === "list" ? "list" : "grid";
  } catch {
    return "grid";
  }
}

/** Persist the selected library layout mode (`grid` or `list`). */
export function writeLibraryLayout(
  layout: LibraryLayoutMode,
  storage?: KeyValueStorageLike | null,
): void {
  const target = resolveBrowserStorage(storage);
  if (target === null) return;
  try {
    target.setItem(ARTIFACTS_LAYOUT_STORAGE_KEY, layout);
  } catch {
    // Ignore storage quota or privacy-mode failures.
  }
}

/** Read whether the starter templates row has been dismissed by the user. */
export function readTemplatesDismissed(storage?: KeyValueStorageLike | null): boolean {
  const target = resolveBrowserStorage(storage);
  if (target === null) return false;
  try {
    return target.getItem(ARTIFACTS_TEMPLATES_DISMISSED_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

/** Persist whether the starter templates row is dismissed. */
export function writeTemplatesDismissed(
  dismissed: boolean,
  storage?: KeyValueStorageLike | null,
): void {
  const target = resolveBrowserStorage(storage);
  if (target === null) return;
  try {
    target.setItem(ARTIFACTS_TEMPLATES_DISMISSED_STORAGE_KEY, dismissed ? "1" : "0");
  } catch {
    // Ignore storage quota or privacy-mode failures.
  }
}
