import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { RefObject } from "react";
import { createShellResizeDeferrer } from "@deepseek-ai/dsh-client-ui-primitives";
import { applyMarkedReflowScroll } from "./scroll-metrics.ts";
import { useChatVirtualState } from "./virtual-state-context.tsx";

const NOOP_SUBSCRIBE = (): (() => void) => () => {};

/** Maximum visible height (px) of a collapsed user message bubble body (~10 lines). */
export const USER_BUBBLE_COLLAPSED_MAX_HEIGHT = 220;

/** Extra height (px) above the collapsed cap required before folding activates. */
export const USER_BUBBLE_COLLAPSE_HYSTERESIS = 40;

/** Top breathing margin (px) when pulling a collapsed bubble back into view. */
const COLLAPSE_SCROLL_TOP_OFFSET = 16;

/**
 * Decide whether a user bubble should offer collapse/expand controls.
 * Uses hysteresis so borderline messages neither fold for a single extra line
 * nor flicker near the threshold during minor resizes.
 */
export function nextUserBubbleCollapsible(
  scrollHeight: number,
  currentlyCollapsible: boolean,
): boolean {
  if (!Number.isFinite(scrollHeight) || scrollHeight <= 0) return false;
  return currentlyCollapsible
    ? scrollHeight > USER_BUBBLE_COLLAPSED_MAX_HEIGHT
    : scrollHeight > USER_BUBBLE_COLLAPSED_MAX_HEIGHT + USER_BUBBLE_COLLAPSE_HYSTERESIS;
}

function findScrollContainer(element: HTMLElement): HTMLElement | null {
  const shared = element.closest<HTMLElement>("[data-conversation-scroll]");
  if (shared !== null) return shared;
  let current = element.parentElement;
  while (current !== null) {
    const overflowY = getComputedStyle(current).overflowY;
    if (overflowY === "auto" || overflowY === "scroll") return current;
    current = current.parentElement;
  }
  return null;
}

interface SharedBubbleResizeCoordinator {
  readonly observer: ResizeObserver;
  readonly listeners: WeakMap<Element, (entry: ResizeObserverEntry) => void>;
}

const bubbleResizeCoordinators = new WeakMap<Document, SharedBubbleResizeCoordinator>();

function sharedBubbleResizeCoordinator(doc: Document): SharedBubbleResizeCoordinator {
  const existing = bubbleResizeCoordinators.get(doc);
  if (existing !== undefined) return existing;
  const listeners = new WeakMap<Element, (entry: ResizeObserverEntry) => void>();
  const observer = new ResizeObserver((entries) => {
    for (const entry of entries) {
      if (!entry.target.isConnected) continue;
      listeners.get(entry.target)?.(entry);
    }
  });
  const created: SharedBubbleResizeCoordinator = { observer, listeners };
  bubbleResizeCoordinators.set(doc, created);
  return created;
}

export interface UserBubbleCollapseState {
  readonly bubbleRef: RefObject<HTMLDivElement | null>;
  readonly contentRef: RefObject<HTMLDivElement | null>;
  readonly collapsible: boolean;
  readonly expanded: boolean;
  readonly collapsed: boolean;
  readonly toggle: () => void;
}

/**
 * Measure a user message bubble body and manage its collapsed/expanded state.
 * Preserves manual expansion across resizes and virtual row unmount/remount,
 * and prevents abrupt viewport jumps when collapsing a tall bubble whose top
 * edge has scrolled above the viewport.
 */
export function useUserBubbleCollapse(
  enabled: boolean,
  contentKey: string,
  bubbleKey?: string | undefined,
): UserBubbleCollapseState {
  const virtualState = useChatVirtualState();
  const bubbleRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const restoreTopOnCollapseRef = useRef(false);
  // null until the first measurement decides.
  const [collapsible, setCollapsible] = useState<boolean | null>(null);
  const [expanded, setExpanded] = useState(() =>
    bubbleKey !== undefined && virtualState !== null
      ? virtualState.isBubbleExpanded(bubbleKey)
      : false,
  );
  const searchForcedOpen = useSyncExternalStore(
    useCallback(
      (listener) =>
        virtualState === null || bubbleKey === undefined
          ? NOOP_SUBSCRIBE()
          : virtualState.subscribeNodeSearchReveal(bubbleKey, listener),
      [virtualState, bubbleKey],
    ),
    useCallback(
      () =>
        virtualState !== null &&
        bubbleKey !== undefined &&
        virtualState.isBubbleSearchRevealed(bubbleKey),
      [virtualState, bubbleKey],
    ),
    () => false,
  );
  const effectiveExpanded = expanded || searchForcedOpen;
  const measuredRef = useRef<{ key: string; width: number; height: number } | null>(null);

  useEffect(() => {
    if (!enabled) {
      measuredRef.current = null;
      setCollapsible(false);
      return;
    }
    const contentEl = contentRef.current;
    if (contentEl === null) return;

    const measure = (entry?: ResizeObserverEntry) => {
      if (entry !== undefined) {
        const inlineSize = entry.contentBoxSize?.[0]?.inlineSize ?? entry.contentRect.width;
        const blockSize = entry.contentBoxSize?.[0]?.blockSize ?? entry.contentRect.height;
        if (inlineSize <= 0 && blockSize <= 0) return;
        const prev = measuredRef.current;
        if (
          prev !== null &&
          prev.key === contentKey &&
          Math.abs(inlineSize - prev.width) < 0.5 &&
          Math.abs(blockSize - prev.height) < 0.5
        ) {
          return;
        }
        measuredRef.current = { key: contentKey, width: inlineSize, height: blockSize };
      } else {
        measuredRef.current = null;
      }
      const height = contentEl.scrollHeight;
      setCollapsible((current) => {
        const next = nextUserBubbleCollapsible(height, current === true);
        return current === next ? current : next;
      });
    };

    if (typeof ResizeObserver === "undefined") {
      measure();
      return;
    }
    const deferrer = createShellResizeDeferrer(contentEl, () => measure());
    const onResize = (entry: ResizeObserverEntry) => {
      if (deferrer.defer()) return;
      measure(entry);
    };
    const coordinator = sharedBubbleResizeCoordinator(contentEl.ownerDocument);
    coordinator.listeners.set(contentEl, onResize);
    coordinator.observer.observe(contentEl);
    return () => {
      deferrer.dispose();
      coordinator.listeners.delete(contentEl);
      coordinator.observer.unobserve(contentEl);
    };
  }, [enabled, contentKey]);

  useLayoutEffect(() => {
    if (effectiveExpanded || !restoreTopOnCollapseRef.current) return;
    restoreTopOnCollapseRef.current = false;
    const bubbleEl = bubbleRef.current;
    if (bubbleEl === null) return;
    const scroller = findScrollContainer(bubbleEl);
    if (scroller === null) return;
    const scrollerTop = scroller.getBoundingClientRect().top;
    const bubbleTop = bubbleEl.getBoundingClientRect().top;
    if (bubbleTop < scrollerTop + COLLAPSE_SCROLL_TOP_OFFSET) {
      const delta = bubbleTop - (scrollerTop + COLLAPSE_SCROLL_TOP_OFFSET);
      applyMarkedReflowScroll(scroller, Math.max(0, scroller.scrollTop + delta));
    }
  }, [effectiveExpanded]);

  const toggle = useCallback(() => {
    const prepareCollapseScroll = (): void => {
      const bubbleEl = bubbleRef.current;
      const scroller = bubbleEl === null ? null : findScrollContainer(bubbleEl);
      if (bubbleEl !== null && scroller !== null) {
        const scrollerTop = scroller.getBoundingClientRect().top;
        const bubbleTop = bubbleEl.getBoundingClientRect().top;
        restoreTopOnCollapseRef.current = bubbleTop < scrollerTop + COLLAPSE_SCROLL_TOP_OFFSET;
      }
    };
    if (searchForcedOpen && bubbleKey !== undefined && virtualState !== null) {
      virtualState.clearSearchRevealBubble(bubbleKey);
      if (!expanded) {
        prepareCollapseScroll();
        return;
      }
    }
    setExpanded((current) => {
      const next = !current;
      if (bubbleKey !== undefined && virtualState !== null) {
        virtualState.setBubbleExpanded(bubbleKey, next);
      }
      if (current) {
        prepareCollapseScroll();
      } else {
        restoreTopOnCollapseRef.current = false;
      }
      return next;
    });
  }, [bubbleKey, expanded, searchForcedOpen, virtualState]);

  return {
    bubbleRef,
    contentRef,
    collapsible: enabled && collapsible === true,
    expanded: effectiveExpanded,
    // An unmeasured body stays capped; the decision lands before paint.
    collapsed: enabled && collapsible !== false && !effectiveExpanded,
    toggle,
  };
}
