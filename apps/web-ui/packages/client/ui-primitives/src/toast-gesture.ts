/**
 * Touch swipe-up-to-dismiss and hold-to-pause gesture controller for `Toast`.
 *
 * Only modifies `transform` and `opacity` during drags and settles with WAAPI springs
 * without reading layout inside `touchmove`.
 */

import { projectMomentum, rubberBand } from "./gesture-physics.ts";
import { computeSpringCurve, prefersReducedMotion } from "./gesture-spring.ts";

const DRAG_THRESHOLD_PX = 5;
const VELOCITY_WINDOW_MS = 90;
const DISMISS_DECELERATION_RATE = 0.99;
const DOWN_RUBBER_BAND_DIM = 72;
const REDUCED_MOTION_FADE_MS = 120;

/** Compute visual vertical offset and opacity for a raw touch `dy` on a toast. */
export function computeToastDragVisuals(
  rawDy: number,
  toastHeight: number,
): { readonly y: number; readonly opacity: number } {
  if (rawDy >= 0) {
    return {
      y: rubberBand(rawDy, DOWN_RUBBER_BAND_DIM),
      opacity: 1,
    };
  }
  const extent = Math.max(84, toastHeight * 2.2);
  const opacity = Math.max(0.15, Math.min(1, 1 - Math.abs(rawDy) / extent));
  return { y: rawDy, opacity };
}

/** Decide whether releasing an upward toast drag commits dismissal or springs back. */
export function shouldCommitToastSwipeUp(
  offsetY: number,
  vyPxPerMs: number,
  toastHeight: number,
): boolean {
  if (offsetY >= -4) return false;
  const threshold = Math.max(28, toastHeight * 0.55);
  const projected = offsetY + projectMomentum(vyPxPerMs, DISMISS_DECELERATION_RATE);
  return projected <= -threshold || (vyPxPerMs <= -0.35 && offsetY <= -8);
}

export function bindToastTouchGestures(
  element: HTMLElement,
  callbacks: {
    readonly onHoldStart: () => void;
    readonly onHoldEnd: () => void;
    readonly onDismiss: () => void;
  },
): () => void {
  let activeId: number | null = null;
  let startY = 0;
  let baseY = 0;
  let currentY = 0;
  let currentOpacity = 1;
  let toastHeight = 44;
  let toastTop = 56;
  let claimed = false;
  let suppressClickUntil = 0;
  let samples: { y: number; time: number }[] = [];
  let anim: Animation | null = null;
  let settleTimer: ReturnType<typeof setTimeout> | null = null;
  let animGen = 0;
  let dismissed = false;
  let moveAttached = false;
  let endAttached = false;

  const clearSettleTimer = (): void => {
    if (settleTimer !== null) {
      clearTimeout(settleTimer);
      settleTimer = null;
    }
  };

  const stopAnim = (captureLive: boolean): void => {
    if (captureLive && anim !== null && typeof getComputedStyle === "function") {
      try {
        const tr = getComputedStyle(element).transform;
        if (tr && tr !== "none" && typeof DOMMatrixReadOnly !== "undefined") {
          const m = new DOMMatrixReadOnly(tr);
          if (Number.isFinite(m.m42)) currentY = m.m42;
        }
        const op = Number.parseFloat(getComputedStyle(element).opacity);
        if (Number.isFinite(op)) currentOpacity = op;
      } catch {
        // Keep tracked values if computed styles are unavailable.
      }
    }
    animGen += 1;
    clearSettleTimer();
    if (anim !== null) {
      anim.onfinish = null;
      anim.oncancel = null;
      anim.cancel();
      anim = null;
    }
  };

  const applyInline = (y: number, opacity: number): void => {
    currentY = y;
    currentOpacity = opacity;
    element.style.transform = `translate3d(-50%, ${Math.round(y * 100) / 100}px, 0)`;
    element.style.opacity = String(Math.round(opacity * 1000) / 1000);
  };

  const clearInline = (): void => {
    currentY = 0;
    currentOpacity = 1;
    element.style.removeProperty("transform");
    element.style.removeProperty("opacity");
  };

  const springBack = (vyPxPerMs: number): void => {
    const fromY = currentY;
    const fromOpacity = currentOpacity;
    stopAnim(false);
    if (prefersReducedMotion() || Math.abs(fromY) < 0.5 || typeof element.animate !== "function") {
      clearInline();
      callbacks.onHoldEnd();
      return;
    }

    const { duration, easing } = computeSpringCurve(-fromY, vyPxPerMs * 1000, {
      omegaN: 22,
      zeta: 0.9,
      minSec: 0.18,
      maxSec: 0.32,
    });
    const gen = ++animGen;
    clearInline();

    const finish = (): void => {
      if (gen !== animGen) return;
      clearSettleTimer();
      anim = null;
      clearInline();
      callbacks.onHoldEnd();
    };

    try {
      anim = element.animate(
        [
          {
            transform: `translate3d(-50%, ${Math.round(fromY * 100) / 100}px, 0)`,
            opacity: fromOpacity,
          },
          { transform: "translate3d(-50%, 0px, 0)", opacity: 1 },
        ],
        { duration, easing },
      );
      anim.onfinish = finish;
      settleTimer = setTimeout(finish, duration + 90);
    } catch {
      finish();
    }
  };

  const commitDismiss = (vyPxPerMs: number): void => {
    dismissed = true;
    element.style.pointerEvents = "none";
    const fromY = currentY;
    const fromOpacity = currentOpacity;
    const endY = -(toastTop + toastHeight + 24);
    stopAnim(false);

    if (typeof element.animate !== "function") {
      element.style.opacity = "0";
      callbacks.onDismiss();
      return;
    }

    if (prefersReducedMotion()) {
      const gen = ++animGen;
      element.style.opacity = "0";
      const finish = (): void => {
        if (gen !== animGen) return;
        clearSettleTimer();
        anim = null;
        callbacks.onDismiss();
      };
      try {
        anim = element.animate([{ opacity: fromOpacity }, { opacity: 0 }], {
          duration: REDUCED_MOTION_FADE_MS,
          easing: "ease-out",
        });
        anim.onfinish = finish;
        settleTimer = setTimeout(finish, REDUCED_MOTION_FADE_MS + 90);
      } catch {
        finish();
      }
      return;
    }

    const speed = Math.min(1, Math.abs(vyPxPerMs) / 1.8);
    const duration = Math.round(Math.max(110, 190 - speed * 75));
    const easing = "cubic-bezier(0.22, 1, 0.36, 1)";
    const gen = ++animGen;
    element.style.transform = `translate3d(-50%, ${endY}px, 0)`;
    element.style.opacity = "0";

    const finish = (): void => {
      if (gen !== animGen) return;
      clearSettleTimer();
      anim = null;
      callbacks.onDismiss();
    };

    try {
      anim = element.animate(
        [
          {
            transform: `translate3d(-50%, ${Math.round(fromY * 100) / 100}px, 0)`,
            opacity: fromOpacity,
          },
          { transform: `translate3d(-50%, ${endY}px, 0)`, opacity: 0 },
        ],
        { duration, easing },
      );
      anim.onfinish = finish;
      settleTimer = setTimeout(finish, duration + 90);
    } catch {
      finish();
    }
  };

  const findTouch = (touches: TouchList, id: number): Touch | null => {
    for (let i = 0; i < touches.length; i += 1) {
      const item = touches.item(i);
      if (item !== null && item.identifier === id) return item;
    }
    return null;
  };

  const detachActive = (): void => {
    const doc = element.ownerDocument;
    if (moveAttached) {
      moveAttached = false;
      doc.removeEventListener("touchmove", onTouchMove, true);
    }
    if (endAttached) {
      endAttached = false;
      doc.removeEventListener("touchend", onTouchEnd, true);
      doc.removeEventListener("touchcancel", onTouchCancel, true);
    }
  };

  const onTouchMove = (event: TouchEvent): void => {
    if (activeId === null || dismissed) return;
    if (event.touches.length !== 1) {
      onTouchCancel();
      return;
    }
    const touch = findTouch(event.touches, activeId);
    if (touch === null) {
      onTouchCancel();
      return;
    }
    const rawDy = baseY + (touch.clientY - startY);
    if (!claimed) {
      if (Math.abs(touch.clientY - startY) < DRAG_THRESHOLD_PX) return;
      claimed = true;
    }
    if (event.cancelable) event.preventDefault();
    const visuals = computeToastDragVisuals(rawDy, toastHeight);
    samples.push({ y: visuals.y, time: event.timeStamp });
    while (samples.length > 1 && event.timeStamp - samples[0]!.time > VELOCITY_WINDOW_MS) {
      samples.shift();
    }
    applyInline(visuals.y, visuals.opacity);
  };

  const onTouchEnd = (event: TouchEvent): void => {
    if (activeId === null || dismissed) return;
    const touch = findTouch(event.changedTouches, activeId);
    if (touch === null && event.touches.length > 0) return;
    const wasClaimed = claimed;
    activeId = null;
    claimed = false;
    detachActive();

    if (!wasClaimed) {
      if (Math.abs(currentY) >= 0.5) springBack(0);
      else callbacks.onHoldEnd();
      return;
    }

    suppressClickUntil = performance.now() + 350;
    const latest = samples[samples.length - 1];
    const first = samples[0];
    const vy =
      latest && first && latest.time > first.time && event.timeStamp - latest.time <= 85
        ? (latest.y - first.y) / (latest.time - first.time)
        : 0;

    if (shouldCommitToastSwipeUp(currentY, vy, toastHeight)) {
      commitDismiss(vy);
    } else {
      springBack(vy);
    }
  };

  const onTouchCancel = (): void => {
    if (activeId === null || dismissed) return;
    const wasClaimed = claimed;
    activeId = null;
    claimed = false;
    detachActive();
    if (wasClaimed || Math.abs(currentY) >= 0.5) {
      springBack(0);
    } else {
      callbacks.onHoldEnd();
    }
  };

  const onTouchStart = (event: TouchEvent): void => {
    if (dismissed || event.touches.length !== 1) return;
    const touch = event.touches.item(0);
    if (touch === null) return;
    callbacks.onHoldStart();

    if (anim !== null) {
      stopAnim(true);
      applyInline(currentY, currentOpacity);
    }
    const rect = element.getBoundingClientRect();
    toastHeight = rect.height || element.offsetHeight || 44;
    toastTop = rect.top;

    activeId = touch.identifier;
    startY = touch.clientY;
    baseY = currentY;
    claimed = false;
    samples = [{ y: currentY, time: event.timeStamp }];

    const doc = element.ownerDocument;
    if (!moveAttached) {
      moveAttached = true;
      doc.addEventListener("touchmove", onTouchMove, { passive: false, capture: true });
    }
    if (!endAttached) {
      endAttached = true;
      doc.addEventListener("touchend", onTouchEnd, true);
      doc.addEventListener("touchcancel", onTouchCancel, true);
    }
  };

  const onClickCapture = (event: MouseEvent): void => {
    if (performance.now() < suppressClickUntil) {
      event.preventDefault();
      event.stopPropagation();
    }
  };

  element.addEventListener("touchstart", onTouchStart, { passive: true });
  element.addEventListener("click", onClickCapture, true);

  return () => {
    detachActive();
    stopAnim(false);
    element.removeEventListener("touchstart", onTouchStart);
    element.removeEventListener("click", onClickCapture, true);
    element.style.removeProperty("pointer-events");
    clearInline();
  };
}
