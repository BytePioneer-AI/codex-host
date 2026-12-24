/**
 * Active-lease-protected thumbnail ObjectURL LRU cache and viewport-triggered
 * preview hook for controlled same-origin image routes.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { getRelayV2HostId } from "@deepseek-ai/dsh-client-store";
import {
  BoundedImageDecodeQueue,
  computeThumbnailTargetMaxEdge,
  createAbortError,
  estimateDecodedImageBytes,
  isAbortError,
  normalizeImageMediaType,
  normalizePositiveBytes,
  sharedImageDecodeQueue,
} from "./decode-queue.ts";

const DEFAULT_MAX_ENTRIES = 48;
const DEFAULT_MAX_BYTES = 24 * 1024 * 1024;
const DEFAULT_MAX_DECODED_BYTES = 64 * 1024 * 1024;
const DEFAULT_FETCH_ESTIMATE_BYTES = 512 * 1024;
const DEFAULT_MAX_LONG_EDGE_PX = 1280;
const WIDTH_BUCKET_PX = 64;
const VIEWPORT_ROOT_MARGIN = "400px 0px";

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
}

export interface AcquireControlledImageOptions {
  readonly scopeKey?: string | undefined;
  readonly targetMaxEdgePx?: number | undefined;
  readonly maxLongEdgePx?: number | undefined;
  readonly version?: string | undefined;
  readonly baseUri?: string | undefined;
  readonly signal?: AbortSignal | undefined;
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
  readonly naturalWidth: number | undefined;
  readonly naturalHeight: number | undefined;
  readonly etag: string | undefined;
  activeLeases: number;
  pendingRevoke: boolean;
  revoked: boolean;
}

interface InFlightLoad {
  readonly controller: AbortController;
  subscribers: number;
  readonly promise: Promise<CachedThumbnailRecord>;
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
  if (!resolvedBase) return rawUrl;
  try {
    return new URL(rawUrl, resolvedBase).href;
  } catch {
    return rawUrl;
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
  private readonly decodeQueue: BoundedImageDecodeQueue;
  private readonly entries = new Map<string, CachedThumbnailRecord>();
  private readonly pendingRevokeRecords = new Set<CachedThumbnailRecord>();
  private readonly inFlight = new Map<string, InFlightLoad>();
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
    this.decodeQueue = options.decodeQueue ?? sharedImageDecodeQueue;
  }

  configureLimits(limits?: {
    readonly maxEntries?: number | undefined;
    readonly maxBytes?: number | undefined;
    readonly maxDecodedBytes?: number | undefined;
  }): void {
    this.maxEntries = Math.max(1, Math.floor(limits?.maxEntries ?? DEFAULT_MAX_ENTRIES));
    this.maxBytes = Math.max(1, Math.floor(limits?.maxBytes ?? DEFAULT_MAX_BYTES));
    this.maxDecodedBytes = Math.max(
      1,
      Math.floor(limits?.maxDecodedBytes ?? DEFAULT_MAX_DECODED_BYTES),
    );
    this.evictOverflow();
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

  /** Clear cached entries and cancel in-flight loads; actively leased URLs wait for final release. */
  clear(): void {
    this.generation += 1;
    const loads = [...this.inFlight.values()];
    this.inFlight.clear();
    for (const load of loads) {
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
    if (existing === undefined || existing.revoked) return undefined;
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
    const signal = options.signal;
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
    if (existing !== undefined && !existing.revoked && !mutable) {
      this.touch(existing);
      return Promise.resolve(this.createLease(existing));
    }

    let load = this.inFlight.get(key);
    if (load !== undefined && load.controller.signal.aborted) {
      if (this.inFlight.get(key) === load) {
        this.inFlight.delete(key);
      }
      load = undefined;
    }
    if (load === undefined) {
      const controller = new AbortController();
      const generation = this.generation;
      const revalidateExisting =
        mutable && existing !== undefined && !existing.revoked ? existing : undefined;
      const promise = this.fetchAndCacheRecord({
        key,
        resourceUrl,
        targetWidthSpec,
        maxLongEdgePx,
        generation,
        mutable,
        revalidateExisting,
        signal: controller.signal,
      }).finally(() => {
        if (this.inFlight.get(key)?.promise === promise) {
          this.inFlight.delete(key);
        }
      });
      load = { controller, subscribers: 0, promise };
      this.inFlight.set(key, load);
    }

    const activeLoad = load;
    activeLoad.subscribers += 1;
    let detached = false;
    const detachSubscriber = (abortIfEmpty: boolean): void => {
      if (detached) return;
      detached = true;
      activeLoad.subscribers = Math.max(0, activeLoad.subscribers - 1);
      if (abortIfEmpty && activeLoad.subscribers === 0) {
        if (this.inFlight.get(key) === activeLoad) {
          this.inFlight.delete(key);
        }
        activeLoad.controller.abort(createAbortError(signal));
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
    readonly generation: number;
    readonly mutable: boolean;
    readonly revalidateExisting: CachedThumbnailRecord | undefined;
    readonly signal: AbortSignal;
  }): Promise<CachedThumbnailRecord> {
    const {
      key,
      resourceUrl,
      targetWidthSpec,
      maxLongEdgePx,
      generation,
      mutable,
      revalidateExisting,
      signal,
    } = params;

    const outcome = await this.decodeQueue.runWithRawByteBudget(
      DEFAULT_FETCH_ESTIMATE_BYTES,
      signal,
      async (budgetLease) => {
        if (signal.aborted) throw createAbortError(signal);
        const conditionalEtag = revalidateExisting?.etag;
        const init: RequestInit = {
          credentials: "same-origin",
          signal,
          ...(mutable ? { cache: "no-cache" as const } : {}),
          ...(conditionalEtag !== undefined
            ? { headers: { "If-None-Match": conditionalEtag } }
            : {}),
        };
        const response = await fetch(resourceUrl, init);
        if (response.status === 304 && revalidateExisting !== undefined) {
          if (signal.aborted || generation !== this.generation) {
            throw createAbortError(signal);
          }
          return { kind: "not-modified" as const, record: revalidateExisting };
        }
        if (!response.ok) {
          throw new Error(`Controlled image fetch failed with HTTP ${String(response.status)}`);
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
        const prepared = await this.decodeQueue.downsample(rawBlob, {
          targetMaxEdgePx: targetWidthSpec,
          maxLongEdgePx,
          mediaType: effectiveMediaType,
          signal,
          rawBytesBudgeted: true,
        });
        rawBlob = undefined;
        return { kind: "fresh" as const, prepared, rawBlobSize, etag };
      },
    );

    if (signal.aborted || generation !== this.generation) {
      throw createAbortError(signal);
    }

    if (outcome.kind === "not-modified") {
      const existing = outcome.record;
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
        generation,
        mutable,
        revalidateExisting: undefined,
        signal,
      });
    }

    const { prepared, rawBlobSize, etag } = outcome;
    const alreadyCached = this.entries.get(key);
    if (!mutable && alreadyCached !== undefined && !alreadyCached.revoked) {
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
      naturalWidth: prepared.naturalWidth,
      naturalHeight: prepared.naturalHeight,
      etag,
      activeLeases: 0,
      pendingRevoke: false,
      revoked: false,
    };
    if (alreadyCached !== undefined && alreadyCached !== record) {
      this.removeFromLru(alreadyCached);
      this.retireRecord(alreadyCached);
    }
    this.entries.set(key, record);
    this.totalBytes += bytes;
    this.totalDecodedBytes += decodedBytes;
    this.evictOverflow(record);
    return record;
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
        if (record.activeLeases === 0 && record.pendingRevoke) {
          this.pendingRevokeRecords.delete(record);
          this.finalizeRevoke(record);
          return;
        }
        if (record.activeLeases === 0) {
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

/** Clear the shared controlled thumbnail cache (e.g. on host switch, logout, or test teardown). */
export function clearControlledImageThumbnailCache(): void {
  sharedControlledImageThumbnailCache.clear();
}

/** Evict only unleased (off-screen) entries from the shared controlled thumbnail cache. */
export function evictUnleasedControlledImageThumbnails(): number {
  return sharedControlledImageThumbnailCache.evictUnleased();
}

/* ==================== Shared Viewport IntersectionObserver ==================== */

type ViewportVisibilityCallback = (isIntersecting: boolean) => void;

interface SharedViewportObserver {
  readonly observer: IntersectionObserver;
  readonly callbacks: Map<Element, ViewportVisibilityCallback>;
}

const scrollRootObservers = new WeakMap<Element, SharedViewportObserver>();
let documentViewportObserver: SharedViewportObserver | null = null;

function getSharedViewportObserver(root: Element | null): SharedViewportObserver {
  if (root !== null) {
    const existing = scrollRootObservers.get(root);
    if (existing !== undefined) return existing;
  } else if (documentViewportObserver !== null) {
    return documentViewportObserver;
  }
  const callbacks = new Map<Element, ViewportVisibilityCallback>();
  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        const callback = callbacks.get(entry.target);
        if (callback !== undefined) {
          callback(entry.isIntersecting);
        }
      }
    },
    { root, rootMargin: VIEWPORT_ROOT_MARGIN },
  );
  const created: SharedViewportObserver = { observer, callbacks };
  if (root !== null) {
    scrollRootObservers.set(root, created);
  } else {
    documentViewportObserver = created;
  }
  return created;
}

/** Observe one DOM element with a shared `IntersectionObserver` (`rootMargin: "400px 0px"`). */
export function observeControlledImageViewport(
  element: Element,
  onVisibilityChange: ViewportVisibilityCallback,
): () => void {
  if (typeof IntersectionObserver === "undefined") {
    onVisibilityChange(true);
    return () => {};
  }
  const root = element.closest("[data-conversation-scroll], [data-group-timeline-scroll]");
  const shared = getSharedViewportObserver(root);
  shared.callbacks.set(element, onVisibilityChange);
  shared.observer.observe(element);
  return () => {
    shared.callbacks.delete(element);
    shared.observer.unobserve(element);
  };
}

/** Reset cached document viewport observer references (for tests replacing global IntersectionObserver). */
export function resetControlledImageViewportObservers(): void {
  documentViewportObserver?.observer.disconnect();
  documentViewportObserver = null;
}

function measureDisplayWidthPx(element: Element | null, fallbackDisplayWidthPx: number): number {
  if (element === null) return fallbackDisplayWidthPx;
  const candidate =
    element.closest("[data-chat-bubble], article, p") ?? element.parentElement ?? element;
  const rectWidth =
    typeof candidate.getBoundingClientRect === "function"
      ? candidate.getBoundingClientRect().width
      : 0;
  const clientWidth = candidate instanceof HTMLElement ? candidate.clientWidth : 0;
  const measured = rectWidth > 0 ? rectWidth : clientWidth;
  if (!Number.isFinite(measured) || measured <= 0) return fallbackDisplayWidthPx;
  return Math.max(120, Math.min(fallbackDisplayWidthPx, Math.round(measured)));
}

export interface UseControlledImagePreviewOptions {
  /** Original controlled resource URL (e.g. `/api/file?...`, `/api/codexhost/groups/image?...`). */
  readonly originalUrl: string;
  /** Whether controlled viewport fetch + downsample is active for this image. */
  readonly enabled: boolean;
  /** Optional session or room scope key to isolate cache entries. */
  readonly scopeKey?: string | undefined;
  /** Optional explicit immutable version token; when omitted, workspace paths revalidate via ETag. */
  readonly version?: string | undefined;
  /** Default logical CSS display width before container measurement (default 640px). */
  readonly displayWidthPx?: number | undefined;
  /** Physical long edge ceiling in px (default 1280px). */
  readonly maxLongEdgePx?: number | undefined;
  /** Optional cache override (defaults to `sharedControlledImageThumbnailCache`). */
  readonly cache?: ControlledImageThumbnailCache | undefined;
}

export interface ControlledImagePreviewState {
  /** Downsampled thumbnail ObjectURL when ready. */
  readonly url: string | undefined;
  /** True when fetch/downsample is unavailable or failed and caller should fall back to raw `<img>`. */
  readonly fallbackToDirect: boolean;
  /** Ref callback to attach to the image's container element for shared IntersectionObserver gating. */
  readonly observeRef: (node: Element | null) => void;
}

/**
 * Viewport-gated hook that loads a controlled same-origin image through the
 * bounded decode queue and active-lease thumbnail cache. Never fires on off-screen
 * images, cancels in-flight work if the element leaves the viewport or unmounts,
 * and falls back cleanly to direct `<img>` loading on any failure.
 */
export function useControlledImagePreview({
  originalUrl,
  enabled,
  scopeKey,
  version,
  displayWidthPx = 640,
  maxLongEdgePx = DEFAULT_MAX_LONG_EDGE_PX,
  cache = sharedControlledImageThumbnailCache,
}: UseControlledImagePreviewOptions): ControlledImagePreviewState {
  const [observedElement, setObservedElement] = useState<Element | null>(null);
  const [inViewport, setInViewport] = useState<boolean>(
    () => typeof IntersectionObserver === "undefined",
  );
  const [leaseState, setLeaseState] = useState<{
    readonly forKey: string;
    readonly url: string | undefined;
    readonly fallbackToDirect: boolean;
  }>({ forKey: "", url: undefined, fallbackToDirect: false });

  const activeLeaseRef = useRef<ControlledImageLease | null>(null);
  const retiringLeaseRef = useRef<ControlledImageLease | null>(null);
  const inFlightControllerRef = useRef<AbortController | null>(null);
  const loadedForKeyRef = useRef<string>("");

  const requestKey = enabled
    ? `${originalUrl}\0${scopeKey ?? ""}\0${version ?? ""}\0${String(displayWidthPx)}\0${String(maxLongEdgePx)}`
    : "";

  const observeRef = useCallback((node: Element | null) => {
    setObservedElement((prev) => (prev === node ? prev : node));
  }, []);

  // Observe viewport intersection using the shared IntersectionObserver.
  useEffect(() => {
    if (!enabled) {
      setInViewport(false);
      return;
    }
    if (typeof IntersectionObserver === "undefined") {
      setInViewport(true);
      return;
    }
    if (observedElement === null) {
      setInViewport(false);
      return;
    }
    return observeControlledImageViewport(observedElement, (visible) => {
      setInViewport(visible);
    });
  }, [enabled, observedElement]);

  // Release any previous lease and abort in-flight work when the target URL/scope changes or unmounts.
  useEffect(() => {
    loadedForKeyRef.current = "";
    return () => {
      inFlightControllerRef.current?.abort(createAbortError());
      inFlightControllerRef.current = null;
      if (retiringLeaseRef.current !== null) {
        retiringLeaseRef.current.release();
        retiringLeaseRef.current = null;
      }
      if (activeLeaseRef.current !== null) {
        activeLeaseRef.current.release();
        activeLeaseRef.current = null;
      }
      loadedForKeyRef.current = "";
    };
  }, [requestKey, cache]);

  // Release a retired previous thumbnail lease once React has committed the replacement URL.
  useEffect(() => {
    const retiring = retiringLeaseRef.current;
    if (retiring !== null && retiring.url !== leaseState.url) {
      retiringLeaseRef.current = null;
      retiring.release();
    }
  }, [leaseState.url]);

  // Trigger bounded fetch + downsample only while intersecting; abort if scrolled out before settle.
  useEffect(() => {
    if (!enabled || requestKey === "") return;
    const mutable = isMutableControlledImageUrl(originalUrl, version);

    if (!inViewport) {
      if (inFlightControllerRef.current !== null) {
        inFlightControllerRef.current.abort(createAbortError());
        inFlightControllerRef.current = null;
      }
      if (mutable) {
        loadedForKeyRef.current = "";
      }
      return;
    }
    if (loadedForKeyRef.current === requestKey) return;

    if (typeof fetch !== "function" || typeof URL.createObjectURL !== "function") {
      loadedForKeyRef.current = requestKey;
      setLeaseState({ forKey: requestKey, url: undefined, fallbackToDirect: true });
      return;
    }

    const measuredWidth = measureDisplayWidthPx(observedElement, displayWidthPx);
    const targetMaxEdgePx = computeThumbnailTargetMaxEdge(measuredWidth, maxLongEdgePx);

    const peeked = cache.peekLease(originalUrl, {
      scopeKey,
      version,
      targetMaxEdgePx,
      maxLongEdgePx,
    });
    if (peeked !== undefined) {
      const previous = activeLeaseRef.current;
      activeLeaseRef.current = peeked;
      setLeaseState({ forKey: requestKey, url: peeked.url, fallbackToDirect: false });
      previous?.release();
      if (!mutable) {
        loadedForKeyRef.current = requestKey;
        return;
      }
    }

    const controller = new AbortController();
    inFlightControllerRef.current = controller;
    let live = true;

    void cache
      .acquire(originalUrl, {
        scopeKey,
        version,
        targetMaxEdgePx,
        maxLongEdgePx,
        signal: controller.signal,
      })
      .then(
        (lease) => {
          if (!live || controller.signal.aborted) {
            lease.release();
            return;
          }
          if (inFlightControllerRef.current === controller) {
            inFlightControllerRef.current = null;
          }
          const previous = activeLeaseRef.current;
          activeLeaseRef.current = lease;
          loadedForKeyRef.current = requestKey;
          if (previous !== null && previous.url !== lease.url) {
            retiringLeaseRef.current?.release();
            retiringLeaseRef.current = previous;
          } else {
            previous?.release();
          }
          setLeaseState({ forKey: requestKey, url: lease.url, fallbackToDirect: false });
        },
        (error: unknown) => {
          if (inFlightControllerRef.current === controller) {
            inFlightControllerRef.current = null;
          }
          if (!live || controller.signal.aborted || isAbortError(error)) {
            return;
          }
          loadedForKeyRef.current = requestKey;
          setLeaseState({ forKey: requestKey, url: undefined, fallbackToDirect: true });
        },
      );

    return () => {
      live = false;
      if (inFlightControllerRef.current === controller) {
        controller.abort(createAbortError());
        inFlightControllerRef.current = null;
      }
    };
  }, [
    enabled,
    requestKey,
    inViewport,
    observedElement,
    originalUrl,
    scopeKey,
    version,
    displayWidthPx,
    maxLongEdgePx,
    cache,
  ]);

  if (!enabled) {
    return { url: undefined, fallbackToDirect: false, observeRef };
  }
  if (leaseState.forKey !== requestKey) {
    return { url: undefined, fallbackToDirect: false, observeRef };
  }
  return {
    url: leaseState.url,
    fallbackToDirect: leaseState.fallbackToDirect,
    observeRef,
  };
}
