/**
 * Ref-counted, abortable full-resolution original attachment loader and persistent
 * cache key helpers shared by `HistoricalImageCache`.
 */
import type { ImageAttachmentRef } from "@deepseek-ai/dsh-attachment";
import type { ISessions } from "@deepseek-ai/dsh-api-session-controller/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import { bytesToBase64 } from "@deepseek-ai/dsh-util-crypto";
import {
  createAbortError,
  currentImageCacheHostIdentity,
  normalizePositiveBytes,
  type BoundedImageDecodeQueue,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { OriginalImageLease } from "./historical-images.ts";

const WEB_IMAGE_PREFIX = "web-image:";
const DEFAULT_ATTACHMENT_FETCH_ESTIMATE_BYTES = 512 * 1024;

export interface HistoricalOriginalImageOptions {
  readonly signal?: AbortSignal | undefined;
}

interface SharedOriginalResource {
  readonly url: string;
  activeLeases: number;
  revoked: boolean;
}

interface PendingOriginalWaiter {
  readonly signal: AbortSignal | undefined;
  readonly resolve: (lease: OriginalImageLease) => void;
  readonly reject: (reason?: unknown) => void;
  readonly cleanup: () => void;
}

interface PendingOriginalLoad {
  readonly controller: AbortController;
  readonly waiters: Set<PendingOriginalWaiter>;
}

export function isDocumentHidden(): boolean {
  return typeof document !== "undefined" && document.hidden === true;
}

export function attachmentFingerprintOf(attachment: ImageAttachmentRef): string {
  const raw = (attachment as { readonly fingerprint?: unknown }).fingerprint;
  return typeof raw === "string" ? raw.trim() : "";
}

export function isImmutableAttachmentRef(attachment: ImageAttachmentRef): boolean {
  return (
    attachment.attachmentId.startsWith(WEB_IMAGE_PREFIX) ||
    attachmentFingerprintOf(attachment) !== ""
  );
}

export function buildPersistentAttachmentKey(
  sessionId: SessionId,
  attachment: ImageAttachmentRef,
  targetWidthSpec: number,
): string {
  const hostIdentity = currentImageCacheHostIdentity();
  const fingerprint = attachmentFingerprintOf(attachment);
  return [
    "session-attachment",
    hostIdentity,
    sessionId,
    attachment.attachmentId,
    fingerprint,
    String(targetWidthSpec),
  ].join("\0");
}

export function originalDimsOf(attachment: ImageAttachmentRef): {
  readonly width?: number | undefined;
  readonly height?: number | undefined;
} {
  const candidate = (
    attachment as {
      readonly originalDimensions?: { readonly width?: number; readonly height?: number };
    }
  ).originalDimensions;
  return candidate ?? {};
}

function createOnceRelease(fn: () => void): () => void {
  let released = false;
  return () => {
    if (released) return;
    released = true;
    fn();
  };
}

function toBlobPart(data: Uint8Array): BlobPart {
  if (data.buffer instanceof ArrayBuffer) {
    return data.byteOffset === 0 && data.byteLength === data.buffer.byteLength
      ? data.buffer
      : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  return Uint8Array.from(data);
}

function revokeBlobUrl(url: string): void {
  if (url.startsWith("blob:")) URL.revokeObjectURL(url);
}

/**
 * Deduplicated, ref-counted on-demand original attachment loader with per-caller
 * `AbortSignal` support so cancelling one browsing lightbox never aborts another
 * active consumer or explicit restore/download.
 */
export class HistoricalOriginalImageLoader {
  private readonly inflight = new Map<string, PendingOriginalLoad>();

  constructor(
    private readonly sessions: ISessions,
    private readonly decodeQueue: BoundedImageDecodeQueue,
    private readonly disposeSignal: AbortSignal,
    private readonly retainUrl: (url: string) => void,
    private readonly releaseUrl: (url: string) => void,
    private readonly isDisposed: () => boolean,
  ) {}

  load(
    sessionId: SessionId,
    attachment: ImageAttachmentRef,
    options?: HistoricalOriginalImageOptions,
  ): Promise<OriginalImageLease> {
    const signal = options?.signal;
    if (signal?.aborted) return Promise.reject(createAbortError(signal));
    if (this.isDisposed()) {
      return Promise.reject(new Error("ui-conversation image cache is disposed"));
    }
    const binding = this.sessions.binding(sessionId);
    if (binding === undefined) {
      return Promise.reject(new Error(`ui-conversation: unknown session "${sessionId}"`));
    }

    const key = `${sessionId}\0${attachment.attachmentId}`;
    let active = this.inflight.get(key);
    if (active !== undefined && active.controller.signal.aborted) {
      if (this.inflight.get(key) === active) this.inflight.delete(key);
      active = undefined;
    }

    if (active === undefined) {
      const controller = new AbortController();
      const onDispose = (): void => {
        controller.abort(createAbortError());
      };
      this.disposeSignal.addEventListener("abort", onDispose, { once: true });
      const waiters = new Set<PendingOriginalWaiter>();
      const created: PendingOriginalLoad = { controller, waiters };
      this.inflight.set(key, created);

      const estimatedBytes =
        normalizePositiveBytes(attachment.bytes) || DEFAULT_ATTACHMENT_FETCH_ESTIMATE_BYTES;

      void this.decodeQueue
        .runWithRawByteBudget(estimatedBytes, controller.signal, async (budgetLease) => {
          const result = await binding.session.readAttachment(attachment.attachmentId, {
            signal: controller.signal,
          });
          if (!result.ok) throw Object.assign(new Error(result.error.message), result.error);
          if (controller.signal.aborted || this.isDisposed()) {
            throw createAbortError(controller.signal);
          }
          budgetLease.adjust(result.value.data.byteLength);
          const url =
            typeof URL.createObjectURL !== "function"
              ? `data:${result.value.attachment.mediaType};base64,${bytesToBase64(result.value.data)}`
              : URL.createObjectURL(
                  new Blob([toBlobPart(result.value.data)], {
                    type: result.value.attachment.mediaType,
                  }),
                );
          const resource: SharedOriginalResource = { url, activeLeases: 0, revoked: false };
          return resource;
        })
        .then(
          (resource) => {
            if (this.inflight.get(key) === created) this.inflight.delete(key);
            const snapshot = [...created.waiters];
            created.waiters.clear();
            const surviving: PendingOriginalWaiter[] = [];
            for (const waiter of snapshot) {
              waiter.cleanup();
              if (waiter.signal?.aborted) {
                waiter.reject(createAbortError(waiter.signal));
              } else if (this.isDisposed()) {
                waiter.reject(
                  new Error("ui-conversation image cache was disposed before loading completed"),
                );
              } else {
                surviving.push(waiter);
              }
            }
            if (surviving.length === 0) {
              if (!resource.revoked) {
                resource.revoked = true;
                revokeBlobUrl(resource.url);
              }
              return;
            }
            this.retainUrl(resource.url);
            for (const waiter of surviving) {
              resource.activeLeases += 1;
              waiter.resolve({
                url: resource.url,
                release: createOnceRelease(() => {
                  resource.activeLeases = Math.max(0, resource.activeLeases - 1);
                  if (resource.activeLeases === 0 && !resource.revoked) {
                    resource.revoked = true;
                    this.releaseUrl(resource.url);
                  }
                }),
              });
            }
          },
          (error: unknown) => {
            if (this.inflight.get(key) === created) this.inflight.delete(key);
            const snapshot = [...created.waiters];
            created.waiters.clear();
            for (const waiter of snapshot) {
              waiter.cleanup();
              waiter.reject(error);
            }
          },
        )
        .finally(() => {
          this.disposeSignal.removeEventListener("abort", onDispose);
        });

      active = created;
    }

    const shared = active;
    return new Promise<OriginalImageLease>((resolve, reject) => {
      let settled = false;
      const onAbort = (): void => {
        if (settled) return;
        settled = true;
        shared.waiters.delete(waiter);
        if (shared.waiters.size === 0) {
          if (this.inflight.get(key) === shared) this.inflight.delete(key);
          shared.controller.abort(createAbortError(signal));
        }
        reject(createAbortError(signal));
      };
      const waiter: PendingOriginalWaiter = {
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
          if (signal !== undefined) signal.removeEventListener("abort", onAbort);
        },
      };
      if (signal !== undefined) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }
      shared.waiters.add(waiter);
    });
  }

  abortAll(): void {
    const loads = [...this.inflight.values()];
    this.inflight.clear();
    for (const load of loads) {
      load.controller.abort(createAbortError());
    }
  }
}
