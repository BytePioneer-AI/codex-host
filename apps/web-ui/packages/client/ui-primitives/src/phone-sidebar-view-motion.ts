/**
 * iOS-style push/pop WAAPI transitions and left-edge interactive swipe-back controller
 * for `PhoneSidebarView`.
 *
 * Keeps `touchmove` free of layout reads and React state updates while animating only
 * `transform` and `opacity` on the active view, its underlying view/content, and scrim.
 */

import { projectMomentum, rubberBand } from "./gesture-physics.ts";
import {
  computeSpringCurve,
  prefersReducedMotion,
  type SpringCurveOptions,
} from "./gesture-spring.ts";
import { triggerMobileHapticImpact } from "./mobile-haptics.ts";

export const SIDEBAR_VIEW_UNDERLAY_PARALLAX = 0.24;
export const SIDEBAR_VIEW_EDGE_ZONE_PX = 36;

const EDGE_DRAG_THRESHOLD_PX = 5;
const EDGE_SLOPE_RATIO = 0.85;
const VELOCITY_WINDOW_MS = 90;
const SWIPE_DECELERATION_RATE = 0.992;
const REDUCED_MOTION_FADE_MS = 120;
const COMMIT_RECOVERY_DELAY_MS = 120;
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

function tx(px: number): string {
  return `translate3d(${Math.round(px * 2) / 2}px, 0, 0)`;
}

function hasHorizontalScrollLeft(target: Element, boundary: HTMLElement): boolean {
  for (let node: Element | null = target; node && node !== boundary; node = node.parentElement) {
    if (node.scrollWidth <= node.clientWidth + 1) continue;
    if (/^(auto|scroll)$/.test(getComputedStyle(node).overflowX) && node.scrollLeft > 1) {
      return true;
    }
  }
  return false;
}

export function resolveSidebarUnderlay(
  target: HTMLElement,
  layer: HTMLElement,
): HTMLElement | null {
  for (let prev = layer.previousElementSibling; prev !== null; prev = prev.previousElementSibling) {
    if (
      prev instanceof HTMLElement &&
      prev.hasAttribute("data-phone-sidebar-layer") &&
      prev.getAttribute("data-leaving") !== "true"
    ) {
      const prevView = prev.querySelector<HTMLElement>("[data-phone-sidebar-view]");
      if (prevView !== null) return prevView;
    }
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
  let activeAnims: Animation[] = [];
  let activeUnderlay: HTMLElement | null = null;
  let settleTimer: ReturnType<typeof setTimeout> | null = null;
  let commitRecoveryTimer: ReturnType<typeof setTimeout> | null = null;
  let animGen = 0;
  let exiting = false;
  let disposed = false;
  let listenersAttached = false;

  let gesture: {
    id: number;
    startX: number;
    startY: number;
    baseX: number;
    claimed: boolean;
    /** True when this touch stopped an in-flight enter or spring-back. */
    interruptedTransition: boolean;
    underlay: HTMLElement | null;
    samples: { x: number; time: number }[];
  } | null = null;

  const setViewState = (state: "entering" | "settled" | "dragging" | "leaving"): void => {
    view.setAttribute("data-phone-sidebar-view", state);
  };

  const measureWidth = (): void => {
    width = view.offsetWidth || target.offsetWidth || 300;
    slideWidth = width + RIGHT_GUTTER_PX;
  };

  const progressFor = (x: number): number =>
    slideWidth > 0 ? Math.max(0, Math.min(1, 1 - x / slideWidth)) : 1;

  const readLiveX = (): number => {
    if (activeAnims.length === 0 || typeof getComputedStyle !== "function") return currentX;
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

  const clearRecoveryTimer = (): void => {
    if (commitRecoveryTimer !== null) {
      clearTimeout(commitRecoveryTimer);
      commitRecoveryTimer = null;
    }
  };

  const stopAnimations = (captureLive: boolean): void => {
    if (captureLive && activeAnims.length > 0) currentX = readLiveX();
    animGen += 1;
    if (settleTimer !== null) {
      clearTimeout(settleTimer);
      settleTimer = null;
    }
    for (const anim of activeAnims) {
      anim.onfinish = null;
      anim.oncancel = null;
      anim.cancel();
    }
    activeAnims = [];
  };

  const clearInlineStyles = (underlay: HTMLElement | null): void => {
    view.style.removeProperty("transform");
    view.style.removeProperty("opacity");
    scrim.style.removeProperty("opacity");
    underlay?.style.removeProperty("transform");
    underlay?.style.removeProperty("opacity");
  };

  const paintDrag = (x: number, underlay: HTMLElement | null): void => {
    currentX = x;
    const progress = progressFor(x);
    view.style.transform = tx(x);
    if (underlay !== null) {
      underlay.style.transform = tx(computeSidebarUnderlayOffset(width, progress));
    }
    scrim.style.opacity = String(Math.round(progress * 1000) / 1000);
  };

  const runTransition = (
    fromX: number,
    toX: number,
    vxPxPerSec: number,
    spring: SpringCurveOptions,
    underlay: HTMLElement | null,
    reducedFade: { from: number; to: number } | null,
    onDone: () => void,
  ): void => {
    stopAnimations(false);
    const reduced = prefersReducedMotion();
    const canWaapi = typeof view.animate === "function";
    if (
      !canWaapi ||
      (!reduced && Math.abs(toX - fromX) < 0.5) ||
      (reduced && reducedFade === null)
    ) {
      currentX = toX;
      onDone();
      return;
    }

    const gen = ++animGen;
    const finish = (): void => {
      if (gen !== animGen || disposed) return;
      if (settleTimer !== null) {
        clearTimeout(settleTimer);
        settleTimer = null;
      }
      activeAnims = [];
      onDone();
    };

    try {
      if (reduced && reducedFade !== null) {
        view.style.opacity = String(reducedFade.to);
        const fade = view.animate([{ opacity: reducedFade.from }, { opacity: reducedFade.to }], {
          duration: REDUCED_MOTION_FADE_MS,
          easing: "ease-out",
        });
        activeAnims = [fade];
        fade.onfinish = finish;
        settleTimer = setTimeout(finish, REDUCED_MOTION_FADE_MS + 60);
        return;
      }

      const fromP = progressFor(fromX);
      const toP = progressFor(toX);
      const { duration, easing } = computeSpringCurve(toX - fromX, vxPxPerSec, spring);
      const endUnderlay = computeSidebarUnderlayOffset(width, toP);
      currentX = toX;
      view.style.transform = tx(toX);
      if (underlay !== null) underlay.style.transform = tx(endUnderlay);
      scrim.style.opacity = String(toP);

      const primary = view.animate([{ transform: tx(fromX) }, { transform: tx(toX) }], {
        duration,
        easing,
      });
      const anims: Animation[] = [primary];
      if (underlay !== null && typeof underlay.animate === "function") {
        anims.push(
          underlay.animate(
            [
              { transform: tx(computeSidebarUnderlayOffset(width, fromP)) },
              { transform: tx(endUnderlay) },
            ],
            { duration, easing },
          ),
        );
      }
      if (typeof scrim.animate === "function") {
        anims.push(scrim.animate([{ opacity: fromP }, { opacity: toP }], { duration, easing }));
      }
      activeAnims = anims;
      primary.onfinish = finish;
      settleTimer = setTimeout(finish, duration + 90);
    } catch {
      finish();
    }
  };

  const settleAsOpen = (underlay: HTMLElement | null): void => {
    currentX = 0;
    setViewState("settled");
    clearInlineStyles(underlay);
  };

  const springBackToSettled = (fromX: number, vxPxPerSec: number): void => {
    const underlay = activeUnderlay ?? resolveSidebarUnderlay(target, layer);
    activeUnderlay = underlay;
    measureWidth();
    runTransition(
      fromX,
      0,
      vxPxPerSec,
      { omegaN: 21, zeta: 0.96, minSec: 0.2, maxSec: 0.34 },
      underlay,
      null,
      () => settleAsOpen(underlay),
    );
  };

  const playEnter = (): void => {
    exiting = false;
    clearRecoveryTimer();
    measureWidth();
    const underlay = resolveSidebarUnderlay(target, layer);
    activeUnderlay = underlay;
    setViewState("entering");
    runTransition(
      slideWidth,
      0,
      0,
      { omegaN: 19.5, zeta: 0.98, minSec: 0.24, maxSec: 0.36 },
      underlay,
      { from: 0, to: 1 },
      () => settleAsOpen(underlay),
    );
  };

  const playExit = (handoff: SidebarExitHandoff | null, onDone: () => void): void => {
    exiting = true;
    clearRecoveryTimer();
    detachTouchListeners();
    gesture = null;
    measureWidth();
    const underlay = activeUnderlay ?? resolveSidebarUnderlay(target, layer);
    activeUnderlay = underlay;

    // If a recovery animation is already moving the view, start from its live on-screen position.
    const fromLive = activeAnims.length > 0;
    const startX = fromLive ? readLiveX() : (handoff?.fromX ?? currentX);
    const vxPxPerSec = fromLive ? 0 : (handoff?.vxPxPerSec ?? 0);
    setViewState("leaving");
    runTransition(
      startX,
      slideWidth,
      vxPxPerSec,
      { omegaN: 20, zeta: 0.98, minSec: 0.2, maxSec: 0.34 },
      underlay,
      { from: 1, to: 0 },
      () => {
        clearInlineStyles(underlay);
        onDone();
      },
    );
  };

  // --- Left-edge interactive swipe-back ---

  const findTouch = (touches: TouchList, id: number): Touch | null => {
    for (let i = 0; i < touches.length; i += 1) {
      const item = touches.item(i);
      if (item !== null && item.identifier === id) return item;
    }
    return null;
  };

  const detachTouchListeners = (): void => {
    if (!listenersAttached) return;
    listenersAttached = false;
    const doc = view.ownerDocument;
    doc.removeEventListener("touchmove", onTouchMove, true);
    doc.removeEventListener("touchend", onTouchEnd, true);
    doc.removeEventListener("touchcancel", onTouchCancel, true);
  };

  const cancelGesture = (): void => {
    const active = gesture;
    if (active === null) return;
    gesture = null;
    detachTouchListeners();
    if (exiting) return;
    // An unclaimed touch that stopped a transition still has to spring back.
    // A tap that interrupted nothing keeps the previous no-op behavior.
    if (active.claimed || active.interruptedTransition) springBackToSettled(currentX, 0);
  };

  const onTouchMove = (event: TouchEvent): void => {
    const active = gesture;
    if (active === null || exiting) return;
    if (event.touches.length !== 1) return cancelGesture();
    const touch = findTouch(event.touches, active.id);
    if (touch === null) return cancelGesture();

    const dx = touch.clientX - active.startX;
    const dy = Math.abs(touch.clientY - active.startY);
    if (!active.claimed) {
      if (
        (dy > EDGE_DRAG_THRESHOLD_PX && dy >= Math.abs(dx) / EDGE_SLOPE_RATIO) ||
        dx < -EDGE_DRAG_THRESHOLD_PX
      ) {
        return cancelGesture();
      }
      if (dx < EDGE_DRAG_THRESHOLD_PX || dx < dy * EDGE_SLOPE_RATIO) {
        if (dx > 2 && dx >= dy * EDGE_SLOPE_RATIO && event.cancelable) event.preventDefault();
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
    if (findTouch(event.changedTouches, active.id) === null && event.touches.length > 0) return;
    detachTouchListeners();
    gesture = null;

    if (!active.claimed) {
      if (active.interruptedTransition) {
        if (!exiting) springBackToSettled(currentX, 0);
      } else if (activeAnims.length === 0 && currentX > 0.5) {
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
      onCommitSwipeBack({ fromX: currentX, vxPxPerSec: vx * 1000 });
      // Allow deferred React/transition closes to commit before springing back on a refused close.
      commitRecoveryTimer = setTimeout(() => {
        commitRecoveryTimer = null;
        if (!exiting && !disposed && gesture === null && activeAnims.length === 0) {
          springBackToSettled(currentX, 0);
        }
      }, COMMIT_RECOVERY_DELAY_MS);
    } else {
      springBackToSettled(currentX, vx * 1000);
    }
  };

  const onTouchCancel = (): void => cancelGesture();

  const onTouchStart = (event: TouchEvent): void => {
    if (exiting || disposed || event.touches.length !== 1) return;
    if (layer.nextElementSibling?.hasAttribute("data-phone-sidebar-layer")) return;
    const touch = event.touches.item(0);
    const origin = event.target;
    if (touch === null || !(origin instanceof Element)) return;
    if (origin.closest(PROTECTED_TARGET_SELECTOR) !== null) return;
    if (hasHorizontalScrollLeft(origin, view)) return;

    const rect = view.getBoundingClientRect();
    if (touch.clientX - rect.left > SIDEBAR_VIEW_EDGE_ZONE_PX) return;

    clearRecoveryTimer();
    measureWidth();
    let baseX = 0;
    let interruptedTransition = false;
    if (activeAnims.length > 0) {
      interruptedTransition = true;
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
      interruptedTransition,
      underlay: resolveSidebarUnderlay(target, layer),
      samples: [{ x: baseX, time: event.timeStamp }],
    };

    if (!listenersAttached) {
      listenersAttached = true;
      const doc = view.ownerDocument;
      doc.addEventListener("touchmove", onTouchMove, { passive: false, capture: true });
      doc.addEventListener("touchend", onTouchEnd, true);
      doc.addEventListener("touchcancel", onTouchCancel, true);
    }
  };

  view.addEventListener("touchstart", onTouchStart, { passive: true });

  const cancelAndReset = (): void => {
    clearRecoveryTimer();
    detachTouchListeners();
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
