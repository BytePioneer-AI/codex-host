/** Cross-session bounded LRU image URL cache shared by Conversation targets. */
import type { Context } from "@deepseek-ai/cordis";
import type { ImageAttachmentRef } from "@deepseek-ai/dsh-attachment";
import type { ISessions } from "@deepseek-ai/dsh-api-session-controller/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import { bytesToBase64 } from "@deepseek-ai/dsh-util-crypto";
import {
  DEFAULT_THUMBNAIL_DETACH_GRACE_MS,
  OriginalImageRequests,
  computeThumbnailTargetMaxEdge,
  createAbortError,
  estimateDecodedImageBytes,
  normalizePositiveBytes,
  normalizePositiveDimension,
  quantizeTargetWidthSpec,
  sharedImageDecodeQueue,
  sharedPersistentThumbnailStore,
  shouldAttemptImageDownsample,
  type BoundedImageDecodeQueue,
  type PersistentThumbnailRecord,
  type PersistentThumbnailStore,
  type PreparedImageBlob,
} from "@deepseek-ai/dsh-client-ui-primitives";
import {
  buildPersistentAttachmentKey,
  isDocumentHidden,
  originalDimsOf,
  readHistoricalOriginal,
  toBlobPart,
  type HistoricalOriginalImageOptions,
} from "./historical-image-original.ts";

export type { HistoricalOriginalImageOptions };

const DEFAULT_MAX_ENTRIES = 20;
const DEFAULT_MAX_BYTES = 24 * 1024 * 1024;
const DEFAULT_MAX_DECODED_BYTES = 96 * 1024 * 1024;
const DEFAULT_GALLERY_DISPLAY_WIDTH_PX = 240;
const DEFAULT_ATTACHMENT_FETCH_ESTIMATE_BYTES = 512 * 1024;
const WEB_IMAGE_PREFIX = "web-image:";
const SUSTAINED_WINDOW_HIDDEN_EVENT = "codexhost:window-hidden-sustained";

function shouldPurgeAttachment(error: {
  readonly code: string;
  readonly details?: unknown;
}): boolean {
  if (
    [
      "session/attachment-not-found",
      "auth/forbidden",
      "auth/unauthorized",
      "remote/auth-error",
    ].includes(error.code)
  )
    return true;
  const { details } = error;
  if (typeof details !== "object" || details === null) return false;
  return ["httpStatus", "status"].some((key) => {
    const status = (details as Record<string, unknown>)[key];
    return status === 401 || status === 403 || status === 404 || status === 410;
  });
}

/** Memory budget configuration for the shared browser image URL cache. */
export interface HistoricalImageCacheOptions {
  readonly maxEntries?: number;
  readonly maxBytes?: number;
  readonly maxDecodedBytes?: number;
  readonly galleryDisplayWidth?: number;
  readonly decodeQueue?: BoundedImageDecodeQueue;
  /** Optional bounded IndexedDB persistent thumbnail store (`null` disables persistence). */
  readonly persistentStore?: PersistentThumbnailStore | null;
  /** Grace period (ms) before aborting an inline attachment preview fetch after last subscriber detaches. */
  readonly detachGraceMs?: number;
}

export interface HistoricalImageResolveOptions {
  readonly signal?: AbortSignal | undefined;
  readonly abortPolicy?: "grace" | "immediate" | undefined;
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

interface PendingImageWaiter {
  readonly signal: AbortSignal | undefined;
  readonly abortPolicy: "grace" | "immediate";
  readonly onRecord: (record: CacheRecord) => void;
  readonly deliver: () => void;
  readonly reject: (reason?: unknown) => void;
  readonly cleanup: () => void;
}

interface PendingImageLoad {
  readonly controller: AbortController;
  readonly waiters: Set<PendingImageWaiter>;
  graceTimer: ReturnType<typeof setTimeout> | null;
}

interface CacheRecord {
  url: string;
  bytes: number;
  decodedBytes: number;
  naturalWidth: number | undefined;
  naturalHeight: number | undefined;
  isOriginal: boolean;
  etag: string | undefined;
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
  private readonly detachGraceMs: number;
  private readonly decodeQueue: BoundedImageDecodeQueue;
  private readonly persistentStore: PersistentThumbnailStore | null;
  private readonly lru = new Set<CacheRecord>();
  private readonly byKey = new Map<string, CacheRecord>();
  private readonly byLeaf = new Map<string, CacheRecord>();
  private readonly byNameBytes = new Map<string, Set<CacheRecord>>();
  private readonly byPendingName = new Map<string, Set<CacheRecord>>();
  private readonly inflight = new Map<string, PendingImageLoad>();
  private readonly originalLoader = new OriginalImageRequests();
  private readonly pendingPersistence = new Set<Promise<unknown>>();
  private readonly urlRefs = new Map<string, number>();
  private readonly disposeController = new AbortController();
  private detachVisibilityListener: (() => void) | null = null;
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
    this.detachGraceMs = Math.max(
      0,
      Math.floor(options.detachGraceMs ?? DEFAULT_THUMBNAIL_DETACH_GRACE_MS),
    );
    this.decodeQueue = options.decodeQueue ?? sharedImageDecodeQueue;
    this.persistentStore =
      options.persistentStore === undefined
        ? sharedPersistentThumbnailStore
        : options.persistentStore;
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

  private clearGraceTimer(pending: PendingImageLoad): void {
    if (pending.graceTimer !== null) {
      clearTimeout(pending.graceTimer);
      pending.graceTimer = null;
      this.syncVisibilityListener();
    }
  }

  private syncVisibilityListener(): void {
    let hasGrace = false;
    if (!this.disposed) {
      for (const pending of this.inflight.values()) {
        if (pending.graceTimer !== null) {
          hasGrace = true;
          break;
        }
      }
    }
    if (hasGrace && this.detachVisibilityListener === null) {
      const browserDocument =
        typeof document !== "undefined" && typeof document.addEventListener === "function"
          ? document
          : undefined;
      if (browserDocument !== undefined) {
        const onVisibilityChange = (): void => {
          if (isDocumentHidden()) {
            this.abortIdleInFlight();
          }
        };
        browserDocument.addEventListener("visibilitychange", onVisibilityChange);
        this.detachVisibilityListener = () => {
          browserDocument.removeEventListener("visibilitychange", onVisibilityChange);
        };
      }
    } else if (!hasGrace && this.detachVisibilityListener !== null) {
      this.detachVisibilityListener();
      this.detachVisibilityListener = null;
    }
  }

  /** Wait for any queued background IndexedDB writes or deletes to finish. */
  async flushPersistence(): Promise<void> {
    if (this.pendingPersistence.size === 0) return;
    await Promise.allSettled([...this.pendingPersistence]);
  }

  /** Abort all in-flight inline attachment preview loads that have zero active waiters. */
  abortIdleInFlight(): number {
    let aborted = 0;
    for (const [key, pending] of [...this.inflight.entries()]) {
      if (pending.waiters.size > 0) continue;
      this.clearGraceTimer(pending);
      if (this.inflight.get(key) === pending) {
        this.inflight.delete(key);
      }
      pending.controller.abort(createAbortError());
      aborted += 1;
    }
    this.syncVisibilityListener();
    return aborted;
  }

  /** Purge a single entry from both memory LRU and persistent IndexedDB storage. */
  invalidate(sessionId: SessionId, attachment: ImageAttachmentRef): void {
    if (this.disposed) return;
    const key = cacheKey(sessionId, attachment.attachmentId);
    const existing = this.byKey.get(key);
    if (existing !== undefined) {
      this.deleteRecord(existing);
    }
    if (this.persistentStore !== null) {
      const targetWidthSpec = quantizeTargetWidthSpec(
        computeThumbnailTargetMaxEdge(this.galleryDisplayWidth),
      );
      const persistentKey = buildPersistentAttachmentKey(sessionId, attachment, targetWidthSpec);
      this.trackPersistence(this.persistentStore.delete(persistentKey));
    }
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
  resolve(
    sessionId: SessionId,
    attachment: ImageAttachmentRef,
    options?: HistoricalImageResolveOptions,
  ): Promise<string> {
    return this.resolveRecord(
      sessionId,
      attachment,
      (record) => {
        this.markExposedWithoutLease(record);
        return record.url;
      },
      options,
    );
  }

  /**
   * Resolve and lease one session-authorized gallery image URL. The lease protects
   * its displayed ObjectURL from premature LRU or background-swap revocation and
   * notifies the consumer when an uploaded original swaps to a downsampled thumbnail.
   */
  acquireLease(
    sessionId: SessionId,
    attachment: ImageAttachmentRef,
    options?: HistoricalImageResolveOptions,
  ): Promise<HistoricalImageLease> {
    return this.resolveRecord(
      sessionId,
      attachment,
      (record) => this.createPreviewLease(record),
      options,
    );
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
    options?: HistoricalImageResolveOptions,
  ): Promise<T> {
    const signal = options?.signal;
    if (signal?.aborted) return Promise.reject(createAbortError(signal));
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
    let pending = this.inflight.get(key);
    if (pending !== undefined && pending.controller.signal.aborted) {
      this.clearGraceTimer(pending);
      if (this.inflight.get(key) === pending) {
        this.inflight.delete(key);
      }
      pending = undefined;
    }

    if (pending === undefined) {
      const controller = new AbortController();
      const onDispose = (): void => {
        controller.abort(createAbortError());
      };
      this.disposeController.signal.addEventListener("abort", onDispose, { once: true });
      const waiters = new Set<PendingImageWaiter>();
      const created: PendingImageLoad = { controller, waiters, graceTimer: null };
      this.inflight.set(key, created);

      const estimatedBytes =
        normalizePositiveBytes(attachment.bytes) || DEFAULT_ATTACHMENT_FETCH_ESTIMATE_BYTES;
      const targetMax = computeThumbnailTargetMaxEdge(this.galleryDisplayWidth);
      const previewWidth = quantizeTargetWidthSpec(targetMax);
      const persistentKey = buildPersistentAttachmentKey(sessionId, attachment, previewWidth);

      let publishedWaiters: PendingImageWaiter[] | null = null;
      const publishRecord = (record: CacheRecord, noStore = false): CacheRecord => {
        if (publishedWaiters !== null) return record;
        this.clearGraceTimer(created);
        if (this.inflight.get(key) === created) {
          this.inflight.delete(key);
        }
        // Synchronously acquire every waiting lease's URL ref BEFORE the raw-byte
        // budget lease releases and admits another decode that could evict this record.
        // Callers still resume after `runWithRawByteBudget`'s `finally` releases the budget.
        const snapshot = [...created.waiters];
        created.waiters.clear();
        publishedWaiters = [];
        for (const waiter of snapshot) {
          waiter.cleanup();
          if (waiter.signal?.aborted) {
            waiter.reject(createAbortError(waiter.signal));
          } else {
            waiter.onRecord(record);
            publishedWaiters.push(waiter);
          }
        }
        if (noStore) {
          // Waiters already hold their own URL refs. Never let a subsequent lookup
          // reuse this response. Legacy raw URLs stay budgeted until eviction.
          if (record.exposedWithoutLease) this.byKey.delete(key);
          else this.deleteRecord(record);
        }
        return record;
      };

      const runLoad = async (): Promise<CacheRecord> => {
        let persistedRecord: PersistentThumbnailRecord | undefined;
        if (
          this.persistentStore?.isAvailable === true &&
          typeof URL.createObjectURL === "function"
        ) {
          persistedRecord = await this.persistentStore.get(persistentKey, previewWidth);
          if (persistedRecord && !persistedRecord.etag) {
            this.trackPersistence(this.persistentStore.delete(persistentKey));
            persistedRecord = undefined;
          }
          if (controller.signal.aborted || this.disposed) {
            throw createAbortError(controller.signal);
          }
        }

        return this.decodeQueue.runWithRawByteBudget(
          estimatedBytes,
          controller.signal,
          async (budgetLease) => {
            const readOptions = {
              signal: controller.signal,
              imagePreview: "thumbnail" as const,
              previewWidth,
              ...(persistedRecord?.etag !== undefined ? { ifNoneMatch: persistedRecord.etag } : {}),
            };
            const result = await binding.session.readAttachment(
              attachment.attachmentId,
              readOptions,
            );
            if (!result.ok) {
              if (this.persistentStore !== null && shouldPurgeAttachment(result.error)) {
                this.trackPersistence(this.persistentStore.delete(persistentKey));
              }
              throw Object.assign(new Error(result.error.message), result.error);
            }
            if (controller.signal.aborted || this.disposed) {
              throw createAbortError(controller.signal);
            }

            const noStore = result.value.noStore === true;
            const lostValidator =
              persistedRecord && !result.value.notModified && !result.value.etag;
            if (this.persistentStore !== null && (noStore || lostValidator)) {
              this.trackPersistence(this.persistentStore.delete(persistentKey));
            }
            // A stable attachment ID identifies content, never the current reader's access.
            if (result.value.notModified) {
              if (!persistedRecord?.etag) throw new Error("Missing validated attachment preview");
              if (!noStore && this.persistentStore !== null) {
                this.trackPersistence(this.persistentStore.touch(persistentKey));
              }
              return publishRecord(this.insertPersistedRecord(key, persistedRecord), noStore);
            }

            budgetLease.adjust(result.value.data.byteLength);

            const alreadyCachedBeforeDecode = this.byKey.get(key);
            if (alreadyCachedBeforeDecode !== undefined) {
              this.touch(alreadyCachedBeforeDecode);
              return publishRecord(alreadyCachedBeforeDecode);
            }
            const origDims = originalDimsOf(result.value.attachment);
            const knownWidth = origDims.width ?? result.value.attachment.width ?? attachment.width;
            const knownHeight =
              origDims.height ?? result.value.attachment.height ?? attachment.height;
            const etag = result.value.etag;

            if (typeof URL.createObjectURL !== "function") {
              const url = `data:${result.value.attachment.mediaType};base64,${bytesToBase64(result.value.data)}`;
              const size = normalizePositiveBytes(result.value.data.byteLength);
              const naturalWidth = normalizePositiveDimension(knownWidth);
              const naturalHeight = normalizePositiveDimension(knownHeight);
              const decodedBytes = estimateDecodedImageBytes(size, naturalWidth, naturalHeight);
              return publishRecord(
                this.insertRecord(
                  key,
                  url,
                  size,
                  decodedBytes,
                  naturalWidth,
                  naturalHeight,
                  result.value.isPreviewThumbnail !== true,
                  etag,
                ),
                noStore,
              );
            }

            let originalBlob: Blob | undefined = new Blob([toBlobPart(result.value.data)], {
              type: result.value.attachment.mediaType,
            });
            const serverThumbnail = result.value.isPreviewThumbnail === true;
            const prepared: PreparedImageBlob = serverThumbnail
              ? {
                  blob: originalBlob,
                  isOriginal: false,
                  naturalWidth: normalizePositiveDimension(knownWidth),
                  naturalHeight: normalizePositiveDimension(knownHeight),
                  decodedWidth: normalizePositiveDimension(result.value.attachment.width),
                  decodedHeight: normalizePositiveDimension(result.value.attachment.height),
                }
              : await this.decodeQueue.downsample(originalBlob, {
                  displayWidthPx: this.galleryDisplayWidth,
                  knownWidth,
                  knownHeight,
                  mediaType: result.value.attachment.mediaType,
                  signal: controller.signal,
                  rawBytesBudgeted: true,
                });
            originalBlob = undefined;
            if (controller.signal.aborted || this.disposed) {
              throw createAbortError(controller.signal);
            }
            const alreadyCached = this.byKey.get(key);
            if (alreadyCached !== undefined) {
              this.touch(alreadyCached);
              return publishRecord(alreadyCached);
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
              etag,
            );
            if (this.persistentStore !== null && !noStore && etag !== undefined) {
              this.trackPersistence(
                this.persistentStore.put({
                  key: persistentKey,
                  blob: prepared.blob,
                  bytes: size,
                  mediaType: prepared.blob.type || result.value.attachment.mediaType,
                  isOriginal: prepared.isOriginal,
                  serverThumbnail,
                  naturalWidth: prepared.naturalWidth,
                  naturalHeight: prepared.naturalHeight,
                  decodedWidth: prepared.decodedWidth,
                  decodedHeight: prepared.decodedHeight,
                  etag,
                  targetWidthSpec: previewWidth,
                }),
              );
            }
            return publishRecord(record, noStore);
          },
        );
      };

      void runLoad()
        .then(
          (record) => {
            if (publishedWaiters === null) {
              publishRecord(record);
            }
            for (const waiter of publishedWaiters ?? []) {
              waiter.deliver();
            }
          },
          (error: unknown) => {
            this.clearGraceTimer(created);
            if (this.inflight.get(key) === created) {
              this.inflight.delete(key);
            }
            const snapshot = [...created.waiters];
            created.waiters.clear();
            for (const waiter of snapshot) {
              waiter.cleanup();
              waiter.reject(error);
            }
          },
        )
        .finally(() => {
          this.disposeController.signal.removeEventListener("abort", onDispose);
        });

      pending = created;
    }

    const activeLoad = pending;
    this.clearGraceTimer(activeLoad);
    const abortPolicy = options?.abortPolicy ?? "grace";

    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const onAbort = (): void => {
        if (settled) return;
        settled = true;
        activeLoad.waiters.delete(waiter);
        if (activeLoad.waiters.size === 0) {
          if (abortPolicy === "immediate" || this.detachGraceMs <= 0 || isDocumentHidden()) {
            this.clearGraceTimer(activeLoad);
            if (this.inflight.get(key) === activeLoad) {
              this.inflight.delete(key);
            }
            activeLoad.controller.abort(createAbortError(signal));
          } else if (activeLoad.graceTimer === null) {
            activeLoad.graceTimer = setTimeout(() => {
              activeLoad.graceTimer = null;
              this.syncVisibilityListener();
              if (activeLoad.waiters.size === 0 && this.inflight.get(key) === activeLoad) {
                this.inflight.delete(key);
                activeLoad.controller.abort(createAbortError());
              }
            }, this.detachGraceMs);
            this.syncVisibilityListener();
          }
        }
        reject(createAbortError(signal));
      };
      let materialized = false;
      let materializedValue!: T;
      let materializeError: unknown;
      let hasMaterializeError = false;
      const waiter: PendingImageWaiter = {
        signal,
        abortPolicy,
        onRecord: (record) => {
          if (settled || materialized) return;
          materialized = true;
          try {
            materializedValue = read(record);
          } catch (error) {
            hasMaterializeError = true;
            materializeError = error;
          }
        },
        deliver: () => {
          if (settled) return;
          settled = true;
          if (hasMaterializeError) {
            reject(materializeError);
          } else {
            resolve(materializedValue);
          }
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
      activeLoad.waiters.add(waiter);
    });
  }

  /**
   * Resolve a full-resolution original image URL on demand (for lightbox preview
   * or queue draft restoration). Reuses an already-cached original record via
   * reference counting; otherwise reads the original bytes under the shared raw-byte
   * budget with ref-counted in-flight deduplication so cancelling one browsing
   * consumer never aborts another active consumer or explicit export/restore.
   */
  resolveOriginal(
    sessionId: SessionId,
    attachment: ImageAttachmentRef,
    options?: HistoricalOriginalImageOptions,
  ): Promise<OriginalImageLease> {
    const signal = options?.signal;
    if (signal?.aborted) return Promise.reject(createAbortError(signal));
    if (this.disposed) return Promise.reject(new Error("ui-conversation image cache is disposed"));
    const binding = this.sessions.binding(sessionId);
    if (binding === undefined) {
      return Promise.reject(new Error(`ui-conversation: unknown session "${sessionId}"`));
    }
    const existing = this.lookup(sessionId, attachment, true);
    if (existing !== undefined && existing.isOriginal) {
      return Promise.resolve(this.leaseOriginal(existing.url));
    }

    return this.originalLoader.acquire(
      cacheKey(sessionId, attachment.attachmentId),
      signal,
      async (sharedSignal) => {
        const url = await readHistoricalOriginal(
          binding.session,
          attachment,
          this.decodeQueue,
          sharedSignal,
        );
        return this.leaseOriginal(url);
      },
    );
  }

  private leaseOriginal(url: string): OriginalImageLease {
    this.retainUrl(url);
    return { url, release: createOnceRelease(() => this.releaseUrl(url)) };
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
    record.exposedWithoutLease = true;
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

  private insertPersistedRecord(key: string, persisted: PersistentThumbnailRecord): CacheRecord {
    const existing = this.byKey.get(key);
    if (existing !== undefined) {
      this.touch(existing);
      return existing;
    }
    const url = URL.createObjectURL(persisted.blob);
    const size = normalizePositiveBytes(persisted.blob.size || persisted.bytes);
    const decodedBytes = estimateDecodedImageBytes(
      size,
      persisted.decodedWidth,
      persisted.decodedHeight,
    );
    return this.insertRecord(
      key,
      url,
      size,
      decodedBytes,
      persisted.naturalWidth,
      persisted.naturalHeight,
      persisted.isOriginal,
      persisted.etag,
    );
  }

  private trackPersistence(task: Promise<unknown>): void {
    this.pendingPersistence.add(task);
    void task
      .catch(() => undefined)
      .finally(() => {
        this.pendingPersistence.delete(task);
      });
  }

  private insertRecord(
    key: string,
    url: string,
    bytes: number,
    decodedBytes: number,
    naturalWidth: number | undefined,
    naturalHeight: number | undefined,
    isOriginal: boolean,
    etag?: string | undefined,
  ): CacheRecord {
    const record: CacheRecord = {
      url,
      bytes,
      decodedBytes,
      naturalWidth,
      naturalHeight,
      isOriginal,
      etag,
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
    for (const pending of this.inflight.values()) {
      if (pending.graceTimer !== null) {
        clearTimeout(pending.graceTimer);
        pending.graceTimer = null;
      }
      pending.controller.abort(createAbortError());
    }
    this.inflight.clear();
    this.syncVisibilityListener();
    this.originalLoader.abortAll();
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
