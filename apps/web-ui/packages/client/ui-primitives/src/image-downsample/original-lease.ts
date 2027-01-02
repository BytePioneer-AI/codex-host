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

interface SharedOriginalResource {
  readonly url: string;
  activeLeases: number;
  revoked: boolean;
}

interface OriginalWaiter {
  readonly signal: AbortSignal | undefined;
  readonly resolve: (lease: ControlledOriginalImageLease) => void;
  readonly reject: (reason?: unknown) => void;
  readonly cleanup: () => void;
}

interface InFlightOriginalFetch {
  readonly controller: AbortController;
  readonly waiters: Set<OriginalWaiter>;
}

const inFlightOriginals = new Map<string, InFlightOriginalFetch>();

function createOnceRelease(fn: () => void): () => void {
  let released = false;
  return () => {
    if (released) return;
    released = true;
    fn();
  };
}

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

  let active = inFlightOriginals.get(canonicalUrl);
  if (active !== undefined && active.controller.signal.aborted) {
    if (inFlightOriginals.get(canonicalUrl) === active) {
      inFlightOriginals.delete(canonicalUrl);
    }
    active = undefined;
  }

  if (active === undefined) {
    const controller = new AbortController();
    const waiters = new Set<OriginalWaiter>();
    const created: InFlightOriginalFetch = { controller, waiters };
    inFlightOriginals.set(canonicalUrl, created);

    void fetch(canonicalUrl, {
      credentials: "same-origin",
      signal: controller.signal,
    })
      .then(async (response) => {
        if (!response.ok) {
          throw new Error(
            `Controlled original image fetch failed with HTTP ${String(response.status)}`,
          );
        }
        const blob = await response.blob();
        if (controller.signal.aborted) {
          throw createAbortError(controller.signal);
        }
        const url = URL.createObjectURL(blob);
        const resource: SharedOriginalResource = {
          url,
          activeLeases: 0,
          revoked: false,
        };
        return resource;
      })
      .then(
        (resource) => {
          if (inFlightOriginals.get(canonicalUrl) === created) {
            inFlightOriginals.delete(canonicalUrl);
          }
          const snapshot = [...created.waiters];
          created.waiters.clear();
          const surviving: OriginalWaiter[] = [];
          for (const waiter of snapshot) {
            waiter.cleanup();
            if (waiter.signal?.aborted) {
              waiter.reject(createAbortError(waiter.signal));
            } else {
              surviving.push(waiter);
            }
          }
          if (surviving.length === 0) {
            if (!resource.revoked) {
              resource.revoked = true;
              revokeBlobUrlSafely(resource.url);
            }
            return;
          }
          for (const waiter of surviving) {
            resource.activeLeases += 1;
            waiter.resolve({
              url: resource.url,
              release: createOnceRelease(() => {
                resource.activeLeases = Math.max(0, resource.activeLeases - 1);
                if (resource.activeLeases === 0 && !resource.revoked) {
                  resource.revoked = true;
                  revokeBlobUrlSafely(resource.url);
                }
              }),
            });
          }
        },
        (error: unknown) => {
          if (inFlightOriginals.get(canonicalUrl) === created) {
            inFlightOriginals.delete(canonicalUrl);
          }
          const snapshot = [...created.waiters];
          created.waiters.clear();
          for (const waiter of snapshot) {
            waiter.cleanup();
            waiter.reject(error);
          }
        },
      );

    active = created;
  }

  const shared = active;
  return new Promise<ControlledOriginalImageLease>((resolve, reject) => {
    let settled = false;
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      shared.waiters.delete(waiter);
      if (shared.waiters.size === 0) {
        if (inFlightOriginals.get(canonicalUrl) === shared) {
          inFlightOriginals.delete(canonicalUrl);
        }
        shared.controller.abort(createAbortError(signal));
      }
      reject(createAbortError(signal));
    };
    const waiter: OriginalWaiter = {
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
    shared.waiters.add(waiter);
  });
}

/** Abort all in-flight controlled original image fetches (e.g. for test teardown). */
export function clearInFlightControlledOriginalImages(): void {
  const active = [...inFlightOriginals.values()];
  inFlightOriginals.clear();
  for (const item of active) {
    item.controller.abort(createAbortError());
  }
}
