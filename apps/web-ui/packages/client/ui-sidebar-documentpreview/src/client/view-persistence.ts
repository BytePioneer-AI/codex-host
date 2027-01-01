/**
 * Lightweight per-session persistence for document preview view state
 * (scroll offsets, PDF page/zoom, and image zoom), surviving session-scope
 * eviction and browser reloads without persisting file bytes or text pages.
 */
import { scopeRelayV2StorageKey } from "@deepseek-ai/dsh-client-store";
import type { TabId } from "@deepseek-ai/dsh-client-ui-dockkit";
import { MAX_FIXED_ZOOM, type ZoomPreference } from "./zoom/types.ts";
import { sanitizePageOffsetRatio } from "./pdf/anchor.ts";

/** Maximum persisted view entries retained per session store (LRU). */
export const MAX_PERSISTED_VIEW_TABS = 40;

/** Default debounce delay (ms) for coalescing rapid scroll/page persistence writes. */
export const VIEW_PERSIST_DEBOUNCE_MS = 150;

const SCROLL_STORAGE_KEY = "dsh.documentpreview.scroll.v1";
const PDF_STORAGE_PREFIX = "dsh.documentpreview";
const ZOOM_STORAGE_KEY = "dsh.documentpreview.image-zoom.v1";

/** Persisted scroll position for one preview tab. */
export interface PersistedScrollView {
  readonly scrollTop: number;
  readonly scrollLeft?: number;
  readonly contentId?: string;
}

/** Persisted PDF viewing state for one tab. */
export interface PersistedPdfView {
  readonly page: number;
  readonly pageOffsetRatio?: number;
  readonly zoom?: ZoomPreference;
  readonly contentId?: string;
}

/** Persisted zoom preference for one zoomable preview tab. */
export interface PersistedZoomView {
  readonly zoom: ZoomPreference;
  readonly contentId?: string;
}

/** Minimal Storage interface for testability without browser globals. */
export type ViewStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

/** Resolved scroll coordinates ready to restore on a scrollport. */
export interface ResolvedScrollTarget {
  readonly top: number;
  readonly left: number;
}

function defaultStorage(): ViewStorage | undefined {
  try {
    if (typeof localStorage === "undefined") return undefined;
    return typeof localStorage.getItem === "function" ? localStorage : undefined;
  } catch {
    return undefined;
  }
}

function scopedKey(baseKey: string, scopeKey?: string): string {
  const scoped = scopeRelayV2StorageKey(baseKey);
  return scopeKey === undefined ? scoped : `${scoped}.${scopeKey}`;
}

export function scrollStorageKeyForScope(scopeKey?: string): string {
  return scopedKey(SCROLL_STORAGE_KEY, scopeKey);
}

export function pdfStorageKeyForScope(namespace: string, scopeKey?: string): string {
  return scopedKey(`${PDF_STORAGE_PREFIX}.${namespace}.v1`, scopeKey);
}

export function zoomStorageKeyForScope(scopeKey?: string): string {
  return scopedKey(ZOOM_STORAGE_KEY, scopeKey);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sanitizeNonNegativeOffset(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined;
  return Math.round(value * 100) / 100;
}

function sanitizeContentId(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function sanitizeZoomPreference(value: unknown): ZoomPreference | undefined {
  if (!isPlainRecord(value)) return undefined;
  if (value.kind === "fit-width") return { kind: "fit-width" };
  if (
    value.kind === "fixed" &&
    typeof value.scale === "number" &&
    Number.isFinite(value.scale) &&
    value.scale > 0 &&
    value.scale <= MAX_FIXED_ZOOM
  ) {
    return { kind: "fixed", scale: value.scale };
  }
  return undefined;
}

export function sanitizePersistedScrollView(value: unknown): PersistedScrollView | undefined {
  if (!isPlainRecord(value)) return undefined;
  const scrollTop = sanitizeNonNegativeOffset(value.scrollTop);
  if (scrollTop === undefined) return undefined;
  const scrollLeft =
    value.scrollLeft === undefined ? 0 : sanitizeNonNegativeOffset(value.scrollLeft);
  if (scrollLeft === undefined) return undefined;
  if (scrollTop === 0 && scrollLeft === 0) return undefined;
  const contentId = sanitizeContentId(value.contentId);
  return {
    scrollTop,
    ...(scrollLeft > 0 ? { scrollLeft } : {}),
    ...(contentId !== undefined ? { contentId } : {}),
  };
}

export function sanitizePersistedPdfView(value: unknown): PersistedPdfView | undefined {
  if (!isPlainRecord(value)) return undefined;
  const rawPage = value.page;
  const page =
    typeof rawPage === "number" && Number.isSafeInteger(rawPage) && rawPage >= 1 ? rawPage : 1;
  const rawRatio =
    value.pageOffsetRatio === undefined
      ? undefined
      : sanitizePageOffsetRatio(value.pageOffsetRatio);
  const pageOffsetRatio = rawRatio !== undefined && rawRatio > 0 ? rawRatio : undefined;
  const zoom = value.zoom === undefined ? undefined : sanitizeZoomPreference(value.zoom);
  const persistedZoom = zoom !== undefined && zoom.kind !== "fit-width" ? zoom : undefined;
  if (page === 1 && pageOffsetRatio === undefined && persistedZoom === undefined) return undefined;
  const contentId = sanitizeContentId(value.contentId);
  return {
    page,
    ...(pageOffsetRatio !== undefined ? { pageOffsetRatio } : {}),
    ...(persistedZoom !== undefined ? { zoom: persistedZoom } : {}),
    ...(contentId !== undefined ? { contentId } : {}),
  };
}

export function sanitizePersistedZoomView(value: unknown): PersistedZoomView | undefined {
  if (!isPlainRecord(value)) return undefined;
  const zoom = sanitizeZoomPreference(value.zoom);
  if (zoom === undefined || zoom.kind === "fit-width") return undefined;
  const contentId = sanitizeContentId(value.contentId);
  return {
    zoom,
    ...(contentId !== undefined ? { contentId } : {}),
  };
}

/**
 * Resolve a stored scroll entry against the tab's current document identity.
 * Stale offsets from a replaced document in the same tab slot resolve to `{ top: 0, left: 0 }`.
 */
export function resolveStoredScroll(
  entry: PersistedScrollView | undefined,
  contentId: string,
): ResolvedScrollTarget {
  if (entry === undefined) return { top: 0, left: 0 };
  if (entry.contentId !== undefined && entry.contentId !== contentId) return { top: 0, left: 0 };
  return {
    top: sanitizeNonNegativeOffset(entry.scrollTop) ?? 0,
    left: sanitizeNonNegativeOffset(entry.scrollLeft) ?? 0,
  };
}

/** Upsert one bounded LRU entry into a tab-keyed map (newest entry placed last). */
export function upsertBoundedTabEntry<T>(
  record: Record<TabId, T>,
  tabId: TabId,
  value: T | undefined,
  maxEntries = MAX_PERSISTED_VIEW_TABS,
): void {
  if (tabId in record) delete record[tabId];
  if (value === undefined) return;
  record[tabId] = value;
  const keys = Object.keys(record) as TabId[];
  if (keys.length > maxEntries) {
    for (const staleKey of keys.slice(0, keys.length - maxEntries)) {
      delete record[staleKey];
    }
  }
}

function readRecord<T>(
  storageKey: string,
  sanitize: (value: unknown) => T | undefined,
  storage: ViewStorage | undefined = defaultStorage(),
): Record<TabId, T> {
  if (storage === undefined) return {};
  try {
    const raw = storage.getItem(storageKey);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainRecord(parsed)) return {};
    const restored: Record<TabId, T> = {};
    for (const [tabId, value] of Object.entries(parsed)) {
      const sanitized = sanitize(value);
      if (sanitized !== undefined) {
        upsertBoundedTabEntry(restored, tabId as TabId, sanitized);
      }
    }
    return restored;
  } catch {
    return {};
  }
}

function writeRecord<T>(
  storageKey: string,
  entries: Record<TabId, T>,
  sanitize: (value: unknown) => T | undefined,
  storage: ViewStorage | undefined = defaultStorage(),
): void {
  if (storage === undefined) return;
  try {
    const clean: Record<string, T> = {};
    for (const [tabId, value] of Object.entries(entries)) {
      const sanitized = sanitize(value);
      if (sanitized !== undefined) clean[tabId] = sanitized;
    }
    const keys = Object.keys(clean);
    if (keys.length === 0) {
      storage.removeItem(storageKey);
      return;
    }
    const trimmedStart = Math.max(0, keys.length - MAX_PERSISTED_VIEW_TABS);
    let start = trimmedStart;
    while (start < keys.length) {
      const subset =
        start === 0 ? clean : Object.fromEntries(keys.slice(start).map((k) => [k, clean[k]!]));
      try {
        storage.setItem(storageKey, JSON.stringify(subset));
        return;
      } catch {
        start += 1;
      }
    }
  } catch {
    // Ignore non-fatal storage failures (private browsing / disabled storage).
  }
}

export function removePersistedViewRecord(
  storageKey: string,
  storage: ViewStorage | undefined = defaultStorage(),
): void {
  if (storage === undefined) return;
  try {
    storage.removeItem(storageKey);
  } catch {
    // Ignore storage cleanup errors.
  }
}

export function readPersistedScrollViews(
  storageKey: string,
  storage?: ViewStorage,
): Record<TabId, PersistedScrollView> {
  return readRecord(storageKey, sanitizePersistedScrollView, storage);
}

export function writePersistedScrollViews(
  storageKey: string,
  entries: Record<TabId, PersistedScrollView>,
  storage?: ViewStorage,
): void {
  writeRecord(storageKey, entries, sanitizePersistedScrollView, storage);
}

export function readPersistedPdfViews(
  storageKey: string,
  storage?: ViewStorage,
): Record<TabId, PersistedPdfView> {
  return readRecord(storageKey, sanitizePersistedPdfView, storage);
}

export function writePersistedPdfViews(
  storageKey: string,
  entries: Record<TabId, PersistedPdfView>,
  storage?: ViewStorage,
): void {
  writeRecord(storageKey, entries, sanitizePersistedPdfView, storage);
}

export function readPersistedZoomViews(
  storageKey: string,
  storage?: ViewStorage,
): Record<TabId, PersistedZoomView> {
  return readRecord(storageKey, sanitizePersistedZoomView, storage);
}

export function writePersistedZoomViews(
  storageKey: string,
  entries: Record<TabId, PersistedZoomView>,
  storage?: ViewStorage,
): void {
  writeRecord(storageKey, entries, sanitizePersistedZoomView, storage);
}

/** Active dirty debounced writers flushed together on unmount, pagehide, or background hide. */
const dirtyWriters = new Set<() => void>();
let windowFlushHookBound = false;
let documentFlushHookBound = false;

function ensureLifecycleFlushHooks(): void {
  if (
    !windowFlushHookBound &&
    typeof window !== "undefined" &&
    typeof window.addEventListener === "function"
  ) {
    window.addEventListener("pagehide", flushDirtyViewWriters);
    windowFlushHookBound = true;
  }
  if (
    !documentFlushHookBound &&
    typeof document !== "undefined" &&
    typeof document.addEventListener === "function"
  ) {
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") flushDirtyViewWriters();
    });
    documentFlushHookBound = true;
  }
}

interface StorageOwnerRecord {
  active: boolean;
  cancel?: () => void;
  forgetTab?: (tabId: TabId) => void;
}

const activeStorageOwners = new Map<string, StorageOwnerRecord>();

export interface ViewPersistenceOwnership {
  /** True while this store instance remains the authoritative owner of `storageKey`. */
  isActive(): boolean;
  /** Attach the store's debounced writer cancellation and forget handler after initialization. */
  bind(hooks: { readonly cancel?: () => void; readonly forgetTab?: (tabId: TabId) => void }): void;
  /** Forward a late `forget(tabId)` from a superseded store to the current active owner. */
  forwardForget(tabId: TabId): void;
}

/**
 * Claim exclusive write ownership of `storageKey` for a newly created session store instance.
 *
 * Any prior instance for the same key is revoked and its pending debounced writer is
 * cancelled so stale snapshots from evicted session scopes can never overwrite newer state.
 */
export function claimViewPersistenceOwnership(storageKey: string): ViewPersistenceOwnership {
  const previous = activeStorageOwners.get(storageKey);
  if (previous !== undefined) {
    previous.active = false;
    previous.cancel?.();
  }
  const record: StorageOwnerRecord = { active: true };
  activeStorageOwners.set(storageKey, record);
  return {
    isActive() {
      return record.active;
    },
    bind(hooks) {
      if (!record.active) return;
      record.cancel = hooks.cancel;
      record.forgetTab = hooks.forgetTab;
    },
    forwardForget(tabId) {
      const current = activeStorageOwners.get(storageKey);
      if (current !== undefined && current !== record && current.active) {
        current.forgetTab?.(tabId);
      }
    },
  };
}

/** Synchronously flush every pending debounced view-state persistence write. */
export function flushDirtyViewWriters(): void {
  for (const flush of [...dirtyWriters]) {
    flush();
  }
}

export interface DebouncedStorageWriter {
  /** Coalesce a write after `delayMs`; automatically registers for lifecycle flushes while dirty. */
  schedule(): void;
  /** Immediately commit a pending write (no-op if not dirty). */
  flush(): void;
  /** Immediately commit unconditionally and cancel any pending timer. */
  writeNow(): void;
  /** Cancel any pending write without committing. */
  cancel(): void;
}

/**
 * Create a leak-free debounced writer: the writer joins `dirtyWriters` only while a
 * write is actually pending and removes itself immediately on flush, timer fire, or cancel.
 */
export function createDebouncedStorageWriter(
  write: () => void,
  delayMs = VIEW_PERSIST_DEBOUNCE_MS,
): DebouncedStorageWriter {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let dirty = false;

  const commit = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    dirty = false;
    dirtyWriters.delete(flush);
    write();
  };

  const flush = (): void => {
    if (!dirty) return;
    commit();
  };

  const cancel = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    dirty = false;
    dirtyWriters.delete(flush);
  };

  const schedule = (): void => {
    ensureLifecycleFlushHooks();
    dirty = true;
    dirtyWriters.add(flush);
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(commit, delayMs);
    (timer as { unref?: () => void }).unref?.();
  };

  const writeNow = (): void => {
    commit();
  };

  return { schedule, flush, writeNow, cancel };
}
