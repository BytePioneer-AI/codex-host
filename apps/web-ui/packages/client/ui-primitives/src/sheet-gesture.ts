/**
 * Pure geometry, velocity, spring, and target-classification helpers for
 * vertical bottom sheets and mobile modal cards.
 */
import { projectMomentum, rubberBand } from "./gesture-physics.ts";

export const SHEET_CLAIM_THRESHOLD_PX = 8;
export const SHEET_VERTICAL_SLOPE_RATIO = 1.15;
export const SHEET_HSCROLL_SLOPE_RATIO = 1.5;
export const SHEET_VELOCITY_WINDOW_MS = 90;
export const SHEET_STALE_SAMPLE_MS = 80;
export const SHEET_EXIT_MS = 320;
export const SHEET_REDUCED_FADE_MS = 140;

export const SHEET_FALLBACK_EASING = "cubic-bezier(0.22, 1, 0.36, 1)";

export interface SheetSpringParams {
  /** Apple-style spring response time in seconds (~0.3). */
  readonly response: number;
  /** Damping ratio (0.8–1.0). `1.0` is critically damped with no overshoot. */
  readonly damping: number;
}

export const SHEET_ENTER_SPRING: SheetSpringParams = { response: 0.3, damping: 0.96 };
export const SHEET_SNAP_BACK_SPRING: SheetSpringParams = { response: 0.3, damping: 0.86 };
export const SHEET_DISMISS_SPRING: SheetSpringParams = { response: 0.28, damping: 0.96 };

export interface SheetDragSample {
  readonly offsetY: number;
  readonly time: number;
}

export interface SheetSpringTiming {
  readonly duration: number;
  readonly easing: string;
  /** Same spring clamped to `[0, 1]` so scrim opacity tracks travel without flicker. */
  readonly monotonicEasing: string;
}

const SPRING_SAMPLES = 24;
const SPRING_MIN_SEC = 0.16;
const SPRING_MAX_SEC = 0.42;

let cachedLinearSupport: boolean | null = null;

function supportsLinearEasing(): boolean {
  if (cachedLinearSupport !== null) return cachedLinearSupport;
  try {
    cachedLinearSupport =
      typeof CSS !== "undefined" &&
      typeof CSS.supports === "function" &&
      CSS.supports("animation-timing-function", "linear(0, 1)");
  } catch {
    cachedLinearSupport = false;
  }
  return cachedLinearSupport;
}

/** Reset cached CSS `linear()` capability check (used by unit tests). */
export function resetSheetSpringSupportCache(): void {
  cachedLinearSupport = null;
}

/**
 * Compute a velocity-preserving damped spring timing curve (`linear(...)`) for WAAPI
 * vertical sheet transitions, falling back to a smooth ease-out curve when `linear()`
 * is unavailable.
 */
export function computeSheetSpring(
  fromY: number,
  toY: number,
  velocityPxPerMs: number,
  params: SheetSpringParams = SHEET_ENTER_SPRING,
): SheetSpringTiming {
  const delta = toY - fromY;
  const dist = Math.abs(delta);
  if (dist < 0.5) {
    return { duration: 0, easing: SHEET_FALLBACK_EASING, monotonicEasing: SHEET_FALLBACK_EASING };
  }

  const velocityPxPerSec = velocityPxPerMs * 1000;
  if (!supportsLinearEasing()) {
    const sameDir = Math.sign(delta) === Math.sign(velocityPxPerSec);
    const boost = sameDir ? Math.min(1, Math.abs(velocityPxPerSec) / 1400) : 0;
    const baseMs = Math.round(params.response * 1000);
    const duration = Math.round(Math.max(140, Math.min(340, baseMs * (1 - 0.35 * boost))));
    return { duration, easing: SHEET_FALLBACK_EASING, monotonicEasing: SHEET_FALLBACK_EASING };
  }

  const omegaN = (2 * Math.PI) / Math.max(0.12, params.response);
  const zeta = Math.max(0.5, Math.min(1.2, params.damping));
  // Normalized initial velocity along the travel axis (1/s), clamped to bound settle time.
  const v0 = Math.max(-12, Math.min(18, velocityPxPerSec / delta));

  let evalOffset: (t: number) => number;
  if (zeta < 0.999) {
    const omegaD = omegaN * Math.sqrt(1 - zeta * zeta);
    const coeffA = -1;
    const coeffB = (v0 - zeta * omegaN) / omegaD;
    evalOffset = (t: number): number => {
      const decay = Math.exp(-zeta * omegaN * t);
      return decay * (coeffA * Math.cos(omegaD * t) + coeffB * Math.sin(omegaD * t));
    };
  } else {
    const coeffA = -1;
    const coeffB = v0 - omegaN;
    evalOffset = (t: number): number => Math.exp(-omegaN * t) * (coeffA + coeffB * t);
  }

  let settleSec = SPRING_MAX_SEC;
  const stepSec = 0.01;
  for (let t = SPRING_MIN_SEC; t <= SPRING_MAX_SEC; t += stepSec) {
    if (
      Math.abs(evalOffset(t)) < 0.003 &&
      Math.abs(evalOffset(t + 0.02)) < 0.002 &&
      Math.abs(evalOffset(t + 0.04)) < 0.0015
    ) {
      settleSec = t;
      break;
    }
  }

  const points: string[] = ["0"];
  const monotonicPoints: string[] = ["0"];
  for (let i = 1; i < SPRING_SAMPLES; i += 1) {
    const t = (settleSec * i) / SPRING_SAMPLES;
    const raw = 1 + evalOffset(t);
    const clamped = Math.max(-0.08, Math.min(1.04, raw));
    const mono = Math.max(0, Math.min(1, raw));
    points.push(String(Math.round(clamped * 10000) / 10000));
    monotonicPoints.push(String(Math.round(mono * 10000) / 10000));
  }
  points.push("1");
  monotonicPoints.push("1");

  return {
    duration: Math.round(settleSec * 1000),
    easing: `linear(${points.join(", ")})`,
    monotonicEasing: `linear(${monotonicPoints.join(", ")})`,
  };
}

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

const RUBBER_BAND_CONSTANT = 0.55;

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
  if (last === undefined) return 0;
  if (releaseTime - last.time > SHEET_STALE_SAMPLE_MS) return 0;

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
  const projectedY = offsetY + projectMomentum(velocityPxPerMs);
  return projectedY >= threshold;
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
  if (!isDirect && dy < -2) {
    return "cancel";
  }

  // Horizontal gestures (swipes, code-block horizontal scroll, carousels) always win.
  if (absX >= SHEET_CLAIM_THRESHOLD_PX && absY <= absX * slopeRatio) {
    return "cancel";
  }
  if (hasHorizontalScroller && absX > 4 && absX >= absY * 0.85) {
    return "cancel";
  }

  if (isDirect) {
    if (absY >= SHEET_CLAIM_THRESHOLD_PX && absY > absX * slopeRatio) {
      return "claim";
    }
    return "wait";
  }

  // Scroll-yield mode: only claim on clear downward pull.
  if (dy >= SHEET_CLAIM_THRESHOLD_PX && dy > absX * slopeRatio) {
    return "claim";
  }
  return "wait";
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
}

const SCROLLABLE_OVERFLOW = /^(auto|scroll|overlay)$/;

/**
 * Inspect the touch/pointer origin ONCE on gesture start (never during move) to determine
 * whether the sheet may handle the gesture directly, wait for an at-top downward pull,
 * or yield completely to inputs, sliders, canvases, scrolled containers, or custom controls.
 */
export function inspectSheetTouchStart(
  sheetEl: HTMLElement,
  origin: Element,
): SheetTouchStartInspection {
  if (!sheetEl.contains(origin)) {
    return { allowed: false, isDirect: false, hasHorizontalScroller: false };
  }

  // Dedicated drag handle always allows direct vertical dragging.
  if (origin.closest("[data-sheet-drag-handle]") !== null) {
    return { allowed: true, isDirect: true, hasHorizontalScroller: false };
  }

  if (origin.closest(PROTECTED_TARGET_SELECTOR) !== null) {
    return { allowed: false, isDirect: false, hasHorizontalScroller: false };
  }

  const view = sheetEl.ownerDocument.defaultView;
  let hasVerticalScroller = false;
  let hasHorizontalScroller = false;

  for (
    let node: Element | null = origin;
    node !== null && node !== sheetEl;
    node = node.parentElement
  ) {
    if (!(node instanceof HTMLElement)) continue;
    const style = view?.getComputedStyle(node);
    if (style !== undefined) {
      // Respect elements that own their own touch gestures (sliders, color pickers, DnD handles).
      if (style.touchAction === "none") {
        return { allowed: false, isDirect: false, hasHorizontalScroller: false };
      }
      if (SCROLLABLE_OVERFLOW.test(style.overflowY) && node.scrollHeight > node.clientHeight + 1) {
        if (node.scrollTop > 1) {
          return { allowed: false, isDirect: false, hasHorizontalScroller: false };
        }
        hasVerticalScroller = true;
      }
      if (SCROLLABLE_OVERFLOW.test(style.overflowX) && node.scrollWidth > node.clientWidth + 1) {
        hasHorizontalScroller = true;
      }
    }
  }

  return {
    allowed: true,
    isDirect: !hasVerticalScroller,
    hasHorizontalScroller,
  };
}
