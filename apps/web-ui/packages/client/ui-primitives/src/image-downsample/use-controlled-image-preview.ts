/**
 * Shared viewport IntersectionObserver and React preview hook for controlled
 * same-origin image routes backed by `ControlledImageThumbnailCache`.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { computeThumbnailTargetMaxEdge, createAbortError, isAbortError } from "./decode-queue.ts";
import {
  ControlledImageThumbnailCache,
  isMutableControlledImageUrl,
  sharedControlledImageThumbnailCache,
  type ControlledImageLease,
} from "./thumbnail-cache.ts";

const DEFAULT_MAX_LONG_EDGE_PX = 1280;
const VIEWPORT_ROOT_MARGIN = "400px 0px";

type ViewportVisibilityCallback = (isIntersecting: boolean) => void;

interface SharedViewportObserver {
  readonly observer: IntersectionObserver;
  readonly callbacks: Map<Element, ViewportVisibilityCallback>;
}

const scrollRootObservers = new WeakMap<Element, SharedViewportObserver>();
let documentViewportObserver: SharedViewportObserver | null = null;

function isDocumentHidden(): boolean {
  return typeof document !== "undefined" && document.hidden === true;
}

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
  const candidate = element.closest(
    "[data-chat-bubble], article, p, [data-chat-flow], [data-group-timeline-scroll], [data-conversation-scroll]",
  );
  if (candidate === null) return fallbackDisplayWidthPx;
  const rectWidth =
    typeof candidate.getBoundingClientRect === "function"
      ? candidate.getBoundingClientRect().width
      : 0;
  const clientWidth = candidate instanceof HTMLElement ? candidate.clientWidth : 0;
  const measured = rectWidth > 0 ? rectWidth : clientWidth;
  if (!Number.isFinite(measured) || measured < 120) return fallbackDisplayWidthPx;
  return Math.min(fallbackDisplayWidthPx, Math.round(measured));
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
  /** Known intrinsic width of the source image when supplied by attachment metadata. */
  readonly knownWidth?: number | undefined;
  /** Known intrinsic height of the source image when supplied by attachment metadata. */
  readonly knownHeight?: number | undefined;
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
  /** Purge the cached thumbnail entry (memory + IndexedDB) if rendering fails so retries recover cleanly. */
  readonly invalidate: () => void;
  /** Purge a failed thumbnail and re-acquire once; returns false when the retry budget is exhausted. */
  readonly retry: () => boolean;
}

/**
 * Viewport-gated hook that loads a controlled same-origin image through the
 * bounded decode queue, persistent IndexedDB cache, and active-lease thumbnail
 * cache. Never fires on off-screen images, preserves brief scroll-out fetches
 * via the cache's grace window, aborts immediately when the page hides, and
 * falls back cleanly to direct `<img>` loading on any failure.
 */
export function useControlledImagePreview({
  originalUrl,
  enabled,
  scopeKey,
  version,
  displayWidthPx = 640,
  maxLongEdgePx = DEFAULT_MAX_LONG_EDGE_PX,
  knownWidth,
  knownHeight,
  cache = sharedControlledImageThumbnailCache,
}: UseControlledImagePreviewOptions): ControlledImagePreviewState {
  const [observedElement, setObservedElement] = useState<Element | null>(null);
  const [inViewport, setInViewport] = useState<boolean>(
    () => typeof IntersectionObserver === "undefined",
  );
  const [documentHidden, setDocumentHidden] = useState<boolean>(() => isDocumentHidden());
  const [leaseState, setLeaseState] = useState<{
    readonly forKey: string;
    readonly url: string | undefined;
    readonly fallbackToDirect: boolean;
  }>({ forKey: "", url: undefined, fallbackToDirect: false });
  const [retryTick, setRetryTick] = useState(0);

  const activeLeaseRef = useRef<ControlledImageLease | null>(null);
  const retiringLeaseRef = useRef<ControlledImageLease | null>(null);
  const inFlightControllerRef = useRef<AbortController | null>(null);
  const loadedForKeyRef = useRef<string>("");
  const retriedForKeyRef = useRef<string>("");
  const reloadForKeyRef = useRef<string>("");
  const lastTargetMaxEdgeRef = useRef<number | undefined>(undefined);

  const requestKey = enabled
    ? `${originalUrl}\0${scopeKey ?? ""}\0${version ?? ""}\0${String(displayWidthPx)}\0${String(maxLongEdgePx)}`
    : "";

  const observeRef = useCallback((node: Element | null) => {
    setObservedElement((prev) => (prev === node ? prev : node));
  }, []);

  const invalidate = useCallback(() => {
    if (!enabled) return;
    cache.invalidate(originalUrl, {
      scopeKey,
      version,
      targetMaxEdgePx: lastTargetMaxEdgeRef.current,
      maxLongEdgePx,
    });
  }, [cache, enabled, maxLongEdgePx, originalUrl, scopeKey, version]);

  // A corrupted cached Blob can pass conditional 304 yet fail to decode in <img>.
  // Drop the bad entry (memory + IDB) and re-acquire once so the failed thumbnail
  // self-recovers without leaving a permanent broken image; bounded to avoid loops.
  const retry = useCallback((): boolean => {
    if (!enabled || requestKey === "" || retriedForKeyRef.current === requestKey) return false;
    retriedForKeyRef.current = requestKey;
    invalidate();
    loadedForKeyRef.current = "";
    inFlightControllerRef.current?.abort(createAbortError());
    inFlightControllerRef.current = null;
    retiringLeaseRef.current?.release();
    retiringLeaseRef.current = null;
    activeLeaseRef.current?.release();
    activeLeaseRef.current = null;
    setLeaseState({ forKey: requestKey, url: undefined, fallbackToDirect: false });
    void cache.flushPersistence().then(() => {
      reloadForKeyRef.current = requestKey;
      setRetryTick((tick) => tick + 1);
    });
    return true;
  }, [cache, enabled, invalidate, requestKey]);

  useEffect(() => {
    if (
      !enabled ||
      typeof document === "undefined" ||
      typeof document.addEventListener !== "function"
    ) {
      return;
    }
    const syncVisibility = (): void => {
      const hidden = isDocumentHidden();
      setDocumentHidden(hidden);
      if (hidden) {
        cache.abortIdleInFlight();
      }
    };
    syncVisibility();
    document.addEventListener("visibilitychange", syncVisibility);
    return () => {
      document.removeEventListener("visibilitychange", syncVisibility);
    };
  }, [enabled, cache]);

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

  // Trigger bounded fetch + downsample only while intersecting and visible; apply grace on scroll-out, immediate abort on hide.
  useEffect(() => {
    if (!enabled || requestKey === "") return;
    const mutable = isMutableControlledImageUrl(originalUrl, version);

    if (documentHidden) {
      if (inFlightControllerRef.current !== null) {
        inFlightControllerRef.current.abort(createAbortError());
        inFlightControllerRef.current = null;
      }
      return;
    }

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
    lastTargetMaxEdgeRef.current = targetMaxEdgePx;

    const installLease = (lease: ControlledImageLease): void => {
      const previous = activeLeaseRef.current;
      activeLeaseRef.current = lease;
      if (previous !== null && previous.url !== lease.url) {
        retiringLeaseRef.current?.release();
        retiringLeaseRef.current = previous;
      } else {
        previous?.release();
      }
      setLeaseState({ forKey: requestKey, url: lease.url, fallbackToDirect: false });
    };

    const reload = reloadForKeyRef.current === requestKey;
    const peeked = reload
      ? undefined
      : cache.peekLease(originalUrl, {
          scopeKey,
          version,
          targetMaxEdgePx,
          maxLongEdgePx,
        });
    if (peeked !== undefined) {
      installLease(peeked);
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
        knownWidth,
        knownHeight,
        reload,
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
          if (reload) reloadForKeyRef.current = "";
          loadedForKeyRef.current = requestKey;
          installLease(lease);
        },
        (error: unknown) => {
          if (inFlightControllerRef.current === controller) {
            inFlightControllerRef.current = null;
          }
          if (!live || controller.signal.aborted || isAbortError(error)) {
            return;
          }
          if (reload) reloadForKeyRef.current = "";
          loadedForKeyRef.current = requestKey;
          if (activeLeaseRef.current !== null) {
            activeLeaseRef.current.release();
            activeLeaseRef.current = null;
          }
          if (retiringLeaseRef.current !== null) {
            retiringLeaseRef.current.release();
            retiringLeaseRef.current = null;
          }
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
    retryTick,
    inViewport,
    documentHidden,
    observedElement,
    originalUrl,
    scopeKey,
    version,
    displayWidthPx,
    maxLongEdgePx,
    knownWidth,
    knownHeight,
    cache,
  ]);

  if (!enabled) {
    return { url: undefined, fallbackToDirect: false, observeRef, invalidate, retry };
  }
  if (leaseState.forKey !== requestKey) {
    return { url: undefined, fallbackToDirect: false, observeRef, invalidate, retry };
  }
  return {
    url: leaseState.url,
    fallbackToDirect: leaseState.fallbackToDirect,
    observeRef,
    invalidate,
    retry,
  };
}
