import { useCallback, useLayoutEffect, useRef, useState } from "react";
import type { RefObject } from "react";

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
 * Preserves manual expansion across resizes and prevents abrupt viewport jumps
 * when collapsing a tall bubble whose top edge has scrolled above the viewport.
 *
 * The body stays capped until its first measurement. Transcript virtualization
 * remounts rows above the viewport while the reader scrolls and compensates for
 * them in the mounting commit, so a bubble must not lay out taller there than
 * it settles; the small growth when the first decision lands is compensated here.
 */
export function useUserBubbleCollapse(
  enabled: boolean,
  contentKey: string,
): UserBubbleCollapseState {
  const bubbleRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const restoreTopOnCollapseRef = useRef(false);
  const unmeasuredHeightRef = useRef<number | null>(null);
  // null until the first measurement decides.
  const [collapsible, setCollapsible] = useState<boolean | null>(null);
  const [expanded, setExpanded] = useState(false);

  useLayoutEffect(() => {
    const bubbleEl = bubbleRef.current;
    if (bubbleEl === null) return;
    if (collapsible === null) {
      unmeasuredHeightRef.current = bubbleEl.getBoundingClientRect().height;
      return;
    }
    const unmeasuredHeight = unmeasuredHeightRef.current;
    unmeasuredHeightRef.current = null;
    if (unmeasuredHeight === null) return;
    const rect = bubbleEl.getBoundingClientRect();
    const growth = rect.height - unmeasuredHeight;
    if (growth <= 0.5) return;
    // The bubble grows at its bottom edge. When that edge was above the
    // scrollport, everything in view moved down by the growth.
    const scroller = findScrollContainer(bubbleEl);
    if (scroller !== null && rect.top + unmeasuredHeight <= scroller.getBoundingClientRect().top) {
      scroller.scrollTop += growth;
    }
  }, [collapsible]);

  useLayoutEffect(() => {
    if (!enabled) {
      setCollapsible(false);
      return;
    }
    const contentEl = contentRef.current;
    if (contentEl === null) return;

    const measure = () => {
      const height = contentEl.scrollHeight;
      setCollapsible((current) => nextUserBubbleCollapsible(height, current === true));
    };

    measure();

    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      measure();
    });
    observer.observe(contentEl);
    return () => {
      observer.disconnect();
    };
  }, [enabled, contentKey]);

  useLayoutEffect(() => {
    if (expanded || !restoreTopOnCollapseRef.current) return;
    restoreTopOnCollapseRef.current = false;
    const bubbleEl = bubbleRef.current;
    if (bubbleEl === null) return;
    const scroller = findScrollContainer(bubbleEl);
    if (scroller === null) return;
    const scrollerTop = scroller.getBoundingClientRect().top;
    const bubbleTop = bubbleEl.getBoundingClientRect().top;
    if (bubbleTop < scrollerTop + COLLAPSE_SCROLL_TOP_OFFSET) {
      const delta = bubbleTop - (scrollerTop + COLLAPSE_SCROLL_TOP_OFFSET);
      scroller.scrollTop = Math.max(0, scroller.scrollTop + delta);
    }
  }, [expanded]);

  const toggle = useCallback(() => {
    setExpanded((current) => {
      if (current) {
        const bubbleEl = bubbleRef.current;
        const scroller = bubbleEl === null ? null : findScrollContainer(bubbleEl);
        if (bubbleEl !== null && scroller !== null) {
          const scrollerTop = scroller.getBoundingClientRect().top;
          const bubbleTop = bubbleEl.getBoundingClientRect().top;
          restoreTopOnCollapseRef.current = bubbleTop < scrollerTop + COLLAPSE_SCROLL_TOP_OFFSET;
        }
      } else {
        restoreTopOnCollapseRef.current = false;
      }
      return !current;
    });
  }, []);

  return {
    bubbleRef,
    contentRef,
    collapsible: enabled && collapsible === true,
    expanded,
    // An unmeasured body stays capped; the decision lands before paint.
    collapsed: enabled && collapsible !== false && !expanded,
    toggle,
  };
}
