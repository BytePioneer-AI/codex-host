/**
 * Pure geometry, velocity, target-classification, and lightweight DOM read helpers
 * for vertical bottom sheets and mobile modal cards.
 */
import { projectMomentum, rubberBand } from "./gesture-physics.ts";
import type { SpringCurveOptions } from "./gesture-spring.ts";
import { topModal } from "./useModalLayer.ts";

export const SHEET_CLAIM_THRESHOLD_PX = 8;
export const SHEET_VERTICAL_SLOPE_RATIO = 1.15;
export const SHEET_HSCROLL_SLOPE_RATIO = 1.5;
export const SHEET_VELOCITY_WINDOW_MS = 90;
export const SHEET_STALE_SAMPLE_MS = 80;
export const SHEET_EXIT_MS = 320;
export const SHEET_REDUCED_FADE_MS = 140;

export const SHEET_ENTER_SPRING: SpringCurveOptions = {
  omegaN: 21,
  zeta: 0.96,
  minSec: 0.18,
  maxSec: 0.38,
};
export const SHEET_SNAP_BACK_SPRING: SpringCurveOptions = {
  omegaN: 21,
  zeta: 0.86,
  minSec: 0.18,
  maxSec: 0.42,
};
export const SHEET_DISMISS_SPRING: SpringCurveOptions = {
  omegaN: 22,
  zeta: 0.96,
  minSec: 0.16,
  maxSec: 0.34,
};

export interface SheetDragSample {
  readonly offsetY: number;
  readonly time: number;
}

const RUBBER_BAND_CONSTANT = 0.55;

/** Rubber-band dimension scaled to sheet height so boundary resistance feels tight and consistent. */
function rubberBandDimension(sheetHeight: number): number {
  return Math.max(48, Math.min(sheetHeight * 0.25, 100));
}

/**
 * Map raw pointer delta (px) to visual sheet offset (px):
 * - 1:1 when pulling down on a dismissible sheet
 * - Progressive `rubberBand` damping when pulling upward past top rest
 * - Progressive `rubberBand` damping in both directions when non-dismissible
 */
export function mapSheetDragOffset(
  rawY: number,
  sheetHeight: number,
  dismissible: boolean,
): number {
  if (rawY === 0) return 0;
  const dim = rubberBandDimension(sheetHeight > 0 ? sheetHeight : 360);
  if (rawY < 0 || !dismissible) {
    return rubberBand(rawY, dim);
  }
  return rawY;
}

/**
 * Inverse of `mapSheetDragOffset` so catching a sheet mid-flight inside a rubber-banded
 * region resumes dragging from the exact live visual position with zero jump.
 */
export function invertSheetDragOffset(
  offsetY: number,
  sheetHeight: number,
  dismissible: boolean,
): number {
  if (offsetY === 0) return 0;
  if (offsetY > 0 && dismissible) return offsetY;
  const dim = rubberBandDimension(sheetHeight > 0 ? sheetHeight : 360);
  const abs = Math.min(Math.abs(offsetY), dim - 0.5);
  const rawAbs = (abs * dim) / (RUBBER_BAND_CONSTANT * (dim - abs));
  return Math.sign(offsetY) * rawAbs;
}

/** Scrim opacity (`0..1`) synced to sheet downward progress. */
export function computeSheetScrimOpacity(offsetY: number, travelDistance: number): number {
  if (offsetY <= 0) return 1;
  const dist = Math.max(1, travelDistance);
  const progress = Math.max(0, Math.min(1, 1 - offsetY / dist));
  return Math.round(progress * 1000) / 1000;
}

/** Compute release velocity in `px/ms` from recent drag samples, returning `0` if finger paused. */
export function computeReleaseVelocity(
  samples: readonly SheetDragSample[],
  releaseTime: number,
): number {
  if (samples.length < 2) return 0;
  const last = samples[samples.length - 1];
  if (last === undefined || releaseTime - last.time > SHEET_STALE_SAMPLE_MS) return 0;

  let first = samples[0]!;
  for (let i = samples.length - 2; i >= 0; i -= 1) {
    const candidate = samples[i]!;
    if (releaseTime - candidate.time <= SHEET_VELOCITY_WINDOW_MS) {
      first = candidate;
    } else {
      break;
    }
  }
  const dt = last.time - first.time;
  if (dt < 4) return 0;
  return (last.offsetY - first.offsetY) / dt;
}

export interface SheetDismissDecisionInput {
  readonly offsetY: number;
  readonly velocityPxPerMs: number;
  readonly sheetHeight: number;
  readonly dismissible: boolean;
}

/**
 * Decide whether releasing a sheet drag should dismiss or snap back using
 * `projectMomentum` (matching iOS exponential scroll deceleration).
 */
export function shouldDismissSheet({
  offsetY,
  velocityPxPerMs,
  sheetHeight,
  dismissible,
}: SheetDismissDecisionInput): boolean {
  if (!dismissible || offsetY <= 0) return false;
  const effectiveHeight = sheetHeight > 0 ? sheetHeight : 360;
  const threshold = Math.max(72, Math.min(effectiveHeight * 0.45, 220));
  return offsetY + projectMomentum(velocityPxPerMs) >= threshold;
}

export type SheetMoveDecision = "claim" | "cancel" | "wait";

export interface SheetMoveInput {
  readonly dx: number;
  readonly dy: number;
  /** True when touch began on handle or non-scrollable area; false when inside a vertical scroller at top. */
  readonly isDirect: boolean;
  /** True when touch began inside a horizontally scrollable element (e.g. code block or tab strip). */
  readonly hasHorizontalScroller: boolean;
}

/** Classify whether an unclaimed touch movement should claim the sheet drag, cancel to native scroll, or wait. */
export function classifySheetMove({
  dx,
  dy,
  isDirect,
  hasHorizontalScroller,
}: SheetMoveInput): SheetMoveDecision {
  const absX = Math.abs(dx);
  const absY = Math.abs(dy);
  const slopeRatio = hasHorizontalScroller ? SHEET_HSCROLL_SLOPE_RATIO : SHEET_VERTICAL_SLOPE_RATIO;

  // Inside scrollable content at scrollTop === 0, any upward movement scrolls the content.
  if (!isDirect && dy < -2) return "cancel";

  // Horizontal gestures (swipes, code-block horizontal scroll, carousels) always win.
  if (absX >= SHEET_CLAIM_THRESHOLD_PX && absY <= absX * slopeRatio) return "cancel";
  if (hasHorizontalScroller && absX > 4 && absX >= absY * 0.85) return "cancel";

  if (isDirect) {
    return absY >= SHEET_CLAIM_THRESHOLD_PX && absY > absX * slopeRatio ? "claim" : "wait";
  }
  return dy >= SHEET_CLAIM_THRESHOLD_PX && dy > absX * slopeRatio ? "claim" : "wait";
}

export type SheetScrollTakeoverDecision = "track" | "release" | "handoff";

export interface SheetScrollTakeoverInput {
  /** Cumulative movement from the original touch start. */
  readonly dx: number;
  readonly dy: number;
  /** Movement since the previous sample, used once content is back at the top. */
  readonly frameDx: number;
  readonly frameDy: number;
  /** `scrollTop` of each vertical scroller that was not at the top when the touch began. */
  readonly scrollTops: readonly number[];
  readonly hasHorizontalScroller: boolean;
}

/**
 * Touch began inside scrolled content. Keep native scrolling until every tracked
 * container is back at the top and the finger keeps moving down, then hand the
 * gesture to the sheet. Upward or horizontal movement stays with the browser.
 * A downward `claim` while still scrolled is `track`, not a handoff — the sheet
 * must not jump by the distance already spent scrolling.
 */
export function classifyScrolledContentTakeover({
  dx,
  dy,
  frameDx,
  frameDy,
  scrollTops,
  hasHorizontalScroller,
}: SheetScrollTakeoverInput): SheetScrollTakeoverDecision {
  const atTop = scrollTops.every((top) => top <= 1);
  if (!atTop) {
    const decision = classifySheetMove({ dx, dy, isDirect: false, hasHorizontalScroller });
    return decision === "cancel" ? "release" : "track";
  }
  const frameDecision = classifySheetMove({
    dx: frameDx,
    dy: frameDy,
    isDirect: false,
    hasHorizontalScroller,
  });
  if (frameDecision === "cancel") return "release";
  // Past the top and still pulling down: caller re-anchors at this sample.
  if (frameDy > 2) return "handoff";
  return "track";
}

/**
 * On iOS WKWebView, preempt UIScrollView overscroll bounce as soon as early downward
 * intent is unambiguous before the full claim threshold is reached.
 */
export function shouldPreemptTouchScroll({
  dx,
  dy,
  isDirect,
  hasHorizontalScroller,
}: SheetMoveInput): boolean {
  const absX = Math.abs(dx);
  const slopeRatio = hasHorizontalScroller ? SHEET_HSCROLL_SLOPE_RATIO : SHEET_VERTICAL_SLOPE_RATIO;
  if (isDirect) {
    const absY = Math.abs(dy);
    return absY > 2 && absY >= absX * slopeRatio;
  }
  return dy > 2 && dy >= absX * slopeRatio;
}

const PROTECTED_TARGET_SELECTOR = [
  "input",
  "textarea",
  "select",
  '[contenteditable]:not([contenteditable="false"])',
  '[role="slider"]',
  '[role="textbox"]',
  '[role="combobox"]',
  '[role="spinbutton"]',
  "canvas",
  "iframe",
  "video",
  "audio",
  "[data-pannable]",
  "[data-sidebar-terminal]",
  ".xterm",
  "[data-no-sheet-drag]",
].join(", ");

export interface SheetTouchStartInspection {
  readonly allowed: boolean;
  readonly isDirect: boolean;
  readonly hasHorizontalScroller: boolean;
  /**
   * Vertical scrollers under the finger that were not at the top. The gesture may
   * track them and take over once they reach the top. Empty when the sheet can
   * claim immediately.
   */
  readonly scrolledContainers: readonly HTMLElement[];
}

const SCROLLABLE_OVERFLOW = /^(auto|scroll|overlay)$/;
const DISALLOWED_START: SheetTouchStartInspection = {
  allowed: false,
  isDirect: false,
  hasHorizontalScroller: false,
  scrolledContainers: [],
};

/**
 * Inspect the touch/pointer origin ONCE on gesture start (never during move) to determine
 * whether the sheet may handle the gesture directly, wait for an at-top downward pull,
 * track scrolled containers until they reach the top, or yield to inputs, sliders,
 * canvases, and custom controls.
 */
export function inspectSheetTouchStart(
  sheetEl: HTMLElement,
  origin: Element,
): SheetTouchStartInspection {
  if (!sheetEl.contains(origin)) return DISALLOWED_START;

  if (origin.closest("[data-sheet-drag-handle]") !== null) {
    return { allowed: true, isDirect: true, hasHorizontalScroller: false, scrolledContainers: [] };
  }
  if (origin.closest(PROTECTED_TARGET_SELECTOR) !== null) return DISALLOWED_START;

  const view = sheetEl.ownerDocument.defaultView;
  let hasVerticalScroller = false;
  let hasHorizontalScroller = false;
  const scrolledContainers: HTMLElement[] = [];

  for (
    let node: Element | null = origin;
    node !== null && node !== sheetEl;
    node = node.parentElement
  ) {
    if (!(node instanceof HTMLElement)) continue;
    const style = view?.getComputedStyle(node);
    if (style === undefined) continue;
    // Respect elements that own their own touch gestures (sliders, color pickers, DnD handles).
    if (style.touchAction === "none") return DISALLOWED_START;
    if (SCROLLABLE_OVERFLOW.test(style.overflowY) && node.scrollHeight > node.clientHeight + 1) {
      hasVerticalScroller = true;
      if (node.scrollTop > 1) scrolledContainers.push(node);
    }
    if (SCROLLABLE_OVERFLOW.test(style.overflowX) && node.scrollWidth > node.clientWidth + 1) {
      hasHorizontalScroller = true;
    }
  }

  return {
    allowed: true,
    isDirect: !hasVerticalScroller,
    hasHorizontalScroller,
    scrolledContainers,
  };
}

export function formatSheetTranslateY(y: number): string {
  return `translate3d(0, ${Math.round(y * 2) / 2}px, 0)`;
}

export function readVisualTranslateY(el: HTMLElement, fallback: number): number {
  const view = el.ownerDocument.defaultView;
  if (view === null || typeof view.getComputedStyle !== "function") return fallback;
  try {
    const transform = view.getComputedStyle(el).transform;
    if (!transform || transform === "none") return 0;
    if (typeof DOMMatrixReadOnly !== "undefined") {
      const matrix = new DOMMatrixReadOnly(transform);
      if (Number.isFinite(matrix.m42)) return matrix.m42;
    }
    const match = transform.match(/matrix\([^,]+,[^,]+,[^,]+,[^,]+,[^,]+,\s*([^)]+)\)/);
    if (match?.[1] !== undefined) {
      const parsed = Number.parseFloat(match[1]);
      if (Number.isFinite(parsed)) return parsed;
    }
  } catch {
    // Fall back to tracked offset when computed matrix is unavailable.
  }
  return fallback;
}

export function readVisualOpacity(el: HTMLElement, fallback: number): number {
  const view = el.ownerDocument.defaultView;
  if (view === null || typeof view.getComputedStyle !== "function") return fallback;
  try {
    const parsed = Number.parseFloat(view.getComputedStyle(el).opacity);
    if (Number.isFinite(parsed)) return Math.max(0, Math.min(1, parsed));
  } catch {
    // Fall back when computed opacity is unavailable.
  }
  return fallback;
}

export function hasActiveSelection(doc: Document): boolean {
  try {
    const sel = doc.getSelection();
    return sel !== null && !sel.isCollapsed;
  } catch {
    return false;
  }
}

export function findTouchById(touches: TouchList, id: number): Touch | null {
  for (let i = 0; i < touches.length; i += 1) {
    const item = touches.item(i);
    if (item !== null && item.identifier === id) return item;
  }
  return null;
}

export function isTopSheetLayer(doc: Document, sheetEl: HTMLElement): boolean {
  if (sheetEl.closest("[inert], [hidden]") !== null) return false;
  if (topModal(doc) !== sheetEl) return false;
  const openNativeDialog = doc.querySelector("dialog[open]");
  return openNativeDialog === null || sheetEl.contains(openNativeDialog);
}

export function blurFocusedDescendant(doc: Document, sheetEl: HTMLElement): void {
  const active = doc.activeElement;
  if (
    active instanceof HTMLElement &&
    sheetEl.contains(active) &&
    active.matches('input, textarea, select, [contenteditable]:not([contenteditable="false"])')
  ) {
    active.blur();
  }
}

const OFFSCREEN_SHADOW_BUFFER_PX = 16;
const KEYBOARD_INSET_THRESHOLD_PX = 80;

export function measureSheetBounds(
  rootEl: HTMLElement,
  sheetEl: HTMLElement,
  liveY: number,
): { readonly sheetHeight: number; readonly offscreenY: number } | null {
  const rootRect = rootEl.getBoundingClientRect();
  const sheetRect = sheetEl.getBoundingClientRect();
  const sheetHeight = Math.max(sheetEl.offsetHeight, Math.round(sheetRect.height));
  if (sheetHeight <= 0) return null;
  const restingTop = sheetRect.top - liveY;
  const travel =
    rootRect.bottom > restingTop
      ? Math.ceil(rootRect.bottom - restingTop) + OFFSCREEN_SHADOW_BUFFER_PX
      : sheetHeight + OFFSCREEN_SHADOW_BUFFER_PX;
  return { sheetHeight, offscreenY: Math.max(sheetHeight + OFFSCREEN_SHADOW_BUFFER_PX, travel) };
}

export function readVisualViewportMetrics(win: Window | null): {
  readonly offsetTop: number;
  readonly keyboardInset: number;
} {
  const vv = win?.visualViewport;
  if (vv === undefined || vv === null || win === null) return { offsetTop: 0, keyboardInset: 0 };
  const unzoomed = Math.abs(vv.scale - 1) < 0.02;
  if (!unzoomed) return { offsetTop: 0, keyboardInset: 0 };
  const offsetTop = Math.max(0, vv.offsetTop);
  const rawInset = Math.max(0, Math.round(win.innerHeight - (vv.height + vv.offsetTop)));
  return { offsetTop, keyboardInset: rawInset >= KEYBOARD_INSET_THRESHOLD_PX ? rawInset : 0 };
}
