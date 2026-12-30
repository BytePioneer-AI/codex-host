/**
 * Bounded IndexedDB local-first tail cache storing the last 2 durable turns of recently
 * visited sessions (~16 MiB total LRU cap) so cold session opens and remote Peer switches
 * paint on Frame 0 while live `session/follow` reconciles authoritatively in the background.
 *
 * Gracefully degrades to a bounded in-memory-only fallback (or no-op) when `indexedDB` is
 * unavailable (SSR, Node, private browsing, or storage quota errors).
 */
import {
  getCodexHomeScope,
  onCodexHomeScopeConfirmed,
  scopeCodexProfileStorageKey,
} from "@deepseek-ai/dsh-client-store";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type { SessionEventLikeEntry, SessionLiveEventEntry } from "../contract/events.ts";
import { estimateEventEntriesBytes } from "../memory-budget.ts";

// v1 could contain tails from multiple Codex homes. Rebuild this derived cache.
export const TAIL_CACHE_DB_NAME = "codexhost.session-tail-cache.v2";
export const TAIL_CACHE_STORE_NAME = "tails";
export const TAIL_CACHE_DB_VERSION = 1;

/** Total persistent LRU byte cap across all cached sessions (~16 MiB). */
export const DEFAULT_TAIL_CACHE_MAX_BYTES = 16 * 1024 * 1024;
/** Maximum byte footprint for a single cached session tail (~4 MiB). */
export const DEFAULT_TAIL_CACHE_MAX_ENTRY_BYTES = 4 * 1024 * 1024;
/** Bounded synchronous RAM mirror for instant Frame-0 `peek()` reads (~4 MiB). */
export const DEFAULT_TAIL_CACHE_HOT_MEMORY_BYTES = 4 * 1024 * 1024;
/** Number of recent turns persisted per session. */
export const DEFAULT_TAIL_CACHE_MAX_TURNS = 2;

export interface CachedSessionTail {
  readonly sessionId: SessionId;
  readonly entries: readonly SessionLiveEventEntry[];
  readonly hasMore: boolean;
  readonly updatedAt: number;
  readonly lastAccessedAt: number;
  readonly bytes: number;
}

export interface SessionTailCacheOptions {
  readonly dbName?: string;
  readonly maxBytes?: number;
  readonly maxEntryBytes?: number;
  readonly hotMemoryMaxBytes?: number;
  readonly maxTurns?: number;
  /** Explicit IndexedDB factory override (`null` forces IDB-disabled degradation). */
  readonly indexedDB?: IDBFactory | null;
  readonly now?: () => number;
}

interface LruIndexEntry {
  bytes: number;
  lastAccessedAt: number;
}

/**
 * Extract the last `maxTurns` durable turns from a session event window, stripping
 * process-local transient streaming chunks.
 */
export function extractTailTurns(
  entries: readonly SessionEventLikeEntry[],
  hasMore: boolean,
  maxTurns = DEFAULT_TAIL_CACHE_MAX_TURNS,
): { readonly entries: readonly SessionLiveEventEntry[]; readonly hasMore: boolean } | undefined {
  if (entries.length === 0 || maxTurns <= 0) return undefined;
  const durable: SessionLiveEventEntry[] = [];
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]!;
    if (entry.type === "event") durable.push(entry);
  }
  if (durable.length === 0) return undefined;

  let turnStarts = 0;
  let cutIndex = 0;
  for (let i = durable.length - 1; i >= 0; i -= 1) {
    if (durable[i]!.event.type === "turn/start") {
      turnStarts += 1;
      if (turnStarts === maxTurns) {
        cutIndex = i;
        break;
      }
    }
  }
  // Include an immediately preceding `user/message` when a host logs the prompt right before `turn/start`.
  if (cutIndex > 0 && durable[cutIndex - 1]!.event.type === "user/message") {
    cutIndex -= 1;
  }
  const sliced = cutIndex > 0 ? durable.slice(cutIndex) : durable;
  return {
    entries: sliced,
    hasMore: hasMore || cutIndex > 0,
  };
}

function isValidCachedTail(value: unknown): value is CachedSessionTail {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Partial<CachedSessionTail>;
  return (
    typeof record.sessionId === "string" &&
    Array.isArray(record.entries) &&
    typeof record.hasMore === "boolean" &&
    typeof record.updatedAt === "number" &&
    typeof record.lastAccessedAt === "number" &&
    typeof record.bytes === "number" &&
    Number.isFinite(record.bytes) &&
    record.bytes >= 0
  );
}

function requestToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => {
      resolve(request.result);
    };
    request.onerror = () => {
      reject(request.error ?? new Error("IndexedDB request failed"));
    };
  });
}

function transactionDone(tx: IDBTransaction): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => {
      resolve();
    };
    tx.onerror = () => {
      reject(tx.error ?? new Error("IndexedDB transaction failed"));
    };
    tx.onabort = () => {
      reject(tx.error ?? new Error("IndexedDB transaction aborted"));
    };
  });
}

/**
 * Bounded LRU tail cache backed by IndexedDB with a synchronous hot RAM mirror for Frame-0 reads.
 */
export class SessionTailCache {
  private dbName: string | undefined;
  private readonly unsubscribeScope?: () => void;
  private readonly maxBytes: number;
  private readonly maxEntryBytes: number;
  private readonly hotMemoryMaxBytes: number;
  private readonly maxTurns: number;
  private readonly idbFactory: IDBFactory | null;
  private readonly now: () => number;

  private readonly lruIndex = new Map<SessionId, LruIndexEntry>();
  private totalTrackedBytes = 0;

  private readonly hotMemory = new Map<SessionId, CachedSessionTail>();
  private hotMemoryBytes = 0;

  private db: IDBDatabase | null = null;
  private opening: Promise<IDBDatabase | null> | null = null;
  private idbDisabled = false;
  private closed = false;

  constructor(options: SessionTailCacheOptions = {}) {
    this.dbName = options.dbName;
    if (options.dbName === undefined) {
      const currentName = () =>
        getCodexHomeScope() ? scopeCodexProfileStorageKey(TAIL_CACHE_DB_NAME) : undefined;
      this.dbName = currentName();
      this.unsubscribeScope = onCodexHomeScopeConfirmed(() => {
        const next = currentName();
        if (this.closed || this.dbName === next) return;
        // A bound cache belongs to exactly one page generation. Only the initial
        // Relay handshake can promote a memory-only cache to persistent storage.
        if (this.dbName !== undefined) return this.close();
        this.clearMemory();
        this.dbName = next;
        void this.preload();
      });
    }
    this.maxBytes = Math.max(0, options.maxBytes ?? DEFAULT_TAIL_CACHE_MAX_BYTES);
    this.maxEntryBytes = Math.min(
      this.maxBytes,
      Math.max(0, options.maxEntryBytes ?? DEFAULT_TAIL_CACHE_MAX_ENTRY_BYTES),
    );
    this.hotMemoryMaxBytes = Math.min(
      this.maxBytes,
      Math.max(0, options.hotMemoryMaxBytes ?? DEFAULT_TAIL_CACHE_HOT_MEMORY_BYTES),
    );
    this.maxTurns = Math.max(1, options.maxTurns ?? DEFAULT_TAIL_CACHE_MAX_TURNS);
    this.now = options.now ?? Date.now;
    if (options.indexedDB !== undefined) {
      this.idbFactory = options.indexedDB;
    } else {
      let detected: IDBFactory | null = null;
      try {
        detected = typeof indexedDB !== "undefined" ? indexedDB : null;
      } catch {
        detected = null;
      }
      this.idbFactory = detected;
    }
    if (this.idbFactory === null || this.maxBytes === 0) {
      this.idbDisabled = true;
    }
  }

  /** Whether persistent IndexedDB storage is currently active. */
  get isIndexedDbAvailable(): boolean {
    return this.dbName !== undefined && !this.idbDisabled && !this.closed;
  }

  /** Number of tracked entries across the LRU budget. */
  get size(): number {
    return this.lruIndex.size;
  }

  /** Total estimated bytes currently accounted for in the LRU budget. */
  get totalBytes(): number {
    return this.totalTrackedBytes;
  }

  /** Non-blocking startup warm-up: loads persisted LRU metadata and recent hot tails into RAM. */
  async preload(): Promise<void> {
    if (this.closed || this.idbDisabled) return;
    await this.ensureDb();
  }

  /**
   * Synchronous Frame-0 read from the hot RAM mirror.
   * Refreshes LRU recency on hit without blocking on IndexedDB.
   */
  peek(sessionId: SessionId): CachedSessionTail | undefined {
    if (this.closed) return undefined;
    const hit = this.hotMemory.get(sessionId);
    if (hit === undefined) return undefined;
    const accessedAt = this.now();
    const touched: CachedSessionTail = { ...hit, lastAccessedAt: accessedAt };
    this.hotMemory.delete(sessionId);
    this.hotMemory.set(sessionId, touched);
    this.touchLruIndex(sessionId, touched.bytes, accessedAt);
    if (!this.idbDisabled && this.db !== null) {
      void this.writeRecordToDb(this.db, touched, []);
    }
    return touched;
  }

  /**
   * Read one cached session tail from RAM or IndexedDB, updating LRU recency on hit.
   * Returns `undefined` on miss or when storage is unavailable.
   */
  async get(sessionId: SessionId): Promise<CachedSessionTail | undefined> {
    if (this.closed) return undefined;
    const hot = this.peek(sessionId);
    if (hot !== undefined) return hot;
    if (this.idbDisabled) return undefined;
    const db = await this.ensureDb();
    if (db === null || this.closed) return undefined;
    try {
      const tx = db.transaction(TAIL_CACHE_STORE_NAME, "readonly");
      const raw = await requestToPromise<unknown>(
        tx.objectStore(TAIL_CACHE_STORE_NAME).get(sessionId),
      );
      if (this.closed || this.db !== db || !isValidCachedTail(raw) || raw.entries.length === 0)
        return undefined;
      const accessedAt = this.now();
      const touched: CachedSessionTail = { ...raw, lastAccessedAt: accessedAt };
      this.setHotMemory(touched);
      this.touchLruIndex(sessionId, touched.bytes, accessedAt);
      void this.writeRecordToDb(db, touched, []);
      return touched;
    } catch {
      this.disableIdb();
      return undefined;
    }
  }

  /**
   * Persist the last `maxTurns` durable turns for `sessionId`, enforcing the total byte cap
   * via LRU eviction across both memory and IndexedDB.
   * @returns `true` when stored, `false` when empty, oversized, or closed.
   */
  async put(
    sessionId: SessionId,
    entries: readonly SessionEventLikeEntry[],
    hasMore: boolean,
  ): Promise<boolean> {
    if (this.closed || this.maxBytes === 0) return false;
    const extracted = extractTailTurns(entries, hasMore, this.maxTurns);
    if (extracted === undefined) {
      await this.delete(sessionId);
      return false;
    }
    const bytes = Math.max(0, estimateEventEntriesBytes(extracted.entries));
    if (bytes === 0 || bytes > this.maxEntryBytes || bytes > this.maxBytes) {
      await this.delete(sessionId);
      return false;
    }
    const timestamp = this.now();
    const record: CachedSessionTail = {
      sessionId,
      entries: extracted.entries,
      hasMore: extracted.hasMore,
      updatedAt: timestamp,
      lastAccessedAt: timestamp,
      bytes,
    };

    if (this.isIndexedDbAvailable) {
      // Ensure existing persisted keys are reflected in `lruIndex` before computing evictions.
      await this.ensureDb();
      if (this.closed) return false;
    }

    const evicted = this.upsertLruIndex(sessionId, bytes, timestamp);
    for (const evictedId of evicted) {
      this.deleteHotMemory(evictedId);
    }
    this.setHotMemory(record);

    if (!this.idbDisabled && this.db !== null) {
      await this.writeRecordToDb(this.db, record, evicted);
    }
    return true;
  }

  /** Remove one session from both RAM mirror and IndexedDB (e.g. on deletion). */
  async delete(sessionId: SessionId): Promise<void> {
    if (this.closed) return;
    this.deleteHotMemory(sessionId);
    this.deleteLruIndex(sessionId);
    if (this.idbDisabled) return;
    const db = await this.ensureDb();
    if (db === null || this.closed) return;
    try {
      const tx = db.transaction(TAIL_CACHE_STORE_NAME, "readwrite");
      tx.objectStore(TAIL_CACHE_STORE_NAME).delete(sessionId);
      await transactionDone(tx);
    } catch {
      this.disableIdb();
    }
  }

  /** Close the IndexedDB handle and release in-memory mirrors. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.unsubscribeScope?.();
    this.clearMemory();
    this.disableIdb();
  }

  private clearMemory(): void {
    this.hotMemory.clear();
    this.hotMemoryBytes = 0;
    this.lruIndex.clear();
    this.totalTrackedBytes = 0;
  }

  private disableIdb(): void {
    this.idbDisabled = true;
    try {
      this.db?.close();
    } catch {
      // Ignore close failures on degraded handles.
    }
    this.db = null;
    this.opening = null;
  }

  private ensureDb(): Promise<IDBDatabase | null> {
    if (!this.isIndexedDbAvailable || this.idbFactory === null) return Promise.resolve(null);
    if (this.db !== null) return Promise.resolve(this.db);
    if (this.opening !== null) return this.opening;
    this.opening = this.openAndHydrate().finally(() => {
      this.opening = null;
    });
    return this.opening;
  }

  private async openAndHydrate(): Promise<IDBDatabase | null> {
    const name = this.dbName;
    if (name === undefined || this.closed || this.idbDisabled || this.idbFactory === null)
      return null;
    let db: IDBDatabase;
    try {
      db = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = this.idbFactory!.open(name, TAIL_CACHE_DB_VERSION);
        request.onupgradeneeded = () => {
          const upgrading = request.result;
          if (!upgrading.objectStoreNames.contains(TAIL_CACHE_STORE_NAME)) {
            upgrading.createObjectStore(TAIL_CACHE_STORE_NAME, { keyPath: "sessionId" });
          }
        };
        request.onsuccess = () => {
          resolve(request.result);
        };
        request.onerror = () => {
          reject(request.error ?? new Error("Failed to open tail cache IndexedDB"));
        };
        request.onblocked = () => {
          reject(new Error("Tail cache IndexedDB open blocked"));
        };
      });
    } catch {
      this.disableIdb();
      return null;
    }

    if (this.closed) {
      try {
        db.close();
      } catch {
        // Ignore teardown close error.
      }
      return null;
    }

    db.onversionchange = () => {
      this.disableIdb();
    };
    this.db = db;
    await this.hydrateFromDb(db);
    return this.db;
  }

  private async hydrateFromDb(db: IDBDatabase): Promise<void> {
    try {
      const tx = db.transaction(TAIL_CACHE_STORE_NAME, "readonly");
      const rawAll = await requestToPromise<unknown[]>(
        tx.objectStore(TAIL_CACHE_STORE_NAME).getAll(),
      );
      if (this.closed || this.db !== db) return;
      const valid: CachedSessionTail[] = [];
      for (const item of rawAll) {
        if (isValidCachedTail(item) && item.entries.length > 0) {
          valid.push(item);
        }
      }
      // Sort oldest-first so insertion order matches LRU order.
      valid.sort((left, right) => left.lastAccessedAt - right.lastAccessedAt);

      const evicted: SessionId[] = [];
      for (const record of valid) {
        if (this.lruIndex.has(record.sessionId)) continue;
        const overflow = this.upsertLruIndex(record.sessionId, record.bytes, record.lastAccessedAt);
        for (const id of overflow) evicted.push(id);
      }

      // Seed the synchronous RAM mirror starting from the most recently accessed entries.
      const evictedSet = new Set(evicted);
      for (let i = valid.length - 1; i >= 0; i -= 1) {
        const record = valid[i]!;
        if (evictedSet.has(record.sessionId)) continue;
        if (this.hotMemory.has(record.sessionId)) continue;
        if (this.hotMemoryBytes + record.bytes > this.hotMemoryMaxBytes) continue;
        this.hotMemory.set(record.sessionId, record);
        this.hotMemoryBytes += record.bytes;
      }

      if (evicted.length > 0) {
        const pruneTx = db.transaction(TAIL_CACHE_STORE_NAME, "readwrite");
        const store = pruneTx.objectStore(TAIL_CACHE_STORE_NAME);
        for (const id of evicted) store.delete(id);
        await transactionDone(pruneTx);
      }
    } catch {
      this.disableIdb();
    }
  }

  private async writeRecordToDb(
    db: IDBDatabase,
    record: CachedSessionTail,
    evictedIds: readonly SessionId[],
  ): Promise<void> {
    if (this.closed || this.idbDisabled || this.db !== db) return;
    try {
      const tx = db.transaction(TAIL_CACHE_STORE_NAME, "readwrite");
      const store = tx.objectStore(TAIL_CACHE_STORE_NAME);
      for (const id of evictedIds) store.delete(id);
      store.put(record);
      await transactionDone(tx);
    } catch {
      this.disableIdb();
    }
  }

  private upsertLruIndex(sessionId: SessionId, bytes: number, lastAccessedAt: number): SessionId[] {
    const existing = this.lruIndex.get(sessionId);
    if (existing !== undefined) {
      this.lruIndex.delete(sessionId);
      this.totalTrackedBytes -= existing.bytes;
    }
    this.lruIndex.set(sessionId, { bytes, lastAccessedAt });
    this.totalTrackedBytes += bytes;

    const evicted: SessionId[] = [];
    while (this.totalTrackedBytes > this.maxBytes && this.lruIndex.size > 1) {
      const oldest = this.lruIndex.entries().next().value as [SessionId, LruIndexEntry] | undefined;
      if (oldest === undefined || oldest[0] === sessionId) break;
      this.lruIndex.delete(oldest[0]);
      this.totalTrackedBytes -= oldest[1].bytes;
      evicted.push(oldest[0]);
    }
    return evicted;
  }

  private touchLruIndex(sessionId: SessionId, bytes: number, lastAccessedAt: number): void {
    const existing = this.lruIndex.get(sessionId);
    if (existing !== undefined) {
      this.lruIndex.delete(sessionId);
      this.lruIndex.set(sessionId, { bytes: existing.bytes, lastAccessedAt });
    } else {
      this.lruIndex.set(sessionId, { bytes, lastAccessedAt });
      this.totalTrackedBytes += bytes;
    }
  }

  private deleteLruIndex(sessionId: SessionId): void {
    const existing = this.lruIndex.get(sessionId);
    if (existing === undefined) return;
    this.lruIndex.delete(sessionId);
    this.totalTrackedBytes -= existing.bytes;
  }

  private setHotMemory(record: CachedSessionTail): void {
    this.deleteHotMemory(record.sessionId);
    if (this.hotMemoryMaxBytes === 0 || record.bytes > this.hotMemoryMaxBytes) return;
    this.hotMemory.set(record.sessionId, record);
    this.hotMemoryBytes += record.bytes;
    while (this.hotMemoryBytes > this.hotMemoryMaxBytes && this.hotMemory.size > 1) {
      const oldest = this.hotMemory.entries().next().value as
        [SessionId, CachedSessionTail] | undefined;
      if (oldest === undefined || oldest[0] === record.sessionId) break;
      this.hotMemory.delete(oldest[0]);
      this.hotMemoryBytes -= oldest[1].bytes;
    }
  }

  private deleteHotMemory(sessionId: SessionId): void {
    const existing = this.hotMemory.get(sessionId);
    if (existing === undefined) return;
    this.hotMemory.delete(sessionId);
    this.hotMemoryBytes -= existing.bytes;
  }
}
