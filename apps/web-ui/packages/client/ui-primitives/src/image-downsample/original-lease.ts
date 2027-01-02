/**
 * Ref-counted, abortable original-image loader for controlled same-origin HTTP
 * image routes (`/api/file`, `/api/remote-peer/file`, `/api/codexhost/groups/image`).
 *
 * Ensures browsing contexts (lightbox close, slide switch, room/session leave,
 * tab backgrounding) abort in-flight full-resolution fetches immediately via
 * `AbortSignal` while preserving shared in-flight loads when another active
 * consumer (or explicit action) still waits on the same URL.
 */

import { createAbortError } from "./decode-queue.ts";
import { stripImagePreviewParams } from "./preview-protocol.ts";
import { isControlledSameOriginImageUrl, resolveControlledImageUrl } from "./thumbnail-cache.ts";

export interface ControlledOriginalImageLease {
  readonly url: string;
  readonly release: () => void;
}

export interface AcquireControlledOriginalImageOptions {
  readonly signal?: AbortSignal | undefined;
  readonly baseUri?: string | undefined;
}

interface OriginalWaiter {
  resolve: (lease: ControlledOriginalImageLease) => void;
  reject: (reason: unknown) => void;
}

interface OriginalRequest {
  readonly controller: AbortController;
  readonly waiters: Set<OriginalWaiter>;
}

/**
 * Share concurrent reads, not cached bytes. Each owner supplies the underlying
 * lease and keeps its own key space, authorization and byte budget.
 */
export class OriginalImageRequests {
  private readonly pending = new Map<string, OriginalRequest>();

  acquire(
    key: string,
    signal: AbortSignal | undefined,
    read: (signal: AbortSignal) => Promise<ControlledOriginalImageLease>,
  ): Promise<ControlledOriginalImageLease> {
    if (signal?.aborted) return Promise.reject(createAbortError(signal));
    let request = this.pending.get(key);
    if (!request) {
      const created: OriginalRequest = { controller: new AbortController(), waiters: new Set() };
      this.pending.set(key, created);
      request = created;
      void read(created.controller.signal).then(
        (resource) => {
          if (this.pending.get(key) === created) this.pending.delete(key);
          let remaining = created.waiters.size;
          if (!remaining) {
            resource.release();
            return;
          }
          for (const waiter of created.waiters) {
            let released = false;
            waiter.resolve({
              url: resource.url,
              release() {
                if (released) return;
                released = true;
                if (--remaining === 0) resource.release();
              },
            });
          }
          created.waiters.clear();
        },
        (error: unknown) => this.reject(key, created, error),
      );
    }

    const shared = request;
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        if (!shared.waiters.delete(waiter)) return;
        const error = createAbortError(signal);
        if (!shared.waiters.size) {
          this.pending.delete(key);
          shared.controller.abort(error);
        }
        reject(error);
      };
      const waiter: OriginalWaiter = {
        resolve(lease) {
          signal?.removeEventListener("abort", onAbort);
          resolve(lease);
        },
        reject(error) {
          signal?.removeEventListener("abort", onAbort);
          reject(error);
        },
      };
      shared.waiters.add(waiter);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  private reject(key: string, request: OriginalRequest, error: unknown): void {
    if (this.pending.get(key) === request) this.pending.delete(key);
    for (const waiter of request.waiters) waiter.reject(error);
    request.waiters.clear();
  }

  abortAll(): void {
    for (const [key, request] of this.pending) {
      const error = createAbortError();
      this.reject(key, request, error);
      request.controller.abort(error);
    }
  }
}

const inFlightOriginals = new OriginalImageRequests();

function revokeBlobUrlSafely(url: string): void {
  if (!url.startsWith("blob:") || typeof URL.revokeObjectURL !== "function") return;
  try {
    URL.revokeObjectURL(url);
  } catch {
    // Ignore revoke failures on detached blob URLs.
  }
}

/**
 * Fetch and lease a full-resolution original Blob ObjectURL for a controlled
 * same-origin image route. Strips any preview parameters so originals are never
 * downgraded, deduplicates concurrent callers, and aborts the underlying HTTP
 * fetch only when every active waiter has aborted.
 */
export function acquireControlledOriginalImage(
  rawUrl: string,
  options: AcquireControlledOriginalImageOptions = {},
): Promise<ControlledOriginalImageLease> {
  const signal = options.signal;
  if (signal?.aborted) return Promise.reject(createAbortError(signal));
  if (typeof fetch !== "function" || typeof URL.createObjectURL !== "function") {
    return Promise.reject(
      new Error("Controlled original fetch requires fetch and createObjectURL"),
    );
  }
  if (!isControlledSameOriginImageUrl(rawUrl, options.baseUri)) {
    return Promise.reject(new Error("Refusing to fetch non-controlled or cross-origin image URL"));
  }

  const canonicalUrl = stripImagePreviewParams(resolveControlledImageUrl(rawUrl, options.baseUri));

  return inFlightOriginals.acquire(canonicalUrl, signal, async (sharedSignal) => {
    const response = await fetch(canonicalUrl, {
      credentials: "same-origin",
      signal: sharedSignal,
    });
    if (!response.ok) {
      throw new Error(
        `Controlled original image fetch failed with HTTP ${String(response.status)}`,
      );
    }
    const blob = await response.blob();
    if (sharedSignal.aborted) throw createAbortError(sharedSignal);
    const url = URL.createObjectURL(blob);
    return { url, release: () => revokeBlobUrlSafely(url) };
  });
}

/** Abort all in-flight controlled original image fetches (e.g. for test teardown). */
export function clearInFlightControlledOriginalImages(): void {
  inFlightOriginals.abortAll();
}
