/** Cross-session bounded LRU image URL cache shared by Conversation targets. */
import type { Context } from "@deepseek-ai/cordis";
import type { ImageAttachmentRef } from "@deepseek-ai/dsh-attachment";
import type { ISessions } from "@deepseek-ai/dsh-api-session-controller/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import { bytesToBase64 } from "@deepseek-ai/dsh-util-crypto";
import {
  computeThumbnailTargetMaxEdge,
  estimateDecodedImageBytes,
  normalizePositiveBytes,
  normalizePositiveDimension,
  sharedImageDecodeQueue,
  shouldAttemptImageDownsample,
  type BoundedImageDecodeQueue,
} from "@deepseek-ai/dsh-client-ui-primitives";

const DEFAULT_MAX_ENTRIES = 20;
const DEFAULT_MAX_BYTES = 24 * 1024 * 1024;
const DEFAULT_MAX_DECODED_BYTES = 96 * 1024 * 1024;
const DEFAULT_GALLERY_DISPLAY_WIDTH_PX = 240;
const DEFAULT_ATTACHMENT_FETCH_ESTIMATE_BYTES = 512 * 1024;
const WEB_IMAGE_PREFIX = "web-image:";
const SUSTAINED_WINDOW_HIDDEN_EVENT = "codexhost:window-hidden-sustained";

/** Memory budget configuration for the shared browser image URL cache. */
export interface HistoricalImageCacheOptions {
  readonly maxEntries?: number;
  readonly maxBytes?: number;
  readonly maxDecodedBytes?: number;
  readonly galleryDisplayWidth?: number;
  readonly decodeQueue?: BoundedImageDecodeQueue;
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

/** Scoped lease over a cached preview/gallery image URL with live thumbnail-swap handoff. */
export interface HistoricalImageLease {
  /** Current browser URL pinned by this lease (updates when a background thumbnail replaces an upload). */
  readonly url: string;
  /** Subscribe to URL swaps on the leased slot. */
  readonly subscribeUrlChange: (listener: (nextUrl: string) => void) => () => void;
  /** Confirm the consumer has switched rendering to the latest URL, releasing any retired previous URL. */
  readonly confirmUrlChange: () => void;
  /** Release this consumer's hold on all leased URLs (idempotent). */
  readonly release: () => void;
}

interface ActivePreviewLease {
  readonly handleUrlSwap: (nextUrl: string) => void;
}

interface PendingImageLoad {
  readonly ready: Promise<void>;
  readonly readers: Array<(record: CacheRecord) => void>;
}

interface CacheRecord {
  url: string;
  bytes: number;
  decodedBytes: number;
  naturalWidth: number | undefined;
  naturalHeight: number | undefined;
  isOriginal: boolean;
  exposedWithoutLease: boolean;
  readonly retiredExposedUrls: Map<
    string,
    { readonly bytes: number; readonly decodedBytes: number }
  >;
  readonly activeLeases: Set<ActivePreviewLease>;
  downsampleController: AbortController | null;
  readonly keys: Set<string>;
  readonly leafKeys: Set<string>;
  readonly nameBytesKeys: Set<string>;
  readonly pendingNameKeys: Set<string>;
}

/**
 * Resolve durable Conversation images into browser URLs with a cross-session
 * bounded LRU budget. Gallery reads and locally uploaded images decode
 * downsampled thumbnails through the shared bounded decode queue when the
 * browser supports it, while lightbox and queue-restore consumers lease
 * full-resolution originals on demand.
 */
export class HistoricalImageCache {
  private readonly maxEntries: number;
  private readonly maxBytes: number;
  private readonly maxDecodedBytes: number;
  private readonly galleryDisplayWidth: number;
  private readonly decodeQueue: BoundedImageDecodeQueue;
  private readonly lru = new Set<CacheRecord>();
  private readonly byKey = new Map<string, CacheRecord>();
  private readonly byLeaf = new Map<string, CacheRecord>();
  private readonly byNameBytes = new Map<string, Set<CacheRecord>>();
  private readonly byPendingName = new Map<string, Set<CacheRecord>>();
  private readonly inflight = new Map<string, PendingImageLoad>();
  private readonly urlRefs = new Map<string, number>();
  private readonly disposeController = new AbortController();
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
    this.decodeQueue = options.decodeQueue ?? sharedImageDecodeQueue;
    const onSustainedHidden = (): void => {
      this.evictUnleased();
    };
    const browserWindow =
      typeof window !== "undefined" && typeof window.addEventListener === "function"
        ? window
        : undefined;
    browserWindow?.addEventListener(SUSTAINED_WINDOW_HIDDEN_EVENT, onSustainedHidden);
    ctx.effect(
      () => () => {
        browserWindow?.removeEventListener(SUSTAINED_WINDOW_HIDDEN_EVENT, onSustainedHidden);
        this.dispose();
      },
      "ui-conversation historical image cache",
    );
  }

  /**
   * Evict all cached preview records that have no active lease and were not handed
   * out as raw unleased URLs. Returns the number of evicted records.
   */
  evictUnleased(): number {
    if (this.disposed) return 0;
    let evicted = 0;
    for (const candidate of [...this.lru]) {
      if (candidate.activeLeases.size > 0 || candidate.exposedWithoutLease) continue;
      this.deleteRecord(candidate);
      evicted += 1;
    }
    return evicted;
  }

  /**
   * Resolve and cache one session-authorized gallery image URL (downsampled
   * thumbnail when larger than the gallery display target, or original fallback).
   * @param sessionId - Session authorization scope.
   * @param attachment - Durable image reference.
   * @returns browser URL valid while retained in the bounded LRU cache.
   */
  resolve(sessionId: SessionId, attachment: ImageAttachmentRef): Promise<string> {
    return this.resolveRecord(sessionId, attachment, (record) => {
      this.markExposedWithoutLease(record);
      return record.url;
    });
  }

  /**
   * Resolve and lease one session-authorized gallery image URL. The lease protects
   * its displayed ObjectURL from premature LRU or background-swap revocation and
   * notifies the consumer when an uploaded original swaps to a downsampled thumbnail.
   */
  acquireLease(
    sessionId: SessionId,
    attachment: ImageAttachmentRef,
  ): Promise<HistoricalImageLease> {
    return this.resolveRecord(sessionId, attachment, (record) => this.createPreviewLease(record));
  }

  /**
   * Synchronously lease an already-cached preview URL without starting a read.
   * Returns `undefined` on cache miss.
   */
  peekLease(
    sessionId: SessionId,
    attachment: ImageAttachmentRef,
  ): HistoricalImageLease | undefined {
    if (this.disposed || this.sessions.binding(sessionId) === undefined) return undefined;
    const record = this.lookup(sessionId, attachment, true);
    if (record === undefined) return undefined;
    return this.createPreviewLease(record);
  }

  private resolveRecord<T>(
    sessionId: SessionId,
    attachment: ImageAttachmentRef,
    read: (record: CacheRecord) => T,
  ): Promise<T> {
    if (this.disposed) return Promise.reject(new Error("ui-conversation image cache is disposed"));
    const binding = this.sessions.binding(sessionId);
    if (binding === undefined) {
      return Promise.reject(new Error(`ui-conversation: unknown session "${sessionId}"`));
    }
    const existing = this.lookup(sessionId, attachment, true);
    if (existing !== undefined) {
      return Promise.resolve(read(existing));
    }

    const key = cacheKey(sessionId, attachment.attachmentId);
    const pending = this.inflight.get(key);
    const readers = pending?.readers ?? [];
    let value: T;
    readers.push((record) => {
      value = read(record);
    });
    if (pending !== undefined) return pending.ready.then(() => value);

    // Give every waiting lease its own URL ref before another decode can evict
    // this record. The callers still wait for the raw byte budget to be released.
    const publish = (record: CacheRecord): void => {
      this.inflight.delete(key);
      for (const reader of readers) reader(record);
    };

    const estimatedBytes =
      normalizePositiveBytes(attachment.bytes) || DEFAULT_ATTACHMENT_FETCH_ESTIMATE_BYTES;

    const load = this.decodeQueue
      .runWithRawByteBudget(estimatedBytes, this.disposeController.signal, async (budgetLease) => {
        const result = await binding.session.readAttachment(attachment.attachmentId);
        if (!result.ok) throw Object.assign(new Error(result.error.message), result.error);
        if (this.disposed) {
          throw new Error("ui-conversation image cache was disposed before loading completed");
        }
        budgetLease.adjust(result.value.data.byteLength);

        const alreadyCachedBeforeDecode = this.byKey.get(key);
        if (alreadyCachedBeforeDecode !== undefined) {
          this.touch(alreadyCachedBeforeDecode);
          return publish(alreadyCachedBeforeDecode);
        }
        const knownWidth = result.value.attachment.width ?? attachment.width;
        const knownHeight = result.value.attachment.height ?? attachment.height;
        if (typeof URL.createObjectURL !== "function") {
          const url = `data:${result.value.attachment.mediaType};base64,${bytesToBase64(result.value.data)}`;
          const size = normalizePositiveBytes(result.value.data.byteLength);
          const naturalWidth = normalizePositiveDimension(knownWidth);
          const naturalHeight = normalizePositiveDimension(knownHeight);
          const decodedBytes = estimateDecodedImageBytes(size, naturalWidth, naturalHeight);
          return publish(
            this.insertRecord(key, url, size, decodedBytes, naturalWidth, naturalHeight, true),
          );
        }
        let originalBlob: Blob | undefined = new Blob([toBlobPart(result.value.data)], {
          type: result.value.attachment.mediaType,
        });
        const prepared = await this.decodeQueue.downsample(originalBlob, {
          displayWidthPx: this.galleryDisplayWidth,
          knownWidth,
          knownHeight,
          mediaType: result.value.attachment.mediaType,
          signal: this.disposeController.signal,
          rawBytesBudgeted: true,
        });
        originalBlob = undefined;
        if (this.disposed) {
          throw new Error("ui-conversation image cache was disposed before loading completed");
        }
        const alreadyCached = this.byKey.get(key);
        if (alreadyCached !== undefined) {
          this.touch(alreadyCached);
          return publish(alreadyCached);
        }
        const url = URL.createObjectURL(prepared.blob);
        const size = normalizePositiveBytes(prepared.blob.size || result.value.data.byteLength);
        const decodedBytes = estimateDecodedImageBytes(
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
        return publish(record);
      })
      .finally(() => {
        if (this.inflight.get(key)?.ready === load) this.inflight.delete(key);
      });

    this.inflight.set(key, { ready: load, readers });
    return load.then(() => value);
  }

  /**
   * Resolve a full-resolution original image URL on demand (for lightbox preview
   * or queue draft restoration). Reuses an already-cached original record via
   * reference counting; otherwise reads the original bytes under the shared raw-byte
   * budget and revokes the temporary ObjectURL when `release()` is called.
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
      const leasedUrl = existing.url;
      this.retainUrl(leasedUrl);
      return Promise.resolve({
        url: leasedUrl,
        release: createOnceRelease(() => {
          this.releaseUrl(leasedUrl);
        }),
      });
    }
    const estimatedBytes =
      normalizePositiveBytes(attachment.bytes) || DEFAULT_ATTACHMENT_FETCH_ESTIMATE_BYTES;
    return this.decodeQueue.runWithRawByteBudget(
      estimatedBytes,
      this.disposeController.signal,
      async (budgetLease) => {
        const result = await binding.session.readAttachment(attachment.attachmentId);
        if (!result.ok) throw Object.assign(new Error(result.error.message), result.error);
        if (this.disposed) {
          throw new Error("ui-conversation image cache was disposed before loading completed");
        }
        budgetLease.adjust(result.value.data.byteLength);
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
      },
    );
  }

  /**
   * Return an already-displayable URL without starting a read.
   * @param sessionId - Session authorization scope.
   * @param attachment - Durable image reference.
   * @returns cached browser URL when present.
   */
  peek(sessionId: SessionId, attachment: ImageAttachmentRef): string | undefined {
    if (this.disposed || this.sessions.binding(sessionId) === undefined) return undefined;
    const record = this.lookup(sessionId, attachment, true);
    if (record === undefined) return undefined;
    this.markExposedWithoutLease(record);
    return record.url;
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
   * Keeps immediate upload rendering flicker-free, then downsamples the slot in
   * the background through the shared bounded decode queue while preserving all
   * aliases, fallback indexes, and intrinsic dimensions.
   */
  cacheUploaded(sessionId: SessionId, uploaded: UploadedImageCacheEntry): boolean {
    if (this.disposed || this.sessions.binding(sessionId) === undefined) return false;
    if (typeof URL.createObjectURL !== "function") return false;
    const key = cacheKey(sessionId, uploaded.attachmentId);
    const bytes = normalizePositiveBytes(uploaded.bytes ?? uploaded.blob.size);
    const existing = this.byKey.get(key);
    if (existing !== undefined) {
      this.touch(existing);
      this.indexUploadedFallbacks(sessionId, uploaded.attachmentId, uploaded.name, bytes, existing);
      return true;
    }
    const url = URL.createObjectURL(uploaded.blob);
    const naturalWidth = normalizePositiveDimension(uploaded.width);
    const naturalHeight = normalizePositiveDimension(uploaded.height);
    const decodedBytes = estimateDecodedImageBytes(bytes, naturalWidth, naturalHeight);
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
    this.scheduleUploadedDownsample(record, uploaded.blob);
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
    const size = normalizePositiveBytes(bytes ?? attachment.bytes);
    const naturalWidth = normalizePositiveDimension(attachment.width);
    const naturalHeight = normalizePositiveDimension(attachment.height);
    const decodedBytes = estimateDecodedImageBytes(size, naturalWidth, naturalHeight);
    this.insertRecord(key, url, size, decodedBytes, naturalWidth, naturalHeight, true);
    return true;
  }

  private scheduleUploadedDownsample(record: CacheRecord, uploadedBlob: Blob): void {
    const targetMax = computeThumbnailTargetMaxEdge(this.galleryDisplayWidth);
    if (
      !shouldAttemptImageDownsample(
        uploadedBlob.type,
        record.naturalWidth,
        record.naturalHeight,
        targetMax,
      )
    ) {
      return;
    }
    const recordController = new AbortController();
    const onDispose = (): void => {
      recordController.abort();
    };
    this.disposeController.signal.addEventListener("abort", onDispose, { once: true });
    record.downsampleController = recordController;

    void this.decodeQueue
      .downsample(uploadedBlob, {
        displayWidthPx: this.galleryDisplayWidth,
        knownWidth: record.naturalWidth,
        knownHeight: record.naturalHeight,
        mediaType: uploadedBlob.type || undefined,
        signal: recordController.signal,
      })
      .then((prepared) => {
        if (this.disposed || recordController.signal.aborted || !this.lru.has(record)) {
          return;
        }
        if (prepared.naturalWidth !== undefined) {
          record.naturalWidth = prepared.naturalWidth;
        }
        if (prepared.naturalHeight !== undefined) {
          record.naturalHeight = prepared.naturalHeight;
        }
        if (prepared.isOriginal) {
          const nextDecodedBytes = estimateDecodedImageBytes(
            record.bytes,
            prepared.decodedWidth ?? record.naturalWidth,
            prepared.decodedHeight ?? record.naturalHeight,
          );
          this.totalDecodedBytes = Math.max(
            0,
            this.totalDecodedBytes - record.decodedBytes + nextDecodedBytes,
          );
          record.decodedBytes = nextDecodedBytes;
          this.enforceBudget(record);
          return;
        }
        if (typeof URL.createObjectURL !== "function") return;
        const nextUrl = URL.createObjectURL(prepared.blob);
        const nextBytes = normalizePositiveBytes(prepared.blob.size || uploadedBlob.size);
        const nextDecodedBytes = estimateDecodedImageBytes(
          nextBytes,
          prepared.decodedWidth,
          prepared.decodedHeight,
        );
        const prevUrl = record.url;
        const prevBytes = record.bytes;
        const prevDecodedBytes = record.decodedBytes;
        const keepPrevExposed =
          record.exposedWithoutLease && !record.retiredExposedUrls.has(prevUrl);

        if (keepPrevExposed) {
          // A non-lease caller observed prevUrl via peek()/resolve(); keep it alive and
          // budgeted until record eviction/dispose.
          record.retiredExposedUrls.set(prevUrl, {
            bytes: prevBytes,
            decodedBytes: prevDecodedBytes,
          });
          this.totalBytes += nextBytes;
          this.totalDecodedBytes += nextDecodedBytes;
        } else {
          this.totalBytes = Math.max(0, this.totalBytes - prevBytes + nextBytes);
          this.totalDecodedBytes = Math.max(
            0,
            this.totalDecodedBytes - prevDecodedBytes + nextDecodedBytes,
          );
        }
        record.url = nextUrl;
        record.bytes = nextBytes;
        record.decodedBytes = nextDecodedBytes;
        record.isOriginal = false;
        this.retainUrl(nextUrl);

        // Hand off the replacement thumbnail URL to all active leases before dropping the record's ref on prevUrl.
        // Each active lease keeps its own ref on prevUrl until it confirms the switch or releases.
        for (const activeLease of [...record.activeLeases]) {
          activeLease.handleUrlSwap(nextUrl);
        }

        if (!record.exposedWithoutLease) {
          this.releaseUrl(prevUrl);
        }
        this.enforceBudget(record);
      })
      .catch(() => {
        // Keep the original uploaded ObjectURL on abort or decode failure.
      })
      .finally(() => {
        this.disposeController.signal.removeEventListener("abort", onDispose);
        if (record.downsampleController === recordController) {
          record.downsampleController = null;
        }
      });
  }

  private markExposedWithoutLease(record: CacheRecord): void {
    if (record.isOriginal && record.downsampleController !== null) {
      record.exposedWithoutLease = true;
    }
  }

  private createPreviewLease(record: CacheRecord): HistoricalImageLease {
    let currentUrl = record.url;
    const retiredUrls = new Set<string>();
    const listeners = new Set<(nextUrl: string) => void>();
    let released = false;

    this.retainUrl(currentUrl);

    const releaseRetired = (): void => {
      for (const retiredUrl of [...retiredUrls]) {
        retiredUrls.delete(retiredUrl);
        this.releaseUrl(retiredUrl);
      }
    };

    const entry: ActivePreviewLease = {
      handleUrlSwap: (nextUrl: string) => {
        if (released || nextUrl === currentUrl) return;
        const previousUrl = currentUrl;
        currentUrl = nextUrl;
        this.retainUrl(nextUrl);
        retiredUrls.add(previousUrl);
        for (const listener of [...listeners]) {
          try {
            listener(nextUrl);
          } catch {
            // Isolate consumer callback failures from other subscribers.
          }
        }
      },
    };
    record.activeLeases.add(entry);

    return {
      get url() {
        return currentUrl;
      },
      subscribeUrlChange: (listener: (nextUrl: string) => void) => {
        if (released) return () => {};
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      confirmUrlChange: () => {
        if (released) return;
        releaseRetired();
      },
      release: createOnceRelease(() => {
        released = true;
        listeners.clear();
        record.activeLeases.delete(entry);
        this.releaseUrl(currentUrl);
        releaseRetired();
        if (record.activeLeases.size === 0 && !this.disposed) {
          this.enforceBudget();
        }
      }),
    };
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

    const bytes = normalizePositiveBytes(attachment.bytes);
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
      exposedWithoutLease: false,
      retiredExposedUrls: new Map(),
      activeLeases: new Set(),
      downsampleController: null,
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

  private isOverBudget(): boolean {
    return (
      this.lru.size > this.maxEntries ||
      this.totalBytes > this.maxBytes ||
      this.totalDecodedBytes > this.maxDecodedBytes
    );
  }

  private enforceBudget(protectedRecord?: CacheRecord): void {
    if (!this.isOverBudget()) return;

    // Pass 1: evict unleased entries first so actively displayed images stay cached.
    for (const candidate of [...this.lru]) {
      if (!this.isOverBudget()) return;
      if (candidate === protectedRecord || candidate.activeLeases.size > 0) continue;
      this.deleteRecord(candidate);
    }

    // Pass 2: if still over budget, drop oldest leased entries from LRU; their URLs remain
    // valid via urlRefs until every active lease releases (pending-revoke semantics).
    for (const candidate of [...this.lru]) {
      if (!this.isOverBudget()) return;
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
    if (record.downsampleController !== null) {
      record.downsampleController.abort();
      record.downsampleController = null;
    }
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
    for (const [retiredUrl, retiredSize] of [...record.retiredExposedUrls.entries()]) {
      record.retiredExposedUrls.delete(retiredUrl);
      this.totalBytes = Math.max(0, this.totalBytes - retiredSize.bytes);
      this.totalDecodedBytes = Math.max(0, this.totalDecodedBytes - retiredSize.decodedBytes);
      this.releaseUrl(retiredUrl);
    }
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
    this.disposeController.abort();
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
