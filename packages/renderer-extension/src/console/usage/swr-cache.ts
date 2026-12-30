import {
  USAGE_STATISTICS_RANGES,
  usageStatisticsResultSchema,
  type UsageStatisticsRange,
  type UsageStatisticsResult,
} from "@codexhost/shared-contracts";

import { MEASURES, type Measure } from "./format.js";
import { LOCAL_USAGE_HOST_ID } from "./usage-hosts.js";
import {
  activeCodexHomeScope,
  codexHomeConnectionKey,
  onCodexHomeScopeChanged,
  scopedStorageKey,
} from "../../renderer-codex-isolation-client.js";
import type { RendererSettingsPageMountContext } from "../../settings/core.js";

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
  readonly codexHomeScope?: string | undefined;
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
  readonly connection: string;
  readonly snapshots: Map<string, CachedUsageStatisticsSnapshot>;
  readonly hostPlugins: Map<string, readonly CachedHostPluginEntry[]>;
  pendingView?: { edits: Partial<UsageViewState>; unsubscribe: () => void };
}

const documentSwrStores = new WeakMap<Document, DocumentSwrStore>();

export function usageViewStorageKey(codexHomeScope?: string | null): string | null {
  const scope = activeCodexHomeScope(codexHomeScope);
  return scope === null ? null : scopedStorageKey(VIEW_STORAGE_KEY, scope);
}

export function readUsageView(): Partial<UsageViewState> {
  try {
    const key = usageViewStorageKey();
    if (key === null) return {};
    const value: unknown = JSON.parse(window.localStorage.getItem(key) ?? "null");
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
    const key = usageViewStorageKey();
    if (key !== null) window.localStorage.setItem(key, JSON.stringify(view));
  } catch {
    // Storage may be unavailable; the view then starts from defaults next time.
  }
}

function initialUsageView(): UsageViewState {
  const saved = readUsageView();
  return {
    hostId: saved.hostId ?? LOCAL_USAGE_HOST_ID,
    range: saved.range ?? "30d",
    measure: saved.measure ?? "cost",
    granularity: saved.granularity ?? null,
    harness: saved.harness ?? "",
    model: saved.model ?? "",
    project: saved.project ?? "",
    autoRefreshMs: saved.autoRefreshMs ?? 0,
    includeSubagents: saved.includeSubagents ?? false,
  };
}

/** Read the profile only after confirmation. Defaults shown during discovery are not edits. */
function commitUsageEdits(edits: Partial<UsageViewState>): UsageViewState {
  const view = initialUsageView();
  const applicable = { ...edits };
  // Discovery starts on the local Host. Restoring another machine keeps its
  // filters, including when a filter was cleared on the local machine.
  if (edits.hostId === undefined && view.hostId !== LOCAL_USAGE_HOST_ID) {
    delete applicable.harness;
    delete applicable.model;
    delete applicable.project;
  }
  if (!Object.keys(applicable).length) return view;
  Object.assign(view, applicable);
  writeUsageView(view);
  return view;
}

/** Keep only the edits, never the unmounted page, while waiting for this Host to confirm. */
function deferUsageView(store: DocumentSwrStore, edits: Partial<UsageViewState>): void {
  store.pendingView?.unsubscribe();
  const unsubscribe = onCodexHomeScopeChanged(() => {
    if (store.pendingView?.unsubscribe !== unsubscribe) return;
    if (store.connection === codexHomeConnectionKey()) {
      if (activeCodexHomeScope() === null) return;
      commitUsageEdits(edits);
    }
    unsubscribe();
    delete store.pendingView;
  });
  store.pendingView = { edits, unsubscribe };
}

/** Retire in-flight queries and controls together when the Host confirms a different profile. */
export function withScopedUsageView(
  mount: (
    context: RendererSettingsPageMountContext,
    view: Readonly<UsageViewState>,
    save: (edits: Partial<UsageViewState>) => void,
  ) => () => void,
) {
  return (context: RendererSettingsPageMountContext): (() => void) => {
    const doc = context.content.ownerDocument;
    let store = getStore(doc);
    const pending = store.pendingView;
    pending?.unsubscribe();
    delete store.pendingView;
    let scope = activeCodexHomeScope();
    let draft = scope === null ? pending?.edits : undefined;
    const mountView = (view: UsageViewState): (() => void) => {
      let active = true;
      const cleanup = mount(context, view, (edits) => {
        if (!active || context.signal.aborted || store.connection !== codexHomeConnectionKey())
          return;
        Object.assign(view, edits);
        if (scope === null) draft = { ...draft, ...edits };
        else writeUsageView(view);
      });
      return () => {
        active = false;
        cleanup();
      };
    };
    let dispose = mountView({ ...initialUsageView(), ...draft });
    const unsubscribe = onCodexHomeScopeChanged(() => {
      const next = activeCodexHomeScope();
      const nextStore = getStore(doc);
      if (context.signal.aborted || (next === scope && nextStore === store)) return;
      dispose();
      const view = draft && nextStore === store ? commitUsageEdits(draft) : initialUsageView();
      store = nextStore;
      scope = next;
      draft = undefined;
      dispose = mountView(view);
    });
    const leave = (): void => {
      unsubscribe();
      if (draft && store.connection === codexHomeConnectionKey()) {
        deferUsageView(store, draft);
        draft = undefined;
      }
    };
    context.signal.addEventListener("abort", leave, { once: true });
    return () => {
      context.signal.removeEventListener("abort", leave);
      leave();
      dispose();
    };
  };
}

function getStore(doc: Document): DocumentSwrStore {
  const connection = codexHomeConnectionKey();
  let store = documentSwrStores.get(doc);
  if (!store || store.connection !== connection) {
    store?.pendingView?.unsubscribe();
    store = { connection, snapshots: new Map(), hostPlugins: new Map() };
    documentSwrStores.set(doc, store);
  }
  return store;
}

function serializeSwrKey(key: UsageStatisticsSwrKey): string {
  return JSON.stringify([
    activeCodexHomeScope(key.codexHomeScope) ?? "__unconfirmed__",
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
  const expectedScope = activeCodexHomeScope(key.codexHomeScope);
  if (expectedScope === null) return null;
  try {
    const raw = window.localStorage.getItem(scopedStorageKey(SNAPSHOT_STORAGE_KEY, expectedScope));
    if (!raw || raw.length > MAX_PERSISTED_SNAPSHOT_BYTES) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    const record = parsed as Record<string, unknown>;
    const storedScope =
      typeof record.codexHomeScope === "string" ? record.codexHomeScope : undefined;
    if (expectedScope !== "shared") {
      if (storedScope !== expectedScope) return null;
    } else if (storedScope !== undefined && storedScope !== "shared") {
      return null;
    }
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
  const expectedScope = activeCodexHomeScope(key.codexHomeScope);
  if (expectedScope === null) return;
  const storageKey = scopedStorageKey(SNAPSHOT_STORAGE_KEY, expectedScope);
  if (snapshot.result.totals.requests <= 0) {
    try {
      window.localStorage.removeItem(storageKey);
    } catch {
      // Ignore unavailable storage.
    }
    return;
  }
  try {
    const serialized = JSON.stringify({
      codexHomeScope: expectedScope,
      hostId: key.hostId,
      range: key.range,
      timeZone: key.timeZone,
      loadedAt: snapshot.loadedAt,
      result: snapshot.result,
    });
    if (serialized.length > MAX_PERSISTED_SNAPSHOT_BYTES) return;
    window.localStorage.setItem(storageKey, serialized);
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

function hostPluginKey(hostId: string, codexHomeScope?: string | null): string {
  return `${activeCodexHomeScope(codexHomeScope) ?? "__unconfirmed__"}\u0000${hostId}`;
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
    documentSwrStores.get(doc)?.pendingView?.unsubscribe();
    documentSwrStores.delete(doc);
  }
  try {
    const scope = activeCodexHomeScope();
    if (scope !== null)
      window.localStorage.removeItem(scopedStorageKey(SNAPSHOT_STORAGE_KEY, scope));
  } catch {
    // Ignore unavailable storage.
  }
}
