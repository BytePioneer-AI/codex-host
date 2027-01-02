/**
 * iOS-style push/pop WAAPI transitions and left-edge interactive swipe-back controller
 * for `PhoneSidebarView`.
 *
 * Keeps `touchmove` free of layout reads and React state updates while animating only
 * `transform` and `opacity` on the active view, its underlying view/content, and scrim.
 */

import { projectMomentum, rubberBand } from "./gesture-physics.ts";
import { computeSpringCurve, prefersReducedMotion } from "./gesture-spring.ts";
import { triggerMobileHapticImpact } from "./mobile-haptics.ts";

export const SIDEBAR_VIEW_UNDERLAY_PARALLAX = 0.24;
export const SIDEBAR_VIEW_EDGE_ZONE_PX = 36;

const EDGE_DRAG_THRESHOLD_PX = 5;
const EDGE_SLOPE_RATIO = 0.85;
const VELOCITY_WINDOW_MS = 90;
const SWIPE_DECELERATION_RATE = 0.992;
const REDUCED_MOTION_FADE_MS = 120;
const RIGHT_GUTTER_PX = 8;

const PROTECTED_TARGET_SELECTOR =
  'input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="slider"]';

export interface SidebarExitHandoff {
  readonly fromX: number;
  readonly vxPxPerSec: number;
}

/** Decide whether releasing a left-edge swipe commits popping the sidebar subview. */
export function shouldCommitSidebarSwipeBack(
  offsetX: number,
  vxPxPerMs: number,
  slideWidth: number,
): boolean {
  if (slideWidth <= 0 || offsetX < 8) return false;
  const projected = offsetX + projectMomentum(vxPxPerMs, SWIPE_DECELERATION_RATE);
  return projected >= slideWidth * 0.42 || (vxPxPerMs >= 0.35 && offsetX >= 16);
}

/** Compute the horizontal parallax offset (px, <= 0) for the underlying layer at progress `p` in `[0, 1]`. */
export function computeSidebarUnderlayOffset(width: number, progress: number): number {
  const clamped = Math.max(0, Math.min(1, progress));
  return -Math.round(width * SIDEBAR_VIEW_UNDERLAY_PARALLAX * clamped * 2) / 2;
}

function hasHorizontalScrollLeft(target: Element, boundary: HTMLElement): boolean {
  for (
    let node: Element | null = target;
    node !== null && node !== boundary;
    node = node.parentElement
  ) {
    if (node.scrollWidth <= node.clientWidth + 1) continue;
    const overflow = getComputedStyle(node).overflowX;
    if (/^(auto|scroll)$/.test(overflow) && node.scrollLeft > 1) return true;
  }
  return false;
}

export function resolveSidebarUnderlay(
  target: HTMLElement,
  layer: HTMLElement,
): HTMLElement | null {
  let prev = layer.previousElementSibling;
  while (prev !== null) {
    if (
      prev instanceof HTMLElement &&
      prev.hasAttribute("data-phone-sidebar-layer") &&
      prev.getAttribute("data-leaving") !== "true"
    ) {
      const prevView = prev.querySelector<HTMLElement>("[data-phone-sidebar-view]");
      if (prevView !== null) return prevView;
    }
    prev = prev.previousElementSibling;
  }
  return target.parentElement?.querySelector<HTMLElement>("[data-phone-sidebar-content]") ?? null;
}

export interface SidebarViewMotionController {
  readonly playEnter: () => void;
  readonly playExit: (handoff: SidebarExitHandoff | null, onDone: () => void) => void;
  readonly cancelAndReset: () => void;
  readonly dispose: () => void;
}

export function createSidebarViewMotion({
  target,
  layer,
  view,
  scrim,
  onCommitSwipeBack,
}: {
  readonly target: HTMLElement;
  readonly layer: HTMLElement;
  readonly view: HTMLElement;
  readonly scrim: HTMLElement;
  readonly onCommitSwipeBack: (handoff: SidebarExitHandoff) => void;
}): SidebarViewMotionController {
  let width = 0;
  let slideWidth = 0;
  let currentX = 0;
  let viewAnim: Animation | null = null;
  let underlayAnim: Animation | null = null;
  let scrimAnim: Animation | null = null;
  let activeUnderlay: HTMLElement | null = null;
  let settleTimer: ReturnType<typeof setTimeout> | null = null;
  let animGen = 0;
  let exiting = false;
  let disposed = false;

  let gesture: {
    id: number;
    startX: number;
    startY: number;
    baseX: number;
    claimed: boolean;
    underlay: HTMLElement | null;
    samples: { x: number; time: number }[];
  } | null = null;
  let touchMoveAttached = false;
  let touchEndAttached = false;

  const setViewState = (state: "entering" | "settled" | "dragging" | "leaving"): void => {
    view.setAttribute("data-phone-sidebar-view", state);
  };

  const measureWidth = (): number => {
    const measured = view.offsetWidth || target.offsetWidth || 300;
    width = measured;
    slideWidth = measured + RIGHT_GUTTER_PX;
    return measured;
  };

  const readLiveX = (): number => {
    if (viewAnim === null || typeof getComputedStyle !== "function") return currentX;
    try {
      const tr = getComputedStyle(view).transform;
      if (tr && tr !== "none" && typeof DOMMatrixReadOnly !== "undefined") {
        const m = new DOMMatrixReadOnly(tr);
        if (Number.isFinite(m.m41)) return m.m41;
      }
    } catch {
      // Fall back to tracked x.
    }
    return currentX;
  };

  const clearSettleTimer = (): void => {
    if (settleTimer !== null) {
      clearTimeout(settleTimer);
      settleTimer = null;
    }
  };

  const stopAnimations = (captureLive: boolean): void => {
    if (captureLive && viewAnim !== null) {
      currentX = readLiveX();
    }
    animGen += 1;
    clearSettleTimer();
    if (viewAnim !== null) {
      viewAnim.onfinish = null;
      viewAnim.oncancel = null;
      viewAnim.cancel();
      viewAnim = null;
    }
    if (underlayAnim !== null) {
      underlayAnim.onfinish = null;
      underlayAnim.oncancel = null;
      underlayAnim.cancel();
      underlayAnim = null;
    }
    if (scrimAnim !== null) {
      scrimAnim.onfinish = null;
      scrimAnim.oncancel = null;
      scrimAnim.cancel();
      scrimAnim = null;
    }
  };

  const clearInlineStyles = (underlay: HTMLElement | null): void => {
    view.style.removeProperty("transform");
    view.style.removeProperty("opacity");
    scrim.style.removeProperty("opacity");
    if (underlay !== null) {
      underlay.style.removeProperty("transform");
      underlay.style.removeProperty("opacity");
    }
  };

  const paintDrag = (x: number, underlay: HTMLElement | null): void => {
    currentX = x;
    const progress = slideWidth > 0 ? Math.max(0, Math.min(1, 1 - x / slideWidth)) : 1;
    const rx = Math.round(x * 2) / 2;
    view.style.transform = `translate3d(${rx}px, 0, 0)`;
    if (underlay !== null) {
      const ux = computeSidebarUnderlayOffset(width, progress);
      underlay.style.transform = `translate3d(${ux}px, 0, 0)`;
    }
    scrim.style.opacity = String(Math.round(progress * 1000) / 1000);
  };

  const springBackToSettled = (fromX: number, vxPxPerSec: number): void => {
    const underlay = activeUnderlay ?? resolveSidebarUnderlay(target, layer);
    activeUnderlay = underlay;
    measureWidth();
    stopAnimations(false);
    const reduced = prefersReducedMotion();
    const canWaapi =
      !reduced &&
      Math.abs(fromX) >= 0.5 &&
      typeof view.animate === "function" &&
      typeof scrim.animate === "function";

    if (!canWaapi) {
      currentX = 0;
      setViewState("settled");
      clearInlineStyles(underlay);
      return;
    }

    const startP = slideWidth > 0 ? Math.max(0, Math.min(1, 1 - fromX / slideWidth)) : 1;
    const { duration, easing } = computeSpringCurve(-fromX, vxPxPerSec, {
      omegaN: 21,
      zeta: 0.96,
      minSec: 0.2,
      maxSec: 0.34,
    });
    const gen = ++animGen;
    currentX = 0;
    view.style.transform = "translate3d(0px, 0, 0)";
    if (underlay !== null) {
      underlay.style.transform = `translate3d(${computeSidebarUnderlayOffset(width, 1)}px, 0, 0)`;
    }
    scrim.style.opacity = "1";

    const finish = (): void => {
      if (gen !== animGen || disposed) return;
      clearSettleTimer();
      viewAnim = null;
      underlayAnim = null;
      scrimAnim = null;
      setViewState("settled");
      clearInlineStyles(underlay);
    };

    try {
      viewAnim = view.animate(
        [
          { transform: `translate3d(${Math.round(fromX * 2) / 2}px, 0, 0)` },
          { transform: "translate3d(0px, 0, 0)" },
        ],
        { duration, easing },
      );
      if (underlay !== null && typeof underlay.animate === "function") {
        underlayAnim = underlay.animate(
          [
            { transform: `translate3d(${computeSidebarUnderlayOffset(width, startP)}px, 0, 0)` },
            { transform: `translate3d(${computeSidebarUnderlayOffset(width, 1)}px, 0, 0)` },
          ],
          { duration, easing },
        );
      }
      scrimAnim = scrim.animate([{ opacity: startP }, { opacity: 1 }], { duration, easing });
      viewAnim.onfinish = finish;
      settleTimer = setTimeout(finish, duration + 90);
    } catch {
      finish();
    }
  };

  const playEnter = (): void => {
    exiting = false;
    measureWidth();
    const underlay = resolveSidebarUnderlay(target, layer);
    activeUnderlay = underlay;
    stopAnimations(false);
    setViewState("entering");

    if (typeof view.animate !== "function") {
      currentX = 0;
      setViewState("settled");
      clearInlineStyles(underlay);
      return;
    }

    const reduced = prefersReducedMotion();
    const gen = ++animGen;
    currentX = 0;

    const finish = (): void => {
      if (gen !== animGen || disposed) return;
      clearSettleTimer();
      viewAnim = null;
      underlayAnim = null;
      scrimAnim = null;
      setViewState("settled");
      clearInlineStyles(underlay);
    };

    if (reduced) {
      try {
        viewAnim = view.animate([{ opacity: 0 }, { opacity: 1 }], {
          duration: REDUCED_MOTION_FADE_MS,
          easing: "ease-out",
        });
        viewAnim.onfinish = finish;
        settleTimer = setTimeout(finish, REDUCED_MOTION_FADE_MS + 60);
      } catch {
        finish();
      }
      return;
    }

    const { duration, easing } = computeSpringCurve(-slideWidth, 0, {
      omegaN: 19.5,
      zeta: 0.98,
      minSec: 0.24,
      maxSec: 0.36,
    });
    const endUnderlay = computeSidebarUnderlayOffset(width, 1);
    view.style.transform = "translate3d(0px, 0, 0)";
    if (underlay !== null) {
      underlay.style.transform = `translate3d(${endUnderlay}px, 0, 0)`;
    }
    scrim.style.opacity = "1";

    try {
      viewAnim = view.animate(
        [
          { transform: `translate3d(${slideWidth}px, 0, 0)` },
          { transform: "translate3d(0px, 0, 0)" },
        ],
        { duration, easing },
      );
      if (underlay !== null && typeof underlay.animate === "function") {
        underlayAnim = underlay.animate(
          [
            { transform: "translate3d(0px, 0, 0)" },
            { transform: `translate3d(${endUnderlay}px, 0, 0)` },
          ],
          { duration, easing },
        );
      }
      scrimAnim = scrim.animate([{ opacity: 0 }, { opacity: 1 }], { duration, easing });
      viewAnim.onfinish = finish;
      settleTimer = setTimeout(finish, duration + 90);
    } catch {
      finish();
    }
  };

  const playExit = (handoff: SidebarExitHandoff | null, onDone: () => void): void => {
    exiting = true;
    detachActiveTouchListeners();
    gesture = null;
    measureWidth();
    const underlay = activeUnderlay ?? resolveSidebarUnderlay(target, layer);
    activeUnderlay = underlay;

    const startX = handoff !== null ? handoff.fromX : readLiveX();
    const vxPxPerSec = handoff?.vxPxPerSec ?? 0;
    stopAnimations(false);
    setViewState("leaving");

    if (typeof view.animate !== "function") {
      clearInlineStyles(underlay);
      onDone();
      return;
    }

    const reduced = prefersReducedMotion();
    const gen = ++animGen;

    const finish = (): void => {
      if (gen !== animGen || disposed) return;
      clearSettleTimer();
      viewAnim = null;
      underlayAnim = null;
      scrimAnim = null;
      clearInlineStyles(underlay);
      onDone();
    };

    if (reduced) {
      view.style.opacity = "0";
      try {
        viewAnim = view.animate([{ opacity: 1 }, { opacity: 0 }], {
          duration: REDUCED_MOTION_FADE_MS,
          easing: "ease-out",
        });
        viewAnim.onfinish = finish;
        settleTimer = setTimeout(finish, REDUCED_MOTION_FADE_MS + 60);
      } catch {
        finish();
      }
      return;
    }

    const remaining = slideWidth - startX;
    if (remaining < 1) {
      clearInlineStyles(underlay);
      onDone();
      return;
    }

    const startP = slideWidth > 0 ? Math.max(0, Math.min(1, 1 - startX / slideWidth)) : 1;
    const { duration, easing } = computeSpringCurve(remaining, vxPxPerSec, {
      omegaN: 20,
      zeta: 0.98,
      minSec: 0.2,
      maxSec: 0.34,
    });

    view.style.transform = `translate3d(${slideWidth}px, 0, 0)`;
    if (underlay !== null) {
      underlay.style.transform = "translate3d(0px, 0, 0)";
    }
    scrim.style.opacity = "0";

    try {
      viewAnim = view.animate(
        [
          { transform: `translate3d(${Math.round(startX * 2) / 2}px, 0, 0)` },
          { transform: `translate3d(${slideWidth}px, 0, 0)` },
        ],
        { duration, easing },
      );
      if (underlay !== null && typeof underlay.animate === "function") {
        underlayAnim = underlay.animate(
          [
            { transform: `translate3d(${computeSidebarUnderlayOffset(width, startP)}px, 0, 0)` },
            { transform: "translate3d(0px, 0, 0)" },
          ],
          { duration, easing },
        );
      }
      scrimAnim = scrim.animate([{ opacity: startP }, { opacity: 0 }], { duration, easing });
      viewAnim.onfinish = finish;
      settleTimer = setTimeout(finish, duration + 90);
    } catch {
      finish();
    }
  };

  // --- Left-edge interactive swipe-back ---

  const findTouch = (touches: TouchList, id: number): Touch | null => {
    for (let i = 0; i < touches.length; i += 1) {
      const item = touches.item(i);
      if (item !== null && item.identifier === id) return item;
    }
    return null;
  };

  const onTouchMove = (event: TouchEvent): void => {
    const active = gesture;
    if (active === null || exiting) return;
    if (event.touches.length !== 1) {
      cancelGesture();
      return;
    }
    const touch = findTouch(event.touches, active.id);
    if (touch === null) {
      cancelGesture();
      return;
    }
    const dx = touch.clientX - active.startX;
    const dy = Math.abs(touch.clientY - active.startY);

    if (!active.claimed) {
      if (dy > EDGE_DRAG_THRESHOLD_PX && dy >= Math.abs(dx) / EDGE_SLOPE_RATIO) {
        cancelGesture();
        return;
      }
      if (dx < -EDGE_DRAG_THRESHOLD_PX) {
        cancelGesture();
        return;
      }
      if (dx < EDGE_DRAG_THRESHOLD_PX || dx < dy * EDGE_SLOPE_RATIO) {
        if (dx > 2 && dx >= dy * EDGE_SLOPE_RATIO && event.cancelable) {
          event.preventDefault();
        }
        return;
      }
      active.claimed = true;
      active.startX += EDGE_DRAG_THRESHOLD_PX;
      active.samples = [{ x: active.baseX, time: event.timeStamp }];
      setViewState("dragging");
      activeUnderlay = active.underlay;
    }

    if (event.cancelable) event.preventDefault();
    event.stopPropagation();

    const rawX = active.baseX + (touch.clientX - active.startX);
    const nextX = rawX < 0 ? rubberBand(rawX, width) : Math.min(slideWidth, rawX);
    active.samples.push({ x: nextX, time: event.timeStamp });
    while (
      active.samples.length > 1 &&
      event.timeStamp - active.samples[0]!.time > VELOCITY_WINDOW_MS
    ) {
      active.samples.shift();
    }
    paintDrag(nextX, active.underlay);
  };

  const onTouchEnd = (event: TouchEvent): void => {
    const active = gesture;
    if (active === null) return;
    const touch = findTouch(event.changedTouches, active.id);
    if (touch === null && event.touches.length > 0) return;
    detachActiveTouchListeners();
    gesture = null;

    if (!active.claimed) {
      if (viewAnim === null && currentX > 0.5) {
        springBackToSettled(currentX, 0);
      }
      return;
    }

    const latest = active.samples[active.samples.length - 1];
    const first = active.samples[0];
    const vx =
      latest && first && latest.time > first.time && event.timeStamp - latest.time <= 85
        ? (latest.x - first.x) / (latest.time - first.time)
        : 0;

    if (shouldCommitSidebarSwipeBack(currentX, vx, slideWidth)) {
      triggerMobileHapticImpact("light");
      const handoff: SidebarExitHandoff = { fromX: currentX, vxPxPerSec: vx * 1000 };
      onCommitSwipeBack(handoff);
      // If the owner refuses to close (e.g. unsaved guard), recover cleanly on the next frame.
      requestAnimationFrame(() => {
        if (!exiting && !disposed && gesture === null && viewAnim === null) {
          springBackToSettled(currentX, 0);
        }
      });
    } else {
      springBackToSettled(currentX, vx * 1000);
    }
  };

  const onTouchCancel = (): void => {
    cancelGesture();
  };

  const detachActiveTouchListeners = (): void => {
    const doc = view.ownerDocument;
    if (touchMoveAttached) {
      touchMoveAttached = false;
      doc.removeEventListener("touchmove", onTouchMove, true);
    }
    if (touchEndAttached) {
      touchEndAttached = false;
      doc.removeEventListener("touchend", onTouchEnd, true);
      doc.removeEventListener("touchcancel", onTouchCancel, true);
    }
  };

  const cancelGesture = (): void => {
    const active = gesture;
    if (active === null) return;
    gesture = null;
    detachActiveTouchListeners();
    if (active.claimed && !exiting) {
      springBackToSettled(currentX, 0);
    }
  };

  const onTouchStart = (event: TouchEvent): void => {
    if (exiting || disposed || event.touches.length !== 1) return;
    // Ignore when another child subview sits on top of this view.
    if (layer.nextElementSibling?.hasAttribute("data-phone-sidebar-layer")) return;
    const touch = event.touches.item(0);
    if (touch === null) return;
    const origin = event.target;
    if (!(origin instanceof Element)) return;
    if (origin.closest(PROTECTED_TARGET_SELECTOR) !== null) return;
    if (hasHorizontalScrollLeft(origin, view)) return;

    const rect = view.getBoundingClientRect();
    if (touch.clientX - rect.left > SIDEBAR_VIEW_EDGE_ZONE_PX) return;

    measureWidth();
    let baseX = 0;
    if (viewAnim !== null) {
      stopAnimations(true);
      baseX = Math.max(0, currentX);
      paintDrag(baseX, activeUnderlay ?? resolveSidebarUnderlay(target, layer));
    }

    gesture = {
      id: touch.identifier,
      startX: touch.clientX,
      startY: touch.clientY,
      baseX,
      claimed: false,
      underlay: resolveSidebarUnderlay(target, layer),
      samples: [{ x: baseX, time: event.timeStamp }],
    };

    const doc = view.ownerDocument;
    if (!touchMoveAttached) {
      touchMoveAttached = true;
      doc.addEventListener("touchmove", onTouchMove, { passive: false, capture: true });
    }
    if (!touchEndAttached) {
      touchEndAttached = true;
      doc.addEventListener("touchend", onTouchEnd, true);
      doc.addEventListener("touchcancel", onTouchCancel, true);
    }
  };

  view.addEventListener("touchstart", onTouchStart, { passive: true });

  const cancelAndReset = (): void => {
    detachActiveTouchListeners();
    gesture = null;
    stopAnimations(false);
    clearInlineStyles(activeUnderlay ?? resolveSidebarUnderlay(target, layer));
  };

  return {
    playEnter,
    playExit,
    cancelAndReset,
    dispose: () => {
      disposed = true;
      view.removeEventListener("touchstart", onTouchStart);
      cancelAndReset();
    },
  };
}
