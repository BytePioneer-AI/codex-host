/**
 * Active-lease-protected thumbnail ObjectURL LRU cache and viewport-triggered
 * preview hook for controlled same-origin image routes.
 */

import { getRelayV2HostId } from "@deepseek-ai/dsh-client-store";
import {
  BoundedImageDecodeQueue,
  createAbortError,
  estimateDecodedImageBytes,
  normalizeImageMediaType,
  normalizePositiveBytes,
  normalizePositiveDimension,
  sharedImageDecodeQueue,
  type PreparedImageBlob,
} from "./decode-queue.ts";
import {
  isNoStoreCacheControl,
  PersistentThumbnailStore,
  sharedPersistentThumbnailStore,
  type PersistentThumbnailRecord,
} from "./persistent-thumbnail-store.ts";
import {
  buildImagePreviewThumbnailUrl,
  isServerImageThumbnailResponse,
  stripImagePreviewParams,
} from "./preview-protocol.ts";

const DEFAULT_MAX_ENTRIES = 48;
const DEFAULT_MAX_BYTES = 24 * 1024 * 1024;
const DEFAULT_MAX_DECODED_BYTES = 64 * 1024 * 1024;
const DEFAULT_FETCH_ESTIMATE_BYTES = 512 * 1024;
const DEFAULT_MAX_LONG_EDGE_PX = 1280;
export const DEFAULT_THUMBNAIL_DETACH_GRACE_MS = 2_000;
const WIDTH_BUCKET_PX = 64;

const CONTROLLED_IMAGE_ROUTE_SUFFIXES = [
  "api/file",
  "api/remote-peer/file",
  "api/codexhost/groups/image",
] as const;

const MUTABLE_IMAGE_ROUTE_SUFFIXES = ["api/file", "api/remote-peer/file"] as const;

export interface ControlledImageLease {
  readonly url: string;
  readonly isOriginal: boolean;
  readonly naturalWidth: number | undefined;
  readonly naturalHeight: number | undefined;
  readonly etag: string | undefined;
  readonly release: () => void;
}

export interface ControlledImageCacheOptions {
  readonly maxEntries?: number | undefined;
  readonly maxBytes?: number | undefined;
  readonly maxDecodedBytes?: number | undefined;
  readonly decodeQueue?: BoundedImageDecodeQueue | undefined;
  /** Optional bounded IndexedDB store (`null` disables persistent caching). */
  readonly persistentStore?: PersistentThumbnailStore | null | undefined;
  /** Grace period (ms) before aborting an in-flight inline preview fetch after the last subscriber detaches (default 2000ms). */
  readonly detachGraceMs?: number | undefined;
}

export interface AcquireControlledImageOptions {
  readonly scopeKey?: string | undefined;
  readonly targetMaxEdgePx?: number | undefined;
  readonly maxLongEdgePx?: number | undefined;
  readonly knownWidth?: number | undefined;
  readonly knownHeight?: number | undefined;
  readonly version?: string | undefined;
  readonly baseUri?: string | undefined;
  readonly signal?: AbortSignal | undefined;
  /** `"grace"` retains the fetch for `detachGraceMs` on last-subscriber abort; `"immediate"` aborts synchronously. */
  readonly abortPolicy?: "grace" | "immediate" | undefined;
  /** Recover a failed thumbnail using fresh bytes instead of a cached response. */
  readonly reload?: boolean | undefined;
}

export interface ControlledImageCacheStats {
  readonly entries: number;
  readonly totalBytes: number;
  readonly totalDecodedBytes: number;
  readonly pendingRevokeCount: number;
  readonly inFlightCount: number;
}

interface CachedThumbnailRecord {
  readonly key: string;
  readonly url: string;
  readonly bytes: number;
  readonly decodedBytes: number;
  readonly isOriginal: boolean;
  readonly serverThumbnail: boolean;
  readonly naturalWidth: number | undefined;
  readonly naturalHeight: number | undefined;
  readonly etag: string | undefined;
  /** `no-store` responses are leased only by their original consumers, never reused from LRU/IDB. */
  noStore: boolean;
  activeLeases: number;
  pendingRevoke: boolean;
  revoked: boolean;
}

interface InFlightLoad {
  readonly reload: boolean;
  readonly controller: AbortController;
  subscribers: number;
  graceTimer: ReturnType<typeof setTimeout> | null;
  readonly promise: Promise<CachedThumbnailRecord>;
}

/** HTTP statuses proving the current credentials may no longer read a cached image. */
function isTerminalImageAccessStatus(status: unknown): boolean {
  return status === 401 || status === 403 || status === 404 || status === 410;
}

function isDocumentHidden(): boolean {
  return typeof document !== "undefined" && document.hidden === true;
}

function defaultBaseUri(): string | undefined {
  if (typeof document !== "undefined" && typeof document.baseURI === "string" && document.baseURI) {
    return document.baseURI;
  }
  if (typeof globalThis.location !== "undefined" && typeof globalThis.location.href === "string") {
    return globalThis.location.href;
  }
  return undefined;
}

function revokeObjectUrlSafely(url: string): void {
  if (!url.startsWith("blob:") || typeof URL.revokeObjectURL !== "function") return;
  try {
    URL.revokeObjectURL(url);
  } catch {
    // Ignore revoke errors on detached URLs.
  }
}

function directoryPrefixOf(pathname: string): string {
  if (pathname === "" || pathname === "/") return "/";
  return pathname.endsWith("/") ? pathname : pathname.slice(0, pathname.lastIndexOf("/") + 1);
}

/**
 * Strictly verify that `rawUrl` targets a same-origin controlled preview route
 * (`/api/file`, `/api/remote-peer/file`, or `/api/codexhost/groups/image`).
 * External URLs, arbitrary paths, `blob:`, and `data:` URLs always return `false`.
 */
export function isControlledSameOriginImageUrl(rawUrl: string, baseUri?: string): boolean {
  if (!rawUrl || rawUrl.startsWith("data:") || rawUrl.startsWith("blob:")) return false;
  const resolvedBase = baseUri ?? defaultBaseUri();
  if (!resolvedBase) return false;
  let base: URL;
  let parsed: URL;
  try {
    base = new URL(resolvedBase);
    parsed = new URL(rawUrl, base);
  } catch {
    return false;
  }
  const sameOrigin =
    (parsed.protocol === "http:" || parsed.protocol === "https:") &&
    parsed.origin === base.origin &&
    parsed.origin !== "null";
  const sameDesktopScheme =
    parsed.protocol === "dsh-app:" && base.protocol === "dsh-app:" && parsed.host === base.host;
  if (!sameOrigin && !sameDesktopScheme) return false;

  const baseDir = directoryPrefixOf(base.pathname);
  const path = parsed.pathname;
  for (const suffix of CONTROLLED_IMAGE_ROUTE_SUFFIXES) {
    if (path === `/${suffix}` || path === `${baseDir}${suffix}`) {
      return true;
    }
  }
  return false;
}

/**
 * Whether a controlled image URL points to a mutable workspace path (`/api/file`
 * or `/api/remote-peer/file`) without an explicit immutable `version` tag.
 * Mutable paths require conditional ETag revalidation (`If-None-Match`) on cache hits,
 * whereas versioned URLs and content-addressed attachment routes are served directly from LRU.
 */
export function isMutableControlledImageUrl(
  rawUrl: string,
  version?: string,
  baseUri?: string,
): boolean {
  if (typeof version === "string" && version.trim() !== "") return false;
  const resolvedBase = baseUri ?? defaultBaseUri();
  if (!resolvedBase) return false;
  let base: URL;
  let parsed: URL;
  try {
    base = new URL(resolvedBase);
    parsed = new URL(rawUrl, base);
  } catch {
    return false;
  }
  const baseDir = directoryPrefixOf(base.pathname);
  const path = parsed.pathname;
  for (const suffix of MUTABLE_IMAGE_ROUTE_SUFFIXES) {
    if (path === `/${suffix}` || path === `${baseDir}${suffix}`) {
      return true;
    }
  }
  return false;
}

/** Resolve a controlled URL against `baseUri` for consistent cache keying and fetching. */
export function resolveControlledImageUrl(rawUrl: string, baseUri?: string): string {
  const resolvedBase = baseUri ?? defaultBaseUri();
  if (!resolvedBase) return stripImagePreviewParams(rawUrl);
  try {
    return stripImagePreviewParams(new URL(rawUrl, resolvedBase).href);
  } catch {
    return stripImagePreviewParams(rawUrl);
  }
}

/** Quantize target edge width into 64px buckets capped at `maxLongEdgePx` to avoid resize thrashing. */
export function quantizeTargetWidthSpec(
  targetMaxEdgePx: number,
  maxLongEdgePx = DEFAULT_MAX_LONG_EDGE_PX,
): number {
  const cap = Math.max(WIDTH_BUCKET_PX, Math.floor(maxLongEdgePx));
  const clamped = Math.max(WIDTH_BUCKET_PX, Math.min(cap, Math.floor(targetMaxEdgePx)));
  return Math.min(cap, Math.ceil(clamped / WIDTH_BUCKET_PX) * WIDTH_BUCKET_PX);
}

/** Current host/origin identity so Relay v2 host switches or origin changes isolate cached URLs. */
export function currentImageCacheHostIdentity(baseUri?: string): string {
  const resolvedBase = baseUri ?? defaultBaseUri();
  let origin = "unknown";
  if (resolvedBase) {
    try {
      const parsed = new URL(resolvedBase);
      origin = parsed.origin !== "null" ? parsed.origin : `${parsed.protocol}//${parsed.host}`;
    } catch {
      origin = "unknown";
    }
  }
  const relayHostId = getRelayV2HostId();
  return relayHostId ? `${origin}\0relay:${relayHostId}` : origin;
}

function buildThumbnailCacheKey(params: {
  readonly hostIdentity: string;
  readonly scopeKey: string;
  readonly resourceUrl: string;
  readonly version: string;
  readonly targetWidthSpec: number;
}): string {
  return [
    params.hostIdentity,
    params.scopeKey,
    params.resourceUrl,
    params.version,
    String(params.targetWidthSpec),
  ].join("\0");
}

function createOnceRelease(fn: () => void): () => void {
  let released = false;
  return () => {
    if (released) return;
    released = true;
    fn();
  };
}

/**
 * Bounded LRU thumbnail ObjectURL cache with active lease protection, host/session
 * scope isolation, in-flight request deduplication, and AbortSignal cancellation.
 */
export class ControlledImageThumbnailCache {
  private maxEntries: number;
  private maxBytes: number;
  private maxDecodedBytes: number;
  private detachGraceMs: number;
  private readonly decodeQueue: BoundedImageDecodeQueue;
  private readonly persistentStore: PersistentThumbnailStore | null;
  private readonly entries = new Map<string, CachedThumbnailRecord>();
  private readonly pendingRevokeRecords = new Set<CachedThumbnailRecord>();
  private readonly inFlight = new Map<string, InFlightLoad>();
  private readonly pendingPersistence = new Set<Promise<unknown>>();
  private totalBytes = 0;
  private totalDecodedBytes = 0;
  private generation = 0;
  private lastHostIdentity: string | null = null;

  constructor(options: ControlledImageCacheOptions = {}) {
    this.maxEntries = Math.max(1, Math.floor(options.maxEntries ?? DEFAULT_MAX_ENTRIES));
    this.maxBytes = Math.max(1, Math.floor(options.maxBytes ?? DEFAULT_MAX_BYTES));
    this.maxDecodedBytes = Math.max(
      1,
      Math.floor(options.maxDecodedBytes ?? DEFAULT_MAX_DECODED_BYTES),
    );
    this.detachGraceMs = Math.max(
      0,
      Math.floor(options.detachGraceMs ?? DEFAULT_THUMBNAIL_DETACH_GRACE_MS),
    );
    this.decodeQueue = options.decodeQueue ?? sharedImageDecodeQueue;
    this.persistentStore =
      options.persistentStore === undefined
        ? sharedPersistentThumbnailStore
        : options.persistentStore;
  }

  configureLimits(limits?: {
    readonly maxEntries?: number | undefined;
    readonly maxBytes?: number | undefined;
    readonly maxDecodedBytes?: number | undefined;
    readonly detachGraceMs?: number | undefined;
  }): void {
    this.maxEntries = Math.max(1, Math.floor(limits?.maxEntries ?? DEFAULT_MAX_ENTRIES));
    this.maxBytes = Math.max(1, Math.floor(limits?.maxBytes ?? DEFAULT_MAX_BYTES));
    this.maxDecodedBytes = Math.max(
      1,
      Math.floor(limits?.maxDecodedBytes ?? DEFAULT_MAX_DECODED_BYTES),
    );
    if (limits === undefined || limits.detachGraceMs !== undefined) {
      this.detachGraceMs = Math.max(
        0,
        Math.floor(limits?.detachGraceMs ?? DEFAULT_THUMBNAIL_DETACH_GRACE_MS),
      );
    }
    this.evictOverflow();
  }

  /** Wait for any queued background IndexedDB writes or deletes to finish. */
  async flushPersistence(): Promise<void> {
    if (this.pendingPersistence.size === 0) return;
    await Promise.allSettled([...this.pendingPersistence]);
  }

  /** Immediately abort any in-flight inline preview loads that currently have zero active subscribers. */
  abortIdleInFlight(): number {
    let aborted = 0;
    for (const [key, load] of [...this.inFlight.entries()]) {
      if (load.subscribers > 0) continue;
      if (load.graceTimer !== null) {
        clearTimeout(load.graceTimer);
        load.graceTimer = null;
      }
      if (this.inFlight.get(key) === load) {
        this.inFlight.delete(key);
      }
      load.controller.abort(createAbortError());
      aborted += 1;
    }
    return aborted;
  }

  stats(): ControlledImageCacheStats {
    return {
      entries: this.entries.size,
      totalBytes: this.totalBytes,
      totalDecodedBytes: this.totalDecodedBytes,
      pendingRevokeCount: this.pendingRevokeRecords.size,
      inFlightCount: this.inFlight.size,
    };
  }

  /**
   * Evict and revoke only unleased (off-screen / unmounted) cached thumbnails.
   * Actively leased entries (`activeLeases > 0`) and in-flight loads remain untouched.
   * @returns number of unleased entries evicted.
   */
  evictUnleased(): number {
    let evicted = 0;
    for (const record of [...this.entries.values()]) {
      if (record.activeLeases > 0) continue;
      this.removeFromLru(record);
      this.finalizeRevoke(record);
      evicted += 1;
    }
    return evicted;
  }

  /**
   * Invalidate one entry from both in-memory LRU and persistent IndexedDB storage
   * (e.g. when a cached thumbnail fails to decode or becomes stale).
   */
  invalidate(
    rawUrl: string,
    options: Pick<
      AcquireControlledImageOptions,
      "scopeKey" | "targetMaxEdgePx" | "maxLongEdgePx" | "version" | "baseUri"
    > = {},
  ): void {
    const hostIdentity = this.syncHostIdentity(options.baseUri);
    const maxLongEdgePx = options.maxLongEdgePx ?? DEFAULT_MAX_LONG_EDGE_PX;
    const targetWidthSpec = quantizeTargetWidthSpec(
      options.targetMaxEdgePx ?? maxLongEdgePx,
      maxLongEdgePx,
    );
    const resourceUrl = resolveControlledImageUrl(rawUrl, options.baseUri);
    const key = buildThumbnailCacheKey({
      hostIdentity,
      scopeKey: options.scopeKey ?? "",
      resourceUrl,
      version: options.version ?? "",
      targetWidthSpec,
    });
    const existing = this.entries.get(key);
    if (existing !== undefined) {
      this.removeFromLru(existing);
      this.retireRecord(existing);
    }
    if (this.persistentStore !== null) {
      this.trackPersistence(this.persistentStore.delete(key));
    }
  }

  /** Clear cached entries and cancel in-flight loads; actively leased URLs wait for final release. */
  clear(): void {
    this.generation += 1;
    const loads = [...this.inFlight.values()];
    this.inFlight.clear();
    for (const load of loads) {
      if (load.graceTimer !== null) {
        clearTimeout(load.graceTimer);
        load.graceTimer = null;
      }
      load.controller.abort(createAbortError());
    }
    for (const record of this.entries.values()) {
      this.retireRecord(record);
    }
    this.entries.clear();
    this.totalBytes = 0;
    this.totalDecodedBytes = 0;
  }

  /** Synchronously lease an already-cached thumbnail ObjectURL if present. */
  peekLease(
    rawUrl: string,
    options: Pick<
      AcquireControlledImageOptions,
      "scopeKey" | "targetMaxEdgePx" | "maxLongEdgePx" | "version" | "baseUri"
    > = {},
  ): ControlledImageLease | undefined {
    const hostIdentity = this.syncHostIdentity(options.baseUri);
    const maxLongEdgePx = options.maxLongEdgePx ?? DEFAULT_MAX_LONG_EDGE_PX;
    const targetWidthSpec = quantizeTargetWidthSpec(
      options.targetMaxEdgePx ?? maxLongEdgePx,
      maxLongEdgePx,
    );
    const resourceUrl = resolveControlledImageUrl(rawUrl, options.baseUri);
    const key = buildThumbnailCacheKey({
      hostIdentity,
      scopeKey: options.scopeKey ?? "",
      resourceUrl,
      version: options.version ?? "",
      targetWidthSpec,
    });
    const existing = this.entries.get(key);
    if (existing === undefined || existing.revoked || existing.noStore) return undefined;
    this.touch(existing);
    return this.createLease(existing);
  }

  /**
   * Fetch, downsample via the bounded decode queue, cache, and lease a controlled
   * same-origin image thumbnail. Deduplicates concurrent requests by cache key and
   * supports per-caller `AbortSignal` without aborting other active subscribers.
   */
  acquire(
    rawUrl: string,
    options: AcquireControlledImageOptions = {},
  ): Promise<ControlledImageLease> {
    const { signal, reload = false } = options;
    if (signal?.aborted) return Promise.reject(createAbortError(signal));
    if (typeof fetch !== "function" || typeof URL.createObjectURL !== "function") {
      return Promise.reject(
        new Error("Controlled image preview requires fetch and createObjectURL"),
      );
    }
    if (!isControlledSameOriginImageUrl(rawUrl, options.baseUri)) {
      return Promise.reject(
        new Error("Refusing to fetch non-controlled or cross-origin image URL"),
      );
    }

    const hostIdentity = this.syncHostIdentity(options.baseUri);
    const maxLongEdgePx = options.maxLongEdgePx ?? DEFAULT_MAX_LONG_EDGE_PX;
    const targetWidthSpec = quantizeTargetWidthSpec(
      options.targetMaxEdgePx ?? maxLongEdgePx,
      maxLongEdgePx,
    );
    const resourceUrl = resolveControlledImageUrl(rawUrl, options.baseUri);
    const key = buildThumbnailCacheKey({
      hostIdentity,
      scopeKey: options.scopeKey ?? "",
      resourceUrl,
      version: options.version ?? "",
      targetWidthSpec,
    });

    const existing = this.entries.get(key);
    const mutable = isMutableControlledImageUrl(resourceUrl, options.version, options.baseUri);
    if (!reload && existing !== undefined && !existing.revoked && !existing.noStore && !mutable) {
      this.touch(existing);
      return Promise.resolve(this.createLease(existing));
    }

    let load = this.inFlight.get(key);
    if (load !== undefined && load.controller.signal.aborted) {
      if (load.graceTimer !== null) {
        clearTimeout(load.graceTimer);
        load.graceTimer = null;
      }
      if (this.inFlight.get(key) === load) {
        this.inFlight.delete(key);
      }
      load = undefined;
    }
    if (reload && load !== undefined && !load.reload) {
      const reacquire = () => this.acquire(rawUrl, options);
      return load.promise.then(reacquire, reacquire);
    }
    if (load === undefined) {
      const controller = new AbortController();
      const generation = this.generation;
      const revalidateExisting =
        !reload && mutable && existing !== undefined && !existing.revoked && !existing.noStore
          ? existing
          : undefined;
      let createdLoad: InFlightLoad | undefined;
      const promise = this.fetchAndCacheRecord({
        key,
        resourceUrl,
        targetWidthSpec,
        maxLongEdgePx,
        knownWidth: options.knownWidth,
        knownHeight: options.knownHeight,
        generation,
        mutable,
        revalidateExisting,
        reload,
        signal: controller.signal,
      })
        .then((record) => {
          if (record.noStore && createdLoad?.subscribers === 0) {
            if (this.inFlight.get(key) === createdLoad) this.inFlight.delete(key);
            this.retireRecord(record);
          }
          return record;
        })
        .finally(() => {
          if (createdLoad !== undefined && createdLoad.graceTimer !== null) {
            clearTimeout(createdLoad.graceTimer);
            createdLoad.graceTimer = null;
          }
          if (this.inFlight.get(key)?.promise === promise) {
            this.inFlight.delete(key);
          }
        });
      createdLoad = {
        reload,
        controller,
        subscribers: 0,
        graceTimer: null,
        promise,
      };
      load = createdLoad;
      this.inFlight.set(key, load);
    }

    const activeLoad = load;
    if (activeLoad.graceTimer !== null) {
      clearTimeout(activeLoad.graceTimer);
      activeLoad.graceTimer = null;
    }
    activeLoad.subscribers += 1;

    const abortPolicy = options.abortPolicy ?? "grace";
    let detached = false;

    const detachSubscriber = (abortIfEmpty: boolean): void => {
      if (detached) return;
      detached = true;
      activeLoad.subscribers = Math.max(0, activeLoad.subscribers - 1);
      if (abortIfEmpty && activeLoad.subscribers === 0) {
        if (abortPolicy === "immediate" || this.detachGraceMs <= 0 || isDocumentHidden()) {
          if (activeLoad.graceTimer !== null) {
            clearTimeout(activeLoad.graceTimer);
            activeLoad.graceTimer = null;
          }
          if (this.inFlight.get(key) === activeLoad) {
            this.inFlight.delete(key);
          }
          activeLoad.controller.abort(createAbortError(signal));
        } else if (activeLoad.graceTimer === null) {
          activeLoad.graceTimer = setTimeout(() => {
            activeLoad.graceTimer = null;
            if (activeLoad.subscribers === 0 && this.inFlight.get(key) === activeLoad) {
              this.inFlight.delete(key);
              activeLoad.controller.abort(createAbortError());
            }
          }, this.detachGraceMs);
        }
      }
    };

    return new Promise<ControlledImageLease>((resolve, reject) => {
      const onCallerAbort = (): void => {
        detachSubscriber(true);
        reject(createAbortError(signal));
      };
      if (signal !== undefined) {
        if (signal.aborted) {
          onCallerAbort();
          return;
        }
        signal.addEventListener("abort", onCallerAbort, { once: true });
      }
      activeLoad.promise.then(
        (record) => {
          if (signal !== undefined) signal.removeEventListener("abort", onCallerAbort);
          if (detached || signal?.aborted) {
            detachSubscriber(true);
            if (record.noStore && activeLoad.subscribers === 0) this.retireRecord(record);
            reject(createAbortError(signal));
            return;
          }
          detachSubscriber(false);
          if (record.revoked) {
            reject(new Error("Controlled image thumbnail was revoked before lease acquisition"));
            return;
          }
          resolve(this.createLease(record));
        },
        (error: unknown) => {
          if (signal !== undefined) signal.removeEventListener("abort", onCallerAbort);
          if (detached) return;
          detachSubscriber(false);
          reject(error);
        },
      );
    });
  }

  private async fetchAndCacheRecord(params: {
    readonly key: string;
    readonly resourceUrl: string;
    readonly targetWidthSpec: number;
    readonly maxLongEdgePx: number;
    readonly knownWidth: number | undefined;
    readonly knownHeight: number | undefined;
    readonly generation: number;
    readonly mutable: boolean;
    readonly reload: boolean;
    readonly revalidateExisting: CachedThumbnailRecord | undefined;
    readonly signal: AbortSignal;
  }): Promise<CachedThumbnailRecord> {
    const {
      key,
      resourceUrl,
      targetWidthSpec,
      maxLongEdgePx,
      knownWidth,
      knownHeight,
      generation,
      mutable,
      reload,
      revalidateExisting,
      signal,
    } = params;

    // A persisted record was written under whatever credentials this browser held earlier.
    // It is never painted until the server confirms current access with 304 (or replaces it
    // with a fresh 200), so a sign-in switch or revoked grant cannot reuse the old bytes.
    let persistedCandidate: PersistentThumbnailRecord | undefined;
    if (!reload && revalidateExisting === undefined && this.persistentStore?.isAvailable === true) {
      const persisted = await this.persistentStore.get(key, targetWidthSpec);
      if (signal.aborted || generation !== this.generation) {
        throw createAbortError(signal);
      }
      if (persisted !== undefined) {
        if (persisted.etag !== undefined) {
          persistedCandidate = persisted;
        } else {
          // Without a validator the record can never be confirmed; drop it.
          this.trackPersistence(this.persistentStore.delete(key));
        }
      }
    }

    const previewFetchUrl = buildImagePreviewThumbnailUrl(resourceUrl, targetWidthSpec);
    let outcome:
      | {
          readonly kind: "not-modified";
          readonly record: CachedThumbnailRecord;
          readonly noStore: boolean;
        }
      | {
          readonly kind: "fresh";
          readonly prepared: PreparedImageBlob;
          readonly rawBlobSize: number;
          readonly etag: string | undefined;
          readonly serverThumbnail: boolean;
          readonly noStore: boolean;
          readonly mediaType: string;
        };

    outcome = await this.decodeQueue.runWithRawByteBudget(
      DEFAULT_FETCH_ESTIMATE_BYTES,
      signal,
      async (budgetLease) => {
        if (signal.aborted) throw createAbortError(signal);
        const conditionalEtag = revalidateExisting?.etag ?? persistedCandidate?.etag;
        const init: RequestInit = {
          credentials: "same-origin",
          signal,
          ...(reload
            ? { cache: "reload" as const }
            : mutable || conditionalEtag !== undefined
              ? { cache: "no-cache" as const }
              : {}),
          ...(conditionalEtag !== undefined
            ? { headers: { "If-None-Match": conditionalEtag } }
            : {}),
        };
        const response = await fetch(previewFetchUrl, init);
        const noStore = isNoStoreCacheControl(response.headers?.get?.("cache-control"));
        if (
          response.status === 304 &&
          (revalidateExisting !== undefined || persistedCandidate !== undefined)
        ) {
          if (signal.aborted || generation !== this.generation) {
            throw createAbortError(signal);
          }
          if (noStore && this.persistentStore !== null) {
            this.trackPersistence(this.persistentStore.delete(key));
          }
          const confirmed =
            revalidateExisting ?? this.insertHydratedRecord(key, persistedCandidate!);
          if (noStore) {
            confirmed.noStore = true;
            this.removeFromLru(confirmed);
          }
          return { kind: "not-modified" as const, record: confirmed, noStore };
        }
        if (!response.ok) {
          if (isTerminalImageAccessStatus(response.status)) {
            if (this.persistentStore !== null) {
              this.trackPersistence(this.persistentStore.delete(key));
            }
            const cached = this.entries.get(key);
            if (cached !== undefined) {
              this.removeFromLru(cached);
              this.retireRecord(cached);
            }
          }
          const err = new Error(
            `Controlled image fetch failed with HTTP ${String(response.status)}`,
          );
          (err as { status?: number }).status = response.status;
          throw err;
        }
        const rawContentLength = response.headers?.get?.("content-length");
        if (rawContentLength !== null && rawContentLength !== undefined) {
          const parsedLength = Number(rawContentLength);
          if (Number.isFinite(parsedLength) && parsedLength > 0) {
            budgetLease.adjust(parsedLength);
          }
        }
        const contentType = normalizeImageMediaType(
          response.headers?.get?.("content-type") ?? undefined,
        );
        const rawEtag = response.headers?.get?.("etag")?.trim();
        const etag = rawEtag ? rawEtag : undefined;
        const serverThumbnail = isServerImageThumbnailResponse(response.headers);
        let rawBlob: Blob | undefined = await response.blob();
        if (rawBlob.size > 0) {
          budgetLease.adjust(rawBlob.size);
        }
        if (signal.aborted || generation !== this.generation) {
          rawBlob = undefined;
          throw createAbortError(signal);
        }
        const effectiveMediaType = contentType || normalizeImageMediaType(rawBlob.type);
        const rawBlobSize = rawBlob.size;
        const prepared: PreparedImageBlob = serverThumbnail
          ? {
              blob: rawBlob,
              isOriginal: false,
              naturalWidth: normalizePositiveDimension(knownWidth),
              naturalHeight: normalizePositiveDimension(knownHeight),
              decodedWidth: undefined,
              decodedHeight: undefined,
            }
          : await this.decodeQueue.downsample(rawBlob, {
              targetMaxEdgePx: targetWidthSpec,
              maxLongEdgePx,
              knownWidth,
              knownHeight,
              mediaType: effectiveMediaType,
              signal,
              rawBytesBudgeted: true,
            });
        rawBlob = undefined;
        return {
          kind: "fresh" as const,
          prepared,
          rawBlobSize,
          etag,
          serverThumbnail,
          noStore,
          mediaType: prepared.blob.type || effectiveMediaType,
        };
      },
    );

    if (signal.aborted || generation !== this.generation) {
      throw createAbortError(signal);
    }

    if (outcome.kind === "not-modified") {
      const existing = outcome.record;
      if (outcome.noStore) return existing;
      if (this.persistentStore !== null) {
        this.trackPersistence(this.persistentStore.touch(key));
      }
      if (!existing.revoked) {
        if (this.entries.get(key) === existing) {
          this.touch(existing);
        } else {
          existing.pendingRevoke = false;
          this.pendingRevokeRecords.delete(existing);
          const displaced = this.entries.get(key);
          if (displaced !== undefined && displaced !== existing) {
            this.removeFromLru(displaced);
            this.retireRecord(displaced);
          }
          this.entries.set(key, existing);
          this.totalBytes += existing.bytes;
          this.totalDecodedBytes += existing.decodedBytes;
          this.evictOverflow(existing);
        }
        return existing;
      }
      // Revalidated record was concurrently revoked before 304 completed: refetch cleanly.
      return this.fetchAndCacheRecord({
        key,
        resourceUrl,
        targetWidthSpec,
        maxLongEdgePx,
        knownWidth,
        knownHeight,
        generation,
        mutable,
        reload,
        revalidateExisting: undefined,
        signal,
      });
    }

    const { prepared, rawBlobSize, etag, serverThumbnail, noStore, mediaType } = outcome;
    const alreadyCached = this.entries.get(key);
    if (!reload && !noStore && !mutable && alreadyCached !== undefined && !alreadyCached.revoked) {
      this.touch(alreadyCached);
      return alreadyCached;
    }

    const url = URL.createObjectURL(prepared.blob);
    const bytes = normalizePositiveBytes(prepared.blob.size || rawBlobSize);
    const decodedBytes = estimateDecodedImageBytes(
      bytes,
      prepared.decodedWidth,
      prepared.decodedHeight,
    );
    const record: CachedThumbnailRecord = {
      key,
      url,
      bytes,
      decodedBytes,
      isOriginal: prepared.isOriginal,
      serverThumbnail,
      naturalWidth: prepared.naturalWidth,
      naturalHeight: prepared.naturalHeight,
      etag,
      noStore,
      activeLeases: 0,
      pendingRevoke: false,
      revoked: false,
    };
    if (alreadyCached !== undefined && alreadyCached !== record) {
      this.removeFromLru(alreadyCached);
      this.retireRecord(alreadyCached);
    }
    if (noStore) {
      // `no-store` bytes belong only to the active consumers of this fetch: never enter
      // the reusable LRU or IndexedDB; the ObjectURL dies when the last lease releases.
      if (this.persistentStore !== null) {
        this.trackPersistence(this.persistentStore.delete(key));
      }
      return record;
    }
    this.entries.set(key, record);
    this.totalBytes += bytes;
    this.totalDecodedBytes += decodedBytes;
    this.evictOverflow(record);

    if (this.persistentStore !== null && etag === undefined) {
      // `no-store` forbids persisting; a record without a validator could never be re-confirmed.
      this.trackPersistence(this.persistentStore.delete(key));
    } else if (this.persistentStore !== null) {
      this.trackPersistence(
        this.persistentStore.put({
          key,
          blob: prepared.blob,
          bytes,
          mediaType,
          isOriginal: prepared.isOriginal,
          serverThumbnail,
          naturalWidth: prepared.naturalWidth,
          naturalHeight: prepared.naturalHeight,
          decodedWidth: prepared.decodedWidth,
          decodedHeight: prepared.decodedHeight,
          etag,
          targetWidthSpec,
        }),
      );
    }
    return record;
  }

  private insertHydratedRecord(
    key: string,
    persisted: PersistentThumbnailRecord,
  ): CachedThumbnailRecord {
    const existing = this.entries.get(key);
    if (existing !== undefined && !existing.revoked) {
      this.touch(existing);
      return existing;
    }
    const url = URL.createObjectURL(persisted.blob);
    const bytes = normalizePositiveBytes(persisted.blob.size || persisted.bytes);
    const decodedBytes = estimateDecodedImageBytes(
      bytes,
      persisted.decodedWidth,
      persisted.decodedHeight,
    );
    const record: CachedThumbnailRecord = {
      key,
      url,
      bytes,
      decodedBytes,
      isOriginal: persisted.isOriginal,
      serverThumbnail: persisted.serverThumbnail,
      naturalWidth: persisted.naturalWidth,
      naturalHeight: persisted.naturalHeight,
      etag: persisted.etag,
      noStore: false,
      activeLeases: 0,
      pendingRevoke: false,
      revoked: false,
    };
    if (existing !== undefined) {
      this.removeFromLru(existing);
      this.retireRecord(existing);
    }
    this.entries.set(key, record);
    this.totalBytes += bytes;
    this.totalDecodedBytes += decodedBytes;
    this.evictOverflow(record);
    return record;
  }

  private trackPersistence(task: Promise<unknown>): void {
    this.pendingPersistence.add(task);
    void task
      .catch(() => undefined)
      .finally(() => {
        this.pendingPersistence.delete(task);
      });
  }

  private syncHostIdentity(baseUri?: string): string {
    const identity = currentImageCacheHostIdentity(baseUri);
    if (this.lastHostIdentity !== null && this.lastHostIdentity !== identity) {
      this.clear();
    }
    this.lastHostIdentity = identity;
    return identity;
  }

  private createLease(record: CachedThumbnailRecord): ControlledImageLease {
    record.activeLeases += 1;
    return {
      url: record.url,
      isOriginal: record.isOriginal,
      naturalWidth: record.naturalWidth,
      naturalHeight: record.naturalHeight,
      etag: record.etag,
      release: createOnceRelease(() => {
        record.activeLeases = Math.max(0, record.activeLeases - 1);
        if (record.activeLeases === 0) {
          if (record.noStore || record.pendingRevoke) {
            this.removeFromLru(record);
            this.pendingRevokeRecords.delete(record);
            this.finalizeRevoke(record);
            return;
          }
          this.evictOverflow();
        }
      }),
    };
  }

  private touch(record: CachedThumbnailRecord): void {
    if (!this.entries.has(record.key)) return;
    this.entries.delete(record.key);
    this.entries.set(record.key, record);
  }

  private isOverBudget(): boolean {
    return (
      this.entries.size > this.maxEntries ||
      this.totalBytes > this.maxBytes ||
      this.totalDecodedBytes > this.maxDecodedBytes
    );
  }

  private evictOverflow(protectedRecord?: CachedThumbnailRecord): void {
    if (!this.isOverBudget()) return;

    // Pass 1: prefer evicting unleased (off-screen / unmounted) entries first.
    for (const record of [...this.entries.values()]) {
      if (!this.isOverBudget()) return;
      if (record === protectedRecord || record.activeLeases > 0) continue;
      this.removeFromLru(record);
      this.finalizeRevoke(record);
    }

    // Pass 2: if still over budget with active entries, remove oldest from LRU
    // and mark pendingRevoke so its ObjectURL stays valid until the last lease releases.
    for (const record of [...this.entries.values()]) {
      if (!this.isOverBudget()) return;
      if (record === protectedRecord) continue;
      this.removeFromLru(record);
      this.retireRecord(record);
    }
  }

  private removeFromLru(record: CachedThumbnailRecord): void {
    if (this.entries.get(record.key) !== record) return;
    this.entries.delete(record.key);
    this.totalBytes = Math.max(0, this.totalBytes - record.bytes);
    this.totalDecodedBytes = Math.max(0, this.totalDecodedBytes - record.decodedBytes);
  }

  private retireRecord(record: CachedThumbnailRecord): void {
    if (record.activeLeases > 0) {
      record.pendingRevoke = true;
      this.pendingRevokeRecords.add(record);
      return;
    }
    this.finalizeRevoke(record);
  }

  private finalizeRevoke(record: CachedThumbnailRecord): void {
    if (record.revoked) return;
    record.revoked = true;
    record.pendingRevoke = false;
    revokeObjectUrlSafely(record.url);
  }
}

export const sharedControlledImageThumbnailCache = new ControlledImageThumbnailCache();

if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      sharedControlledImageThumbnailCache.abortIdleInFlight();
    }
  });
}

/** Clear the shared controlled thumbnail cache (e.g. on host switch, logout, or test teardown). */
export function clearControlledImageThumbnailCache(): void {
  sharedControlledImageThumbnailCache.clear();
}

/**
 * Drop every in-memory and persisted image thumbnail for the active host scope.
 * Call on sign-out so the next identity on this browser starts without cached bytes.
 */
export async function clearImageThumbnailCachesForSignOut(
  store: PersistentThumbnailStore = sharedPersistentThumbnailStore,
): Promise<void> {
  sharedControlledImageThumbnailCache.clear();
  await store.clear().catch(() => undefined);
}

/** Evict only unleased (off-screen) entries from the shared controlled thumbnail cache. */
export function evictUnleasedControlledImageThumbnails(): number {
  return sharedControlledImageThumbnailCache.evictUnleased();
}
