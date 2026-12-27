/**
 * Scroll geometry normalization for standard top-down and `column-reverse` scrollers,
 * plus an in-package reflow adjustment registry (used by user bubble collapse).
 */

/** Scroll position, maximum top, and viewport height from one geometry read. */
export interface ViewportMetrics {
  readonly top: number;
  readonly floor: number;
  readonly height: number;
}

/**
 * Normalized logical scroll metrics supporting both standard top-down scrollers
 * (`0` at top, `floor` at bottom) and `flex-direction: column-reverse` scrollers
 * (`-floor` at top, `0` at bottom), while retaining raw `scrollTop` for WebKit
 * bidirectional rubber-band overscroll detection without forced clamping.
 */
export interface NormalizedScrollMetrics extends ViewportMetrics {
  /** Unclamped DOM `scrollTop` value as reported by the browser. */
  readonly rawTop: number;
  /** True when the scroll container uses reversed negative coordinates (`column-reverse`). */
  readonly reversed: boolean;
  /** Remaining scrollable headroom toward the logical top (`0` when at top or overscrolling top). */
  readonly distanceFromTop: number;
  /** Remaining scrollable headroom toward the logical bottom (`0` when at bottom or overscrolling bottom). */
  readonly distanceFromBottom: number;
  /** True when WebKit rubber-band overscroll extends past the logical top boundary. */
  readonly overscrolledTop: boolean;
  /** True when WebKit rubber-band overscroll extends past the logical bottom boundary. */
  readonly overscrolledBottom: boolean;
}

/**
 * Pure coordinate normalization from raw DOM scroll geometry into `[0, floor]`
 * logical coordinates (where `0` is top and `floor` is bottom).
 */
export function normalizeScrollPosition(
  rawTop: number,
  scrollHeight: number,
  clientHeight: number,
  reversed: boolean,
): NormalizedScrollMetrics {
  const height = Math.max(0, clientHeight);
  const floor = Math.max(0, scrollHeight - height);
  const unclampedLogical = reversed ? floor + rawTop : rawTop;
  const top = Math.max(0, Math.min(floor, unclampedLogical));
  return {
    top,
    floor,
    height,
    rawTop,
    reversed,
    distanceFromTop: top,
    distanceFromBottom: Math.max(0, floor - top),
    overscrolledTop: reversed ? rawTop < -floor : rawTop < 0,
    overscrolledBottom: reversed ? rawTop > 0 : rawTop > floor,
  };
}

/**
 * Convert a logical scroll offset (`0` = top, `floor` = bottom) back into raw DOM
 * `scrollTop` (`-floor` = top, `0` = bottom when `reversed` is true).
 */
export function logicalToRawScrollTop(
  logicalTop: number,
  floor: number,
  reversed: boolean,
): number {
  const safeFloor = Math.max(0, floor);
  const clamped = Math.max(0, Math.min(safeFloor, logicalTop));
  if (!reversed) return clamped;
  const raw = clamped - safeFloor;
  return raw === 0 ? 0 : raw;
}

/**
 * Detect whether a vertical scroll container uses `flex-direction: column-reverse`
 * negative scroll coordinates.
 */
export function isReversedVerticalScroller(element: HTMLElement): boolean {
  if (
    typeof element.hasAttribute === "function" &&
    element.hasAttribute("data-process-scroll-reversed")
  ) {
    return true;
  }
  if (typeof getComputedStyle === "function") {
    try {
      return getComputedStyle(element).flexDirection === "column-reverse";
    } catch {
      return false;
    }
  }
  return false;
}

/** Read one scrollport in normalized logical coordinates without mutating `scrollTop`. */
export function normalizedScrollMetrics(
  element: HTMLElement,
  reversed = isReversedVerticalScroller(element),
): NormalizedScrollMetrics {
  return normalizeScrollPosition(
    element.scrollTop,
    element.scrollHeight,
    element.clientHeight,
    reversed,
  );
}

/**
 * Write a logical scroll position (`0` = top, `floor` = bottom) using the inverse
 * coordinate transform while preserving WebKit bidirectional rubber-band overscroll
 * when the target stays at the overscrolled boundary.
 */
export function writeLogicalScrollTop(
  element: HTMLElement,
  logicalTop: number,
  metrics = normalizedScrollMetrics(element),
): NormalizedScrollMetrics {
  const clamped = Math.max(0, Math.min(metrics.floor, logicalTop));
  if (
    (clamped <= 0 && metrics.overscrolledTop) ||
    (clamped >= metrics.floor && metrics.overscrolledBottom)
  ) {
    return metrics;
  }
  const rawTarget = logicalToRawScrollTop(clamped, metrics.floor, metrics.reversed);
  if (Math.abs(rawTarget - metrics.rawTop) > 0.01) {
    element.scrollTop = rawTarget;
  }
  return normalizeScrollPosition(
    rawTarget,
    metrics.floor + metrics.height,
    metrics.height,
    metrics.reversed,
  );
}

/** Read one standard top-down scrollport without measuring its children. */
export function scrollMetrics(element: HTMLElement): ViewportMetrics {
  const height = element.clientHeight;
  return { top: element.scrollTop, height, floor: Math.max(0, element.scrollHeight - height) };
}

type ReflowScrollWriter = (nextTop: number) => void;
const reflowWriters = new WeakMap<HTMLElement, ReflowScrollWriter>();

/** Register the owning controller's marked reflow writer for one scrollport. */
export function registerReflowScrollWriter(
  scroller: HTMLElement,
  writer: ReflowScrollWriter,
): () => void {
  reflowWriters.set(scroller, writer);
  return () => {
    if (reflowWriters.get(scroller) === writer) {
      reflowWriters.delete(scroller);
    }
  };
}

/**
 * Apply an in-package layout scroll compensation (such as collapsing a tall
 * user bubble) through the owning controller's marked gateway when present so
 * the resulting `scroll` event is attributed as `"reflow"` rather than reader
 * input and never revives tail-follow.
 */
export function applyMarkedReflowScroll(scroller: HTMLElement, nextTop: number): void {
  const target = Math.max(0, nextTop);
  const writer = reflowWriters.get(scroller);
  if (writer !== undefined) {
    writer(target);
    return;
  }
  scroller.scrollTop = target;
}
