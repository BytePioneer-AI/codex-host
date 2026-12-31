import {
  USAGE_STATISTICS_RANGES,
  usageStatisticsResultSchema,
  type UsageStatisticsRange,
  type UsageStatisticsResult,
} from "@codexhost/shared-contracts";

import { MEASURES, type Measure } from "./format.js";
import { LOCAL_USAGE_HOST_ID } from "./usage-hosts.js";

export type Granularity = "day" | "week" | "month";

export const AUTO_REFRESH_CHOICES = [0, 30_000, 60_000, 300_000] as const;

export interface UsageViewState {
  hostId: string;
  range: UsageStatisticsRange;
  measure: Measure;
  granularity: Granularity | null;
  harness: string;
  model: string;
  project: string;
  autoRefreshMs: number;
  includeSubagents: boolean;
}

export interface UsageStatisticsSwrKey {
  readonly hostId: string;
  readonly range: UsageStatisticsRange;
  readonly timeZone: string;
  readonly harness: string;
  readonly model: string;
  readonly project: string;
  readonly date: string | null;
  readonly includeSubagents: boolean;
}

export interface CachedUsageStatisticsSnapshot {
  readonly result: UsageStatisticsResult;
  readonly loadedAt: number;
}

export interface CachedHostPluginEntry {
  readonly id: string;
  readonly name: string;
}

/** Per-viewer view state: range, measure, filters and refresh survive leaving the page. */
const VIEW_STORAGE_KEY = "codexhost.console.usageStatistics.view.v2";
/** Lightweight persisted snapshot for the default unfiltered local view across reloads. */
const SNAPSHOT_STORAGE_KEY = "codexhost.console.usageStatistics.snapshot.v1";
const MAX_MEMORY_SNAPSHOTS = 16;
const MEMORY_SNAPSHOT_TTL_MS = 10 * 60_000;
const PERSISTED_SNAPSHOT_TTL_MS = 24 * 60 * 60_000;
const MAX_PERSISTED_SNAPSHOT_BYTES = 64 * 1024;

interface DocumentSwrStore {
  readonly snapshots: Map<string, CachedUsageStatisticsSnapshot>;
  readonly hostPlugins: Map<string, readonly CachedHostPluginEntry[]>;
}

const documentSwrStores = new WeakMap<Document, DocumentSwrStore>();

function relayScope(): string {
  const g = (
    globalThis as {
      __CODEXHOST_RELAY_V2__?: { hostId?: unknown; getState?: () => { hostId?: unknown } };
    }
  ).__CODEXHOST_RELAY_V2__;
  if (typeof g !== "object" || g === null) return "";
  let hostId = typeof g.hostId === "string" ? g.hostId.trim() : "";
  if (!hostId) {
    try {
      const fromState = g.getState?.()?.hostId;
      hostId = typeof fromState === "string" ? fromState.trim() : "";
    } catch {
      hostId = "";
    }
  }
  return hostId ? encodeURIComponent(hostId) : "";
}

function scopedStorageKey(baseKey: string): string {
  const scope = relayScope();
  return scope ? `${baseKey}:${scope}` : baseKey;
}

export function usageViewStorageKey(): string {
  return scopedStorageKey(VIEW_STORAGE_KEY);
}

export function readUsageView(): Partial<UsageViewState> {
  try {
    const value: unknown = JSON.parse(window.localStorage.getItem(usageViewStorageKey()) ?? "null");
    if (!value || typeof value !== "object") return {};
    const view = value as Record<string, unknown>;
    const text = (name: string): string | undefined =>
      typeof view[name] === "string" ? (view[name] as string) : undefined;
    const range = text("range") as UsageStatisticsRange | undefined;
    const measure = text("measure") as Measure | undefined;
    const granularity = text("granularity");
    const hostId = text("hostId");
    const harness = text("harness");
    const model = text("model");
    const project = text("project");
    const auto = Number(view.autoRefreshMs);
    const includeSubagents =
      typeof view.includeSubagents === "boolean" ? view.includeSubagents : undefined;
    return {
      ...(range && USAGE_STATISTICS_RANGES.includes(range) ? { range } : {}),
      ...(measure && MEASURES.includes(measure) ? { measure } : {}),
      ...(granularity === "day" || granularity === "week" || granularity === "month"
        ? { granularity }
        : {}),
      ...(hostId !== undefined && hostId.length > 0 ? { hostId } : {}),
      ...(harness !== undefined ? { harness } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(project !== undefined ? { project } : {}),
      ...((AUTO_REFRESH_CHOICES as readonly number[]).includes(auto)
        ? { autoRefreshMs: auto }
        : {}),
      ...(includeSubagents !== undefined ? { includeSubagents } : {}),
    };
  } catch {
    return {};
  }
}

export function writeUsageView(view: UsageViewState): void {
  try {
    window.localStorage.setItem(usageViewStorageKey(), JSON.stringify(view));
  } catch {
    // Storage may be unavailable; the view then starts from defaults next time.
  }
}

function getStore(doc: Document): DocumentSwrStore {
  let store = documentSwrStores.get(doc);
  if (!store) {
    store = { snapshots: new Map(), hostPlugins: new Map() };
    documentSwrStores.set(doc, store);
  }
  return store;
}

function serializeSwrKey(key: UsageStatisticsSwrKey): string {
  return JSON.stringify([
    relayScope(),
    key.hostId,
    key.range,
    key.timeZone,
    key.harness,
    key.model,
    key.project,
    key.date,
    key.includeSubagents,
  ]);
}

function isPersistableDefaultKey(key: UsageStatisticsSwrKey): boolean {
  return (
    key.hostId === LOCAL_USAGE_HOST_ID &&
    key.harness === "" &&
    key.model === "" &&
    key.project === "" &&
    key.date === null &&
    !key.includeSubagents
  );
}

function readPersistedSnapshot(
  key: UsageStatisticsSwrKey,
  nowMs: number,
): CachedUsageStatisticsSnapshot | null {
  if (!isPersistableDefaultKey(key)) return null;
  try {
    const raw = window.localStorage.getItem(scopedStorageKey(SNAPSHOT_STORAGE_KEY));
    if (!raw || raw.length > MAX_PERSISTED_SNAPSHOT_BYTES) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    const record = parsed as Record<string, unknown>;
    if (
      record.hostId !== key.hostId ||
      record.range !== key.range ||
      record.timeZone !== key.timeZone ||
      typeof record.loadedAt !== "number" ||
      !Number.isFinite(record.loadedAt) ||
      nowMs - record.loadedAt > PERSISTED_SNAPSHOT_TTL_MS
    ) {
      return null;
    }
    const result = usageStatisticsResultSchema.safeParse(record.result);
    if (!result.success) return null;
    return { result: result.data, loadedAt: record.loadedAt };
  } catch {
    return null;
  }
}

function writePersistedSnapshot(
  key: UsageStatisticsSwrKey,
  snapshot: CachedUsageStatisticsSnapshot,
): void {
  if (!isPersistableDefaultKey(key) || !snapshot.result.reading.complete) {
    return;
  }
  if (snapshot.result.totals.requests <= 0) {
    try {
      window.localStorage.removeItem(scopedStorageKey(SNAPSHOT_STORAGE_KEY));
    } catch {
      // Ignore unavailable storage.
    }
    return;
  }
  try {
    const serialized = JSON.stringify({
      hostId: key.hostId,
      range: key.range,
      timeZone: key.timeZone,
      loadedAt: snapshot.loadedAt,
      result: snapshot.result,
    });
    if (serialized.length > MAX_PERSISTED_SNAPSHOT_BYTES) return;
    window.localStorage.setItem(scopedStorageKey(SNAPSHOT_STORAGE_KEY), serialized);
  } catch {
    // Ignore storage quota or privacy-mode errors.
  }
}

function setMemorySnapshot(
  store: DocumentSwrStore,
  cacheKey: string,
  snapshot: CachedUsageStatisticsSnapshot,
): void {
  if (store.snapshots.has(cacheKey)) {
    store.snapshots.delete(cacheKey);
  } else if (store.snapshots.size >= MAX_MEMORY_SNAPSHOTS) {
    const oldest = store.snapshots.keys().next().value;
    if (oldest !== undefined) store.snapshots.delete(oldest);
  }
  store.snapshots.set(cacheKey, snapshot);
}

export function readUsageSwrSnapshot(
  doc: Document,
  key: UsageStatisticsSwrKey,
  nowMs = Date.now(),
): CachedUsageStatisticsSnapshot | null {
  const store = getStore(doc);
  const cacheKey = serializeSwrKey(key);
  const cached = store.snapshots.get(cacheKey);
  if (cached) {
    if (nowMs - cached.loadedAt <= MEMORY_SNAPSHOT_TTL_MS) {
      store.snapshots.delete(cacheKey);
      store.snapshots.set(cacheKey, cached);
      return cached;
    }
    store.snapshots.delete(cacheKey);
  }
  const persisted = readPersistedSnapshot(key, nowMs);
  if (persisted) {
    setMemorySnapshot(store, cacheKey, persisted);
    return persisted;
  }
  return null;
}

export function writeUsageSwrSnapshot(
  doc: Document,
  key: UsageStatisticsSwrKey,
  result: UsageStatisticsResult,
  loadedAt = Date.now(),
): void {
  const store = getStore(doc);
  const snapshot: CachedUsageStatisticsSnapshot = { result, loadedAt };
  setMemorySnapshot(store, serializeSwrKey(key), snapshot);
  writePersistedSnapshot(key, snapshot);
}

function hostPluginKey(hostId: string): string {
  return `${relayScope()}\u0000${hostId}`;
}

export function readCachedHostPlugins(
  doc: Document,
  hostId: string,
): readonly CachedHostPluginEntry[] | undefined {
  return getStore(doc).hostPlugins.get(hostPluginKey(hostId));
}

export function writeCachedHostPlugins(
  doc: Document,
  hostId: string,
  plugins: readonly CachedHostPluginEntry[],
): void {
  getStore(doc).hostPlugins.set(hostPluginKey(hostId), plugins);
}

export function clearUsageStatisticsSwrCache(doc?: Document): void {
  if (doc) {
    documentSwrStores.delete(doc);
  }
  try {
    window.localStorage.removeItem(scopedStorageKey(SNAPSHOT_STORAGE_KEY));
  } catch {
    // Ignore unavailable storage.
  }
}
