/**
 * Viewport-aware + bounded-concurrency gate for catalog extension icons.
 * Prevents offscreen marketplace cards from saturating Chrome's HTTP/1.1 connection pool.
 */

export const MAX_CONCURRENT_CATALOG_ICON_LOADS = 3;
const VIEWPORT_ROOT_MARGIN = "120px 0px";

export interface ConcurrencyGate {
  readonly acquire: (onGrant: () => void) => () => void;
  readonly activeCount: () => number;
  readonly queuedCount: () => number;
}

export function createConcurrencyGate(
  maxConcurrent = MAX_CONCURRENT_CATALOG_ICON_LOADS,
): ConcurrencyGate {
  let active = 0;
  const waiters: Array<{
    readonly grant: () => void;
    cancelled: boolean;
    granted: boolean;
  }> = [];

  const pump = (): void => {
    while (active < maxConcurrent && waiters.length > 0) {
      const waiter = waiters.shift()!;
      if (waiter.cancelled) continue;
      waiter.granted = true;
      active += 1;
      waiter.grant();
    }
  };

  return {
    acquire(onGrant: () => void): () => void {
      const waiter = { grant: onGrant, cancelled: false, granted: false };
      let released = false;
      waiters.push(waiter);
      pump();

      return () => {
        if (released) return;
        released = true;
        waiter.cancelled = true;
        if (waiter.granted) {
          active = Math.max(0, active - 1);
          pump();
        }
      };
    },
    activeCount: () => active,
    queuedCount: () => waiters.filter((w) => !w.cancelled).length,
  };
}

const sharedCatalogIconGate = createConcurrencyGate(MAX_CONCURRENT_CATALOG_ICON_LOADS);

export function acquireCatalogIconSlot(onGrant: () => void): () => void {
  return sharedCatalogIconGate.acquire(onGrant);
}

export function isRemoteCatalogIconUrl(url: string | null | undefined): boolean {
  if (!url) return false;
  if (url.startsWith("data:") || url.startsWith("blob:")) return false;
  return true;
}

type VisibilityCallback = () => void;

let sharedObserver: IntersectionObserver | null = null;
const observedCallbacks = new WeakMap<Element, VisibilityCallback>();

function getSharedViewportObserver(): IntersectionObserver | null {
  if (typeof IntersectionObserver !== "function") return null;
  if (!sharedObserver) {
    sharedObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const cb = observedCallbacks.get(entry.target);
          if (cb) {
            observedCallbacks.delete(entry.target);
            sharedObserver?.unobserve(entry.target);
            cb();
          }
        }
      },
      { rootMargin: VIEWPORT_ROOT_MARGIN },
    );
  }
  return sharedObserver;
}

/**
 * Invokes `onVisible` once `element` enters (or is within 120px of) the viewport.
 * Falls back to immediate invocation when `IntersectionObserver` is unavailable.
 */
export function observeElementNearViewport(
  element: Element | null,
  onVisible: VisibilityCallback,
): () => void {
  if (!element) {
    onVisible();
    return () => undefined;
  }
  const observer = getSharedViewportObserver();
  if (!observer) {
    onVisible();
    return () => undefined;
  }
  let cancelled = false;
  observedCallbacks.set(element, () => {
    if (!cancelled) onVisible();
  });
  observer.observe(element);
  return () => {
    cancelled = true;
    observedCallbacks.delete(element);
    observer.unobserve(element);
  };
}
