/**
 * Window-scoped counter for optional, degradable dynamic `import()` chunks.
 *
 * Vite dispatches `vite:preloadError` synchronously on `window` before an `import()`
 * promise rejects. Wrapping an optional chunk load with {@link withOptionalChunkPreload}
 * lets post-mount recovery distinguish optional features (which own their own
 * ErrorBoundary degradation) from fatal route/shell chunk failures across browsers
 * including WebKit/WKWebView, whose error messages omit the failing asset URL.
 */

const OPTIONAL_CHUNK_PRELOAD_COUNT = Symbol.for("codexhost.optionalChunkPreloadCount");

type OptionalChunkPreloadHost = Record<symbol, number | undefined>;

function resolveTargetHost(targetWindow?: object | null): OptionalChunkPreloadHost | null {
  if (targetWindow && typeof targetWindow === "object") {
    return targetWindow as OptionalChunkPreloadHost;
  }
  if (typeof window !== "undefined" && window !== null) {
    return window as unknown as OptionalChunkPreloadHost;
  }
  if (typeof globalThis !== "undefined" && globalThis !== null) {
    return globalThis as unknown as OptionalChunkPreloadHost;
  }
  return null;
}

/**
 * Mark an optional chunk preload as active on `targetWindow` and return an
 * idempotent release callback.
 */
export function enterOptionalChunkPreload(targetWindow?: object | null): () => void {
  const host = resolveTargetHost(targetWindow);
  if (host === null) return () => {};
  const current = host[OPTIONAL_CHUNK_PRELOAD_COUNT] ?? 0;
  host[OPTIONAL_CHUNK_PRELOAD_COUNT] = current + 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const next = (host[OPTIONAL_CHUNK_PRELOAD_COUNT] ?? 1) - 1;
    if (next <= 0) {
      delete host[OPTIONAL_CHUNK_PRELOAD_COUNT];
    } else {
      host[OPTIONAL_CHUNK_PRELOAD_COUNT] = next;
    }
  };
}

/** Return true while at least one optional chunk preload is in flight on `targetWindow`. */
export function isOptionalChunkPreloadActive(targetWindow?: object | null): boolean {
  const host = resolveTargetHost(targetWindow);
  if (host === null) return false;
  return (host[OPTIONAL_CHUNK_PRELOAD_COUNT] ?? 0) > 0;
}

/** Execute an optional dynamic import within an optional preload suppression scope. */
export function withOptionalChunkPreload<T>(
  load: () => Promise<T>,
  targetWindow?: object | null,
): Promise<T> {
  const release = enterOptionalChunkPreload(targetWindow);
  try {
    return Promise.resolve(load()).finally(release);
  } catch (error) {
    release();
    return Promise.reject(error);
  }
}
