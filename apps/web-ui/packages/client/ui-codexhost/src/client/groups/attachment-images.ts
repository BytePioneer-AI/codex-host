/**
 * Bounded, ref-counted LRU cache for Group Chat raster images loaded via Host RPC
 * (`codexhost/groups/attachment/readImage`) in environments without Web HTTP routes.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { GROUP_ATTACHMENT_IMAGE_MEDIA_TYPES } from "@codexhost/shared-contracts/group-chat";
import { groupsApi, isUnsupportedRpcMethodError, onGroupRpcTransportChange } from "./api.ts";

export type GroupAttachmentImageSource =
  | { readonly roomId: string; readonly attachmentId: string }
  | { readonly roomId: string; readonly path: string };

interface CachedImageEntry {
  readonly url: string;
  readonly isObjectUrl: boolean;
  readonly bytes: number;
  pins: number;
}

const SUPPORTED_MEDIA_TYPES: ReadonlySet<string> = new Set(GROUP_ATTACHMENT_IMAGE_MEDIA_TYPES);
const DEFAULT_MAX_ENTRIES = 48;
const DEFAULT_MAX_BYTES = 48 * 1024 * 1024;
const FAILURE_COOLDOWN_MS = 30_000;
const MAX_FAILED_KEYS = 128;

let maxEntriesLimit = DEFAULT_MAX_ENTRIES;
let maxBytesLimit = DEFAULT_MAX_BYTES;
let cacheGeneration = 0;
let totalCachedBytes = 0;
let readImageMethodUnavailable = false;

const cache = new Map<string, CachedImageEntry>();
const pendingPins = new Map<string, number>();
const inFlight = new Map<string, Promise<string>>();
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
  cache.delete(key);
  cache.set(key, entry);
}

function evictOverflow(): void {
  if (cache.size <= maxEntriesLimit && totalCachedBytes <= maxBytesLimit) return;
  for (const [key, entry] of [...cache.entries()]) {
    if (cache.size <= maxEntriesLimit && totalCachedBytes <= maxBytesLimit) break;
    if (entry.pins > 0) continue;
    cache.delete(key);
    totalCachedBytes = Math.max(0, totalCachedBytes - entry.bytes);
    revokeIfObjectUrl(entry.url, entry.isObjectUrl);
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

function createRenderableImageUrl(
  mediaType: string,
  dataBase64: string,
): { readonly url: string; readonly isObjectUrl: boolean; readonly bytes: number } {
  const normalizedMediaType = mediaType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (!SUPPORTED_MEDIA_TYPES.has(normalizedMediaType)) {
    throw new Error(`Unsupported image media type: ${mediaType}`);
  }
  if (typeof URL.createObjectURL === "function" && typeof Blob === "function") {
    const bytes = decodeBase64ToBytes(dataBase64);
    const blob = new Blob([bytes], { type: normalizedMediaType });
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

/** Revoke all cached object URLs and reset in-flight/failure tracking (e.g. on transport swap). */
export function clearGroupAttachmentImageCache(): void {
  cacheGeneration += 1;
  readImageMethodUnavailable = false;
  for (const entry of cache.values()) {
    revokeIfObjectUrl(entry.url, entry.isObjectUrl);
  }
  cache.clear();
  pendingPins.clear();
  inFlight.clear();
  failedAt.clear();
  totalCachedBytes = 0;
  for (const key of [...keyListeners.keys()]) {
    notifyKey(key);
  }
}

onGroupRpcTransportChange(clearGroupAttachmentImageCache);

/** Configure cache limits (primarily for deterministic unit tests). */
export function configureGroupAttachmentImageCacheLimits(limits?: {
  readonly maxEntries?: number | undefined;
  readonly maxBytes?: number | undefined;
}): void {
  maxEntriesLimit = limits?.maxEntries ?? DEFAULT_MAX_ENTRIES;
  maxBytesLimit = limits?.maxBytes ?? DEFAULT_MAX_BYTES;
  evictOverflow();
}

export function getGroupAttachmentImageCacheStats(): {
  readonly entries: number;
  readonly totalBytes: number;
  readonly inFlight: number;
} {
  return {
    entries: cache.size,
    totalBytes: totalCachedBytes,
    inFlight: inFlight.size,
  };
}

/** Synchronously read a cached image URL without issuing an RPC. */
export function peekGroupAttachmentImage(source: GroupAttachmentImageSource): string | undefined {
  const key = sourceKey(source);
  const entry = cache.get(key);
  if (!entry) return undefined;
  touchEntry(key, entry);
  return entry.url;
}

/** Pin a cache entry (or upcoming load) so LRU eviction cannot revoke its object URL while mounted. */
export function retainGroupAttachmentImage(source: GroupAttachmentImageSource): () => void {
  const key = sourceKey(source);
  const generation = cacheGeneration;
  const existing = cache.get(key);
  if (existing) {
    existing.pins += 1;
    touchEntry(key, existing);
  } else {
    pendingPins.set(key, (pendingPins.get(key) ?? 0) + 1);
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (generation !== cacheGeneration) return;
    const current = cache.get(key);
    if (current) {
      current.pins = Math.max(0, current.pins - 1);
      if (current.pins === 0) evictOverflow();
      return;
    }
    const pending = pendingPins.get(key);
    if (pending !== undefined) {
      if (pending <= 1) pendingPins.delete(key);
      else pendingPins.set(key, pending - 1);
    }
  };
}

/** Load a Group Chat raster image via Host RPC with in-flight deduplication and bounded LRU caching. */
export function loadGroupAttachmentImage(source: GroupAttachmentImageSource): Promise<string> {
  const key = sourceKey(source);
  const existing = cache.get(key);
  if (existing) {
    touchEntry(key, existing);
    return Promise.resolve(existing.url);
  }
  if (isInFailureCooldown(key)) {
    return Promise.reject(new Error("Group attachment image is unavailable."));
  }
  const active = inFlight.get(key);
  if (active) return active;

  const generation = cacheGeneration;
  const params =
    "attachmentId" in source
      ? { roomId: source.roomId, attachmentId: source.attachmentId }
      : { roomId: source.roomId, path: source.path };

  const request = groupsApi
    .readAttachmentImage(params)
    .then((result) => {
      if (generation !== cacheGeneration) {
        throw new Error("Group attachment image cache was cleared.");
      }
      const created = createRenderableImageUrl(result.mediaType, result.dataBase64);
      if (generation !== cacheGeneration) {
        revokeIfObjectUrl(created.url, created.isObjectUrl);
        throw new Error("Group attachment image cache was cleared.");
      }
      const pins = pendingPins.get(key) ?? 0;
      pendingPins.delete(key);
      const entry: CachedImageEntry = {
        url: created.url,
        isObjectUrl: created.isObjectUrl,
        bytes: result.bytes > 0 ? result.bytes : created.bytes,
        pins,
      };
      const previous = cache.get(key);
      if (previous) {
        totalCachedBytes = Math.max(0, totalCachedBytes - previous.bytes);
        revokeIfObjectUrl(previous.url, previous.isObjectUrl);
      }
      cache.set(key, entry);
      totalCachedBytes += entry.bytes;
      failedAt.delete(key);
      evictOverflow();
      notifyKey(key);
      return entry.url;
    })
    .catch((error: unknown) => {
      if (generation === cacheGeneration) {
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
      if (inFlight.get(key) === request) {
        inFlight.delete(key);
      }
    });

  inFlight.set(key, request);
  return request;
}

export interface GroupAttachmentImageState {
  readonly url: string | undefined;
  readonly status: "idle" | "loading" | "ready" | "error";
}

/** React hook loading and pinning a single RPC-backed Group Chat image for the mounted component. */
export function useGroupAttachmentImage(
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

  const initialUrl = normalizedSource ? peekGroupAttachmentImage(normalizedSource) : undefined;
  const [state, setState] = useState<GroupAttachmentImageState>(() =>
    normalizedSource === null
      ? { url: undefined, status: "idle" }
      : initialUrl !== undefined
        ? { url: initialUrl, status: "ready" }
        : { url: undefined, status: "loading" },
  );

  useEffect(() => {
    if (normalizedSource === null) {
      setState({ url: undefined, status: "idle" });
      return;
    }
    let active = true;
    const release = retainGroupAttachmentImage(normalizedSource);
    const cached = peekGroupAttachmentImage(normalizedSource);
    if (cached !== undefined) {
      setState({ url: cached, status: "ready" });
      return () => {
        active = false;
        release();
      };
    }
    setState({ url: undefined, status: "loading" });
    void loadGroupAttachmentImage(normalizedSource).then(
      (url) => {
        if (!active) return;
        setState({ url, status: "ready" });
      },
      () => {
        if (!active) return;
        setState({ url: undefined, status: "error" });
      },
    );
    return () => {
      active = false;
      release();
    };
  }, [roomId, attachmentId, path]);

  if (normalizedSource === null) {
    return { url: undefined, status: "idle" };
  }
  const liveCached = peekGroupAttachmentImage(normalizedSource);
  if (liveCached !== undefined && (state.url !== liveCached || state.status !== "ready")) {
    return { url: liveCached, status: "ready" };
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
