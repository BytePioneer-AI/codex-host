/**
 * Bounded IndexedDB persistent thumbnail cache shared across controlled HTTP
 * image previews and single-chat attachment previews.
 *
 * Isolates storage by browser origin and Relay v2 host identity, enforces both
 * entry-count and compressed-byte LRU ceilings plus TTL expiry, tags records
 * with a format version + physical width bucket so stale low-resolution entries
 * never match high-DPR requests, and degrades silently to a no-op when
 * `indexedDB` is unavailable, blocked, or over quota.
 */

import { scopeRelayV2StorageKey } from "@deepseek-ai/dsh-client-store";

export const PERSISTENT_THUMBNAIL_DB_NAME = "codexhost.web.image-thumbnails.v1";
export const PERSISTENT_THUMBNAIL_STORE_NAME = "thumbnails";
export const PERSISTENT_THUMBNAIL_DB_VERSION = 1;
/** Bump whenever thumbnail sizing/encoding semantics change so stale low-quality caches are bypassed. */
export const PERSISTENT_THUMBNAIL_FORMAT_VERSION = 2;

export const DEFAULT_PERSISTENT_THUMBNAIL_MAX_ENTRIES = 200;
export const DEFAULT_PERSISTENT_THUMBNAIL_MAX_BYTES = 48 * 1024 * 1024;
export const DEFAULT_PERSISTENT_THUMBNAIL_MAX_ENTRY_BYTES = 2 * 1024 * 1024;
export const DEFAULT_PERSISTENT_THUMBNAIL_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const ACCESS_TOUCH_DEBOUNCE_MS = 60_000;

export interface PersistentThumbnailRecord {
  readonly key: string;
  readonly formatVersion: number;
  readonly blob: Blob;
  readonly bytes: number;
  readonly mediaType: string;
  readonly isOriginal: boolean;
  readonly serverThumbnail: boolean;
  readonly naturalWidth: number | undefined;
  readonly naturalHeight: number | undefined;
  readonly decodedWidth: number | undefined;
  readonly decodedHeight: number | undefined;
  readonly etag: string | undefined;
  readonly targetWidthSpec: number;
  readonly storedAt: number;
  readonly lastAccessedAt: number;
  readonly expiresAt: number;
}

export type PersistentThumbnailWriteInput = Omit<
  PersistentThumbnailRecord,
  "formatVersion" | "storedAt" | "lastAccessedAt" | "expiresAt"
>;

export interface PersistentThumbnailStoreOptions {
  readonly dbName?: string | undefined;
  readonly maxEntries?: number | undefined;
  readonly maxBytes?: number | undefined;
  readonly maxEntryBytes?: number | undefined;
  readonly ttlMs?: number | undefined;
  /** Explicit IndexedDB factory override (`null` forces IDB-disabled degradation). */
  readonly indexedDB?: IDBFactory | null | undefined;
  readonly now?: (() => number) | undefined;
}

export interface PersistentThumbnailStoreStats {
  readonly entries: number;
  readonly totalBytes: number;
  readonly available: boolean;
}

interface LruMeta {
  bytes: number;
  lastAccessedAt: number;
  expiresAt: number;
}

function normalizePositiveInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : undefined;
}

function isValidPersistentRecord(value: unknown): value is PersistentThumbnailRecord {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Partial<PersistentThumbnailRecord>;
  return (
    typeof record.key === "string" &&
    record.key.length > 0 &&
    typeof record.formatVersion === "number" &&
    record.blob instanceof Blob &&
    record.blob.size > 0 &&
    typeof record.bytes === "number" &&
    Number.isFinite(record.bytes) &&
    record.bytes > 0 &&
    typeof record.mediaType === "string" &&
    typeof record.isOriginal === "boolean" &&
    typeof record.serverThumbnail === "boolean" &&
    typeof record.targetWidthSpec === "number" &&
    Number.isFinite(record.targetWidthSpec) &&
    record.targetWidthSpec > 0 &&
    typeof record.storedAt === "number" &&
    Number.isFinite(record.storedAt) &&
    typeof record.lastAccessedAt === "number" &&
    Number.isFinite(record.lastAccessedAt) &&
    typeof record.expiresAt === "number" &&
    Number.isFinite(record.expiresAt)
  );
}

/** True when a `Cache-Control` header forbids storing the response (e.g. `no-store`). */
export function isNoStoreCacheControl(header: string | null | undefined): boolean {
  if (typeof header !== "string" || header === "") return false;
  return header.split(",").some((directive) => directive.trim().toLowerCase() === "no-store");
}

function isQuotaExceededError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const name = "name" in error ? String((error as { readonly name?: unknown }).name) : "";
  return name === "QuotaExceededError" || name === "NS_ERROR_DOM_QUOTA_REACHED";
}

function requestToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("IndexedDB request failed"));
  });
}

function transactionDone(tx: IDBTransaction): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("IndexedDB transaction failed"));
    tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted"));
  });
}

/**
 * Bounded LRU + TTL IndexedDB thumbnail store with dynamic Relay v2 host scoping
 * and graceful degradation when IndexedDB is absent or blocked.
 */
export class PersistentThumbnailStore {
  private readonly explicitDbName: string | undefined;
  private readonly maxEntries: number;
  private readonly maxBytes: number;
  private readonly maxEntryBytes: number;
  private readonly ttlMs: number;
  private readonly idbFactory: IDBFactory | null;
  private readonly now: () => number;

  private readonly lruIndex = new Map<string, LruMeta>();
  private totalTrackedBytes = 0;

  private activeDbName: string | null = null;
  private db: IDBDatabase | null = null;
  private opening: Promise<IDBDatabase | null> | null = null;
  private idbDisabled = false;
  private closed = false;

  constructor(options: PersistentThumbnailStoreOptions = {}) {
    this.explicitDbName = options.dbName;
    this.maxEntries = Math.max(
      0,
      Math.floor(options.maxEntries ?? DEFAULT_PERSISTENT_THUMBNAIL_MAX_ENTRIES),
    );
    this.maxBytes = Math.max(
      0,
      Math.floor(options.maxBytes ?? DEFAULT_PERSISTENT_THUMBNAIL_MAX_BYTES),
    );
    this.maxEntryBytes = Math.min(
      this.maxBytes,
      Math.max(
        0,
        Math.floor(options.maxEntryBytes ?? DEFAULT_PERSISTENT_THUMBNAIL_MAX_ENTRY_BYTES),
      ),
    );
    this.ttlMs = Math.max(1, Math.floor(options.ttlMs ?? DEFAULT_PERSISTENT_THUMBNAIL_TTL_MS));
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
    if (this.idbFactory === null || this.maxEntries === 0 || this.maxBytes === 0) {
      this.idbDisabled = true;
    }
  }

  get isAvailable(): boolean {
    return !this.idbDisabled && !this.closed;
  }

  stats(): PersistentThumbnailStoreStats {
    return {
      entries: this.lruIndex.size,
      totalBytes: this.totalTrackedBytes,
      available: this.isAvailable,
    };
  }

  private resolveDbName(): string {
    return this.explicitDbName ?? scopeRelayV2StorageKey(PERSISTENT_THUMBNAIL_DB_NAME);
  }

  /**
   * Read a persisted thumbnail record, verifying format version, optional target width
   * bucket, Blob integrity, and TTL expiry. Expired or incompatible entries are purged.
   */
  async get(
    key: string,
    expectedTargetWidthSpec?: number,
  ): Promise<PersistentThumbnailRecord | undefined> {
    if (this.closed || this.idbDisabled || !key) return undefined;
    const db = await this.ensureDb();
    if (db === null || this.closed) return undefined;
    try {
      const tx = db.transaction(PERSISTENT_THUMBNAIL_STORE_NAME, "readonly");
      const raw = await requestToPromise<unknown>(
        tx.objectStore(PERSISTENT_THUMBNAIL_STORE_NAME).get(key),
      );
      if (raw === undefined) return undefined;
      if (!isValidPersistentRecord(raw)) {
        void this.delete(key);
        return undefined;
      }
      const now = this.now();
      if (
        raw.formatVersion !== PERSISTENT_THUMBNAIL_FORMAT_VERSION ||
        raw.expiresAt <= now ||
        (expectedTargetWidthSpec !== undefined && raw.targetWidthSpec !== expectedTargetWidthSpec)
      ) {
        if (raw.formatVersion !== PERSISTENT_THUMBNAIL_FORMAT_VERSION || raw.expiresAt <= now) {
          void this.delete(key);
        }
        return undefined;
      }
      const normalized: PersistentThumbnailRecord = {
        ...raw,
        naturalWidth: normalizePositiveInt(raw.naturalWidth),
        naturalHeight: normalizePositiveInt(raw.naturalHeight),
        decodedWidth: normalizePositiveInt(raw.decodedWidth),
        decodedHeight: normalizePositiveInt(raw.decodedHeight),
        etag: typeof raw.etag === "string" && raw.etag.trim() !== "" ? raw.etag : undefined,
      };
      this.touchLruMeta(key, normalized.bytes, now, normalized.expiresAt);
      if (now - normalized.lastAccessedAt >= ACCESS_TOUCH_DEBOUNCE_MS) {
        const touched: PersistentThumbnailRecord = { ...normalized, lastAccessedAt: now };
        void this.writeBatch(db, touched, []);
      }
      return normalized;
    } catch {
      this.disableIdb();
      return undefined;
    }
  }

  /**
   * Persist a thumbnail Blob under the bounded entry-count and total-byte LRU limits,
   * evicting expired and least-recently-used records atomically.
   */
  async put(input: PersistentThumbnailWriteInput): Promise<boolean> {
    if (this.closed || this.idbDisabled || this.maxEntries === 0 || this.maxBytes === 0) {
      return false;
    }
    if (!(input.blob instanceof Blob)) return false;
    const bytes = Math.max(normalizePositiveInt(input.bytes) ?? 0, input.blob.size);
    if (bytes <= 0 || bytes > this.maxEntryBytes || bytes > this.maxBytes) {
      return false;
    }
    const db = await this.ensureDb();
    if (db === null || this.closed) return false;

    const now = this.now();
    const record: PersistentThumbnailRecord = {
      ...input,
      bytes,
      formatVersion: PERSISTENT_THUMBNAIL_FORMAT_VERSION,
      storedAt: now,
      lastAccessedAt: now,
      expiresAt: now + this.ttlMs,
    };

    const evicted = this.upsertLruMeta(record.key, bytes, now, record.expiresAt);
    const written = await this.writeBatch(db, record, evicted);
    if (written) return true;
    // If write failed (e.g. quota), drop the optimistic LRU tracking for this write.
    this.deleteLruMeta(record.key);
    return false;
  }

  /** Refresh `lastAccessedAt` and TTL expiry for an existing record (e.g. after HTTP 304). */
  async touch(key: string): Promise<void> {
    if (this.closed || this.idbDisabled || !key) return;
    const db = await this.ensureDb();
    if (db === null || this.closed) return;
    try {
      const tx = db.transaction(PERSISTENT_THUMBNAIL_STORE_NAME, "readonly");
      const raw = await requestToPromise<unknown>(
        tx.objectStore(PERSISTENT_THUMBNAIL_STORE_NAME).get(key),
      );
      if (!isValidPersistentRecord(raw)) return;
      const now = this.now();
      const updated: PersistentThumbnailRecord = {
        ...raw,
        lastAccessedAt: now,
        expiresAt: now + this.ttlMs,
      };
      this.touchLruMeta(key, updated.bytes, now, updated.expiresAt);
      await this.writeBatch(db, updated, []);
    } catch {
      this.disableIdb();
    }
  }

  /** Remove a single entry from both the in-memory index and IndexedDB. */
  async delete(key: string): Promise<void> {
    if (this.closed || !key) return;
    this.deleteLruMeta(key);
    if (this.idbDisabled) return;
    const db = await this.ensureDb();
    if (db === null || this.closed) return;
    try {
      const tx = db.transaction(PERSISTENT_THUMBNAIL_STORE_NAME, "readwrite");
      tx.objectStore(PERSISTENT_THUMBNAIL_STORE_NAME).delete(key);
      await transactionDone(tx);
    } catch {
      this.disableIdb();
    }
  }

  /** Clear all entries in the active host-scoped IndexedDB store. */
  async clear(): Promise<void> {
    if (this.closed) return;
    this.lruIndex.clear();
    this.totalTrackedBytes = 0;
    if (this.idbDisabled) return;
    const db = await this.ensureDb();
    if (db === null || this.closed) return;
    try {
      const tx = db.transaction(PERSISTENT_THUMBNAIL_STORE_NAME, "readwrite");
      tx.objectStore(PERSISTENT_THUMBNAIL_STORE_NAME).clear();
      await transactionDone(tx);
    } catch {
      this.disableIdb();
    }
  }

  /** Close the active IndexedDB handle and release in-memory index tracking. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.resetDbHandle();
  }

  private resetDbHandle(): void {
    this.lruIndex.clear();
    this.totalTrackedBytes = 0;
    try {
      this.db?.close();
    } catch {
      // Ignore teardown close errors.
    }
    this.db = null;
    this.activeDbName = null;
    this.opening = null;
  }

  private disableIdb(): void {
    this.idbDisabled = true;
    this.resetDbHandle();
  }

  private ensureDb(): Promise<IDBDatabase | null> {
    if (this.closed || this.idbDisabled || this.idbFactory === null) {
      return Promise.resolve(null);
    }
    const desiredName = this.resolveDbName();
    if (this.db !== null && this.activeDbName === desiredName) {
      return Promise.resolve(this.db);
    }
    if (this.activeDbName !== null && this.activeDbName !== desiredName) {
      this.resetDbHandle();
    }
    if (this.opening !== null) return this.opening;
    this.opening = this.openAndHydrate(desiredName).finally(() => {
      this.opening = null;
    });
    return this.opening;
  }

  private async openAndHydrate(dbName: string): Promise<IDBDatabase | null> {
    if (this.closed || this.idbDisabled || this.idbFactory === null) return null;
    let db: IDBDatabase;
    try {
      db = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = this.idbFactory!.open(dbName, PERSISTENT_THUMBNAIL_DB_VERSION);
        request.onupgradeneeded = () => {
          const upgrading = request.result;
          if (!upgrading.objectStoreNames.contains(PERSISTENT_THUMBNAIL_STORE_NAME)) {
            upgrading.createObjectStore(PERSISTENT_THUMBNAIL_STORE_NAME, { keyPath: "key" });
          }
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () =>
          reject(request.error ?? new Error("Failed to open thumbnail cache IndexedDB"));
        request.onblocked = () => reject(new Error("Thumbnail cache IndexedDB open blocked"));
      });
    } catch {
      this.disableIdb();
      return null;
    }

    if (this.closed || this.resolveDbName() !== dbName) {
      try {
        db.close();
      } catch {
        // Ignore close error on superseded DB handle.
      }
      return null;
    }

    db.onversionchange = () => {
      this.resetDbHandle();
    };
    this.db = db;
    this.activeDbName = dbName;
    await this.hydrateIndexFromDb(db);
    return this.db;
  }

  private async hydrateIndexFromDb(db: IDBDatabase): Promise<void> {
    try {
      const tx = db.transaction(PERSISTENT_THUMBNAIL_STORE_NAME, "readonly");
      const rawAll = await requestToPromise<unknown[]>(
        tx.objectStore(PERSISTENT_THUMBNAIL_STORE_NAME).getAll(),
      );
      if (this.closed || this.db !== db) return;

      const now = this.now();
      const staleKeys: string[] = [];
      const valid: PersistentThumbnailRecord[] = [];
      for (const item of rawAll) {
        if (!isValidPersistentRecord(item)) {
          const candidateKey =
            typeof item === "object" && item !== null && "key" in item
              ? (item as { readonly key?: unknown }).key
              : undefined;
          if (typeof candidateKey === "string" && candidateKey.length > 0) {
            staleKeys.push(candidateKey);
          }
          continue;
        }
        if (item.formatVersion !== PERSISTENT_THUMBNAIL_FORMAT_VERSION || item.expiresAt <= now) {
          staleKeys.push(item.key);
          continue;
        }
        valid.push(item);
      }

      // Oldest-first so Map insertion order mirrors LRU eviction order.
      valid.sort((a, b) => a.lastAccessedAt - b.lastAccessedAt);
      for (const record of valid) {
        if (this.lruIndex.has(record.key)) continue;
        const evicted = this.upsertLruMeta(
          record.key,
          record.bytes,
          record.lastAccessedAt,
          record.expiresAt,
        );
        for (const key of evicted) staleKeys.push(key);
      }

      if (staleKeys.length > 0) {
        const pruneTx = db.transaction(PERSISTENT_THUMBNAIL_STORE_NAME, "readwrite");
        const store = pruneTx.objectStore(PERSISTENT_THUMBNAIL_STORE_NAME);
        for (const key of staleKeys) store.delete(key);
        await transactionDone(pruneTx);
      }
    } catch {
      this.disableIdb();
    }
  }

  private async writeBatch(
    db: IDBDatabase,
    record: PersistentThumbnailRecord,
    evictedKeys: readonly string[],
  ): Promise<boolean> {
    if (this.closed || this.idbDisabled || this.db !== db) return false;
    const execute = async (keysToDelete: readonly string[]): Promise<void> => {
      const tx = db.transaction(PERSISTENT_THUMBNAIL_STORE_NAME, "readwrite");
      const store = tx.objectStore(PERSISTENT_THUMBNAIL_STORE_NAME);
      for (const key of keysToDelete) store.delete(key);
      store.put(record);
      await transactionDone(tx);
    };
    try {
      await execute(evictedKeys);
      return true;
    } catch (error) {
      if (isQuotaExceededError(error)) {
        // Reclaim oldest half of tracked entries and retry once on quota pressure.
        const extraEvict = this.evictFraction(0.5, record.key);
        if (extraEvict.length > 0) {
          try {
            await execute([...evictedKeys, ...extraEvict]);
            return true;
          } catch {
            // Fall through and skip persisting this entry without disabling future reads.
          }
        }
        return false;
      }
      this.disableIdb();
      return false;
    }
  }

  private upsertLruMeta(
    key: string,
    bytes: number,
    lastAccessedAt: number,
    expiresAt: number,
  ): string[] {
    const existing = this.lruIndex.get(key);
    if (existing !== undefined) {
      this.lruIndex.delete(key);
      this.totalTrackedBytes = Math.max(0, this.totalTrackedBytes - existing.bytes);
    }
    this.lruIndex.set(key, { bytes, lastAccessedAt, expiresAt });
    this.totalTrackedBytes += bytes;

    const now = this.now();
    const evicted: string[] = [];

    // First drop any expired entries tracked in the index.
    for (const [candidateKey, meta] of [...this.lruIndex.entries()]) {
      if (candidateKey === key) continue;
      if (meta.expiresAt <= now) {
        this.lruIndex.delete(candidateKey);
        this.totalTrackedBytes = Math.max(0, this.totalTrackedBytes - meta.bytes);
        evicted.push(candidateKey);
      }
    }

    // Then enforce entry-count and compressed-byte caps oldest-first.
    while (
      (this.lruIndex.size > this.maxEntries || this.totalTrackedBytes > this.maxBytes) &&
      this.lruIndex.size > 1
    ) {
      const oldest = this.lruIndex.entries().next().value as [string, LruMeta] | undefined;
      if (oldest === undefined || oldest[0] === key) break;
      this.lruIndex.delete(oldest[0]);
      this.totalTrackedBytes = Math.max(0, this.totalTrackedBytes - oldest[1].bytes);
      evicted.push(oldest[0]);
    }
    return evicted;
  }

  private evictFraction(fraction: number, protectedKey: string): string[] {
    const targetCount = Math.max(1, Math.ceil((this.lruIndex.size - 1) * fraction));
    const evicted: string[] = [];
    for (const [candidateKey, meta] of [...this.lruIndex.entries()]) {
      if (evicted.length >= targetCount) break;
      if (candidateKey === protectedKey) continue;
      this.lruIndex.delete(candidateKey);
      this.totalTrackedBytes = Math.max(0, this.totalTrackedBytes - meta.bytes);
      evicted.push(candidateKey);
    }
    return evicted;
  }

  private touchLruMeta(
    key: string,
    bytes: number,
    lastAccessedAt: number,
    expiresAt: number,
  ): void {
    const existing = this.lruIndex.get(key);
    if (existing !== undefined) {
      this.lruIndex.delete(key);
      this.lruIndex.set(key, { bytes: existing.bytes, lastAccessedAt, expiresAt });
    } else {
      this.lruIndex.set(key, { bytes, lastAccessedAt, expiresAt });
      this.totalTrackedBytes += bytes;
    }
  }

  private deleteLruMeta(key: string): void {
    const existing = this.lruIndex.get(key);
    if (existing === undefined) return;
    this.lruIndex.delete(key);
    this.totalTrackedBytes = Math.max(0, this.totalTrackedBytes - existing.bytes);
  }
}

export const sharedPersistentThumbnailStore = new PersistentThumbnailStore();
