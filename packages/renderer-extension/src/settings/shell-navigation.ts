export interface SettingsNavStripControl {
  update(): void;
  ensureElementVisible(element: HTMLElement | null): void;
  dispose(): void;
}

const FOCUSABLE_TAGS = new Set(["BUTTON", "INPUT", "SELECT", "TEXTAREA", "SUMMARY"]);

function isHiddenByStyle(element: HTMLElement, ownerWindow: Window | null): boolean {
  const style = ownerWindow?.getComputedStyle?.(element);
  if (!style) return false;
  return (
    style.display === "none" ||
    style.visibility === "hidden" ||
    style.contentVisibility === "hidden"
  );
}

function isDisabledElement(element: HTMLElement): boolean {
  if ("disabled" in element && (element as HTMLButtonElement).disabled) return true;
  try {
    return element.matches(":disabled");
  } catch {
    return false;
  }
}

function isTabbableElement(element: HTMLElement, ownerWindow: Window | null): boolean {
  if (
    element.hidden ||
    element.hasAttribute("inert") ||
    element.getAttribute("aria-hidden") === "true"
  ) {
    return false;
  }
  if (isHiddenByStyle(element, ownerWindow)) return false;

  const tabIndexAttr = element.getAttribute("tabindex");
  if (tabIndexAttr !== null) {
    const parsed = Number.parseInt(tabIndexAttr, 10);
    if (Number.isNaN(parsed) || parsed < 0) return false;
  }

  if (isDisabledElement(element)) {
    return false;
  }
  if (element.tagName === "INPUT" && (element as HTMLInputElement).type === "hidden") {
    return false;
  }

  if (tabIndexAttr !== null) return true;
  if (FOCUSABLE_TAGS.has(element.tagName)) return true;
  if ((element.tagName === "A" || element.tagName === "AREA") && element.hasAttribute("href")) {
    return true;
  }
  const editable = element.getAttribute("contenteditable");
  return editable === "" || editable === "true";
}

interface TabbableScanState {
  readonly active: Element | null;
  readonly ownerWindow: Window | null;
  readonly tabbables: HTMLElement[];
  seenActive: boolean;
  hasTabbableBeforeActive: boolean;
  hasTabbableAfterActive: boolean;
}

function visitElement(element: HTMLElement, state: TabbableScanState): void {
  if (
    element.hidden ||
    element.hasAttribute("inert") ||
    element.getAttribute("aria-hidden") === "true" ||
    isHiddenByStyle(element, state.ownerWindow)
  ) {
    return;
  }

  const isActive = element === state.active;
  if (isActive) {
    state.seenActive = true;
  }

  if (isTabbableElement(element, state.ownerWindow)) {
    state.tabbables.push(element);
    if (!isActive) {
      if (state.seenActive) state.hasTabbableAfterActive = true;
      else state.hasTabbableBeforeActive = true;
    }
  }

  if (element.tagName === "DETAILS" && !(element as HTMLDetailsElement).open) {
    for (const child of element.children) {
      if (child instanceof HTMLElement && child.tagName === "SUMMARY") {
        visitElement(child, state);
        break;
      }
    }
    return;
  }

  if (element.shadowRoot) {
    collectTabbableElements(element.shadowRoot, state);
  }
  collectTabbableElements(element, state);
}

function collectTabbableElements(root: ParentNode, state: TabbableScanState): void {
  for (const child of root.children) {
    if (child instanceof HTMLElement) {
      visitElement(child, state);
    }
  }
}

function deepestActiveElement(root: Document | ShadowRoot): Element | null {
  let current = root.activeElement;
  while (current instanceof HTMLElement && current.shadowRoot?.activeElement) {
    current = current.shadowRoot.activeElement;
  }
  return current;
}

function isNodeWithinFrame(node: Node | null, frame: HTMLElement): boolean {
  let current: Node | null = node;
  while (current) {
    if (current === frame) return true;
    if (current.parentNode) {
      current = current.parentNode;
      continue;
    }
    if ("host" in current && current.host instanceof Node) {
      current = current.host;
      continue;
    }
    break;
  }
  return false;
}

/** Keeps Tab / Shift+Tab focus contained inside the open Settings modal dialog. */
export function trapSettingsModalFocus(
  frame: HTMLElement,
  shadow: ShadowRoot,
  event: KeyboardEvent,
): boolean {
  if (
    event.key !== "Tab" ||
    event.altKey ||
    event.ctrlKey ||
    event.metaKey ||
    event.defaultPrevented ||
    event.isComposing
  ) {
    return false;
  }

  const ownerDocument = frame.ownerDocument;
  const ownerWindow = ownerDocument.defaultView;
  const active = deepestActiveElement(shadow) ?? deepestActiveElement(ownerDocument);
  const insideFrame = isNodeWithinFrame(active, frame);
  const scanState: TabbableScanState = {
    active,
    ownerWindow,
    tabbables: [],
    seenActive: active === frame,
    hasTabbableBeforeActive: false,
    hasTabbableAfterActive: false,
  };
  collectTabbableElements(frame, scanState);

  const first = scanState.tabbables[0];
  const last = scanState.tabbables[scanState.tabbables.length - 1];
  if (!first || !last) {
    event.preventDefault();
    frame.focus({ preventScroll: true });
    return true;
  }

  if (event.shiftKey) {
    if (!insideFrame || !scanState.hasTabbableBeforeActive) {
      event.preventDefault();
      last.focus();
      return true;
    }
    return false;
  }

  if (!insideFrame || !scanState.hasTabbableAfterActive) {
    event.preventDefault();
    first.focus();
    return true;
  }
  return false;
}

/**
 * Manages horizontal overflow buttons, edge-fade state, wheel scrolling, and
 * active-tab visibility when the Settings navigation collapses into a top tab strip.
 */
export function configureSettingsNavStrip(
  document: Document,
  strip: HTMLElement,
  nav: HTMLElement,
  prevButton: HTMLButtonElement,
  nextButton: HTMLButtonElement,
): SettingsNavStripControl {
  const ownerWindow = document.defaultView;
  let disposed = false;
  let pendingTimer: number | null = null;
  let pendingFrame: number | null = null;

  const maxScrollLeft = (): number => Math.max(0, (nav.scrollWidth || 0) - (nav.clientWidth || 0));

  const isHorizontalLayout = (): boolean => {
    const flexDirection = ownerWindow?.getComputedStyle?.(nav)?.flexDirection ?? "";
    if (flexDirection === "column" || flexDirection === "column-reverse") return false;
    if (flexDirection === "row" || flexDirection === "row-reverse") return true;
    return maxScrollLeft() > 1;
  };

  const update = (): void => {
    if (disposed) return;
    if (!isHorizontalLayout()) {
      strip.dataset.navOverflow = "false";
      strip.dataset.canScrollLeft = "false";
      strip.dataset.canScrollRight = "false";
      prevButton.disabled = true;
      nextButton.disabled = true;
      if (nav.scrollLeft !== 0) nav.scrollLeft = 0;
      return;
    }

    const maximum = maxScrollLeft();
    const overflowing = maximum > 1;
    const canScrollLeft = overflowing && nav.scrollLeft > 1;
    const canScrollRight = overflowing && nav.scrollLeft < maximum - 1;
    strip.dataset.navOverflow = String(overflowing);
    strip.dataset.canScrollLeft = String(canScrollLeft);
    strip.dataset.canScrollRight = String(canScrollRight);
    prevButton.disabled = !canScrollLeft;
    nextButton.disabled = !canScrollRight;
  };

  const ensureElementVisible = (element: HTMLElement | null): void => {
    if (disposed || !element || !nav.contains(element) || !isHorizontalLayout()) return;
    const viewWidth = nav.clientWidth || 0;
    if (viewWidth <= 0) return;

    const navRect = nav.getBoundingClientRect();
    const elementRect = element.getBoundingClientRect();
    const useRects = navRect.width > 0 && elementRect.width > 0;
    const left = useRects ? elementRect.left - navRect.left + nav.scrollLeft : element.offsetLeft;
    const right = useRects ? left + elementRect.width : left + element.offsetWidth;
    const edgePadding = 12;

    if (left - edgePadding < nav.scrollLeft) {
      const nextScrollLeft = Math.max(0, left - edgePadding);
      if (typeof nav.scrollTo === "function") {
        nav.scrollTo({ left: nextScrollLeft, behavior: "auto" });
      } else {
        nav.scrollLeft = nextScrollLeft;
      }
    } else if (right + edgePadding > nav.scrollLeft + viewWidth) {
      const nextScrollLeft = Math.min(maxScrollLeft(), right + edgePadding - viewWidth);
      if (typeof nav.scrollTo === "function") {
        nav.scrollTo({ left: nextScrollLeft, behavior: "auto" });
      } else {
        nav.scrollLeft = nextScrollLeft;
      }
    }
    update();
  };

  const scroll = (direction: -1 | 1): void => {
    if (!isHorizontalLayout()) return;
    const distance = Math.max(160, Math.round((nav.clientWidth || 240) * 0.65));
    const reducedMotion = Boolean(
      ownerWindow?.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches,
    );
    if (typeof nav.scrollBy === "function") {
      nav.scrollBy({ left: direction * distance, behavior: reducedMotion ? "auto" : "smooth" });
    } else {
      nav.scrollLeft = Math.max(
        0,
        Math.min(maxScrollLeft(), nav.scrollLeft + direction * distance),
      );
    }
    update();
  };

  const onPrevClick = (): void => scroll(-1);
  const onNextClick = (): void => scroll(1);

  const onWheel = (event: WheelEvent): void => {
    if (!isHorizontalLayout()) return;
    const maximum = maxScrollLeft();
    if (maximum <= 1) return;
    const delta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY;
    if (!delta) return;
    const canScroll = delta < 0 ? nav.scrollLeft > 1 : nav.scrollLeft < maximum - 1;
    if (!canScroll) return;
    event.preventDefault();
    nav.scrollLeft = Math.max(0, Math.min(maximum, nav.scrollLeft + delta));
    update();
  };

  const onFocusIn = (event: FocusEvent): void => {
    if (event.target instanceof HTMLElement && nav.contains(event.target)) {
      ensureElementVisible(event.target);
    }
  };

  const scheduleUpdate = (): void => {
    update();
    if (disposed || !ownerWindow) return;
    if (pendingTimer !== null) ownerWindow.clearTimeout(pendingTimer);
    pendingTimer = ownerWindow.setTimeout(() => {
      pendingTimer = null;
      update();
    }, 0);
    if (typeof ownerWindow.requestAnimationFrame === "function") {
      if (pendingFrame !== null) ownerWindow.cancelAnimationFrame(pendingFrame);
      pendingFrame = ownerWindow.requestAnimationFrame(() => {
        pendingFrame = null;
        update();
      });
    }
  };

  let resizeObserver: ResizeObserver | null = null;
  if (typeof ownerWindow?.ResizeObserver === "function") {
    resizeObserver = new ownerWindow.ResizeObserver(() => {
      update();
      const active = nav.querySelector<HTMLElement>('[aria-current="page"]');
      if (active) ensureElementVisible(active);
    });
    resizeObserver.observe(strip);
    resizeObserver.observe(nav);
  }

  prevButton.addEventListener("click", onPrevClick);
  nextButton.addEventListener("click", onNextClick);
  nav.addEventListener("scroll", update, { passive: true });
  nav.addEventListener("wheel", onWheel, { passive: false });
  nav.addEventListener("focusin", onFocusIn);
  ownerWindow?.addEventListener("resize", update);
  scheduleUpdate();

  return {
    update: scheduleUpdate,
    ensureElementVisible,
    dispose() {
      if (disposed) return;
      disposed = true;
      if (pendingTimer !== null) ownerWindow?.clearTimeout(pendingTimer);
      if (pendingFrame !== null) ownerWindow?.cancelAnimationFrame(pendingFrame);
      pendingTimer = null;
      pendingFrame = null;
      resizeObserver?.disconnect();
      prevButton.removeEventListener("click", onPrevClick);
      nextButton.removeEventListener("click", onNextClick);
      nav.removeEventListener("scroll", update);
      nav.removeEventListener("wheel", onWheel);
      nav.removeEventListener("focusin", onFocusIn);
      ownerWindow?.removeEventListener("resize", update);
    },
  };
}
