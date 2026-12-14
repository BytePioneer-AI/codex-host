const SCROLLABLE_OVERFLOW = new Set(["auto", "scroll", "overlay"]);
const SCROLL_EPSILON_PX = 0.5;
const SCROLL_ANCHOR_ATTR = "data-account-scroll-key";
const SCROLL_ANCHOR_FALLBACK_ATTR = "data-account-scroll-fallback-key";

function parentNodeAcrossShadow(node: Node): Node | null {
  if (node.nodeType === 1 && "assignedSlot" in node) {
    const slot = (node as Element).assignedSlot;
    if (slot) return slot;
  }
  if (node.parentElement) {
    return node.parentElement;
  }
  const parent = node.parentNode;
  if (parent && parent.nodeType === 11 && "host" in parent) {
    return (parent as ShadowRoot).host;
  }
  return parent;
}

function isDocumentScrollRoot(element: Element, document: Document): boolean {
  return (
    element === document.scrollingElement ||
    element === document.documentElement ||
    element === document.body
  );
}

function overflowYOf(element: HTMLElement, view: Window | null): string {
  try {
    const computed = view?.getComputedStyle?.(element)?.overflowY;
    if (computed) return computed;
  } catch {
    // Fallback to inline style when getComputedStyle is unavailable.
  }
  return element.style?.overflowY ?? "";
}

function isScrollableVertically(element: HTMLElement): boolean {
  return element.scrollTop > 0 || element.scrollHeight > element.clientHeight + 1;
}

/**
 * Walk ancestors across `assignedSlot` and `ShadowRoot.host` boundaries to locate
 * the real vertical scroll container (e.g., Web UI's outer `.options` panel or
 * Desktop/Console's inner `.settings-page` main pane).
 */
export function findVerticalScrollContainer(start: Element | null): HTMLElement | null {
  if (!start) return null;
  const doc = start.ownerDocument;
  const view = doc?.defaultView ?? null;
  let fallbackScrollable: HTMLElement | null = null;
  let cursor: Node | null = parentNodeAcrossShadow(start);

  while (cursor) {
    if (cursor.nodeType === 1) {
      const el = cursor as HTMLElement;
      if (!isDocumentScrollRoot(el, doc)) {
        const overflowY = overflowYOf(el, view);
        if (SCROLLABLE_OVERFLOW.has(overflowY)) {
          if (isScrollableVertically(el)) {
            return el;
          }
          fallbackScrollable ??= el;
        }
      }
    }
    cursor = parentNodeAcrossShadow(cursor);
  }

  const root = (doc?.scrollingElement ?? doc?.documentElement) as HTMLElement | null;
  if (root && isScrollableVertically(root)) {
    return root;
  }
  return fallbackScrollable ?? root;
}

function viewportBounds(container: HTMLElement): { readonly top: number; readonly bottom: number } {
  const doc = container.ownerDocument;
  const view = doc?.defaultView ?? null;
  if (isDocumentScrollRoot(container, doc)) {
    return {
      top: 0,
      bottom: view?.innerHeight ?? container.clientHeight,
    };
  }
  const rect = container.getBoundingClientRect();
  return { top: rect.top, bottom: rect.bottom };
}

function findAnchorByKeys(root: HTMLElement, keys: readonly string[]): HTMLElement | null {
  if (keys.length === 0) return null;
  if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
    for (const key of keys) {
      const escaped = CSS.escape(key);
      const direct =
        root.querySelector<HTMLElement>(`[${SCROLL_ANCHOR_ATTR}="${escaped}"]`) ??
        root.querySelector<HTMLElement>(`[${SCROLL_ANCHOR_FALLBACK_ATTR}="${escaped}"]`);
      if (direct) return direct;
    }
  }
  const keySet = new Set(keys);
  for (const candidate of root.querySelectorAll<HTMLElement>(`[${SCROLL_ANCHOR_ATTR}]`)) {
    const primary = candidate.getAttribute(SCROLL_ANCHOR_ATTR);
    const fallback = candidate.getAttribute(SCROLL_ANCHOR_FALLBACK_ATTR);
    if ((primary && keySet.has(primary)) || (fallback && keySet.has(fallback))) {
      return candidate;
    }
  }
  return null;
}

function clampScrollTop(container: HTMLElement, target: number): number {
  const nonNegative = Math.max(0, target);
  if (container.scrollHeight > 0 || container.clientHeight > 0) {
    const maxScrollTop = Math.max(0, container.scrollHeight - container.clientHeight);
    return Math.min(nonNegative, maxScrollTop);
  }
  return nonNegative;
}

type CapturedAnchor =
  | { readonly kind: "keys"; readonly keys: readonly string[]; readonly offsetTop: number }
  | { readonly kind: "element"; readonly element: HTMLElement; readonly offsetTop: number };

function keysForAnchorElement(element: HTMLElement): string[] {
  const keys: string[] = [];
  const primary = element.getAttribute(SCROLL_ANCHOR_ATTR);
  if (primary) keys.push(primary);
  const fallback = element.getAttribute(SCROLL_ANCHOR_FALLBACK_ATTR);
  if (fallback && fallback !== primary) keys.push(fallback);
  return keys;
}

function captureVisibleAnchor(
  body: HTMLElement,
  bounds: { readonly top: number; readonly bottom: number },
  tailAnchor?: HTMLElement | null,
): CapturedAnchor | null {
  const candidates = body.querySelectorAll<HTMLElement>(`[${SCROLL_ANCHOR_ATTR}]`);
  let straddlingFallback: CapturedAnchor | null = null;

  for (const candidate of candidates) {
    const keys = keysForAnchorElement(candidate);
    if (keys.length === 0) continue;
    const rect = candidate.getBoundingClientRect();
    if (rect.height <= 0) continue;
    if (rect.top >= bounds.top - 1 && rect.top < bounds.bottom) {
      return { kind: "keys", keys, offsetTop: rect.top - bounds.top };
    }
    if (!straddlingFallback && rect.bottom > bounds.top + 1 && rect.top < bounds.bottom) {
      straddlingFallback = { kind: "keys", keys, offsetTop: rect.top - bounds.top };
    }
  }

  if (straddlingFallback) return straddlingFallback;

  if (tailAnchor && tailAnchor.isConnected && !tailAnchor.hidden) {
    const rect = tailAnchor.getBoundingClientRect();
    if (rect.height > 0 && rect.bottom > bounds.top + 1 && rect.top < bounds.bottom) {
      return { kind: "element", element: tailAnchor, offsetTop: rect.top - bounds.top };
    }
  }

  return null;
}

/**
 * Snapshot the current viewport scroll anchor before an atomic list DOM update,
 * and return a restorer that compensates `scrollTop` so the row the user is
 * viewing stays visually stationary.
 *
 * When the user is already at the top (`scrollTop <= 0`), returns a no-op so
 * initial top-of-page loads are never pushed down.
 */
export function preserveAccountListScroll(
  list: HTMLElement,
  body: HTMLElement,
  tailAnchor?: HTMLElement | null,
): () => void {
  const container = findVerticalScrollContainer(list);
  if (!container) return () => undefined;

  const prevScrollTop = container.scrollTop;
  if (prevScrollTop <= 0) return () => undefined;

  const prevBounds = viewportBounds(container);
  const anchor = captureVisibleAnchor(body, prevBounds, tailAnchor);

  return () => {
    if (!container.isConnected) return;
    if (anchor) {
      const target =
        anchor.kind === "keys"
          ? findAnchorByKeys(body, anchor.keys)
          : anchor.element.isConnected && !anchor.element.hidden
            ? anchor.element
            : null;
      if (target) {
        const nextBounds = viewportBounds(container);
        const nextRect = target.getBoundingClientRect();
        if (nextRect.height > 0) {
          const nextOffsetTop = nextRect.top - nextBounds.top;
          const delta = nextOffsetTop - anchor.offsetTop;
          const nextScrollTop = clampScrollTop(container, container.scrollTop + delta);
          if (Math.abs(nextScrollTop - container.scrollTop) > SCROLL_EPSILON_PX) {
            container.scrollTop = nextScrollTop;
          }
          return;
        }
      }
    }

    const fallbackScrollTop = clampScrollTop(container, prevScrollTop);
    if (Math.abs(fallbackScrollTop - container.scrollTop) > SCROLL_EPSILON_PX) {
      container.scrollTop = fallbackScrollTop;
    }
  };
}
