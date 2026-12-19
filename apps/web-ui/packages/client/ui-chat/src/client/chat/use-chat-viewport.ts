/** Turn-aware DOM scrolling and geometry, without history-loading or follow policy. */
import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import type { DraftResponseAnnotation } from "@deepseek-ai/dsh-client-ui-conversation/client";
import type { ChatScrollPosition } from "../contract/slots.ts";
import type { ChatSnapshot } from "../contract/snapshot.ts";
import { scrollMetrics, ScrollFollow, type ViewportMetrics } from "./use-scroll-follow.ts";
import { locateResponseAnnotation } from "./response-selection.ts";
import {
  captureLiveReadingAnchor,
  liveAnchorFromPosition,
  measureLiveReadingAnchorDelta,
  type LiveReadingAnchor,
} from "./reading-anchor.ts";
export type { ViewportMetrics } from "./use-scroll-follow.ts";

/** Scroll geometry attributed against the last acknowledged position. */
export interface ViewportScroll {
  readonly metrics: ViewportMetrics;
  readonly movedByReader: boolean;
  readonly towardStart: boolean;
}

/** Actual clamped scroll result, including any known semantic anchor and turn. */
export interface ViewportLanding {
  readonly metrics: ViewportMetrics;
  readonly position: ChatScrollPosition | null;
  readonly turn: number | null;
  /** True when the requested target exceeded `metrics.floor` and was clamped to the current floor. */
  readonly clampedBottom?: boolean;
  /** True when `restore()` could not find a visible semantic anchor in the current DOM. */
  readonly anchorMissing?: boolean;
}

interface ViewportEvents {
  scroll: (event: ViewportScroll) => void;
  scrollEnd: () => void;
  resize: (widthChanged: boolean) => void;
  interact: () => void;
  olderIntent: () => void;
  beforeDetach?: () => void;
  tailSettled?: (metrics: ViewportMetrics) => void;
}

interface ViewportElements {
  readonly list: HTMLElement;
  readonly column: HTMLElement;
  readonly scroller: HTMLElement;
  readonly composer: HTMLElement | null;
}

interface PagingPosition {
  readonly row: HTMLElement;
  readonly position: ChatScrollPosition;
  readonly originScrollTop: number;
  readonly group: {
    readonly body: HTMLElement;
    readonly content: HTMLElement;
    readonly top: number;
  } | null;
}

interface PrependGuard {
  readonly preTop: number;
  expectedTop: number;
  readonly delta: number;
  readonly anchorKey: string | null;
  anchorRow: HTMLElement | null;
  anchorTop: number | null;
  minExpiresAt: number;
  readonly maxExpiresAt: number;
  recoveredTop: number | null;
  frameId: number | null;
  remainingFrames: number;
}

const READING_INTENTS = [
  "wheel",
  "touchstart",
  "touchmove",
  "touchend",
  "touchcancel",
  "pointerdown",
  "keydown",
  "beforematch",
] as const;
const SCROLL_KEYS = new Set(["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "]);
const WIDTH_RESIZE_LOCK_MS = 450;
const LIVE_ANCHOR_DEBOUNCE_MS = 60;
const READER_INTENT_LEASE_MS = 800;
const PREPEND_GUARD_MIN_MS = 300;
const PREPEND_GUARD_MAX_MS = 1000;
const PREPEND_GUARD_MIN_FRAMES = 6;
const PREPEND_GUARD_DOWNWARD_RELEASE_PX = 24;
const UPWARD_GESTURE_BUDGET_TTL_MS = 120;
const TOUCH_REVERSE_JITTER_PX = 20;
const TOP_REBOUND_MAX_TOP_PX = 240;
const TOP_REBOUND_MAX_DELTA_PX = 64;
const CHAT_FIRST_VISIBLE_ATTR = "data-chat-first-visible";
const CHAT_FIND_EXPANDED_ATTR = "data-chat-find-expanded";
const CHAT_WIDE_TABLE_ATTR = "data-chat-wide-table";

/**
 * Per-scrollport width cache so switching threads inside the resident
 * `[data-conversation-scroll]` seeds `--dsh-chat-viewport-width` without
 * forcing a synchronous `clientWidth` layout read during mount.
 */
const lastViewportWidthByScroller = new WeakMap<HTMLElement, number>();
const lastFirstVisibleByColumn = new WeakMap<Element, Element>();
const wideTableCountsBySeat = new WeakMap<Element, number>();

/**
 * Mark enclosing `[data-chat-flow-key]` seats with `data-chat-wide-table` so
 * `ChatView.module.css` keeps `content-visibility: visible` (no implicit paint
 * containment) while any `.md-table-wide` breakout table is mounted inside.
 */
export function retainWideTableFlowExemption(element: HTMLElement): () => void {
  const seats: Element[] = [];
  if (typeof element.closest === "function") {
    let cursor: Element | null = element;
    while (cursor !== null) {
      const seat = cursor.closest("[data-chat-flow-key]");
      if (seat === null) break;
      seats.push(seat);
      cursor = seat.parentElement;
    }
  }
  for (const seat of seats) {
    const next = (wideTableCountsBySeat.get(seat) ?? 0) + 1;
    wideTableCountsBySeat.set(seat, next);
    if (next === 1) seat.setAttribute(CHAT_WIDE_TABLE_ATTR, "");
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    for (const seat of seats) {
      const remaining = (wideTableCountsBySeat.get(seat) ?? 0) - 1;
      if (remaining <= 0) {
        wideTableCountsBySeat.delete(seat);
        seat.removeAttribute(CHAT_WIDE_TABLE_ATTR);
      } else {
        wideTableCountsBySeat.set(seat, remaining);
      }
    }
  };
}

function isSkippedColumnChild(element: Element): boolean {
  if (element.hasAttribute("hidden")) return true;
  if (element.hasAttribute("data-chat-empty")) return true;
  if (element.hasAttribute("data-chat-flow-key") && element.firstChild === null) return true;
  return false;
}

/**
 * Mark the first visible direct child of `[data-chat-flow]` when leading
 * siblings are hidden or empty, replacing the O(N) `:nth-child(1 of ...)`
 * selector with O(1) attribute matching and exact visual spacing parity.
 */
const DOCUMENT_POSITION_FOLLOWING = 4;

export function syncFirstVisibleColumnChild(column: Element | null, changed?: Element): void {
  if (column == null) return;
  const prev = lastFirstVisibleByColumn.get(column) ?? null;
  // Seat updates after the marked row cannot affect it. Structural commits still scan in full.
  if (
    changed !== undefined &&
    prev?.parentElement === column &&
    !isSkippedColumnChild(prev) &&
    (prev.compareDocumentPosition(changed) & DOCUMENT_POSITION_FOLLOWING) !== 0
  ) {
    return;
  }
  let firstVisible: Element | null = null;
  let sawSkippedBefore = false;
  for (let child = column.firstElementChild; child != null; child = child.nextElementSibling) {
    if (isSkippedColumnChild(child)) {
      sawSkippedBefore = true;
      continue;
    }
    firstVisible = child;
    break;
  }
  const target = sawSkippedBefore ? firstVisible : null;
  if (prev === target) return;
  if (prev !== null) {
    prev.removeAttribute(CHAT_FIRST_VISIBLE_ATTR);
    lastFirstVisibleByColumn.delete(column);
  }
  if (target !== null) {
    target.setAttribute(CHAT_FIRST_VISIBLE_ATTR, "");
    lastFirstVisibleByColumn.set(column, target);
  }
}

/** Owns one Chat scrollport's DOM operations, event listeners, and size observer. */
export class ChatViewport {
  private elements: ViewportElements | null = null;
  private observer: ResizeObserver | null = null;
  private events: ViewportEvents | null = null;
  private turns: ReturnType<ChatSnapshot["navigation"]["items"]> = [];
  private observation: { top: number; floor: number | null; landing: ViewportLanding | null } = {
    top: 0,
    floor: null,
    landing: null,
  };
  private paging: PagingPosition | null = null;
  private prependGuard: PrependGuard | null = null;
  private touchY: number | null = null;
  private touchDownwardAccum = 0;
  private upwardGestureBudget = 0;
  private upwardGestureBudgetExpiresAt = 0;
  private viewportWidth: number | null = null;
  private wideTables = new Set<HTMLElement>();
  private lastLayoutWidth: {
    readonly column: number;
    readonly scroller: number;
    readonly list: number;
  } | null = null;
  private liveAnchor: LiveReadingAnchor | null = null;
  private widthResizeLock: { readonly anchor: LiveReadingAnchor; expiresAt: number } | null = null;
  private liveAnchorTimer: number | null = null;
  /** Per-element overflow-y scrollability cache, cleared on resize/detach. */
  private overflowScrollable = new WeakMap<HTMLElement, boolean>();
  /** Per-target scrollable ancestor chain cache to avoid repeated getComputedStyle walks on wheel/touchmove. */
  private scrollableAncestorsCache: {
    readonly target: Element;
    readonly scroller: HTMLElement;
    readonly ancestors: readonly HTMLElement[];
  } | null = null;
  private readerIntentActive = false;
  private readerIntentDeadline = 0;
  private scrollbarDragActive = false;
  private tailSettleFrame: number | null = null;
  private tailSettleRemaining = 0;
  private tailSettleDeadline = 0;
  private anchorSettleFrame: number | null = null;
  private findListenerAttached = false;

  /**
   * Bind to the containing scrollport and observe content and viewport sizes.
   * @param list - Chat root inside an optional shared conversation scrollport.
   * @param column - ordered outer Node/Group boxes; its size changes invalidate cached landings.
   */
  attach(list: HTMLElement, column: HTMLElement): void {
    this.detach();
    const scroller = list.closest<HTMLElement>("[data-conversation-scroll]") ?? list;
    const composer = scroller.querySelector<HTMLElement>("[data-composer-seat]");
    const elements = { list, column, scroller, composer };
    this.elements = elements;
    const canObserve = typeof ResizeObserver !== "undefined";
    const cachedWidth = canObserve ? lastViewportWidthByScroller.get(scroller) : undefined;
    if (cachedWidth !== undefined && cachedWidth > 0) {
      this.applyViewportWidth(cachedWidth);
    } else {
      this.syncViewportWidth();
    }
    scroller.addEventListener("scroll", this.onScroll, { passive: true });
    scroller.addEventListener("scrollend", this.onScrollEnd, { passive: true, capture: true });
    for (const type of READING_INTENTS)
      scroller.addEventListener(type, this.onIntent, { passive: true, capture: true });
    if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
      window.addEventListener("keydown", this.onWindowFindKeyDown, true);
      this.findListenerAttached = true;
    }
    syncFirstVisibleColumnChild(column);
    if (canObserve) {
      this.lastLayoutWidth = null;
      this.observer = new ResizeObserver(() => {
        if (this.elements !== elements) return;
        this.clearScrollableAncestorCache();
        const widthChanged = this.recordLayoutWidths();
        if (widthChanged) {
          this.cancelTailSettle();
          this.cancelAnchorSettle();
        }
        this.invalidate();
        this.events?.resize(widthChanged);
      });
      this.observer.observe(column);
      this.observer.observe(scroller);
      if (list !== scroller) this.observer.observe(list);
      if (composer !== null) this.observer.observe(composer);
    } else {
      this.lastLayoutWidth = {
        column: column.clientWidth,
        scroller: scroller.clientWidth,
        list: this.viewportWidth ?? 0,
      };
    }
  }

  /** Disconnect DOM resources and clear observations for the detached view. */
  detach(): void {
    if (this.elements !== null) {
      this.events?.beforeDetach?.();
    }
    this.stopPreserving();
    this.clearPrependGuard();
    this.clearLiveAnchorTimer();
    this.cancelTailSettle();
    this.endScrollbarDrag(false);
    this.cancelAnchorSettle();
    this.widthResizeLock = null;
    this.liveAnchor = null;
    this.readerIntentActive = false;
    this.readerIntentDeadline = 0;
    for (const table of this.wideTables) {
      table.style.removeProperty("--dsh-chat-viewport-width");
    }
    this.elements?.scroller.removeAttribute?.("data-chat-following-tail");
    this.elements?.list.removeAttribute?.(CHAT_FIND_EXPANDED_ATTR);
    if (
      this.findListenerAttached &&
      typeof window !== "undefined" &&
      typeof window.removeEventListener === "function"
    ) {
      window.removeEventListener("keydown", this.onWindowFindKeyDown, true);
    }
    this.findListenerAttached = false;
    this.elements?.scroller.removeEventListener("scroll", this.onScroll);
    this.elements?.scroller.removeEventListener("scrollend", this.onScrollEnd, true);
    for (const type of READING_INTENTS)
      this.elements?.scroller.removeEventListener(type, this.onIntent, true);
    this.observer?.disconnect();
    this.observer = null;
    this.elements = null;
    this.events = null;
    this.turns = [];
    this.touchY = null;
    this.touchDownwardAccum = 0;
    this.upwardGestureBudget = 0;
    this.upwardGestureBudgetExpiresAt = 0;
    this.viewportWidth = null;
    this.lastLayoutWidth = null;
    this.clearScrollableAncestorCache();
    this.observation = { top: 0, floor: null, landing: null };
  }

  private clearScrollableAncestorCache(): void {
    this.scrollableAncestorsCache = null;
    this.overflowScrollable = new WeakMap();
  }

  private isOverflowYScrollable(node: HTMLElement): boolean {
    const cached = this.overflowScrollable.get(node);
    if (cached !== undefined) return cached;
    const scrollable = /auto|scroll/.test(getComputedStyle(node).overflowY);
    this.overflowScrollable.set(node, scrollable);
    return scrollable;
  }

  private scrollableAncestorsFor(target: Element, scroller: HTMLElement): readonly HTMLElement[] {
    const cached = this.scrollableAncestorsCache;
    if (cached !== null && cached.target === target && cached.scroller === scroller) {
      let valid = true;
      for (let i = 0; i < cached.ancestors.length; i += 1) {
        if (!cached.ancestors[i]!.isConnected) {
          valid = false;
          break;
        }
      }
      if (valid) return cached.ancestors;
    }
    const ancestors: HTMLElement[] = [];
    for (
      let node: Element | null = target;
      node !== null && node !== scroller;
      node = node.parentElement
    ) {
      if (node instanceof HTMLElement && this.isOverflowYScrollable(node)) {
        ancestors.push(node);
      }
    }
    this.scrollableAncestorsCache = { target, scroller, ancestors };
    return ancestors;
  }

  /**
   * Subscribe one `.md-table-wide` element to direct `--dsh-chat-viewport-width`
   * updates so scrollport resizes do not invalidate unrelated transcript subtrees.
   */
  readonly registerWideTable = (element: HTMLElement): (() => void) => {
    this.wideTables.add(element);
    const releaseFlowExemption = retainWideTableFlowExemption(element);
    if (this.viewportWidth !== null) {
      const next = `${this.viewportWidth}px`;
      if (element.style.getPropertyValue("--dsh-chat-viewport-width") !== next) {
        element.style.setProperty("--dsh-chat-viewport-width", next);
      }
    }
    return () => {
      releaseFlowExemption();
      this.wideTables.delete(element);
      element.style.removeProperty("--dsh-chat-viewport-width");
    };
  };

  private applyViewportWidth(width: number): void {
    const elements = this.elements;
    if (elements === null || width <= 0) return;
    lastViewportWidthByScroller.set(elements.scroller, width);
    if (width !== this.viewportWidth) {
      this.viewportWidth = width;
      const next = `${width}px`;
      for (const table of this.wideTables) {
        if (table.style.getPropertyValue("--dsh-chat-viewport-width") !== next) {
          table.style.setProperty("--dsh-chat-viewport-width", next);
        }
      }
    }
  }

  private syncViewportWidth(): void {
    const list = this.elements?.list;
    if (list === undefined) return;
    const width = list.clientWidth;
    if (width > 0) {
      this.applyViewportWidth(width);
    }
  }

  /**
   * Connect business policy without changing DOM listener ownership.
   * @param events - business handlers for scroll and layout changes.
   * @returns a disposer that disconnects only these handlers.
   */
  connect(events: ViewportEvents): () => void {
    this.events = events;
    return () => {
      if (this.events === events) this.events = null;
    };
  }

  /**
   * Adopt the loaded turn anchors without querying the DOM.
   * @param turns - ordered loaded turns from the committed Chat snapshot.
   */
  updateTurns(turns: ReturnType<ChatSnapshot["navigation"]["items"]>): void {
    this.turns = turns;
  }

  /**
   * Resolve the tail from the committed turn index.
   * @returns the latest loaded turn, or null for an empty window.
   */
  get latestTurn(): number | null {
    return this.turns.at(-1)?.turn ?? null;
  }

  /** Mirror tail-following state directly on the scrollport to avoid `:has()` invalidations. */
  setFollowingTailAttr(active: boolean): void {
    const scroller = this.elements?.scroller;
    if (scroller === undefined || typeof scroller.hasAttribute !== "function") return;
    if (active) {
      if (!scroller.hasAttribute("data-chat-following-tail")) {
        scroller.setAttribute("data-chat-following-tail", "");
      }
    } else if (scroller.hasAttribute("data-chat-following-tail")) {
      scroller.removeAttribute("data-chat-following-tail");
    }
  }

  /** Lift `content-visibility: auto` synchronously for exact browser Find-in-Page jumps. */
  expandForFind(): void {
    const list = this.elements?.list;
    if (list === undefined || typeof list.setAttribute !== "function") return;
    if (!list.hasAttribute?.(CHAT_FIND_EXPANDED_ATTR)) {
      list.setAttribute(CHAT_FIND_EXPANDED_ATTR, "");
    }
  }

  private readonly onWindowFindKeyDown = (event: KeyboardEvent): void => {
    if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === "f") {
      this.expandForFind();
    }
  };

  private cancelAnchorSettle(): void {
    if (this.anchorSettleFrame !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(this.anchorSettleFrame);
    }
    this.anchorSettleFrame = null;
  }

  /**
   * Re-align a restored or navigated anchor row on the next 1–2 frames once
   * off-screen `content-visibility: auto` neighbors brought into view finish
   * resolving their true intrinsic heights.
   */
  private armAnchorSettle(row: HTMLElement, offset: number, remainingFrames = 2): void {
    this.cancelAnchorSettle();
    if (typeof requestAnimationFrame !== "function" || remainingFrames <= 0) return;
    let remaining = remainingFrames;
    const step = (): void => {
      this.anchorSettleFrame = null;
      const elements = this.elements;
      if (
        elements === null ||
        row.isConnected === false ||
        this.hasActiveReaderIntent() ||
        this.hasActiveWidthResizeLock() ||
        this.paging !== null
      ) {
        return;
      }
      const metrics = this.metrics();
      if (metrics === null) return;
      const scrollerTop = elements.scroller.getBoundingClientRect().top;
      const actualTop = row.getBoundingClientRect().top - scrollerTop;
      const drift = actualTop - offset;
      if (Math.abs(drift) > 1) {
        const nextTop = Math.max(0, Math.min(metrics.floor, metrics.top + drift));
        if (Math.abs(nextTop - metrics.top) > 0.5) {
          elements.scroller.scrollTop = nextTop;
          this.observation = { top: nextTop, floor: metrics.floor, landing: null };
          this.captureLiveAnchor();
        }
      }
      remaining -= 1;
      if (remaining > 0) {
        this.anchorSettleFrame = requestAnimationFrame(step);
      }
    };
    this.anchorSettleFrame = requestAnimationFrame(step);
  }

  /** Discard geometry-dependent landing knowledge while retaining scroll attribution. */
  invalidate(): void {
    this.observation.landing = null;
  }

  /**
   * Accept a sampled reader position without retaining a known landing.
   * @param metrics - settled reader position used as the next attribution baseline.
   */
  acknowledge(metrics: ViewportMetrics): void {
    this.observation = { top: metrics.top, floor: metrics.floor, landing: null };
  }

  private hasActiveReaderIntent(): boolean {
    if (this.scrollbarDragActive) return true;
    if (!this.readerIntentActive) return false;
    if (this.now() > this.readerIntentDeadline) {
      this.readerIntentActive = false;
      this.readerIntentDeadline = 0;
      return false;
    }
    return true;
  }

  private markReaderIntent(): void {
    this.readerIntentActive = true;
    this.readerIntentDeadline = this.now() + READER_INTENT_LEASE_MS;
  }

  private beginScrollbarDrag(): void {
    if (this.scrollbarDragActive) return;
    this.scrollbarDragActive = true;
    if (typeof window === "undefined") return;
    window.addEventListener("pointerup", this.onScrollbarDragEnd, true);
    window.addEventListener("pointercancel", this.onScrollbarDragEnd, true);
    window.addEventListener("mouseup", this.onScrollbarDragEnd, true);
    window.addEventListener("blur", this.onScrollbarDragEnd);
    window.addEventListener("pointermove", this.onScrollbarPointerMove, true);
  }

  private endScrollbarDrag(extendLease = true): void {
    if (!this.scrollbarDragActive) return;
    this.scrollbarDragActive = false;
    if (extendLease) {
      this.markReaderIntent();
    }
    if (typeof window !== "undefined") {
      window.removeEventListener("pointerup", this.onScrollbarDragEnd, true);
      window.removeEventListener("pointercancel", this.onScrollbarDragEnd, true);
      window.removeEventListener("mouseup", this.onScrollbarDragEnd, true);
      window.removeEventListener("blur", this.onScrollbarDragEnd);
      window.removeEventListener("pointermove", this.onScrollbarPointerMove, true);
    }
  }

  private readonly onScrollbarDragEnd = (): void => {
    this.endScrollbarDrag(true);
  };

  private readonly onScrollbarPointerMove = (event: Event): void => {
    if ("buttons" in event && (event as PointerEvent).buttons === 0) {
      this.endScrollbarDrag(true);
    }
  };

  /** Cancel any in-flight multi-frame bottom-settle guard immediately. */
  cancelTailSettle(): void {
    if (this.tailSettleFrame !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(this.tailSettleFrame);
    }
    this.tailSettleFrame = null;
    this.tailSettleRemaining = 0;
    this.tailSettleDeadline = 0;
  }

  /**
   * Re-pin to the true floor across a short settling window after `scrollToBottom`
   * so asynchronous height growth (images, code blocks, collapsible bubbles) does
   * not leave a tail-following view stranded short of the bottom on 60–120Hz displays.
   * Yields immediately on any reader intent, explicit jump, width resize lock, or
   * upward scroll movement.
   */
  private armTailPin(follow: ScrollFollow, settleFrames = 4, maxDurationMs = 350): void {
    this.cancelTailSettle();
    if (typeof requestAnimationFrame !== "function" || settleFrames <= 0) return;
    this.tailSettleRemaining = settleFrames;
    this.tailSettleDeadline = maxDurationMs > 0 ? this.now() + maxDurationMs : 0;
    const step = (): void => {
      this.tailSettleFrame = null;
      if (
        this.elements === null ||
        this.elements.scroller.isConnected === false ||
        !follow.active ||
        this.hasActiveReaderIntent() ||
        this.hasActiveWidthResizeLock() ||
        this.paging !== null
      ) {
        this.tailSettleRemaining = 0;
        this.tailSettleDeadline = 0;
        return;
      }
      const scroller = this.elements.scroller;
      const metrics = scrollMetrics(scroller);
      if (metrics.top < this.observation.top - 0.5) {
        this.tailSettleRemaining = 0;
        this.tailSettleDeadline = 0;
        return;
      }
      if (metrics.floor - metrics.top > 1) {
        const landed = follow.jump(scroller, metrics, metrics.floor);
        this.observation = { top: landed.top, floor: landed.floor, landing: null };
        this.events?.tailSettled?.(landed);
      }
      if (this.tailSettleRemaining > 0) this.tailSettleRemaining -= 1;
      const withinWindow =
        this.tailSettleRemaining > 0 ||
        (this.tailSettleDeadline > 0 && this.now() < this.tailSettleDeadline);
      if (withinWindow) {
        this.tailSettleFrame = requestAnimationFrame(step);
      } else {
        this.tailSettleDeadline = 0;
      }
    };
    this.tailSettleFrame = requestAnimationFrame(step);
  }

  /**
   * Compare the current scroll geometry with the last acknowledged position.
   * @returns current metrics and movement attribution, or null while detached.
   */
  readScroll(): ViewportScroll | null {
    const metrics = this.metrics();
    if (metrics === null) return null;
    const expectedTop = Math.min(this.observation.top, metrics.floor);
    const rawMoved = Math.abs(metrics.top - expectedTop) > 0.5;
    const rawTowardStart = metrics.top < expectedTop - 0.5;
    // A layout shrink-then-grow cycle can clamp `scrollTop` downward and then restore
    // or expand `floor` before the queued `scroll` event fires, with no user scroll input.
    const passiveShrinkGrowClamp =
      rawTowardStart &&
      this.observation.floor !== null &&
      Math.abs(metrics.floor - this.observation.floor) > 0.5 &&
      !this.hasActiveReaderIntent();
    // Asynchronous height growth (images, code blocks, overflow-anchor adjustments) can
    // shift `scrollTop` forward by up to the floor growth delta without any reader input.
    const passiveFloorGrowthShift =
      !rawTowardStart &&
      rawMoved &&
      this.observation.floor !== null &&
      metrics.floor > this.observation.floor + 0.5 &&
      metrics.top - expectedTop <= metrics.floor - this.observation.floor + 1 &&
      !this.hasActiveReaderIntent();
    const passiveLayoutShift = passiveShrinkGrowClamp || passiveFloorGrowthShift;
    return {
      metrics,
      movedByReader: rawMoved && !passiveLayoutShift,
      towardStart: rawTowardStart && !passiveShrinkGrowClamp,
    };
  }

  private metrics(): ViewportMetrics | null {
    const scroller = this.elements?.scroller;
    if (scroller === undefined) return null;
    return scrollMetrics(scroller);
  }

  private anchor(key: string, identity: "position" | "node" = "position"): HTMLElement | null {
    if (this.elements === null) return null;
    // Reading anchors name exact parts; Turn navigation names the original Node.
    let nodePart: HTMLElement | null = null;
    for (const row of this.elements.list.querySelectorAll<HTMLElement>(
      "[data-chat-anchor-key]:not([hidden]):not([hidden] *)",
    )) {
      if (
        row.dataset.chatAnchorKey === key ||
        (identity === "node" && row.dataset.chatNodeKey === key)
      )
        return row;
      if (nodePart === null && row.dataset.chatNodeKey === key) nodePart = row;
    }
    return nodePart;
  }

  /** Expose whether a layout width-resize anchor lock is still active. */
  hasActiveWidthResizeLock(): boolean {
    if (this.widthResizeLock === null) return false;
    if (this.now() > this.widthResizeLock.expiresAt) {
      this.widthResizeLock = null;
      return false;
    }
    return true;
  }

  /** Release any active width-resize anchor lock (e.g. on genuine user scroll intent). */
  clearWidthResizeLock(): void {
    this.widthResizeLock = null;
  }

  private clearLiveAnchorTimer(): void {
    if (this.liveAnchorTimer !== null) {
      window.clearTimeout(this.liveAnchorTimer);
      this.liveAnchorTimer = null;
    }
  }

  private scheduleLiveAnchorCapture(): void {
    this.clearLiveAnchorTimer();
    this.liveAnchorTimer = window.setTimeout(() => {
      this.liveAnchorTimer = null;
      this.captureLiveAnchor();
    }, LIVE_ANCHOR_DEBOUNCE_MS);
  }

  private hasLayoutWidthChanged(): boolean {
    const elements = this.elements;
    const prev = this.lastLayoutWidth;
    if (elements === null || prev === null) return false;
    const columnWidth = elements.column.clientWidth;
    const scrollerWidth = elements.scroller.clientWidth;
    const listWidth = elements.list.clientWidth;
    return (
      (prev.column > 0 && columnWidth > 0 && columnWidth !== prev.column) ||
      (prev.scroller > 0 && scrollerWidth > 0 && scrollerWidth !== prev.scroller) ||
      (prev.list > 0 && listWidth > 0 && listWidth !== prev.list)
    );
  }

  private recordLayoutWidths(): boolean {
    const elements = this.elements;
    if (elements === null) return false;
    // Batch all clientWidth reads before any style writes so lastLayoutWidth,
    // hasLayoutWidthChanged(), and --dsh-chat-viewport-width share the exact
    // same padding-box width without interleaved reflows.
    const columnWidth = elements.column.clientWidth;
    const scrollerWidth = elements.scroller.clientWidth;
    const listWidth = elements.list.clientWidth;
    if (listWidth > 0) {
      this.applyViewportWidth(listWidth);
    }
    const prev = this.lastLayoutWidth;
    const widthChanged =
      prev !== null &&
      ((prev.column > 0 && columnWidth > 0 && columnWidth !== prev.column) ||
        (prev.scroller > 0 && scrollerWidth > 0 && scrollerWidth !== prev.scroller) ||
        (prev.list > 0 && listWidth > 0 && listWidth !== prev.list));
    if (columnWidth > 0 || scrollerWidth > 0 || listWidth > 0) {
      this.lastLayoutWidth = {
        column: columnWidth,
        scroller: scrollerWidth,
        list: listWidth,
      };
    }
    return widthChanged;
  }

  /**
   * Capture visible transcript content, excluding Turn controls that relocate when history expands.
   * Also refreshes the fine-grained live reading anchor used across layout width changes.
   * @returns a visible semantic anchor, or null when no anchor can be resolved.
   */
  capturePosition(): ChatScrollPosition | null {
    return this.captureLiveAnchor()?.fallback ?? null;
  }

  /** Capture and retain the fine-grained visible block/text-line reading anchor. */
  captureLiveAnchor(): LiveReadingAnchor | null {
    const elements = this.elements;
    if (elements === null) return null;
    const { list, scroller, composer } = elements;
    const viewport = scroller.getBoundingClientRect();
    const bottom = composer?.getBoundingClientRect().top ?? viewport.bottom;
    let anchor: HTMLElement | null = null;
    if (typeof document.elementsFromPoint === "function" && bottom > viewport.top) {
      const content = list.getBoundingClientRect();
      const left = Math.max(viewport.left, content.left);
      const right = Math.min(viewport.right, content.right);
      for (const element of document.elementsFromPoint(
        left + Math.max(0, right - left) / 2,
        viewport.top + 1,
      )) {
        const row =
          element instanceof HTMLElement
            ? element.closest<HTMLElement>("[data-chat-anchor-key]")
            : null;
        if (row !== null && row.dataset.chatFlowKind !== "turn-process" && list.contains(row)) {
          // An open group's header stays put while older members enter above its body content.
          anchor =
            row.dataset.chatGroupKey === undefined
              ? row
              : (row.querySelector<HTMLElement>(
                  "[data-step-process-content] > [data-chat-anchor-key]:not(:empty):not([hidden]):not([hidden] *)",
                ) ?? row);
          break;
        }
      }
    }
    if (anchor === null) {
      const rows = list.querySelectorAll<HTMLElement>(
        '[data-chat-flow-key]:not([data-chat-group-key]):not([data-chat-flow-kind="turn-process"])' +
          ":not(:empty):not([hidden]):not([hidden] *)",
      );
      let low = 0;
      let high = rows.length;
      while (low < high) {
        const middle = (low + high) >>> 1;
        if (rows.item(middle).getBoundingClientRect().bottom > viewport.top) high = middle;
        else low = middle + 1;
      }
      const row = rows[low];
      anchor =
        row !== undefined && row.getBoundingClientRect().top < bottom ? row : (rows[0] ?? null);
    }
    const key = anchor?.dataset.chatAnchorKey;
    if (anchor === null || key === undefined) return null;
    const fallback: ChatScrollPosition = {
      anchorKey: key,
      anchorTop: anchor.getBoundingClientRect().top - viewport.top,
      scrollTop: scroller.scrollTop,
    };
    const live = captureLiveReadingAnchor(scroller, anchor, fallback, bottom);
    this.liveAnchor = live;
    return live;
  }

  /**
   * Approximate the active Turn by binary-searching outer Node/Group boxes.
   * Gaps retain the last visited Turn candidate, not necessarily the immediate predecessor.
   * A known landing bypasses measurement while its position is unchanged.
   * @param metrics - reusable scroll metrics; omitted callers request a fresh read.
   * @returns the Turn near the reading line, or null while detached or empty.
   */
  readVisibleTurn(metrics = this.metrics()): number | null {
    const knownTurn = this.observation.landing?.turn;
    if (knownTurn != null && metrics?.top === this.observation.top) return knownTurn;
    const elements = this.elements;
    const first = this.turns[0];
    if (elements === null || metrics === null || first === undefined) return null;
    const line = elements.scroller.getBoundingClientRect().top + Math.min(96, metrics.height * 0.2);
    const rows = elements.column.children;
    let low = 0;
    let high = rows.length;
    let reading = first.turn;
    while (low < high) {
      const middle = (low + high) >>> 1;
      const row = rows[middle] as Element;
      if (row.getBoundingClientRect().top > line) high = middle;
      else {
        const value = row.getAttribute("data-chat-turn");
        const turn = value === null ? NaN : Number(value);
        if (Number.isSafeInteger(turn)) reading = turn;
        low = middle + 1;
      }
    }
    return reading;
  }

  /**
   * Align a known loaded turn and return its actual clamped position.
   * A split Node anchor selects its first visible part.
   * @param turn - loaded turn to align below the scrollport's top edge.
   * @returns the actual landing, or null when its anchor is unavailable.
   */
  scrollToTurn(turn: number): ViewportLanding | null {
    this.cancelTailSettle();
    const item = this.turns.find((candidate) => candidate.turn === turn);
    if (item === undefined) return null;
    const row = this.anchor(item.anchorKey, "node");
    return row === null ? null : this.align(row, 24, turn);
  }

  /**
   * Align the nearest available fallback for an unavailable turn anchor.
   * @param turn - minimum turn number for a mounted fallback row.
   * @returns the fallback landing, or null when no eligible row exists.
   */
  scrollToTurnAtOrAfter(turn: number): ViewportLanding | null {
    this.cancelTailSettle();
    if (this.elements === null) return null;
    for (const row of this.elements.list.querySelectorAll<HTMLElement>(
      "[data-chat-turn]:not([hidden]):not([hidden] *)",
    )) {
      const candidate = Number(row.dataset.chatTurn);
      if (Number.isSafeInteger(candidate) && candidate >= turn)
        return this.align(row, 24, candidate);
    }
    return null;
  }

  /** Align the first visible line of a rendered response annotation near the reading line. */
  scrollToResponseAnnotation(annotation: DraftResponseAnnotation): ViewportLanding | null {
    this.cancelTailSettle();
    const elements = this.elements;
    const anchor = annotation.anchor;
    if (elements === null || anchor === undefined) return null;
    const located = locateResponseAnnotation(elements.column, anchor, annotation.text);
    if (located === undefined) return null;
    const rect =
      Array.from(located.range.getClientRects()).find(
        (candidate) => candidate.width !== 0 || candidate.height !== 0,
      ) ??
      (() => {
        const fallback = located.range.getBoundingClientRect();
        return fallback.width === 0 && fallback.height === 0 ? undefined : fallback;
      })();
    const metrics = this.metrics();
    if (rect === undefined || metrics === null) return null;
    const viewportTop = elements.scroller.getBoundingClientRect().top;
    const anchorRow = located.host.closest<HTMLElement>("[data-chat-anchor-key]");
    const turnRow = located.host.closest<HTMLElement>("[data-chat-turn]");
    const turnValue = turnRow?.getAttribute("data-chat-turn");
    const turnNumber = turnValue === null || turnValue === undefined ? NaN : Number(turnValue);
    const turn = Number.isSafeInteger(turnNumber) ? turnNumber : null;
    const target = metrics.top + rect.top - viewportTop - metrics.height * 0.3;
    this.clearPrependGuard();
    this.clearLiveAnchorTimer();
    this.widthResizeLock = null;
    this.liveAnchor = null;
    const landing =
      anchorRow === null
        ? this.write(target, metrics, turn)
        : this.write(target, metrics, turn, {
            key: anchorRow.getAttribute("data-chat-anchor-key") ?? undefined,
            top: anchorRow.getBoundingClientRect().top - viewportTop,
          });
    if (landing !== null) this.captureLiveAnchor();
    return landing;
  }

  /**
   * Restore a semantic anchor with a raw-position fallback.
   * @param position - semantic scroll memory; raw top is used only if its row is absent.
   * @param deferRawFallback - when true, skip applying full-transcript `scrollTop` onto a
   *   sliced hydration DOM and report `anchorMissing: true` so the caller can expand first.
   * @returns the actual landing, or null while detached.
   */
  restore(position: ChatScrollPosition, deferRawFallback = false): ViewportLanding | null {
    this.cancelTailSettle();
    this.clearPrependGuard();
    this.clearLiveAnchorTimer();
    this.widthResizeLock = null;
    this.liveAnchor = null;
    const row = this.anchor(position.anchorKey);
    if (row !== null) {
      const landing = this.align(row, position.anchorTop, null);
      if (landing !== null) this.captureLiveAnchor();
      return landing;
    }
    const metrics = this.metrics();
    if (metrics === null) return null;
    if (deferRawFallback) {
      return { metrics, position: null, turn: null, anchorMissing: true };
    }
    const landing = this.write(position.scrollTop, metrics, null);
    if (landing !== null) this.captureLiveAnchor();
    return landing === null ? null : { ...landing, anchorMissing: true };
  }

  /**
   * Re-pin the active fine-grained reading anchor (falling back to the saved outer row,
   * or capturing the current position when `captureIfMissing` is requested for an
   * unsampled reader scroll) across layout width changes.
   */
  alignAnchor(
    fallbackPosition: ChatScrollPosition | null,
    captureIfMissing = false,
  ): ViewportLanding | null {
    this.cancelTailSettle();
    const elements = this.elements;
    if (elements === null) return null;
    this.clearLiveAnchorTimer();
    const activeLock = this.hasActiveWidthResizeLock() ? this.widthResizeLock : null;
    let anchor: LiveReadingAnchor | null = activeLock?.anchor ?? this.liveAnchor;
    if (anchor === null && captureIfMissing) {
      anchor = this.captureLiveAnchor();
    }
    if (anchor === null && fallbackPosition !== null) {
      anchor = liveAnchorFromPosition(fallbackPosition, this.anchor(fallbackPosition.anchorKey));
    }
    if (anchor === null) return null;

    this.widthResizeLock = { anchor, expiresAt: this.now() + WIDTH_RESIZE_LOCK_MS };
    this.liveAnchor = anchor;

    const metrics = this.metrics();
    if (metrics === null) return null;
    const fallbackRow = this.anchor(anchor.fallback.anchorKey);
    const delta = measureLiveReadingAnchorDelta(
      anchor,
      elements.list,
      elements.scroller,
      fallbackRow,
    );
    if (delta === null) return null;

    const target = Math.max(0, Math.min(metrics.floor, metrics.top + delta));
    const scrollerTop = elements.scroller.getBoundingClientRect().top;
    if (Math.abs(target - metrics.top) <= 0.5) {
      this.observation = { top: metrics.top, floor: metrics.floor, landing: null };
      return fallbackRow === null
        ? null
        : {
            metrics,
            turn: null,
            position: {
              anchorKey: anchor.fallback.anchorKey,
              anchorTop: fallbackRow.getBoundingClientRect().top - scrollerTop,
              scrollTop: metrics.top,
            },
          };
    }
    const fallbackRowTop =
      fallbackRow === null ? undefined : fallbackRow.getBoundingClientRect().top - scrollerTop;
    return this.write(
      metrics.top + delta,
      metrics,
      null,
      fallbackRowTop === undefined
        ? undefined
        : { key: anchor.fallback.anchorKey, top: fallbackRowTop },
    );
  }

  /** Retain the first eligible transcript seat in DOM order; selection reads no geometry. */
  beginPaging(): void {
    this.cancelTailSettle();
    this.stopPreserving();
    const row = this.elements?.list.querySelector<HTMLElement>(
      "[data-chat-paging-anchor]:not(:empty):not([hidden]):not([hidden] *)",
    );
    if (row != null) {
      this.retain(row);
      return;
    }
    const position = this.capturePosition();
    if (position === null) return;
    const fallbackRow = this.anchor(position.anchorKey);
    if (fallbackRow !== null) this.retain(fallbackRow, position);
  }

  /**
   * Retain one old row and its inner/outer offsets for paging and later content growth.
   * @param position - an explicit landing to retain; omitted callers capture the current reading position.
   */
  beginPreserving(position: ChatScrollPosition | null = this.capturePosition()): void {
    this.cancelTailSettle();
    this.stopPreserving();
    if (position === null) return;
    const row = this.anchor(position.anchorKey);
    if (row === null) return;
    this.retain(row, position);
  }

  private retain(
    row: HTMLElement,
    position?: ChatScrollPosition,
    groupTop?: number,
  ): PagingPosition | null {
    const elements = this.elements;
    const key = row.dataset.chatAnchorKey;
    if (elements === null || key === undefined) return null;
    const previous = this.paging?.group;
    if (previous != null) this.observer?.unobserve(previous.content);
    const top = row.getBoundingClientRect().top;
    const body = row.closest<HTMLElement>("[data-step-process-body]");
    const content = body?.querySelector<HTMLElement>("[data-step-process-content]");
    const group =
      body === null || content == null
        ? null
        : { body, content, top: groupTop ?? top - body.getBoundingClientRect().top };
    const retainedPosition = position ?? {
      anchorKey: key,
      anchorTop: top - elements.scroller.getBoundingClientRect().top,
      scrollTop: elements.scroller.scrollTop,
    };
    this.paging = {
      row,
      group,
      originScrollTop: Math.max(0, retainedPosition.scrollTop),
      position: retainedPosition,
    };
    if (group !== null) this.observer?.observe(group.content);
    return this.paging;
  }

  /** Release paging ownership and its content-size observation without clearing an active prepend guard. */
  stopPreserving(): void {
    const group = this.paging?.group;
    if (group != null) this.observer?.unobserve(group.content);
    this.paging = null;
  }

  private now(): number {
    return typeof performance !== "undefined" ? performance.now() : Date.now();
  }

  private isPrependGuardExpired(guard: PrependGuard): boolean {
    const now = this.now();
    if (now >= guard.maxExpiresAt) return true;
    return now >= guard.minExpiresAt && guard.remainingFrames <= 0;
  }

  private clearPrependGuard(): void {
    const guard = this.prependGuard;
    this.upwardGestureBudget = 0;
    this.upwardGestureBudgetExpiresAt = 0;
    if (guard === null) return;
    if (guard.frameId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(guard.frameId);
    }
    this.prependGuard = null;
  }

  private addUpwardGestureBudget(px: number): void {
    if (px <= 0) return;
    const now = this.now();
    const base = now <= this.upwardGestureBudgetExpiresAt ? this.upwardGestureBudget : 0;
    this.upwardGestureBudget = base + px;
    this.upwardGestureBudgetExpiresAt = now + UPWARD_GESTURE_BUDGET_TTL_MS;
  }

  private normalizeWheelDelta(event: WheelEvent): number {
    const raw = Math.abs(event.deltaY);
    if (event.deltaMode === 1) return raw * 40;
    if (event.deltaMode === 2) return raw * (this.elements?.scroller.clientHeight || 400);
    return raw;
  }

  private resolvePrependGuardAnchor(guard: PrependGuard): {
    readonly row: HTMLElement;
    readonly key: string | null;
    readonly anchorTop: number;
  } | null {
    const elements = this.elements;
    if (elements === null) return null;
    if (this.paging !== null && elements.list.contains(this.paging.row)) {
      return {
        row: this.paging.row,
        key: this.paging.position.anchorKey,
        anchorTop: this.paging.position.anchorTop,
      };
    }
    if (guard.anchorTop === null) return null;
    let row =
      guard.anchorRow !== null && elements.list.contains(guard.anchorRow) ? guard.anchorRow : null;
    if (row === null && guard.anchorKey !== null) {
      row = this.anchor(guard.anchorKey);
      guard.anchorRow = row;
    }
    if (row === null) return null;
    return { row, key: guard.anchorKey, anchorTop: guard.anchorTop };
  }

  private syncPrependGuardAfterUpwardScroll(guard: PrependGuard, metrics: ViewportMetrics): void {
    if (metrics.top <= guard.preTop - 16) {
      this.clearPrependGuard();
      return;
    }
    const elements = this.elements;
    guard.expectedTop = metrics.top;
    if (guard.recoveredTop !== null && Math.abs(metrics.top - guard.recoveredTop) > 16) {
      guard.recoveredTop = null;
    }
    if (elements === null) return;
    const anchor = this.resolvePrependGuardAnchor(guard);
    if (anchor !== null) {
      guard.anchorRow = anchor.row;
      guard.anchorTop =
        anchor.row.getBoundingClientRect().top - elements.scroller.getBoundingClientRect().top;
    }
  }

  private armPrependGuard(
    preTop: number,
    expectedTop: number,
    anchor?: { readonly row: HTMLElement; readonly key: string; readonly anchorTop: number },
  ): void {
    this.clearPrependGuard();
    const now = this.now();
    const guard: PrependGuard = {
      preTop,
      expectedTop,
      delta: expectedTop - preTop,
      anchorKey: anchor?.key ?? null,
      anchorRow: anchor?.row ?? null,
      anchorTop: anchor?.anchorTop ?? null,
      minExpiresAt: now + PREPEND_GUARD_MIN_MS,
      maxExpiresAt: now + PREPEND_GUARD_MAX_MS,
      recoveredTop: null,
      frameId: null,
      remainingFrames: 0,
    };
    this.prependGuard = guard;
    this.schedulePrependGuardFrames(guard, PREPEND_GUARD_MIN_FRAMES);
  }

  private schedulePrependGuardFrames(
    guard: PrependGuard,
    minFrames = PREPEND_GUARD_MIN_FRAMES,
  ): void {
    if (guard.frameId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(guard.frameId);
      guard.frameId = null;
    }
    if (typeof requestAnimationFrame !== "function") {
      guard.remainingFrames = 0;
      return;
    }
    guard.remainingFrames = Math.max(guard.remainingFrames, minFrames);
    const step = (): void => {
      if (this.prependGuard !== guard) return;
      guard.frameId = null;
      if (guard.remainingFrames > 0) {
        guard.remainingFrames -= 1;
      }
      const metrics = this.metrics();
      if (metrics !== null) {
        if (metrics.top > guard.expectedTop + PREPEND_GUARD_DOWNWARD_RELEASE_PX) {
          this.clearPrependGuard();
          return;
        }
        if (this.recoverStalePrependOverwrite(metrics) !== null) {
          return;
        }
        if (metrics.top < guard.expectedTop - 0.5) {
          this.syncPrependGuardAfterUpwardScroll(guard, metrics);
          if (this.prependGuard !== guard) return;
        }
      }
      if (this.isPrependGuardExpired(guard)) {
        this.clearPrependGuard();
        return;
      }
      guard.frameId = requestAnimationFrame(step);
    };
    guard.frameId = requestAnimationFrame(step);
  }

  /**
   * Expose retained paging ownership to navigation and resize policy.
   * @returns whether a paging row is retained for subsequent layout changes.
   */
  get preserving(): boolean {
    return this.paging !== null;
  }

  private isTopRebound(metrics: ViewportMetrics, paging: PagingPosition): boolean {
    return (
      metrics.top <= TOP_REBOUND_MAX_TOP_PX &&
      metrics.top - paging.originScrollTop <= TOP_REBOUND_MAX_DELTA_PX
    );
  }

  private refreshPagingPosition(metrics: ViewportMetrics, updateOrigin = true): void {
    const paging = this.paging;
    const elements = this.elements;
    if (paging === null || elements === null || !elements.list.contains(paging.row)) return;
    const top =
      paging.row.getBoundingClientRect().top - elements.scroller.getBoundingClientRect().top;
    this.paging = {
      ...paging,
      originScrollTop: updateOrigin ? Math.max(0, metrics.top) : paging.originScrollTop,
      position: {
        ...paging.position,
        anchorTop: top,
        scrollTop: metrics.top,
      },
    };
  }

  private isPagingDisplaced(metrics: ViewportMetrics): boolean {
    const paging = this.paging;
    const elements = this.elements;
    if (paging === null || elements === null || !elements.list.contains(paging.row)) return false;
    const scrollMoved =
      Math.abs(metrics.top - Math.min(paging.position.scrollTop, metrics.floor)) > 0.5;
    if (!scrollMoved) return false;
    const top =
      paging.row.getBoundingClientRect().top - elements.scroller.getBoundingClientRect().top;
    return Math.abs(top - paging.position.anchorTop) > 0.5;
  }

  /**
   * Compensate inner scrolling first, then the outer scrollport, within their actual scroll ranges.
   * An inner write pauses its bound follow controller so the reading anchor takes priority.
   * Releases paging ownership without writing if the reader already displaced the scrollport
   * without a matching upward document-space prepend.
   * @param allowDisplacedPrepend - when a history prepend just committed while reader inertia
   * shifted `scrollTop`, compensate by the exact document-space prepend delta instead of aborting.
   * @returns the actual landing, or null when no visible retained row remains or the reader moved.
   */
  preserve(allowDisplacedPrepend = false): ViewportLanding | null {
    let paging = this.paging;
    const elements = this.elements;
    if (paging === null || elements === null) return null;
    if (!elements.list.contains(paging.row)) {
      // Segmentation can remount the same semantic row under another group.
      const replacement = this.anchor(paging.position.anchorKey);
      if (replacement === null) {
        this.stopPreserving();
        return null;
      }
      paging = this.retain(replacement, paging.position, paging.group?.top);
      if (paging === null) return null;
    }
    const { row, group, position } = paging;
    if (row.closest("[hidden]") !== null || row.matches(":empty")) {
      this.stopPreserving();
      return null;
    }
    const preMetrics = this.metrics();
    if (preMetrics === null) return null;
    const recovered = this.recoverStalePrependOverwrite(preMetrics);
    if (recovered !== null) return recovered;
    const displaced = this.isPagingDisplaced(preMetrics);
    let displacedPrependDelta: number | null = null;
    if (displaced) {
      const currentTop =
        row.getBoundingClientRect().top - elements.scroller.getBoundingClientRect().top;
      const scrollDelta = preMetrics.top - position.scrollTop;
      const docDelta = preMetrics.top + currentTop - (position.scrollTop + position.anchorTop);
      if (!allowDisplacedPrepend) {
        if (docDelta <= 0.5) {
          this.refreshPagingPosition(preMetrics, scrollDelta <= 0.5 || preMetrics.top <= 0.5);
          return null;
        }
        this.stopPreserving();
        return null;
      }
      if (docDelta <= 0.5) {
        this.refreshPagingPosition(preMetrics, scrollDelta <= 0.5 || preMetrics.top <= 0.5);
        return null;
      }
      // When native overflow-anchor already shifted scrollTop forward, avoid applying the
      // absorbed portion a second time; only add any uncompensated document delta.
      if (scrollDelta <= 0.5) {
        displacedPrependDelta = docDelta;
      } else if (docDelta - scrollDelta <= Math.min(240, docDelta * 0.25)) {
        displacedPrependDelta = 0;
      } else {
        displacedPrependDelta = Math.max(0, docDelta - scrollDelta);
      }
    }
    if (group !== null && group.body.contains(row)) {
      const top = row.getBoundingClientRect().top - group.body.getBoundingClientRect().top;
      const metrics = scrollMetrics(group.body);
      const target = Math.max(0, Math.min(metrics.floor, metrics.top + top - group.top));
      if (metrics.top !== target) {
        const follow = ScrollFollow.forElement(group.body);
        if (follow === undefined) group.body.scrollTop = target;
        else {
          follow.jump(group.body, metrics, target);
          follow.setFollowing(false);
        }
      }
    }
    const metrics = this.metrics();
    if (metrics === null) return null;
    const top = row.getBoundingClientRect().top - elements.scroller.getBoundingClientRect().top;
    const target =
      displacedPrependDelta !== null
        ? metrics.top + displacedPrependDelta
        : metrics.top + top - position.anchorTop;
    const landing = this.write(target, metrics, null, { key: position.anchorKey, top });
    if (landing !== null && this.paging === paging) {
      this.paging = {
        ...paging,
        originScrollTop: Math.max(0, landing.metrics.top),
        position: {
          ...position,
          anchorTop: landing.position?.anchorTop ?? position.anchorTop,
          scrollTop: landing.metrics.top,
        },
      };
    }
    if (landing !== null) {
      const guardAnchorTop = landing.position?.anchorTop ?? position.anchorTop;
      if (allowDisplacedPrepend && landing.metrics.top - preMetrics.top > 50) {
        this.armPrependGuard(preMetrics.top, landing.metrics.top, {
          row,
          key: position.anchorKey,
          anchorTop: guardAnchorTop,
        });
      } else if (this.prependGuard !== null) {
        this.prependGuard.expectedTop = landing.metrics.top;
        this.prependGuard.anchorRow = row;
        this.prependGuard.anchorTop = guardAnchorTop;
      }
    }
    return landing;
  }

  /**
   * Align the scrollport with its current floor.
   * @param follow - independent follow intent and scrolling controller.
   * @returns the actual floor landing, or null while detached.
   */
  scrollToBottom(follow: ScrollFollow): ViewportLanding | null {
    this.cancelAnchorSettle();
    this.clearPrependGuard();
    this.clearLiveAnchorTimer();
    this.widthResizeLock = null;
    this.liveAnchor = null;
    const metrics = this.metrics();
    if (metrics === null || this.elements === null) return null;
    // WebKit can report a top beyond the floor during native rubber-band.
    // It is already at the tail; writing the floor would fight the rebound.
    const landing: ViewportLanding = {
      metrics:
        metrics.top > metrics.floor
          ? metrics
          : follow.toBottom(this.elements.scroller, metrics, "instant"),
      position: null,
      turn: this.latestTurn,
    };
    this.observation = { top: landing.metrics.top, floor: landing.metrics.floor, landing };
    if (!this.scrollbarDragActive && !this.hasActiveWidthResizeLock()) {
      this.armTailPin(follow, 4, 350);
    }
    return landing;
  }

  private align(row: HTMLElement, offset: number, turn: number | null): ViewportLanding | null {
    this.cancelTailSettle();
    this.cancelAnchorSettle();
    this.clearPrependGuard();
    this.clearLiveAnchorTimer();
    this.widthResizeLock = null;
    this.liveAnchor = null;
    const metrics = this.metrics();
    if (metrics === null || this.elements === null) return null;
    const top =
      row.getBoundingClientRect().top - this.elements.scroller.getBoundingClientRect().top;
    const landing = this.write(metrics.top + top - offset, metrics, turn, {
      key: row.dataset.chatAnchorKey,
      top,
    });
    if (landing !== null) {
      this.captureLiveAnchor();
      this.armAnchorSettle(row, offset);
    }
    return landing;
  }

  private write(
    target: number,
    metrics: ViewportMetrics,
    turn: number | null,
    anchor?: { key: string | undefined; top: number },
  ): ViewportLanding | null {
    this.cancelTailSettle();
    this.cancelAnchorSettle();
    if (this.elements === null) return null;
    // Preserve native top rubber-band overscroll when the target stays at or above the top edge.
    const preserveRubberBand = target <= 0 && metrics.top < 0;
    const top = Math.max(0, Math.min(metrics.floor, target));
    if (!preserveRubberBand && top !== metrics.top) this.elements.scroller.scrollTop = top;
    const actual = preserveRubberBand ? metrics.top : top;
    const clampedBottom = target > metrics.floor + 0.5;
    const landing: ViewportLanding = {
      metrics: { ...metrics, top: actual },
      turn,
      position:
        anchor?.key === undefined
          ? null
          : {
              anchorKey: anchor.key,
              anchorTop: anchor.top - (actual - metrics.top),
              scrollTop: actual,
            },
      ...(clampedBottom ? { clampedBottom: true } : {}),
    };
    this.observation = { top: actual, floor: metrics.floor, landing };
    return landing;
  }

  private recoverStalePrependOverwrite(metrics: ViewportMetrics): ViewportLanding | null {
    if (this.elements === null) return null;
    if (this.prependGuard !== null && this.isPrependGuardExpired(this.prependGuard)) {
      this.clearPrependGuard();
    }
    const guard = this.prependGuard;
    if (guard === null) return null;
    const drop = guard.expectedTop - metrics.top;
    const budget =
      drop > 0.5 && this.now() <= this.upwardGestureBudgetExpiresAt ? this.upwardGestureBudget : 0;
    const unexplainedDrop = Math.max(0, drop - budget);
    const staleLargeDrop =
      unexplainedDrop > Math.max(200, guard.delta * 0.5) &&
      metrics.top <= guard.preTop + Math.max(64, guard.delta * 0.25);
    const snappedBackToPreTop =
      unexplainedDrop > Math.max(40, guard.delta * 0.75) && metrics.top <= guard.preTop + 16;
    if (!staleLargeDrop && !snappedBackToPreTop) {
      if (drop > 0.5 && budget > 0) {
        const remaining = Math.max(0, budget - drop);
        this.upwardGestureBudget = remaining;
        if (remaining === 0) this.upwardGestureBudgetExpiresAt = 0;
      }
      return null;
    }
    this.upwardGestureBudget = 0;
    this.upwardGestureBudgetExpiresAt = 0;
    // WebKit's scrolling thread can briefly commit a pre-prepend offset after a main-thread jump.
    const anchor = this.resolvePrependGuardAnchor(guard);
    const rowTop =
      anchor === null
        ? null
        : anchor.row.getBoundingClientRect().top -
          this.elements.scroller.getBoundingClientRect().top;
    const restoredTop =
      anchor !== null && rowTop !== null
        ? metrics.top + rowTop - anchor.anchorTop
        : guard.expectedTop;
    const landing = this.write(
      restoredTop,
      metrics,
      this.observation.landing?.turn ?? null,
      anchor !== null && anchor.key !== null && rowTop !== null
        ? { key: anchor.key, top: rowTop }
        : undefined,
    );
    if (landing !== null) {
      guard.expectedTop = landing.metrics.top;
      guard.recoveredTop = landing.metrics.top;
      if (landing.position !== null) {
        guard.anchorTop = landing.position.anchorTop;
      }
      const paging = this.paging;
      if (paging !== null && anchor !== null && paging.row === anchor.row) {
        this.paging = {
          ...paging,
          originScrollTop: Math.max(0, landing.metrics.top),
          position: {
            ...paging.position,
            anchorTop: landing.position?.anchorTop ?? paging.position.anchorTop,
            scrollTop: landing.metrics.top,
          },
        };
      }
    } else {
      guard.recoveredTop = guard.expectedTop;
    }
    guard.minExpiresAt = Math.min(
      guard.maxExpiresAt,
      Math.max(guard.minExpiresAt, this.now() + PREPEND_GUARD_MIN_MS),
    );
    this.schedulePrependGuardFrames(guard, PREPEND_GUARD_MIN_FRAMES);
    return landing;
  }

  private readonly onScroll = (event: Event): void => {
    if (this.elements === null || event.target !== this.elements.scroller) return;
    if (this.prependGuard !== null && this.isPrependGuardExpired(this.prependGuard)) {
      this.clearPrependGuard();
    }
    const guard = this.prependGuard;
    if (guard !== null) {
      const metrics = this.metrics();
      if (metrics !== null) {
        if (metrics.top > guard.expectedTop + PREPEND_GUARD_DOWNWARD_RELEASE_PX) {
          this.clearPrependGuard();
        } else if (this.recoverStalePrependOverwrite(metrics) !== null) {
          return;
        }
      }
    }
    const widthChangedNow = this.hasLayoutWidthChanged();
    const lockActive = this.hasActiveWidthResizeLock();
    if (widthChangedNow) {
      this.cancelTailSettle();
      this.cancelAnchorSettle();
      this.recordLayoutWidths();
      const metrics = this.metrics();
      if (metrics !== null) {
        this.observation = { top: metrics.top, floor: metrics.floor, landing: null };
      }
      this.invalidate();
      this.events?.resize(true);
      return;
    }
    if (lockActive && this.widthResizeLock !== null) {
      this.cancelTailSettle();
      const metrics = this.metrics();
      if (metrics !== null) {
        const matchesExpectedTop =
          Math.abs(metrics.top - Math.min(this.observation.top, metrics.floor)) <= 2;
        const lockedAnchor = this.widthResizeLock.anchor;
        const anchorDelta = measureLiveReadingAnchorDelta(
          lockedAnchor,
          this.elements.list,
          this.elements.scroller,
          this.anchor(lockedAnchor.fallback.anchorKey),
        );
        const anchorHeld = anchorDelta !== null && Math.abs(anchorDelta) <= 2;
        if (matchesExpectedTop || anchorHeld) {
          this.observation = { top: metrics.top, floor: metrics.floor, landing: null };
          return;
        }
      }
      this.clearWidthResizeLock();
    }
    if (
      this.observation.landing !== null &&
      this.elements.scroller.scrollTop === this.observation.top
    )
      return;
    this.invalidate();
    if (this.hasActiveReaderIntent()) {
      this.readerIntentDeadline = this.now() + READER_INTENT_LEASE_MS;
    }
    // Reader motion stays reader-owned during paging, including touch inertia.
    // Content commits and ResizeObserver handle prepend compensation separately.
    const scroll = this.readScroll();
    if (scroll !== null) {
      if (scroll.towardStart) {
        this.cancelTailSettle();
      }
      if (scroll.movedByReader) {
        this.cancelAnchorSettle();
        this.liveAnchor = null;
        this.scheduleLiveAnchorCapture();
      }
      if (
        this.prependGuard !== null &&
        (!scroll.towardStart ||
          (this.prependGuard.recoveredTop !== null &&
            Math.abs(scroll.metrics.top - this.prependGuard.recoveredTop) <= 16))
      ) {
        this.refreshPagingPosition(scroll.metrics);
        this.observation = {
          top: scroll.metrics.top,
          floor: scroll.metrics.floor,
          landing: null,
        };
        return;
      }
      if (
        this.prependGuard !== null &&
        scroll.towardStart &&
        scroll.metrics.top < this.prependGuard.expectedTop - 0.5
      ) {
        this.syncPrependGuardAfterUpwardScroll(this.prependGuard, scroll.metrics);
      }
      if (this.paging !== null && this.isPagingDisplaced(scroll.metrics)) {
        if (scroll.towardStart || scroll.metrics.top <= 0.5) {
          this.refreshPagingPosition(scroll.metrics, true);
        } else if (this.isTopRebound(scroll.metrics, this.paging)) {
          this.refreshPagingPosition(scroll.metrics, false);
        } else {
          this.stopPreserving();
        }
      }
      this.events?.scroll(scroll);
    }
  };

  private readonly onScrollEnd = (event: Event): void => {
    if (event.target === this.elements?.scroller) {
      this.readerIntentActive = false;
      this.readerIntentDeadline = 0;
      this.events?.scrollEnd();
    } else if (
      event.target instanceof HTMLElement &&
      event.target.hasAttribute("data-step-process-body")
    ) {
      this.events?.scrollEnd();
    }
  };

  private readonly onIntent = (event: Event): void => {
    if (event.type === "touchend" || event.type === "touchcancel") {
      this.touchY = null;
      this.touchDownwardAccum = 0;
      this.scrollableAncestorsCache = null;
      return;
    }
    if (event.type === "beforematch") {
      this.cancelTailSettle();
      this.cancelAnchorSettle();
      this.expandForFind();
      this.markReaderIntent();
      this.clearWidthResizeLock();
      this.clearPrependGuard();
      if (this.paging !== null) {
        this.stopPreserving();
        this.events?.interact();
      }
      return;
    }
    const isWheel = typeof WheelEvent !== "undefined" && event instanceof WheelEvent;
    const isScrollbarPointerDown =
      event.type === "pointerdown" && event.target === this.elements?.scroller;
    if (event.type === "pointerdown" && !isScrollbarPointerDown && this.scrollbarDragActive) {
      this.endScrollbarDrag(false);
    }
    if (typeof Element !== "undefined" && event.target instanceof Element) {
      if (event.target.closest("[data-turn-navigation]")) return;
      if (
        !isWheel &&
        event.target.closest('[data-composer-seat], input, textarea, [contenteditable="true"]')
      )
        return;
    }
    if (isWheel && event.deltaY === 0) return;
    if (
      isWheel &&
      (this.paging !== null || this.prependGuard !== null) &&
      event.deltaMode === 0 &&
      event.deltaY > 0 &&
      event.deltaY < 4
    )
      return;
    if (
      event.type === "keydown" &&
      (typeof KeyboardEvent === "undefined" ||
        !(event instanceof KeyboardEvent) ||
        !SCROLL_KEYS.has(event.key))
    )
      return;
    let older = isWheel
      ? event.deltaY < 0
      : typeof KeyboardEvent !== "undefined" &&
        event instanceof KeyboardEvent &&
        (["ArrowUp", "PageUp", "Home"].includes(event.key) ||
          (event.key === " " && event.shiftKey));
    const isTouch =
      (typeof TouchEvent !== "undefined" && event instanceof TouchEvent) ||
      event.type === "touchstart" ||
      event.type === "touchmove";
    let touchMoveDeltaY = 0;
    if (isTouch) {
      const y = "touches" in event ? (event as TouchEvent).touches?.[0]?.clientY : undefined;
      // Direction is unknown at touchstart. Wait for touchmove before releasing
      // an in-flight paging anchor (touch pointerdown arrives even earlier).
      if (event.type === "touchstart" || y === undefined || this.touchY === null) {
        this.touchY = y ?? null;
        this.touchDownwardAccum = 0;
        if (event.type === "touchstart") {
          this.cancelTailSettle();
          this.cancelAnchorSettle();
          this.markReaderIntent();
        }
        return;
      }
      const deltaY = y - this.touchY;
      // Ignore horizontal movement or sub-2px finger tremor during upward drags.
      if (Math.abs(deltaY) < 2) return;
      this.touchY = y;
      if (deltaY > 0) {
        this.touchDownwardAccum = 0;
        touchMoveDeltaY = deltaY;
        older = true;
      } else {
        older = false;
        if (this.paging !== null || this.prependGuard !== null) {
          this.touchDownwardAccum += -deltaY;
          if (this.touchDownwardAccum < TOUCH_REVERSE_JITTER_PX) return;
        }
      }
    }
    if (
      typeof PointerEvent !== "undefined" &&
      event instanceof PointerEvent &&
      event.pointerType === "touch"
    )
      return;
    // Inner scrollports (tool/code panels and multi-line composer editors) own
    // gestures in directions where they still have remaining scroll room.
    if (
      typeof Element !== "undefined" &&
      event.target instanceof Element &&
      this.elements !== null
    ) {
      const ancestors = this.scrollableAncestorsFor(event.target, this.elements.scroller);
      for (let i = 0; i < ancestors.length; i += 1) {
        const node = ancestors[i]!;
        if (node.scrollHeight > node.clientHeight) {
          if (isWheel) {
            const canScrollUp = event.deltaY < 0 && node.scrollTop > 0;
            const canScrollDown =
              event.deltaY > 0 && node.scrollTop + node.clientHeight < node.scrollHeight - 1;
            if (canScrollUp || canScrollDown) return;
          } else if (older && node.scrollTop > 0) {
            older = false;
            break;
          }
        }
      }
    }
    if (
      isWheel ||
      event.type === "touchmove" ||
      event.type === "keydown" ||
      isScrollbarPointerDown
    ) {
      this.cancelTailSettle();
      this.cancelAnchorSettle();
      if (isScrollbarPointerDown) {
        this.beginScrollbarDrag();
      }
      this.markReaderIntent();
      this.clearWidthResizeLock();
    }
    // Keep an in-flight paging anchor while the reader continues upward toward
    // older messages; explicit keyboard navigation and non-paging gestures release the prepend guard.
    if (!older || event.type === "keydown") this.clearPrependGuard();
    if (this.paging !== null && !older) {
      this.stopPreserving();
      this.events?.interact();
    }
    if (older) {
      if ((isWheel || isTouch) && this.prependGuard !== null) {
        const metrics = this.metrics();
        if (metrics !== null && this.recoverStalePrependOverwrite(metrics) !== null) return;
        if (isWheel) {
          this.addUpwardGestureBudget(this.normalizeWheelDelta(event as WheelEvent));
        } else if (isTouch && touchMoveDeltaY > 0) {
          this.addUpwardGestureBudget(touchMoveDeltaY);
        }
      }
      this.events?.olderIntent();
    }
  };
}

/**
 * Bind viewport resource ownership to the component's layout lifetime.
 * @returns one viewport owner and the element refs attached for this mount.
 */
export function useChatViewport(): {
  viewport: ChatViewport;
  listRef: RefObject<HTMLDivElement | null>;
  columnRef: RefObject<HTMLDivElement | null>;
} {
  const listRef = useRef<HTMLDivElement | null>(null);
  const columnRef = useRef<HTMLDivElement | null>(null);
  const [viewport] = useState(() => new ChatViewport());
  useLayoutEffect(() => {
    if (listRef.current === null || columnRef.current === null) return;
    viewport.attach(listRef.current, columnRef.current);
    return () => {
      viewport.detach();
    };
  }, [viewport]);
  return { viewport, listRef, columnRef };
}
