/**
 * Bounded, ref-counted LRU cache for Group Chat raster images loaded via Host RPC
 * (`codexhost/groups/attachment/readImage`) in environments without Web HTTP routes.
 * Inline previews are downsampled through the shared bounded decode queue while
 * lightbox consumers lease full-resolution originals on demand.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { GROUP_ATTACHMENT_IMAGE_MEDIA_TYPES } from "@codexhost/shared-contracts/group-chat";
import {
  clearImageThumbnailCachesForSignOut,
  createAbortError,
  estimateDecodedImageBytes,
  isAbortError,
  normalizePositiveBytes,
  sharedImageDecodeQueue,
  type LightboxOriginalLease,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { groupsApi, isUnsupportedRpcMethodError, onGroupRpcTransportChange } from "./api.ts";

export type GroupAttachmentImageSource =
  | { readonly roomId: string; readonly attachmentId: string }
  | { readonly roomId: string; readonly path: string };

interface CachedImageEntry {
  readonly key: string;
  readonly url: string;
  readonly isObjectUrl: boolean;
  readonly bytes: number;
  readonly decodedBytes: number;
  readonly isOriginal: boolean;
  readonly naturalWidth: number | undefined;
  readonly naturalHeight: number | undefined;
  pins: number;
  pendingRevoke: boolean;
  revoked: boolean;
}

interface InFlightImageLoad {
  readonly controller: AbortController;
  subscribers: number;
  readonly promise: Promise<string>;
}

const SUPPORTED_MEDIA_TYPES: ReadonlySet<string> = new Set(GROUP_ATTACHMENT_IMAGE_MEDIA_TYPES);
const DEFAULT_MAX_ENTRIES = 24;
const DEFAULT_MAX_BYTES = 16 * 1024 * 1024;
const DEFAULT_MAX_DECODED_BYTES = 48 * 1024 * 1024;
const DEFAULT_RPC_IMAGE_ESTIMATE_BYTES = 512 * 1024;
const ATTACHMENT_PREVIEW_DISPLAY_WIDTH_PX = 220;
const ATTACHMENT_PREVIEW_MAX_LONG_EDGE_PX = 768;
const MARKDOWN_PREVIEW_DISPLAY_WIDTH_PX = 640;
const MARKDOWN_PREVIEW_MAX_LONG_EDGE_PX = 1280;
const FAILURE_COOLDOWN_MS = 30_000;
const MAX_FAILED_KEYS = 128;
const SUSTAINED_WINDOW_HIDDEN_EVENT = "codexhost:window-hidden-sustained";

interface SharedOriginalResource {
  readonly url: string;
  readonly isObjectUrl: boolean;
  activeLeases: number;
  revoked: boolean;
}

interface OriginalImageWaiter {
  readonly signal: AbortSignal | undefined;
  readonly resolve: (lease: LightboxOriginalLease) => void;
  readonly reject: (reason?: unknown) => void;
  readonly cleanup: () => void;
}

interface InFlightOriginalLoad {
  readonly controller: AbortController;
  readonly waiters: Set<OriginalImageWaiter>;
}

let maxEntriesLimit = DEFAULT_MAX_ENTRIES;
let maxBytesLimit = DEFAULT_MAX_BYTES;
let maxDecodedBytesLimit = DEFAULT_MAX_DECODED_BYTES;
let cacheGeneration = 0;
let totalCachedBytes = 0;
let totalCachedDecodedBytes = 0;
let readImageMethodUnavailable = false;

interface PendingPinToken {
  entry: CachedImageEntry | null;
}

const cache = new Map<string, CachedImageEntry>();
const pendingRevokeEntries = new Set<CachedImageEntry>();
const pendingPins = new Map<string, Set<PendingPinToken>>();
const inFlight = new Map<string, InFlightImageLoad>();
const inFlightOriginal = new Map<string, InFlightOriginalLoad>();
const failedAt = new Map<string, number>();
const keyListeners = new Map<string, Set<() => void>>();

function sourceKey(source: GroupAttachmentImageSource): string {
  return "attachmentId" in source
    ? `id:${source.roomId}\0${source.attachmentId}`
    : `path:${source.roomId}\0${source.path}`;
}

function revokeIfObjectUrl(url: string, isObjectUrl: boolean): void {
  if (!isObjectUrl || typeof URL.revokeObjectURL !== "function") return;
  try {
    URL.revokeObjectURL(url);
  } catch {
    // Ignore revoke errors on detached URLs.
  }
}

function finalizeEntryRevoke(entry: CachedImageEntry): void {
  if (entry.revoked) return;
  entry.revoked = true;
  entry.pendingRevoke = false;
  pendingRevokeEntries.delete(entry);
  revokeIfObjectUrl(entry.url, entry.isObjectUrl);
}

function retireEntry(entry: CachedImageEntry): void {
  if (entry.pins > 0) {
    entry.pendingRevoke = true;
    pendingRevokeEntries.add(entry);
    return;
  }
  finalizeEntryRevoke(entry);
}

function notifyKey(key: string): void {
  const listeners = keyListeners.get(key);
  if (!listeners) return;
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch {
      // A subscriber error must not disrupt other image consumers.
    }
  }
}

function subscribeKey(key: string, listener: () => void): () => void {
  let listeners = keyListeners.get(key);
  if (!listeners) {
    listeners = new Set();
    keyListeners.set(key, listeners);
  }
  listeners.add(listener);
  return () => {
    const current = keyListeners.get(key);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) keyListeners.delete(key);
  };
}

function touchEntry(key: string, entry: CachedImageEntry): void {
  if (cache.get(key) !== entry) return;
  cache.delete(key);
  cache.set(key, entry);
}

function isOverBudget(): boolean {
  return (
    cache.size > maxEntriesLimit ||
    totalCachedBytes > maxBytesLimit ||
    totalCachedDecodedBytes > maxDecodedBytesLimit
  );
}

function evictOverflow(protectedEntry?: CachedImageEntry): void {
  if (!isOverBudget()) return;
  for (const [key, entry] of [...cache.entries()]) {
    if (!isOverBudget()) break;
    if (entry === protectedEntry || entry.pins > 0) continue;
    cache.delete(key);
    totalCachedBytes = Math.max(0, totalCachedBytes - entry.bytes);
    totalCachedDecodedBytes = Math.max(0, totalCachedDecodedBytes - entry.decodedBytes);
    finalizeEntryRevoke(entry);
  }
}

function recordFailure(key: string): void {
  failedAt.delete(key);
  failedAt.set(key, Date.now());
  while (failedAt.size > MAX_FAILED_KEYS) {
    const oldest = failedAt.keys().next().value;
    if (oldest === undefined) break;
    failedAt.delete(oldest);
  }
}

function isInFailureCooldown(key: string): boolean {
  if (readImageMethodUnavailable) return true;
  const failed = failedAt.get(key);
  if (failed === undefined) return false;
  if (Date.now() - failed < FAILURE_COOLDOWN_MS) return true;
  failedAt.delete(key);
  return false;
}

function decodeBase64ToBytes(dataBase64: string): Uint8Array {
  const binary = atob(dataBase64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

function toBlobPart(data: Uint8Array): BlobPart {
  if (data.buffer instanceof ArrayBuffer) {
    return data.byteOffset === 0 && data.byteLength === data.buffer.byteLength
      ? data.buffer
      : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  return Uint8Array.from(data);
}

function normalizeSupportedMediaType(mediaType: string): string {
  const normalizedMediaType = mediaType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (!SUPPORTED_MEDIA_TYPES.has(normalizedMediaType)) {
    throw new Error(`Unsupported image media type: ${mediaType}`);
  }
  return normalizedMediaType;
}

function createOriginalRenderableUrl(
  mediaType: string,
  dataBase64: string,
): { readonly url: string; readonly isObjectUrl: boolean; readonly bytes: number } {
  const normalizedMediaType = normalizeSupportedMediaType(mediaType);
  if (typeof URL.createObjectURL === "function" && typeof Blob === "function") {
    const bytes = decodeBase64ToBytes(dataBase64);
    const blob = new Blob([toBlobPart(bytes)], { type: normalizedMediaType });
    return {
      url: URL.createObjectURL(blob),
      isObjectUrl: true,
      bytes: bytes.byteLength,
    };
  }
  return {
    url: `data:${normalizedMediaType};base64,${dataBase64}`,
    isObjectUrl: false,
    bytes: Math.floor((dataBase64.length * 3) / 4),
  };
}

async function createPreviewRenderableEntry(
  source: GroupAttachmentImageSource,
  mediaType: string,
  dataBase64: string,
  reportedBytes: number,
  signal: AbortSignal,
): Promise<{
  readonly url: string;
  readonly isObjectUrl: boolean;
  readonly bytes: number;
  readonly decodedBytes: number;
  readonly isOriginal: boolean;
  readonly naturalWidth: number | undefined;
  readonly naturalHeight: number | undefined;
}> {
  if (signal.aborted) throw createAbortError(signal);
  const normalizedMediaType = normalizeSupportedMediaType(mediaType);
  if (typeof URL.createObjectURL !== "function" || typeof Blob !== "function") {
    const bytes = normalizePositiveBytes(reportedBytes) || Math.floor((dataBase64.length * 3) / 4);
    return {
      url: `data:${normalizedMediaType};base64,${dataBase64}`,
      isObjectUrl: false,
      bytes,
      decodedBytes: estimateDecodedImageBytes(bytes, undefined, undefined),
      isOriginal: true,
      naturalWidth: undefined,
      naturalHeight: undefined,
    };
  }
  let rawBytes: Uint8Array | undefined = decodeBase64ToBytes(dataBase64);
  const rawByteLength = rawBytes.byteLength;
  let originalBlob: Blob | undefined = new Blob([toBlobPart(rawBytes)], {
    type: normalizedMediaType,
  });
  rawBytes = undefined;
  const isAttachmentTile = "attachmentId" in source;
  const prepared = await sharedImageDecodeQueue.downsample(originalBlob, {
    displayWidthPx: isAttachmentTile
      ? ATTACHMENT_PREVIEW_DISPLAY_WIDTH_PX
      : MARKDOWN_PREVIEW_DISPLAY_WIDTH_PX,
    maxLongEdgePx: isAttachmentTile
      ? ATTACHMENT_PREVIEW_MAX_LONG_EDGE_PX
      : MARKDOWN_PREVIEW_MAX_LONG_EDGE_PX,
    mediaType: normalizedMediaType,
    signal,
    rawBytesBudgeted: true,
  });
  originalBlob = undefined;
  if (signal.aborted) throw createAbortError(signal);
  const bytes = prepared.isOriginal
    ? normalizePositiveBytes(reportedBytes) ||
      normalizePositiveBytes(prepared.blob.size) ||
      rawByteLength
    : normalizePositiveBytes(prepared.blob.size) || rawByteLength;
  const decodedBytes = estimateDecodedImageBytes(
    bytes,
    prepared.decodedWidth,
    prepared.decodedHeight,
  );
  return {
    url: URL.createObjectURL(prepared.blob),
    isObjectUrl: true,
    bytes,
    decodedBytes,
    isOriginal: prepared.isOriginal,
    naturalWidth: prepared.naturalWidth,
    naturalHeight: prepared.naturalHeight,
  };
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
 * Clear cached preview entries and reset in-flight/failure tracking (e.g. on transport swap).
 * Actively pinned entries are marked pending-revoke and revoked when their final consumer releases.
 */
export function clearGroupAttachmentImageCache(): void {
  cacheGeneration += 1;
  readImageMethodUnavailable = false;
  const previewLoads = [...inFlight.values()];
  inFlight.clear();
  for (const load of previewLoads) {
    load.controller.abort(createAbortError());
  }
  const originalLoads = [...inFlightOriginal.values()];
  inFlightOriginal.clear();
  for (const load of originalLoads) {
    load.controller.abort(createAbortError());
  }
  for (const entry of cache.values()) {
    retireEntry(entry);
  }
  cache.clear();
  pendingPins.clear();
  failedAt.clear();
  totalCachedBytes = 0;
  totalCachedDecodedBytes = 0;
  for (const key of [...keyListeners.keys()]) {
    notifyKey(key);
  }
}

/**
 * Evict every cached preview entry that currently has zero active pins,
 * revoking its ObjectURL immediately while leaving mounted pinned images intact.
 */
export function evictUnleasedGroupAttachmentImages(): number {
  let evicted = 0;
  for (const [key, entry] of [...cache.entries()]) {
    if (entry.pins > 0) continue;
    cache.delete(key);
    totalCachedBytes = Math.max(0, totalCachedBytes - entry.bytes);
    totalCachedDecodedBytes = Math.max(0, totalCachedDecodedBytes - entry.decodedBytes);
    finalizeEntryRevoke(entry);
    evicted += 1;
  }
  return evicted;
}

if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener(SUSTAINED_WINDOW_HIDDEN_EVENT, () => {
    evictUnleasedGroupAttachmentImages();
  });
  // A same-origin account switch must not inherit any persisted thumbnail bytes
  // written under the previous credentials.
  window.addEventListener("codexhost:sign-out", () => {
    clearGroupAttachmentImageCache();
    void clearImageThumbnailCachesForSignOut();
  });
}

onGroupRpcTransportChange(() => {
  clearGroupAttachmentImageCache();
  clearControlledImageThumbnailCache();
});

/** Configure cache limits (primarily for deterministic unit tests). */
export function configureGroupAttachmentImageCacheLimits(limits?: {
  readonly maxEntries?: number | undefined;
  readonly maxBytes?: number | undefined;
  readonly maxDecodedBytes?: number | undefined;
}): void {
  maxEntriesLimit = limits?.maxEntries ?? DEFAULT_MAX_ENTRIES;
  maxBytesLimit = limits?.maxBytes ?? DEFAULT_MAX_BYTES;
  maxDecodedBytesLimit = limits?.maxDecodedBytes ?? DEFAULT_MAX_DECODED_BYTES;
  evictOverflow();
}

export function getGroupAttachmentImageCacheStats(): {
  readonly entries: number;
  readonly totalBytes: number;
  readonly totalDecodedBytes: number;
  readonly pendingRevokeCount: number;
  readonly inFlight: number;
} {
  return {
    entries: cache.size,
    totalBytes: totalCachedBytes,
    totalDecodedBytes: totalCachedDecodedBytes,
    pendingRevokeCount: pendingRevokeEntries.size,
    inFlight: inFlight.size,
  };
}

/** Synchronously read a cached preview image URL without issuing an RPC. */
export function peekGroupAttachmentImage(source: GroupAttachmentImageSource): string | undefined {
  const key = sourceKey(source);
  const entry = cache.get(key);
  if (!entry || entry.revoked) return undefined;
  touchEntry(key, entry);
  return entry.url;
}

/** Pin a cache entry (or upcoming load) so LRU eviction cannot revoke its object URL while mounted. */
export function retainGroupAttachmentImage(source: GroupAttachmentImageSource): () => void {
  const key = sourceKey(source);
  const generation = cacheGeneration;
  const existing = cache.get(key);
  const token: PendingPinToken = { entry: existing ?? null };
  if (existing) {
    existing.pins += 1;
    touchEntry(key, existing);
  } else {
    let tokens = pendingPins.get(key);
    if (tokens === undefined) {
      tokens = new Set();
      pendingPins.set(key, tokens);
    }
    tokens.add(token);
  }
  return createOnceRelease(() => {
    const target = token.entry ?? (generation === cacheGeneration ? cache.get(key) : undefined);
    if (target) {
      target.pins = Math.max(0, target.pins - 1);
      if (target.pins === 0 && target.pendingRevoke) {
        finalizeEntryRevoke(target);
        return;
      }
      if (target.pins === 0 && generation === cacheGeneration) {
        evictOverflow();
      }
      return;
    }
    if (generation !== cacheGeneration) return;
    const tokens = pendingPins.get(key);
    if (tokens !== undefined) {
      tokens.delete(token);
      if (tokens.size === 0) pendingPins.delete(key);
    }
  });
}

/**
 * Load a Group Chat raster image preview via Host RPC with bounded downsampling,
 * in-flight deduplication, AbortSignal support, and pinned LRU caching.
 */
export function loadGroupAttachmentImage(
  source: GroupAttachmentImageSource,
  options?: { readonly signal?: AbortSignal | undefined },
): Promise<string> {
  const signal = options?.signal;
  if (signal?.aborted) return Promise.reject(createAbortError(signal));

  const key = sourceKey(source);
  const existing = cache.get(key);
  if (existing && !existing.revoked) {
    touchEntry(key, existing);
    return Promise.resolve(existing.url);
  }
  if (isInFailureCooldown(key)) {
    return Promise.reject(new Error("Group attachment image is unavailable."));
  }

  let active = inFlight.get(key);
  if (active !== undefined && active.controller.signal.aborted) {
    if (inFlight.get(key) === active) {
      inFlight.delete(key);
    }
    active = undefined;
  }
  if (active === undefined) {
    const controller = new AbortController();
    const generation = cacheGeneration;
    const params =
      "attachmentId" in source
        ? { roomId: source.roomId, attachmentId: source.attachmentId }
        : { roomId: source.roomId, path: source.path };

    const promise = sharedImageDecodeQueue
      .runWithRawByteBudget(
        DEFAULT_RPC_IMAGE_ESTIMATE_BYTES,
        controller.signal,
        async (budgetLease) => {
          const result = await groupsApi.readAttachmentImage(params, {
            signal: controller.signal,
          });
          if (controller.signal.aborted || generation !== cacheGeneration) {
            throw createAbortError(controller.signal);
          }
          const actualBytes =
            normalizePositiveBytes(result.bytes) || Math.floor((result.dataBase64.length * 3) / 4);
          budgetLease.adjust(actualBytes);
          return createPreviewRenderableEntry(
            source,
            result.mediaType,
            result.dataBase64,
            result.bytes,
            controller.signal,
          );
        },
      )
      .then((created) => {
        if (controller.signal.aborted || generation !== cacheGeneration) {
          revokeIfObjectUrl(created.url, created.isObjectUrl);
          throw new Error("Group attachment image cache was cleared.");
        }
        const waitingTokens = pendingPins.get(key);
        pendingPins.delete(key);
        const entry: CachedImageEntry = {
          key,
          url: created.url,
          isObjectUrl: created.isObjectUrl,
          bytes: created.bytes,
          decodedBytes: created.decodedBytes,
          isOriginal: created.isOriginal,
          naturalWidth: created.naturalWidth,
          naturalHeight: created.naturalHeight,
          pins: waitingTokens?.size ?? 0,
          pendingRevoke: false,
          revoked: false,
        };
        if (waitingTokens !== undefined) {
          for (const token of waitingTokens) {
            token.entry = entry;
          }
        }
        const previous = cache.get(key);
        if (previous) {
          totalCachedBytes = Math.max(0, totalCachedBytes - previous.bytes);
          totalCachedDecodedBytes = Math.max(0, totalCachedDecodedBytes - previous.decodedBytes);
          retireEntry(previous);
        }
        cache.set(key, entry);
        totalCachedBytes += entry.bytes;
        totalCachedDecodedBytes += entry.decodedBytes;
        failedAt.delete(key);
        evictOverflow(entry);
        notifyKey(key);
        return entry.url;
      })
      .catch((error: unknown) => {
        if (generation === cacheGeneration && !isAbortError(error) && !controller.signal.aborted) {
          if (isUnsupportedRpcMethodError(error)) {
            readImageMethodUnavailable = true;
          } else {
            recordFailure(key);
          }
          notifyKey(key);
        }
        throw error;
      })
      .finally(() => {
        if (inFlight.get(key)?.promise === promise) {
          inFlight.delete(key);
        }
      });

    active = { controller, subscribers: 0, promise };
    inFlight.set(key, active);
  }

  const sharedLoad = active;
  sharedLoad.subscribers += 1;
  let detached = false;
  const detach = (abortIfEmpty: boolean): void => {
    if (detached) return;
    detached = true;
    sharedLoad.subscribers = Math.max(0, sharedLoad.subscribers - 1);
    if (abortIfEmpty && sharedLoad.subscribers === 0) {
      if (inFlight.get(key) === sharedLoad) {
        inFlight.delete(key);
      }
      sharedLoad.controller.abort(createAbortError(signal));
    }
  };

  return new Promise<string>((resolve, reject) => {
    const onAbort = (): void => {
      detach(true);
      reject(createAbortError(signal));
    };
    if (signal !== undefined) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }
    sharedLoad.promise.then(
      (url) => {
        if (signal !== undefined) signal.removeEventListener("abort", onAbort);
        if (detached || signal?.aborted) {
          detach(true);
          reject(createAbortError(signal));
          return;
        }
        detach(false);
        resolve(url);
      },
      (error: unknown) => {
        if (signal !== undefined) signal.removeEventListener("abort", onAbort);
        if (detached) return;
        detach(false);
        reject(error);
      },
    );
  });
}

/**
 * Lease a full-resolution original Group Chat image for lightbox/annotator viewing.
 * Reuses an already-cached original entry via ref-counting, deduplicates concurrent
 * in-flight original RPC reads with independent per-caller release leases, and gates
 * RPC reads under the shared raw-byte budget.
 */
export function loadGroupAttachmentOriginalImage(
  source: GroupAttachmentImageSource,
  options?: { readonly signal?: AbortSignal | undefined },
): Promise<LightboxOriginalLease> {
  const signal = options?.signal;
  if (signal?.aborted) return Promise.reject(createAbortError(signal));

  const key = sourceKey(source);
  const existing = cache.get(key);
  if (existing && !existing.revoked && existing.isOriginal) {
    const release = retainGroupAttachmentImage(source);
    return Promise.resolve({ url: existing.url, release });
  }
  if (isInFailureCooldown(key)) {
    return Promise.reject(new Error("Group attachment image is unavailable."));
  }

  let active = inFlightOriginal.get(key);
  if (active !== undefined && active.controller.signal.aborted) {
    if (inFlightOriginal.get(key) === active) {
      inFlightOriginal.delete(key);
    }
    active = undefined;
  }

  if (active === undefined) {
    const controller = new AbortController();
    const generation = cacheGeneration;
    const waiters = new Set<OriginalImageWaiter>();
    const params =
      "attachmentId" in source
        ? { roomId: source.roomId, attachmentId: source.attachmentId }
        : { roomId: source.roomId, path: source.path };
    const createdLoad: InFlightOriginalLoad = { controller, waiters };
    inFlightOriginal.set(key, createdLoad);

    void sharedImageDecodeQueue
      .runWithRawByteBudget(
        DEFAULT_RPC_IMAGE_ESTIMATE_BYTES,
        controller.signal,
        async (budgetLease) => {
          const result = await groupsApi.readAttachmentImage(params, {
            signal: controller.signal,
          });
          if (controller.signal.aborted || generation !== cacheGeneration) {
            throw createAbortError(controller.signal);
          }
          const actualBytes =
            normalizePositiveBytes(result.bytes) || Math.floor((result.dataBase64.length * 3) / 4);
          budgetLease.adjust(actualBytes);
          const created = createOriginalRenderableUrl(result.mediaType, result.dataBase64);
          if (controller.signal.aborted || generation !== cacheGeneration) {
            revokeIfObjectUrl(created.url, created.isObjectUrl);
            throw createAbortError(controller.signal);
          }
          const resource: SharedOriginalResource = {
            url: created.url,
            isObjectUrl: created.isObjectUrl,
            activeLeases: 0,
            revoked: false,
          };
          return resource;
        },
      )
      .then(
        (resource) => {
          if (inFlightOriginal.get(key) === createdLoad) {
            inFlightOriginal.delete(key);
          }
          const pendingWaiters = [...createdLoad.waiters];
          createdLoad.waiters.clear();
          const liveWaiters: OriginalImageWaiter[] = [];
          for (const waiter of pendingWaiters) {
            waiter.cleanup();
            if (waiter.signal?.aborted) {
              waiter.reject(createAbortError(waiter.signal));
            } else if (generation !== cacheGeneration) {
              waiter.reject(new Error("Group attachment image cache was cleared."));
            } else {
              liveWaiters.push(waiter);
            }
          }
          if (liveWaiters.length === 0) {
            if (!resource.revoked) {
              resource.revoked = true;
              revokeIfObjectUrl(resource.url, resource.isObjectUrl);
            }
            return;
          }
          for (const waiter of liveWaiters) {
            resource.activeLeases += 1;
            waiter.resolve({
              url: resource.url,
              release: createOnceRelease(() => {
                resource.activeLeases = Math.max(0, resource.activeLeases - 1);
                if (resource.activeLeases === 0 && !resource.revoked) {
                  resource.revoked = true;
                  revokeIfObjectUrl(resource.url, resource.isObjectUrl);
                }
              }),
            });
          }
        },
        (error: unknown) => {
          if (inFlightOriginal.get(key) === createdLoad) {
            inFlightOriginal.delete(key);
          }
          if (
            generation === cacheGeneration &&
            !isAbortError(error) &&
            !controller.signal.aborted
          ) {
            if (isUnsupportedRpcMethodError(error)) {
              readImageMethodUnavailable = true;
            } else {
              recordFailure(key);
            }
          }
          const pendingWaiters = [...createdLoad.waiters];
          createdLoad.waiters.clear();
          for (const waiter of pendingWaiters) {
            waiter.cleanup();
            waiter.reject(error);
          }
        },
      );

    active = createdLoad;
  }

  const sharedLoad = active;
  return new Promise<LightboxOriginalLease>((resolve, reject) => {
    let settled = false;
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      sharedLoad.waiters.delete(waiter);
      if (sharedLoad.waiters.size === 0) {
        if (inFlightOriginal.get(key) === sharedLoad) {
          inFlightOriginal.delete(key);
        }
        sharedLoad.controller.abort(createAbortError(signal));
      }
      reject(createAbortError(signal));
    };
    const waiter: OriginalImageWaiter = {
      signal,
      resolve: (lease) => {
        if (settled) {
          lease.release();
          return;
        }
        settled = true;
        resolve(lease);
      },
      reject: (reason) => {
        if (settled) return;
        settled = true;
        reject(reason);
      },
      cleanup: () => {
        if (signal !== undefined) {
          signal.removeEventListener("abort", onAbort);
        }
      },
    };
    if (signal !== undefined) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }
    sharedLoad.waiters.add(waiter);
  });
}

export interface GroupAttachmentImageState {
  readonly url: string | undefined;
  readonly status: "idle" | "loading" | "ready" | "error";
}

/** React hook loading and pinning a single RPC-backed Group Chat preview image while mounted. */
export function useGroupAttachmentImage(
  source: GroupAttachmentImageSource | null,
  options?: { readonly enabled?: boolean | undefined },
): GroupAttachmentImageState {
  const enabled = options?.enabled !== false;
  const roomId = source?.roomId;
  const attachmentId = source && "attachmentId" in source ? source.attachmentId : undefined;
  const path = source && "path" in source ? source.path : undefined;

  const normalizedSource: GroupAttachmentImageSource | null =
    roomId === undefined
      ? null
      : attachmentId !== undefined
        ? { roomId, attachmentId }
        : path !== undefined
          ? { roomId, path }
          : null;

  const initialUrl = normalizedSource ? peekGroupAttachmentImage(normalizedSource) : undefined;
  const [state, setState] = useState<GroupAttachmentImageState>(() =>
    normalizedSource === null
      ? { url: undefined, status: "idle" }
      : initialUrl !== undefined
        ? { url: initialUrl, status: "ready" }
        : { url: undefined, status: enabled ? "loading" : "idle" },
  );

  useEffect(() => {
    if (normalizedSource === null) {
      setState({ url: undefined, status: "idle" });
      return;
    }
    const cached = peekGroupAttachmentImage(normalizedSource);
    if (cached !== undefined) {
      const release = retainGroupAttachmentImage(normalizedSource);
      setState({ url: cached, status: "ready" });
      return () => {
        release();
      };
    }
    if (!enabled) {
      setState({ url: undefined, status: "idle" });
      return;
    }
    let active = true;
    const controller = new AbortController();
    const release = retainGroupAttachmentImage(normalizedSource);
    setState({ url: undefined, status: "loading" });
    void loadGroupAttachmentImage(normalizedSource, { signal: controller.signal }).then(
      (url) => {
        if (!active) return;
        setState({ url, status: "ready" });
      },
      (error: unknown) => {
        if (!active || isAbortError(error)) return;
        setState({ url: undefined, status: "error" });
      },
    );
    return () => {
      active = false;
      controller.abort(createAbortError());
      release();
    };
  }, [roomId, attachmentId, path, enabled]);

  if (normalizedSource === null) {
    return { url: undefined, status: "idle" };
  }
  const liveCached = peekGroupAttachmentImage(normalizedSource);
  if (liveCached !== undefined && (state.url !== liveCached || state.status !== "ready")) {
    return { url: liveCached, status: "ready" };
  }
  return state;
}

/** React hook leasing a full-resolution original RPC Group Chat image for standalone lightboxes. */
export function useGroupAttachmentOriginalImage(
  source: GroupAttachmentImageSource | null,
): GroupAttachmentImageState {
  const roomId = source?.roomId;
  const attachmentId = source && "attachmentId" in source ? source.attachmentId : undefined;
  const path = source && "path" in source ? source.path : undefined;

  const normalizedSource: GroupAttachmentImageSource | null =
    roomId === undefined
      ? null
      : attachmentId !== undefined
        ? { roomId, attachmentId }
        : path !== undefined
          ? { roomId, path }
          : null;

  const [state, setState] = useState<GroupAttachmentImageState>(() =>
    normalizedSource === null
      ? { url: undefined, status: "idle" }
      : { url: undefined, status: "loading" },
  );
  const leaseRef = useRef<LightboxOriginalLease | null>(null);
  const inFlightRef = useRef<AbortController | null>(null);

  // Abort pending original RPC fetches when backgrounded without auto-re-fetching on foreground return.
  useEffect(() => {
    if (typeof document === "undefined" || typeof document.addEventListener !== "function") return;
    const onVisibilityChange = (): void => {
      if (document.hidden && inFlightRef.current !== null) {
        inFlightRef.current.abort(createAbortError());
        inFlightRef.current = null;
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, []);

  useEffect(() => {
    return () => {
      inFlightRef.current?.abort(createAbortError());
      inFlightRef.current = null;
      if (leaseRef.current !== null) {
        leaseRef.current.release();
        leaseRef.current = null;
      }
    };
  }, [roomId, attachmentId, path]);

  useEffect(() => {
    if (normalizedSource === null) {
      setState({ url: undefined, status: "idle" });
      return;
    }
    if (leaseRef.current !== null) {
      return;
    }
    if (typeof document !== "undefined" && document.hidden === true) {
      return;
    }
    let active = true;
    const controller = new AbortController();
    inFlightRef.current = controller;
    setState({ url: undefined, status: "loading" });
    void loadGroupAttachmentOriginalImage(normalizedSource, { signal: controller.signal }).then(
      (resolved) => {
        if (inFlightRef.current === controller) {
          inFlightRef.current = null;
        }
        if (!active || controller.signal.aborted) {
          resolved.release();
          return;
        }
        leaseRef.current = resolved;
        setState({ url: resolved.url, status: "ready" });
      },
      (error: unknown) => {
        if (inFlightRef.current === controller) {
          inFlightRef.current = null;
        }
        if (!active || controller.signal.aborted || isAbortError(error)) return;
        setState({ url: undefined, status: "error" });
      },
    );
    return () => {
      active = false;
      if (inFlightRef.current === controller) {
        inFlightRef.current = null;
      }
      controller.abort(createAbortError());
    };
  }, [roomId, attachmentId, path]);

  if (normalizedSource === null) {
    return { url: undefined, status: "idle" };
  }
  return state;
}

/**
 * Resolve inline Markdown local image paths in Desktop mode through the shared RPC image cache.
 * Returns a synchronous `resolve(absolutePath)` callback that triggers deduplicated background
 * fetches on misses, pins every resolved image while mounted, and releases all pins on unmount.
 */
export function useGroupMarkdownRpcImages(
  roomId: string | undefined,
  enabled: boolean,
): (absolutePath: string) => string | undefined {
  const [version, setVersion] = useState(0);
  const trackedRef = useRef(
    new Map<string, { readonly release: () => void; readonly unsub: () => void }>(),
  );

  useEffect(() => {
    const tracked = trackedRef.current;
    return () => {
      for (const item of tracked.values()) {
        item.unsub();
        item.release();
      }
      tracked.clear();
    };
  }, [roomId, enabled]);

  return useCallback(
    (absolutePath: string): string | undefined => {
      if (!enabled || roomId === undefined) return undefined;
      const source: GroupAttachmentImageSource = { roomId, path: absolutePath };
      const key = sourceKey(source);
      if (!trackedRef.current.has(key)) {
        const release = retainGroupAttachmentImage(source);
        const unsub = subscribeKey(key, () => {
          setVersion((prev) => prev + 1);
        });
        trackedRef.current.set(key, { release, unsub });
      }
      const cached = peekGroupAttachmentImage(source);
      if (cached !== undefined) return cached;
      if (!isInFailureCooldown(key) && !inFlight.has(key)) {
        void loadGroupAttachmentImage(source).catch(() => undefined);
      }
      return undefined;
    },
    [roomId, enabled, version],
  );
}
