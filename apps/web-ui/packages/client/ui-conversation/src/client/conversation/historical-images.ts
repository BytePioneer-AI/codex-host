/** Cross-session bounded LRU image URL cache shared by Conversation targets. */
import type { Context } from "@deepseek-ai/cordis";
import type { ImageAttachmentRef } from "@deepseek-ai/dsh-attachment";
import type { ISessions } from "@deepseek-ai/dsh-api-session-controller/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import { bytesToBase64 } from "@deepseek-ai/dsh-util-crypto";

const DEFAULT_MAX_ENTRIES = 20;
const DEFAULT_MAX_BYTES = 24 * 1024 * 1024;
const DEFAULT_MAX_DECODED_BYTES = 96 * 1024 * 1024;
const DEFAULT_GALLERY_DISPLAY_WIDTH_PX = 240;
const MAX_THUMBNAIL_DPR = 2;
const DECODED_BYTES_PER_PIXEL = 4;
const UNKNOWN_DIMENSION_DECODED_MULTIPLIER = 8;
const WEB_IMAGE_PREFIX = "web-image:";

/** Memory budget configuration for the shared browser image URL cache. */
export interface HistoricalImageCacheOptions {
  readonly maxEntries?: number;
  readonly maxBytes?: number;
  readonly maxDecodedBytes?: number;
  readonly galleryDisplayWidth?: number;
}

/** Locally uploaded image bytes indexed for immediate post-send transcript reuse. */
export interface UploadedImageCacheEntry {
  readonly attachmentId: string;
  readonly blob: Blob;
  readonly name?: string;
  readonly bytes?: number;
  readonly width?: number;
  readonly height?: number;
}

/** Scoped handle for an on-demand full-resolution original image URL. */
export interface OriginalImageLease {
  readonly url: string;
  readonly release: () => void;
}

interface CacheRecord {
  readonly url: string;
  readonly bytes: number;
  readonly decodedBytes: number;
  readonly naturalWidth: number | undefined;
  readonly naturalHeight: number | undefined;
  readonly isOriginal: boolean;
  readonly keys: Set<string>;
  readonly leafKeys: Set<string>;
  readonly nameBytesKeys: Set<string>;
  readonly pendingNameKeys: Set<string>;
}

/**
 * Resolve durable Conversation images into browser URLs with a cross-session
 * bounded LRU budget. Gallery reads decode downsampled thumbnails when the
 * browser supports `createImageBitmap` + `OffscreenCanvas`, while lightbox and
 * queue-restore consumers lease full-resolution originals on demand.
 */
export class HistoricalImageCache {
  private readonly maxEntries: number;
  private readonly maxBytes: number;
  private readonly maxDecodedBytes: number;
  private readonly galleryDisplayWidth: number;
  private readonly lru = new Set<CacheRecord>();
  private readonly byKey = new Map<string, CacheRecord>();
  private readonly byLeaf = new Map<string, CacheRecord>();
  private readonly byNameBytes = new Map<string, Set<CacheRecord>>();
  private readonly byPendingName = new Map<string, Set<CacheRecord>>();
  private readonly inflight = new Map<string, Promise<string>>();
  private readonly urlRefs = new Map<string, number>();
  private totalBytes = 0;
  private totalDecodedBytes = 0;
  private disposed = false;

  /**
   * @param ctx - Owning ui-conversation fiber.
   * @param sessions - Session Controller object layer.
   * @param options - Optional LRU entry, compressed byte, and decoded RGBA byte budget overrides.
   */
  constructor(
    ctx: Context,
    private readonly sessions: ISessions,
    options: HistoricalImageCacheOptions = {},
  ) {
    this.maxEntries = Math.max(1, Math.floor(options.maxEntries ?? DEFAULT_MAX_ENTRIES));
    this.maxBytes = Math.max(1, Math.floor(options.maxBytes ?? DEFAULT_MAX_BYTES));
    this.maxDecodedBytes = Math.max(
      1,
      Math.floor(options.maxDecodedBytes ?? DEFAULT_MAX_DECODED_BYTES),
    );
    this.galleryDisplayWidth = Math.max(
      1,
      Math.floor(options.galleryDisplayWidth ?? DEFAULT_GALLERY_DISPLAY_WIDTH_PX),
    );
    ctx.effect(
      () => () => {
        this.dispose();
      },
      "ui-conversation historical image cache",
    );
  }

  /**
   * Resolve and cache one session-authorized gallery image URL (downsampled
   * thumbnail when larger than the gallery display target, or original fallback).
   * @param sessionId - Session authorization scope.
   * @param attachment - Durable image reference.
   * @returns browser URL valid while retained in the bounded LRU cache.
   */
  resolve(sessionId: SessionId, attachment: ImageAttachmentRef): Promise<string> {
    if (this.disposed) return Promise.reject(new Error("ui-conversation image cache is disposed"));
    const binding = this.sessions.binding(sessionId);
    if (binding === undefined) {
      return Promise.reject(new Error(`ui-conversation: unknown session "${sessionId}"`));
    }
    const existing = this.lookup(sessionId, attachment, true);
    if (existing !== undefined) return Promise.resolve(existing.url);

    const key = cacheKey(sessionId, attachment.attachmentId);
    const pending = this.inflight.get(key);
    if (pending !== undefined) return pending;

    const load = binding.session
      .readAttachment(attachment.attachmentId)
      .then(async (result) => {
        if (!result.ok) throw Object.assign(new Error(result.error.message), result.error);
        if (this.disposed) {
          throw new Error("ui-conversation image cache was disposed before loading completed");
        }
        const alreadyCachedBeforeDecode = this.byKey.get(key);
        if (alreadyCachedBeforeDecode !== undefined) {
          this.touch(alreadyCachedBeforeDecode);
          return alreadyCachedBeforeDecode.url;
        }
        const knownWidth = result.value.attachment.width ?? attachment.width;
        const knownHeight = result.value.attachment.height ?? attachment.height;
        if (typeof URL.createObjectURL !== "function") {
          const url = `data:${result.value.attachment.mediaType};base64,${bytesToBase64(result.value.data)}`;
          const size = normalizeBytes(result.value.data.byteLength);
          const naturalWidth = normalizeDimension(knownWidth);
          const naturalHeight = normalizeDimension(knownHeight);
          const decodedBytes = estimateDecodedBytes(size, naturalWidth, naturalHeight);
          const record = this.insertRecord(
            key,
            url,
            size,
            decodedBytes,
            naturalWidth,
            naturalHeight,
            true,
          );
          return record.url;
        }
        const prepared = await prepareGalleryBlob(
          result.value.data,
          result.value.attachment.mediaType,
          knownWidth,
          knownHeight,
          this.galleryDisplayWidth,
        );
        if (this.disposed) {
          throw new Error("ui-conversation image cache was disposed before loading completed");
        }
        const alreadyCached = this.byKey.get(key);
        if (alreadyCached !== undefined) {
          this.touch(alreadyCached);
          return alreadyCached.url;
        }
        const url = URL.createObjectURL(prepared.blob);
        const size = normalizeBytes(prepared.blob.size || result.value.data.byteLength);
        const decodedBytes = estimateDecodedBytes(
          size,
          prepared.decodedWidth,
          prepared.decodedHeight,
        );
        const record = this.insertRecord(
          key,
          url,
          size,
          decodedBytes,
          prepared.naturalWidth,
          prepared.naturalHeight,
          prepared.isOriginal,
        );
        return record.url;
      })
      .finally(() => {
        if (this.inflight.get(key) === load) this.inflight.delete(key);
      });

    this.inflight.set(key, load);
    return load;
  }

  /**
   * Resolve a full-resolution original image URL on demand (for lightbox preview
   * or queue draft restoration). Reuses an already-cached original record via
   * reference counting; otherwise reads the original bytes and revokes the
   * temporary ObjectURL when `release()` is called.
   */
  resolveOriginal(
    sessionId: SessionId,
    attachment: ImageAttachmentRef,
  ): Promise<OriginalImageLease> {
    if (this.disposed) return Promise.reject(new Error("ui-conversation image cache is disposed"));
    const binding = this.sessions.binding(sessionId);
    if (binding === undefined) {
      return Promise.reject(new Error(`ui-conversation: unknown session "${sessionId}"`));
    }
    const existing = this.lookup(sessionId, attachment, true);
    if (existing !== undefined && existing.isOriginal) {
      this.retainUrl(existing.url);
      return Promise.resolve({
        url: existing.url,
        release: createOnceRelease(() => {
          this.releaseUrl(existing.url);
        }),
      });
    }
    return binding.session.readAttachment(attachment.attachmentId).then((result) => {
      if (!result.ok) throw Object.assign(new Error(result.error.message), result.error);
      if (this.disposed) {
        throw new Error("ui-conversation image cache was disposed before loading completed");
      }
      if (typeof URL.createObjectURL !== "function") {
        return {
          url: `data:${result.value.attachment.mediaType};base64,${bytesToBase64(result.value.data)}`,
          release: () => {},
        };
      }
      const originalUrl = URL.createObjectURL(
        new Blob([toBlobPart(result.value.data)], { type: result.value.attachment.mediaType }),
      );
      this.retainUrl(originalUrl);
      return {
        url: originalUrl,
        release: createOnceRelease(() => {
          this.releaseUrl(originalUrl);
        }),
      };
    });
  }

  /**
   * Return an already-displayable URL without starting a read.
   * @param sessionId - Session authorization scope.
   * @param attachment - Durable image reference.
   * @returns cached browser URL when present.
   */
  peek(sessionId: SessionId, attachment: ImageAttachmentRef): string | undefined {
    if (this.disposed || this.sessions.binding(sessionId) === undefined) return undefined;
    return this.lookup(sessionId, attachment, true)?.url;
  }

  /**
   * Return recorded intrinsic original dimensions (`naturalWidth`/`naturalHeight`)
   * for a cached entry when known.
   */
  peekDimensions(
    sessionId: SessionId,
    attachment: ImageAttachmentRef,
  ): { readonly width: number; readonly height: number } | undefined {
    if (this.disposed || this.sessions.binding(sessionId) === undefined) return undefined;
    const record = this.lookup(sessionId, attachment, false);
    if (
      record === undefined ||
      record.naturalWidth === undefined ||
      record.naturalHeight === undefined
    ) {
      return undefined;
    }
    return { width: record.naturalWidth, height: record.naturalHeight };
  }

  /**
   * Store a locally uploaded image Blob in the shared LRU cache before the
   * user message is even observed, indexed by both exact `attachmentId` and
   * session-scoped fallback keys for remote peer placeholder refs.
   */
  cacheUploaded(sessionId: SessionId, uploaded: UploadedImageCacheEntry): boolean {
    if (this.disposed || this.sessions.binding(sessionId) === undefined) return false;
    if (typeof URL.createObjectURL !== "function") return false;
    const key = cacheKey(sessionId, uploaded.attachmentId);
    const bytes = normalizeBytes(uploaded.bytes ?? uploaded.blob.size);
    const existing = this.byKey.get(key);
    if (existing !== undefined) {
      this.touch(existing);
      this.indexUploadedFallbacks(sessionId, uploaded.attachmentId, uploaded.name, bytes, existing);
      return true;
    }
    const url = URL.createObjectURL(uploaded.blob);
    const naturalWidth = normalizeDimension(uploaded.width);
    const naturalHeight = normalizeDimension(uploaded.height);
    const decodedBytes = estimateDecodedBytes(bytes, naturalWidth, naturalHeight);
    const record = this.insertRecord(
      key,
      url,
      bytes,
      decodedBytes,
      naturalWidth,
      naturalHeight,
      true,
    );
    this.indexUploadedFallbacks(sessionId, uploaded.attachmentId, uploaded.name, bytes, record);
    return true;
  }

  /**
   * Bind an observed durable reference to an already-cached uploaded record so
   * remote peer placeholder IDs share the local Blob URL without re-fetching.
   */
  aliasUploaded(
    sessionId: SessionId,
    uploadedAttachmentId: string,
    target: ImageAttachmentRef,
  ): boolean {
    if (this.disposed || this.sessions.binding(sessionId) === undefined) return false;
    const source = this.byKey.get(cacheKey(sessionId, uploadedAttachmentId));
    if (source === undefined) return false;
    this.bindKey(cacheKey(sessionId, target.attachmentId), source);
    this.clearPendingNameIndexes(source);
    this.touch(source);
    return true;
  }

  /**
   * Remove pending-name fallback matching for a discarded draft upload so a
   * later upload with the same filename in this session remains unambiguous.
   */
  clearPendingUploaded(sessionId: SessionId, uploadedAttachmentId: string): void {
    if (this.disposed) return;
    const record = this.byKey.get(cacheKey(sessionId, uploadedAttachmentId));
    if (record !== undefined) this.clearPendingNameIndexes(record);
  }

  /**
   * Adopt a ready browser URL for an admitted image reference directly into the
   * shared LRU cache without triggering a canonical RPC re-download.
   * @param sessionId - Session authorization scope.
   * @param attachment - Durable image reference the URL displays.
   * @param url - browser URL to adopt.
   * @param bytes - optional byte size of the backing image for LRU accounting.
   * @returns whether the cache took URL ownership.
   */
  seed(sessionId: SessionId, attachment: ImageAttachmentRef, url: string, bytes?: number): boolean {
    if (this.disposed || this.sessions.binding(sessionId) === undefined) return false;
    const key = cacheKey(sessionId, attachment.attachmentId);
    const existing = this.byKey.get(key);
    if (existing !== undefined) {
      this.touch(existing);
      return false;
    }
    const size = normalizeBytes(bytes ?? attachment.bytes);
    const naturalWidth = normalizeDimension(attachment.width);
    const naturalHeight = normalizeDimension(attachment.height);
    const decodedBytes = estimateDecodedBytes(size, naturalWidth, naturalHeight);
    this.insertRecord(key, url, size, decodedBytes, naturalWidth, naturalHeight, true);
    return true;
  }

  private lookup(
    sessionId: SessionId,
    attachment: ImageAttachmentRef,
    bindOnFallback: boolean,
  ): CacheRecord | undefined {
    const key = cacheKey(sessionId, attachment.attachmentId);
    const direct = this.byKey.get(key);
    if (direct !== undefined) {
      this.touch(direct);
      return direct;
    }
    const fallback = this.findUploadedFallback(sessionId, attachment);
    if (fallback === undefined) return undefined;
    if (bindOnFallback) {
      this.bindKey(key, fallback.record);
      if (fallback.consumedPendingName) this.clearPendingNameIndexes(fallback.record);
    }
    this.touch(fallback.record);
    return fallback.record;
  }

  private findUploadedFallback(
    sessionId: SessionId,
    attachment: ImageAttachmentRef,
  ): { readonly record: CacheRecord; readonly consumedPendingName: boolean } | undefined {
    const name = attachment.name;
    if (name === undefined || name === "") return undefined;

    const leafHit = this.byLeaf.get(fallbackLeafKey(sessionId, name));
    if (leafHit !== undefined) {
      return { record: leafHit, consumedPendingName: true };
    }

    const bytes = normalizeBytes(attachment.bytes);
    if (bytes > 0) {
      const candidates = this.byNameBytes.get(fallbackNameBytesKey(sessionId, name, bytes));
      const unique = singleRecord(candidates);
      if (unique !== undefined) {
        return { record: unique, consumedPendingName: true };
      }
    }

    // Remote peer placeholders carry bytes === 0 until fetched; match only an
    // unambiguous unconsumed upload with the same filename in this session.
    if (bytes === 0) {
      const candidates = this.byPendingName.get(fallbackPendingNameKey(sessionId, name));
      const unique = singleRecord(candidates);
      if (unique !== undefined) {
        return { record: unique, consumedPendingName: true };
      }
    }

    return undefined;
  }

  private indexUploadedFallbacks(
    sessionId: SessionId,
    attachmentId: string,
    name: string | undefined,
    bytes: number,
    record: CacheRecord,
  ): void {
    if (attachmentId.startsWith(WEB_IMAGE_PREFIX)) {
      const leaf = attachmentId.slice(WEB_IMAGE_PREFIX.length);
      if (leaf !== "") {
        const leafKey = fallbackLeafKey(sessionId, leaf);
        this.byLeaf.set(leafKey, record);
        record.leafKeys.add(leafKey);
      }
    }
    if (name !== undefined && name !== "") {
      if (bytes > 0) {
        const nameBytesKey = fallbackNameBytesKey(sessionId, name, bytes);
        addIndexedRecord(this.byNameBytes, nameBytesKey, record);
        record.nameBytesKeys.add(nameBytesKey);
      }
      const pendingKey = fallbackPendingNameKey(sessionId, name);
      addIndexedRecord(this.byPendingName, pendingKey, record);
      record.pendingNameKeys.add(pendingKey);
    }
  }

  private insertRecord(
    key: string,
    url: string,
    bytes: number,
    decodedBytes: number,
    naturalWidth: number | undefined,
    naturalHeight: number | undefined,
    isOriginal: boolean,
  ): CacheRecord {
    const record: CacheRecord = {
      url,
      bytes,
      decodedBytes,
      naturalWidth,
      naturalHeight,
      isOriginal,
      keys: new Set([key]),
      leafKeys: new Set(),
      nameBytesKeys: new Set(),
      pendingNameKeys: new Set(),
    };
    this.retainUrl(url);
    this.byKey.set(key, record);
    this.lru.add(record);
    this.totalBytes += bytes;
    this.totalDecodedBytes += decodedBytes;
    this.enforceBudget(record);
    return record;
  }

  private bindKey(key: string, record: CacheRecord): void {
    const existing = this.byKey.get(key);
    if (existing === record) return;
    if (existing !== undefined) {
      existing.keys.delete(key);
      if (existing.keys.size === 0) this.deleteRecord(existing);
    }
    this.byKey.set(key, record);
    record.keys.add(key);
  }

  private touch(record: CacheRecord): void {
    if (!this.lru.delete(record)) return;
    this.lru.add(record);
  }

  private enforceBudget(protectedRecord?: CacheRecord): void {
    for (const candidate of this.lru) {
      if (
        this.lru.size <= this.maxEntries &&
        this.totalBytes <= this.maxBytes &&
        this.totalDecodedBytes <= this.maxDecodedBytes
      ) {
        break;
      }
      if (candidate === protectedRecord) continue;
      this.deleteRecord(candidate);
    }
  }

  private clearPendingNameIndexes(record: CacheRecord): void {
    for (const key of record.pendingNameKeys) {
      removeIndexedRecord(this.byPendingName, key, record);
    }
    record.pendingNameKeys.clear();
  }

  private deleteRecord(record: CacheRecord): void {
    if (!this.lru.delete(record)) return;
    this.totalBytes = Math.max(0, this.totalBytes - record.bytes);
    this.totalDecodedBytes = Math.max(0, this.totalDecodedBytes - record.decodedBytes);
    for (const key of record.keys) {
      if (this.byKey.get(key) === record) this.byKey.delete(key);
    }
    record.keys.clear();
    for (const key of record.leafKeys) {
      if (this.byLeaf.get(key) === record) this.byLeaf.delete(key);
    }
    record.leafKeys.clear();
    for (const key of record.nameBytesKeys) {
      removeIndexedRecord(this.byNameBytes, key, record);
    }
    record.nameBytesKeys.clear();
    this.clearPendingNameIndexes(record);
    this.releaseUrl(record.url);
  }

  private retainUrl(url: string): void {
    this.urlRefs.set(url, (this.urlRefs.get(url) ?? 0) + 1);
  }

  private releaseUrl(url: string): void {
    const count = this.urlRefs.get(url);
    if (count === undefined) return;
    if (count > 1) {
      this.urlRefs.set(url, count - 1);
      return;
    }
    this.urlRefs.delete(url);
    revokeUrl(url);
  }

  private dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.inflight.clear();
    for (const url of this.urlRefs.keys()) revokeUrl(url);
    this.urlRefs.clear();
    this.lru.clear();
    this.byKey.clear();
    this.byLeaf.clear();
    this.byNameBytes.clear();
    this.byPendingName.clear();
    this.totalBytes = 0;
    this.totalDecodedBytes = 0;
  }
}

interface PreparedGalleryBlob {
  readonly blob: Blob;
  readonly isOriginal: boolean;
  readonly naturalWidth: number | undefined;
  readonly naturalHeight: number | undefined;
  readonly decodedWidth: number | undefined;
  readonly decodedHeight: number | undefined;
}

function currentThumbnailMaxWidth(galleryDisplayWidth: number): number {
  const rawDpr =
    typeof globalThis.devicePixelRatio === "number" &&
    Number.isFinite(globalThis.devicePixelRatio) &&
    globalThis.devicePixelRatio > 0
      ? globalThis.devicePixelRatio
      : 1;
  return Math.max(1, Math.round(galleryDisplayWidth * Math.min(rawDpr, MAX_THUMBNAIL_DPR)));
}

function computeThumbnailDimensions(
  naturalWidth: number,
  naturalHeight: number,
  targetMax: number,
): { readonly width: number; readonly height: number } | undefined {
  if (naturalWidth <= targetMax && naturalHeight <= targetMax) return undefined;
  if (naturalWidth >= naturalHeight) {
    let width = Math.min(naturalWidth, targetMax);
    let height = Math.max(1, Math.round((naturalHeight * width) / naturalWidth));
    const minCroppedHeight = Math.min(naturalHeight, Math.max(1, Math.round(targetMax / 4)));
    if (height < minCroppedHeight) {
      height = minCroppedHeight;
      width = Math.max(1, Math.round((naturalWidth * height) / naturalHeight));
    }
    return width < naturalWidth || height < naturalHeight ? { width, height } : undefined;
  }
  let height = Math.min(naturalHeight, targetMax);
  let width = Math.max(1, Math.round((naturalWidth * height) / naturalHeight));
  const minCroppedWidth = Math.min(naturalWidth, Math.max(1, Math.round(targetMax / 4)));
  if (width < minCroppedWidth) {
    width = minCroppedWidth;
    height = Math.max(1, Math.round((naturalHeight * width) / naturalWidth));
  }
  return width < naturalWidth || height < naturalHeight ? { width, height } : undefined;
}

async function decodeBitmapForThumbnail(
  originalBlob: Blob,
  resizeWidth: number,
): Promise<ImageBitmap> {
  try {
    return await globalThis.createImageBitmap(originalBlob, {
      resizeWidth,
      resizeQuality: "medium",
    });
  } catch {
    return globalThis.createImageBitmap(originalBlob);
  }
}

async function prepareGalleryBlob(
  data: Uint8Array,
  mediaType: string,
  knownWidth: number | undefined,
  knownHeight: number | undefined,
  galleryDisplayWidth: number,
): Promise<PreparedGalleryBlob> {
  const originalBlob = new Blob([toBlobPart(data)], { type: mediaType });
  let naturalWidth = normalizeDimension(knownWidth);
  let naturalHeight = normalizeDimension(knownHeight);

  if (
    mediaType !== "image/svg+xml" &&
    mediaType !== "image/gif" &&
    typeof globalThis.createImageBitmap === "function" &&
    typeof globalThis.OffscreenCanvas === "function"
  ) {
    let bitmap: ImageBitmap | null = null;
    const closeBitmap = (): void => {
      if (bitmap !== null) {
        const current = bitmap;
        bitmap = null;
        current.close();
      }
    };
    try {
      if (naturalWidth === undefined || naturalHeight === undefined) {
        bitmap = await globalThis.createImageBitmap(originalBlob);
        naturalWidth = normalizeDimension(bitmap.width);
        naturalHeight = normalizeDimension(bitmap.height);
      }
      const targetMax = currentThumbnailMaxWidth(galleryDisplayWidth);
      const targetSize =
        naturalWidth !== undefined && naturalHeight !== undefined
          ? computeThumbnailDimensions(naturalWidth, naturalHeight, targetMax)
          : undefined;
      if (targetSize === undefined) {
        closeBitmap();
        return {
          blob: originalBlob,
          isOriginal: true,
          naturalWidth,
          naturalHeight,
          decodedWidth: naturalWidth,
          decodedHeight: naturalHeight,
        };
      }
      if (bitmap === null) {
        bitmap = await decodeBitmapForThumbnail(originalBlob, targetSize.width);
      }
      const outWidth = targetSize.width;
      const outHeight = targetSize.height;
      const canvas = new globalThis.OffscreenCanvas(outWidth, outHeight);
      const ctx2d = canvas.getContext("2d");
      if (ctx2d === null) throw new Error("OffscreenCanvas 2d context unavailable");
      ctx2d.drawImage(bitmap, 0, 0, outWidth, outHeight);
      closeBitmap();
      const thumbBlob = await encodeThumbnailCanvas(canvas, mediaType);
      return {
        blob: thumbBlob,
        isOriginal: false,
        naturalWidth,
        naturalHeight,
        decodedWidth: outWidth,
        decodedHeight: outHeight,
      };
    } catch {
      // Gracefully fall back to the original image bytes on any decode/canvas error.
    } finally {
      closeBitmap();
    }
  }

  return {
    blob: originalBlob,
    isOriginal: true,
    naturalWidth,
    naturalHeight,
    decodedWidth: naturalWidth,
    decodedHeight: naturalHeight,
  };
}

async function encodeThumbnailCanvas(canvas: OffscreenCanvas, mediaType: string): Promise<Blob> {
  const opaqueSource = mediaType === "image/jpeg";
  try {
    const webp = await canvas.convertToBlob({ type: "image/webp" });
    if (webp.size > 0 && (webp.type === "image/webp" || webp.type === "")) {
      return webp;
    }
    // WebKit/Safari silently returns image/png when WebP encoding is unavailable.
    // Reuse that downsampled PNG for alpha-capable sources so transparent PNGs never turn black.
    if (!opaqueSource && webp.size > 0 && webp.type === "image/png") {
      return webp;
    }
  } catch {
    // WebP encoding unsupported; fall through to format-appropriate fallback.
  }
  if (!opaqueSource) {
    try {
      const png = await canvas.convertToBlob({ type: "image/png" });
      if (png.size > 0 && (png.type === "image/png" || png.type === "")) {
        return png;
      }
    } catch {
      // Fall through to JPEG only if PNG encoding also fails.
    }
  }
  const jpeg = await canvas.convertToBlob({ type: "image/jpeg" });
  if (jpeg.size > 0 && (jpeg.type === "image/jpeg" || jpeg.type === "")) {
    return jpeg;
  }
  throw new Error("Thumbnail canvas conversion produced an unsupported Blob");
}

function createOnceRelease(fn: () => void): () => void {
  let released = false;
  return () => {
    if (released) return;
    released = true;
    fn();
  };
}

function cacheKey(sessionId: SessionId, attachmentId: string): string {
  return `${sessionId}\0${attachmentId}`;
}

function fallbackLeafKey(sessionId: SessionId, leaf: string): string {
  return `${sessionId}\0${leaf}`;
}

function fallbackNameBytesKey(sessionId: SessionId, name: string, bytes: number): string {
  return `${sessionId}\0${bytes}\0${name}`;
}

function fallbackPendingNameKey(sessionId: SessionId, name: string): string {
  return `${sessionId}\0${name}`;
}

function normalizeBytes(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

function normalizeDimension(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : undefined;
}

function estimateDecodedBytes(
  compressedBytes: number,
  width: number | undefined,
  height: number | undefined,
): number {
  const w = normalizeDimension(width);
  const h = normalizeDimension(height);
  if (w !== undefined && h !== undefined) {
    return Math.min(Number.MAX_SAFE_INTEGER, w * h * DECODED_BYTES_PER_PIXEL);
  }
  return compressedBytes * UNKNOWN_DIMENSION_DECODED_MULTIPLIER;
}

function toBlobPart(data: Uint8Array): BlobPart {
  if (data.buffer instanceof ArrayBuffer) {
    return data.byteOffset === 0 && data.byteLength === data.buffer.byteLength
      ? data.buffer
      : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  return Uint8Array.from(data);
}

function addIndexedRecord(
  index: Map<string, Set<CacheRecord>>,
  key: string,
  record: CacheRecord,
): void {
  let set = index.get(key);
  if (set === undefined) {
    set = new Set();
    index.set(key, set);
  }
  set.add(record);
}

function removeIndexedRecord(
  index: Map<string, Set<CacheRecord>>,
  key: string,
  record: CacheRecord,
): void {
  const set = index.get(key);
  if (set === undefined) return;
  set.delete(record);
  if (set.size === 0) index.delete(key);
}

function singleRecord(set: ReadonlySet<CacheRecord> | undefined): CacheRecord | undefined {
  if (set === undefined || set.size !== 1) return undefined;
  return set.values().next().value;
}

function revokeUrl(url: string): void {
  if (url.startsWith("blob:")) URL.revokeObjectURL(url);
}
