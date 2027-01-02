/**
 * Touch, pointer, wheel, and WAAPI spring gesture controller for `ImageLightbox`.
 *
 * Touch hot paths (`touchmove`) avoid layout reads and React state updates, using
 * resting image center & viewport bounds cached at gesture start and compositor-only
 * `transform`/`opacity` updates.
 */

import { rubberBand } from "./gesture-physics.ts";
import { computeSpringCurve, prefersReducedMotion } from "./gesture-spring.ts";
import {
  LIGHTBOX_DESKTOP_DBLCLICK_ZOOM,
  LIGHTBOX_DBLCLICK_ZOOM,
  LIGHTBOX_MAX_ZOOM,
  LIGHTBOX_MIN_ZOOM,
  LIGHTBOX_ZOOM_SNAP,
  buildInertialPanTrajectory,
  clampPanOffset,
  computeDismissDragVisuals,
  computeDoubleTapZoomTarget,
  computePanLimits,
  computePinchSettleTarget,
  projectVelocityTowardTarget,
  resolveGallerySwipeDirection,
  rubberBandPanOffset,
  rubberBandZoom,
  shouldCommitVerticalDismiss,
  type LightboxTransform,
  type PanBounds,
} from "./image-lightbox-physics.ts";
import { computeWheelZoom, normalizeWheelDelta } from "./image-viewport-math.ts";

export interface LightboxGestureOptions {
  readonly view: HTMLElement;
  readonly frame: HTMLElement;
  readonly mask: HTMLElement | null;
  readonly canNavigatePrevious: boolean;
  readonly canNavigateNext: boolean;
  readonly enterDirection?: -1 | 0 | 1 | undefined;
  readonly onNavigate?: ((direction: -1 | 1) => void) | undefined;
  readonly onSwipeDismiss?: (() => void) | undefined;
  readonly onSuppressMaskMouse?: ((untilMs: number) => void) | undefined;
}

const TOUCH_DRAG_THRESHOLD_PX = 8;
const DOUBLE_TAP_WINDOW_MS = 280;
const DOUBLE_TAP_DISTANCE_PX = 30;
const VELOCITY_WINDOW_MS = 90;
const REDUCED_MOTION_FADE_MS = 120;

interface TouchSample {
  readonly x: number;
  readonly y: number;
  readonly time: number;
}

type TouchMode = "idle" | "pending" | "pinch" | "zoom-pan" | "dismiss" | "swipe-nav";

function computeVelocity(samples: readonly TouchSample[], now: number): { vx: number; vy: number } {
  const latest = samples[samples.length - 1];
  if (latest === undefined || now - latest.time > 85) return { vx: 0, vy: 0 };
  const first = samples[0];
  if (first === undefined || latest.time <= first.time) return { vx: 0, vy: 0 };
  const dt = latest.time - first.time;
  return {
    vx: (latest.x - first.x) / dt,
    vy: (latest.y - first.y) / dt,
  };
}

function formatTransform(scale: number, x: number, y: number): string {
  const rx = Math.round(x * 100) / 100;
  const ry = Math.round(y * 100) / 100;
  const rs = Math.round(scale * 10000) / 10000;
  return `translate3d(${rx}px, ${ry}px, 0) scale(${rs})`;
}

/**
 * Bind touch pinch/pan/double-tap/dismiss/gallery-swipe, desktop wheel zoom/pan,
 * zoomed mouse drag-pan, and double-click zoom onto a single shared `(scale, x, y)` state.
 */
export function bindLightboxGestures({
  view,
  frame,
  mask,
  canNavigatePrevious,
  canNavigateNext,
  enterDirection = 0,
  onNavigate,
  onSwipeDismiss,
  onSuppressMaskMouse,
}: LightboxGestureOptions): () => void {
  const hasHorizontalNav = canNavigatePrevious || canNavigateNext;

  let scale = 1;
  let x = 0;
  let y = 0;
  let zoomed = false;
  let panning = false;
  let dismissing = false;

  // Cached resting geometry updated on gesture start & ResizeObserver (never in touchmove).
  let viewWidth = 0;
  let viewHeight = 0;
  let imgWidth = 0;
  let imgHeight = 0;
  let restCenterX = 0;
  let restCenterY = 0;
  let imgCenterClientX = 0;
  let imgCenterClientY = 0;

  let frameAnim: Animation | null = null;
  let maskAnim: Animation | null = null;
  let settleTimer: ReturnType<typeof setTimeout> | null = null;
  let animGen = 0;
  let closingViaSwipe = false;
  /** Direction already committed; navigation must run even if the exit animation is cancelled. */
  let committedGalleryDirection: -1 | 1 | null = null;
  let unbindingGestures = false;

  let touchMode: TouchMode = "idle";
  let touchStartX = 0;
  let touchStartY = 0;
  let touchStartTime = 0;
  let touchOriginX = 0;
  let touchOriginY = 0;
  let touchStartOnFrame = false;
  let touchSamples: TouchSample[] = [];
  let pinchState: {
    startMidX: number;
    startMidY: number;
    startDist: number;
    baseScale: number;
    baseX: number;
    baseY: number;
    lastAnchorX: number;
    lastAnchorY: number;
  } | null = null;
  let lastTap: { time: number; x: number; y: number } | null = null;

  let mouseDrag: {
    pointerId: number;
    startX: number;
    startY: number;
    originX: number;
    originY: number;
    bounds: PanBounds;
  } | null = null;

  const isInteractiveControl = (target: EventTarget | null): boolean =>
    target instanceof Element &&
    target.closest(
      "[data-image-annotator-ui], [data-image-annotator-canvas], button, a, input, textarea, select",
    ) !== null;

  const measureBounds = (): void => {
    const viewRect = view.getBoundingClientRect();
    viewWidth = viewRect.width;
    viewHeight = viewRect.height;
    imgWidth = frame.offsetWidth;
    imgHeight = frame.offsetHeight;
    // Use the untransformed resting center of `frame` (offsetLeft/offsetTop ignore CSS transforms)
    // so asymmetric backdrop padding (safe-area, titlebar, annotator clearance) never skews zoom anchors.
    if (frame.offsetParent === view && imgWidth > 0 && imgHeight > 0) {
      restCenterX = frame.offsetLeft + imgWidth / 2;
      restCenterY = frame.offsetTop + imgHeight / 2;
      imgCenterClientX = viewRect.left + restCenterX;
      imgCenterClientY = viewRect.top + restCenterY;
    } else {
      const imgRect = frame.getBoundingClientRect();
      imgCenterClientX = imgRect.left + imgRect.width / 2 - x;
      imgCenterClientY = imgRect.top + imgRect.height / 2 - y;
      restCenterX = imgCenterClientX - viewRect.left;
      restCenterY = imgCenterClientY - viewRect.top;
    }
  };

  const panBoundsFor = (nextScale: number): PanBounds =>
    computePanLimits(
      viewWidth,
      viewHeight,
      imgWidth,
      imgHeight,
      nextScale,
      restCenterX,
      restCenterY,
    );

  const setZoomed = (next: boolean): void => {
    if (zoomed === next) return;
    zoomed = next;
    if (next) frame.setAttribute("data-zoomed", "true");
    else frame.removeAttribute("data-zoomed");
  };

  const setPanning = (next: boolean): void => {
    if (panning === next) return;
    panning = next;
    if (next) frame.setAttribute("data-panning", "true");
    else frame.removeAttribute("data-panning");
  };

  const setDismissing = (next: boolean): void => {
    if (dismissing === next) return;
    dismissing = next;
    if (next) view.setAttribute("data-dismissing", "true");
    else view.removeAttribute("data-dismissing");
  };

  const clearSettleTimer = (): void => {
    if (settleTimer !== null) {
      clearTimeout(settleTimer);
      settleTimer = null;
    }
  };

  const captureVisualTransform = (): void => {
    if (frameAnim === null || typeof getComputedStyle !== "function") return;
    try {
      const matrixStr = getComputedStyle(frame).transform;
      if (matrixStr && matrixStr !== "none" && typeof DOMMatrixReadOnly !== "undefined") {
        const m = new DOMMatrixReadOnly(matrixStr);
        if (Number.isFinite(m.m11) && m.m11 > 0.05) scale = m.m11;
        if (Number.isFinite(m.m41)) x = m.m41;
        if (Number.isFinite(m.m42)) y = m.m42;
      }
      if (mask !== null && maskAnim !== null) {
        const op = Number.parseFloat(getComputedStyle(mask).opacity);
        if (Number.isFinite(op)) mask.style.opacity = String(op);
      }
    } catch {
      // Fall back to tracked state if computed matrix cannot be parsed.
    }
  };

  const stopAnimations = (captureLive: boolean): void => {
    if (captureLive) captureVisualTransform();
    animGen += 1;
    clearSettleTimer();
    if (frameAnim !== null) {
      frameAnim.onfinish = null;
      frameAnim.oncancel = null;
      frameAnim.cancel();
      frameAnim = null;
    }
    if (maskAnim !== null) {
      maskAnim.onfinish = null;
      maskAnim.oncancel = null;
      maskAnim.cancel();
      maskAnim = null;
    }
    frame.style.removeProperty("opacity");
    flushCommittedGalleryNavigation();
  };

  const applyImmediate = (
    nextScale: number,
    nextX: number,
    nextY: number,
    allowUnzoomedTransform = false,
  ): void => {
    scale = nextScale;
    x = nextX;
    y = nextY;
    if (
      !allowUnzoomedTransform &&
      scale <= LIGHTBOX_ZOOM_SNAP &&
      Math.abs(x) < 0.25 &&
      Math.abs(y) < 0.25
    ) {
      scale = 1;
      x = 0;
      y = 0;
      frame.style.removeProperty("transform");
      setZoomed(false);
      setPanning(false);
    } else {
      frame.style.transform = formatTransform(scale, x, y);
      setZoomed(scale > LIGHTBOX_ZOOM_SNAP);
    }
    frame.dispatchEvent(new Event("lightboxtransform"));
  };

  const flushCommittedGalleryNavigation = (): void => {
    const direction = committedGalleryDirection;
    if (direction === null) return;
    committedGalleryDirection = null;
    if (unbindingGestures) return;
    frame.style.removeProperty("opacity");
    applyImmediate(1, 0, 0);
    onNavigate?.(direction);
  };

  const clampAndDraw = (): void => {
    if (scale <= LIGHTBOX_ZOOM_SNAP) {
      applyImmediate(1, 0, 0);
      return;
    }
    const clamped = clampPanOffset(x, y, panBoundsFor(scale));
    applyImmediate(scale, clamped.x, clamped.y);
  };

  const animateToTransform = (
    target: LightboxTransform,
    options?: {
      readonly vx?: number;
      readonly vy?: number;
      readonly omegaN?: number;
      readonly zeta?: number;
      readonly maskFromOpacity?: number;
      readonly maskToOpacity?: number;
      readonly onComplete?: () => void;
    },
  ): void => {
    const fromTransform = formatTransform(scale, x, y);
    const toTransform = formatTransform(target.scale, target.x, target.y);
    const dx = target.x - x;
    const dy = target.y - y;
    const dist = Math.hypot(
      dx,
      dy,
      (target.scale - scale) * Math.max(160, Math.min(viewWidth, viewHeight) * 0.4),
    );
    stopAnimations(false);
    const reduced = prefersReducedMotion();
    if (reduced || dist < 0.5 || typeof frame.animate !== "function") {
      applyImmediate(target.scale, target.x, target.y);
      if (mask !== null && options?.maskToOpacity !== undefined) {
        if (options.maskToOpacity >= 0.999) mask.style.removeProperty("opacity");
        else mask.style.opacity = String(options.maskToOpacity);
      }
      setDismissing(false);
      options?.onComplete?.();
      return;
    }

    // Signed projection onto (current -> target) preserves outward velocity for smooth turnaround.
    const signedVelocity = projectVelocityTowardTarget(dx, dy, options?.vx ?? 0, options?.vy ?? 0);
    const { duration, easing } = computeSpringCurve(dist, signedVelocity, {
      omegaN: options?.omegaN ?? 21,
      zeta: options?.zeta ?? 0.96,
      minSec: 0.2,
      maxSec: 0.38,
    });
    const gen = ++animGen;
    applyImmediate(target.scale, target.x, target.y);
    if (mask !== null && options?.maskToOpacity !== undefined) {
      if (options.maskToOpacity >= 0.999) mask.style.removeProperty("opacity");
      else mask.style.opacity = String(options.maskToOpacity);
    }

    const finish = (): void => {
      if (gen !== animGen) return;
      clearSettleTimer();
      frameAnim = null;
      maskAnim = null;
      setDismissing(false);
      applyImmediate(target.scale, target.x, target.y);
      options?.onComplete?.();
    };

    try {
      frameAnim = frame.animate([{ transform: fromTransform }, { transform: toTransform }], {
        duration,
        easing,
      });
      if (
        mask !== null &&
        options?.maskFromOpacity !== undefined &&
        options?.maskToOpacity !== undefined
      ) {
        maskAnim = mask.animate(
          [{ opacity: options.maskFromOpacity }, { opacity: options.maskToOpacity }],
          { duration, easing },
        );
      }
      frameAnim.onfinish = finish;
      settleTimer = setTimeout(finish, duration + 90);
    } catch {
      finish();
    }
  };

  const animateInertialPan = (vx: number, vy: number): void => {
    const bounds = panBoundsFor(scale);
    const outOfBounds =
      x < bounds.minX - 0.5 ||
      x > bounds.maxX + 0.5 ||
      y < bounds.minY - 0.5 ||
      y > bounds.maxY + 0.5;
    const speed = Math.hypot(vx, vy);
    if (!outOfBounds && speed < 0.06) {
      clampAndDraw();
      return;
    }

    const reduced = prefersReducedMotion();
    if (reduced || typeof frame.animate !== "function") {
      clampAndDraw();
      return;
    }

    const trajectory = buildInertialPanTrajectory(x, y, vx, vy, bounds, viewWidth, viewHeight);
    if (trajectory.samples.length < 2) {
      clampAndDraw();
      return;
    }

    stopAnimations(false);
    const gen = ++animGen;
    const fixedScale = scale;
    const keyframes = trajectory.samples.map((pt) => ({
      transform: formatTransform(fixedScale, pt.x, pt.y),
    }));
    // Write final resting inline transform up front so finishing fill:none hands off seamlessly.
    applyImmediate(fixedScale, trajectory.finalX, trajectory.finalY);

    const finish = (): void => {
      if (gen !== animGen) return;
      clearSettleTimer();
      frameAnim = null;
      applyImmediate(fixedScale, trajectory.finalX, trajectory.finalY);
    };

    try {
      frameAnim = frame.animate(keyframes, {
        duration: trajectory.durationMs,
        easing: "linear",
      });
      frameAnim.onfinish = finish;
      settleTimer = setTimeout(finish, trajectory.durationMs + 90);
    } catch {
      finish();
    }
  };

  const commitVerticalDismiss = (dy: number, vy: number): void => {
    closingViaSwipe = true;
    view.style.pointerEvents = "none";
    const reduced = prefersReducedMotion();
    const currentMaskOpacity = mask !== null ? Number.parseFloat(mask.style.opacity || "1") : 1;
    const direction = Math.sign(dy || vy || 1);
    const endY = dy + direction * Math.max(240, viewHeight * 0.45);
    const endScale = Math.max(0.55, scale * 0.85);
    const fromTransform = formatTransform(scale, x, y);
    const toTransform = formatTransform(endScale, x, endY);

    stopAnimations(false);
    if (reduced || typeof frame.animate !== "function") {
      frame.style.opacity = "0";
      if (mask !== null) mask.style.opacity = "0";
      view.setAttribute("data-swipe-dismissed", "true");
      onSwipeDismiss?.();
      return;
    }

    const duration = Math.round(
      Math.max(140, Math.min(230, 220 - Math.min(1, Math.abs(vy) / 2.2) * 80)),
    );
    const easing = "cubic-bezier(0.22, 1, 0.36, 1)";
    const gen = ++animGen;
    frame.style.transform = toTransform;
    frame.style.opacity = "0";
    if (mask !== null) mask.style.opacity = "0";

    const finish = (): void => {
      if (gen !== animGen) return;
      clearSettleTimer();
      frameAnim = null;
      maskAnim = null;
      view.setAttribute("data-swipe-dismissed", "true");
      onSwipeDismiss?.();
    };

    try {
      frameAnim = frame.animate(
        [
          { transform: fromTransform, opacity: 1 },
          { transform: toTransform, opacity: 0 },
        ],
        { duration, easing },
      );
      if (mask !== null) {
        maskAnim = mask.animate([{ opacity: currentMaskOpacity }, { opacity: 0 }], {
          duration,
          easing,
        });
      }
      frameAnim.onfinish = finish;
      settleTimer = setTimeout(finish, duration + 90);
    } catch {
      finish();
    }
  };

  const commitGallerySwipe = (direction: -1 | 1, vx: number): void => {
    const reduced = prefersReducedMotion();
    const canAnimate = typeof frame.animate === "function";
    stopAnimations(false);
    if (!canAnimate) {
      applyImmediate(1, 0, 0);
      onNavigate?.(direction);
      return;
    }

    committedGalleryDirection = direction;
    const gen = ++animGen;
    const finish = (): void => {
      if (gen !== animGen) return;
      clearSettleTimer();
      frameAnim = null;
      flushCommittedGalleryNavigation();
    };

    if (reduced) {
      frame.style.opacity = "0";
      try {
        frameAnim = frame.animate([{ opacity: 1 }, { opacity: 0 }], {
          duration: REDUCED_MOTION_FADE_MS,
          easing: "ease-out",
        });
        frameAnim.onfinish = finish;
        settleTimer = setTimeout(finish, REDUCED_MOTION_FADE_MS + 90);
      } catch {
        finish();
      }
      return;
    }

    const targetX = -direction * (Math.max(viewWidth, 320) + 32);
    const fromTransform = formatTransform(1, x, 0);
    const toTransform = formatTransform(1, targetX, 0);
    const duration = Math.round(
      Math.max(120, Math.min(200, 190 - Math.min(1, Math.abs(vx) / 2.2) * 70)),
    );
    const easing = "cubic-bezier(0.22, 1, 0.36, 1)";
    frame.style.transform = toTransform;
    frame.style.opacity = "0";

    try {
      frameAnim = frame.animate(
        [
          { transform: fromTransform, opacity: 1 },
          { transform: toTransform, opacity: 0 },
        ],
        { duration, easing },
      );
      frameAnim.onfinish = finish;
      settleTimer = setTimeout(finish, duration + 90);
    } catch {
      finish();
    }
  };

  const runDoubleTapAt = (
    clientX: number,
    clientY: number,
    zoomTarget = LIGHTBOX_DBLCLICK_ZOOM,
  ): void => {
    measureBounds();
    if (imgWidth <= 0 || imgHeight <= 0) return;
    const anchorX = clientX - imgCenterClientX;
    const anchorY = clientY - imgCenterClientY;
    const target = computeDoubleTapZoomTarget(
      { scale, x, y },
      anchorX,
      anchorY,
      viewWidth,
      viewHeight,
      imgWidth,
      imgHeight,
      zoomTarget,
      restCenterX,
      restCenterY,
    );
    animateToTransform(target, { omegaN: 22, zeta: 0.98 });
  };

  const recordSample = (sx: number, sy: number, time: number): void => {
    touchSamples.push({ x: sx, y: sy, time });
    while (touchSamples.length > 1 && time - touchSamples[0]!.time > VELOCITY_WINDOW_MS) {
      touchSamples.shift();
    }
  };

  const beginPinch = (a: Touch, b: Touch): void => {
    measureBounds();
    const midX = (a.clientX + b.clientX) / 2 - imgCenterClientX;
    const midY = (a.clientY + b.clientY) / 2 - imgCenterClientY;
    const dist = Math.max(1, Math.hypot(b.clientX - a.clientX, b.clientY - a.clientY));
    setDismissing(false);
    if (mask !== null) mask.style.removeProperty("opacity");
    touchMode = "pinch";
    pinchState = {
      startMidX: midX,
      startMidY: midY,
      startDist: dist,
      baseScale: scale,
      baseX: x,
      baseY: y,
      lastAnchorX: midX,
      lastAnchorY: midY,
    };
  };

  const onTouchStart = (event: TouchEvent): void => {
    if (closingViaSwipe || isInteractiveControl(event.target)) return;
    if (event.touches.length > 2) return;

    // Interrupt any running WAAPI coast/spring/zoom from its exact live on-screen position.
    // A committed gallery swipe navigates once here; do not start a gesture on the outgoing image.
    if (frameAnim !== null || maskAnim !== null || committedGalleryDirection !== null) {
      const interruptedGallery = committedGalleryDirection !== null;
      stopAnimations(true);
      if (interruptedGallery) {
        if (event.cancelable) event.preventDefault();
        onSuppressMaskMouse?.(performance.now() + 450);
        return;
      }
      applyImmediate(scale, x, y, true);
    }

    if (event.touches.length === 2) {
      const a = event.touches[0]!;
      const b = event.touches[1]!;
      lastTap = null;
      if (event.cancelable) event.preventDefault();
      onSuppressMaskMouse?.(performance.now() + 450);
      beginPinch(a, b);
      return;
    }

    if (event.touches.length === 1) {
      const t = event.touches[0]!;
      measureBounds();
      touchMode = "pending";
      pinchState = null;
      touchStartX = t.clientX;
      touchStartY = t.clientY;
      touchStartTime = event.timeStamp;
      touchOriginX = x;
      touchOriginY = y;
      touchStartOnFrame = event.target instanceof Node && frame.contains(event.target);
      touchSamples = [{ x: t.clientX, y: t.clientY, time: event.timeStamp }];
    }
  };

  const onTouchMove = (event: TouchEvent): void => {
    if (closingViaSwipe) return;

    if (event.touches.length === 2) {
      const a = event.touches[0]!;
      const b = event.touches[1]!;
      if (event.cancelable) event.preventDefault();
      if (touchMode !== "pinch" || pinchState === null) {
        beginPinch(a, b);
        return;
      }
      const midX = (a.clientX + b.clientX) / 2 - imgCenterClientX;
      const midY = (a.clientY + b.clientY) / 2 - imgCenterClientY;
      const dist = Math.max(1, Math.hypot(b.clientX - a.clientX, b.clientY - a.clientY));
      const rawScale = (pinchState.baseScale * dist) / pinchState.startDist;
      const nextScale = rubberBandZoom(rawScale);
      const ratio = nextScale / Math.max(0.001, pinchState.baseScale);
      const rawX = midX + (pinchState.baseX - pinchState.startMidX) * ratio;
      const rawY = midY + (pinchState.baseY - pinchState.startMidY) * ratio;
      pinchState.lastAnchorX = midX;
      pinchState.lastAnchorY = midY;

      const pan = rubberBandPanOffset(rawX, rawY, panBoundsFor(nextScale), viewWidth, viewHeight);
      applyImmediate(nextScale, pan.x, pan.y, true);
      return;
    }

    if (event.touches.length !== 1 || touchMode === "idle") return;
    const t = event.touches[0]!;
    const dx = t.clientX - touchStartX;
    const dy = t.clientY - touchStartY;

    if (touchMode === "pending") {
      const dist = Math.hypot(dx, dy);
      if (dist < TOUCH_DRAG_THRESHOLD_PX) return;
      lastTap = null;
      onSuppressMaskMouse?.(performance.now() + 450);
      if (scale > LIGHTBOX_ZOOM_SNAP) {
        touchMode = "zoom-pan";
        // Re-anchor past deadzone to eliminate initial snap.
        touchStartX = t.clientX;
        touchStartY = t.clientY;
        touchOriginX = x;
        touchOriginY = y;
        touchSamples = [{ x, y, time: event.timeStamp }];
      } else if (hasHorizontalNav && Math.abs(dx) > Math.abs(dy) * 1.15) {
        touchMode = "swipe-nav";
        touchStartX = t.clientX - Math.sign(dx) * 2;
        touchSamples = [{ x: 0, y: 0, time: event.timeStamp }];
      } else {
        touchMode = "dismiss";
        touchStartY = t.clientY - Math.sign(dy) * 2;
        touchStartX = t.clientX;
        setDismissing(true);
        touchSamples = [{ x: 0, y: 0, time: event.timeStamp }];
      }
    }

    if (event.cancelable) event.preventDefault();

    if (touchMode === "zoom-pan") {
      const rawX = touchOriginX + (t.clientX - touchStartX);
      const rawY = touchOriginY + (t.clientY - touchStartY);
      const pan = rubberBandPanOffset(rawX, rawY, panBoundsFor(scale), viewWidth, viewHeight);
      recordSample(pan.x, pan.y, event.timeStamp);
      applyImmediate(scale, pan.x, pan.y, true);
      return;
    }

    if (touchMode === "dismiss") {
      const moveX = t.clientX - touchStartX;
      const moveY = t.clientY - touchStartY;
      const visuals = computeDismissDragVisuals(moveX, moveY, viewHeight);
      recordSample(visuals.x, visuals.y, event.timeStamp);
      applyImmediate(visuals.scale, visuals.x, visuals.y, true);
      if (mask !== null) mask.style.opacity = String(visuals.maskOpacity);
      return;
    }

    if (touchMode === "swipe-nav") {
      const rawX = t.clientX - touchStartX;
      const blocked = (rawX > 0 && !canNavigatePrevious) || (rawX < 0 && !canNavigateNext);
      const moveX = blocked ? rubberBand(rawX, Math.max(160, viewWidth)) : rawX;
      recordSample(moveX, 0, event.timeStamp);
      applyImmediate(1, moveX, 0, true);
    }
  };

  const settlePendingRelease = (): void => {
    const zoomedNow = scale > LIGHTBOX_ZOOM_SNAP;
    if (!zoomedNow) {
      const maskOpacity = mask !== null ? Number.parseFloat(mask.style.opacity || "1") : 1;
      const maskDimmed = mask !== null && mask.style.opacity !== "" && maskOpacity < 0.999;
      const atRest =
        Math.abs(x) < 0.5 &&
        Math.abs(y) < 0.5 &&
        Math.abs(scale - 1) <= 0.001 &&
        !maskDimmed &&
        !dismissing &&
        frame.style.transform === "";
      if (atRest) return;
      setDismissing(false);
      animateToTransform(
        { scale: 1, x: 0, y: 0 },
        {
          omegaN: 20,
          zeta: 0.9,
          maskFromOpacity: Number.isFinite(maskOpacity) ? maskOpacity : 1,
          maskToOpacity: 1,
        },
      );
      return;
    }

    const clamped = clampPanOffset(x, y, panBoundsFor(scale));
    const needsClamp = Math.abs(clamped.x - x) >= 0.01 || Math.abs(clamped.y - y) >= 0.01;
    const maskOpacity = mask !== null ? Number.parseFloat(mask.style.opacity || "1") : 1;
    const maskDimmed = mask !== null && mask.style.opacity !== "" && maskOpacity < 0.999;
    if (!needsClamp && !maskDimmed && !dismissing) return;
    setDismissing(false);
    if (maskDimmed && mask !== null) mask.style.removeProperty("opacity");
    if (needsClamp) animateToTransform({ scale, x: clamped.x, y: clamped.y });
  };

  const onTouchEndOrCancel = (event: TouchEvent): void => {
    if (closingViaSwipe) return;

    // 2 -> 1 finger transition after pinch: continue panning seamlessly if within valid zoom range.
    if (touchMode === "pinch" && event.touches.length === 1) {
      const remaining = event.touches[0]!;
      if (scale >= LIGHTBOX_MIN_ZOOM && scale <= LIGHTBOX_MAX_ZOOM && scale > LIGHTBOX_ZOOM_SNAP) {
        touchMode = "zoom-pan";
        pinchState = null;
        touchStartX = remaining.clientX;
        touchStartY = remaining.clientY;
        touchOriginX = x;
        touchOriginY = y;
        touchSamples = [{ x, y, time: event.timeStamp }];
        return;
      }
    }

    if (event.touches.length > 0) return;

    const endedMode = touchMode;
    const endedPinch = pinchState;
    touchMode = "idle";
    pinchState = null;

    if (endedMode === "pinch") {
      onSuppressMaskMouse?.(performance.now() + 450);
      const target = computePinchSettleTarget(
        { scale, x, y },
        endedPinch?.lastAnchorX ?? 0,
        endedPinch?.lastAnchorY ?? 0,
        viewWidth,
        viewHeight,
        imgWidth,
        imgHeight,
        restCenterX,
        restCenterY,
      );
      animateToTransform(target, { omegaN: 20, zeta: 0.92 });
      return;
    }

    if (endedMode === "zoom-pan") {
      onSuppressMaskMouse?.(performance.now() + 450);
      if (event.type === "touchcancel") {
        const clamped = clampPanOffset(x, y, panBoundsFor(scale));
        animateToTransform({ scale, x: clamped.x, y: clamped.y });
      } else {
        const { vx, vy } = computeVelocity(touchSamples, event.timeStamp);
        animateInertialPan(vx, vy);
      }
      return;
    }

    if (endedMode === "dismiss") {
      onSuppressMaskMouse?.(performance.now() + 450);
      const { vx, vy } = computeVelocity(touchSamples, event.timeStamp);
      const maskOp = mask !== null ? Number.parseFloat(mask.style.opacity || "1") : 1;
      if (event.type !== "touchcancel" && shouldCommitVerticalDismiss(y, vy, viewHeight)) {
        commitVerticalDismiss(y, vy);
      } else {
        animateToTransform(
          { scale: 1, x: 0, y: 0 },
          { vx, vy, omegaN: 20, zeta: 0.9, maskFromOpacity: maskOp, maskToOpacity: 1 },
        );
      }
      return;
    }

    if (endedMode === "swipe-nav") {
      onSuppressMaskMouse?.(performance.now() + 450);
      const { vx } = computeVelocity(touchSamples, event.timeStamp);
      const dir =
        event.type === "touchcancel"
          ? 0
          : resolveGallerySwipeDirection(x, vx, viewWidth, canNavigatePrevious, canNavigateNext);
      if (dir !== 0) {
        commitGallerySwipe(dir, vx);
      } else {
        animateToTransform({ scale: 1, x: 0, y: 0 }, { vx, omegaN: 22, zeta: 0.94 });
      }
      return;
    }

    if (endedMode === "pending") {
      if (committedGalleryDirection !== null) {
        stopAnimations(false);
        return;
      }
      let zoomedFromDoubleTap = false;
      if (event.type === "touchend") {
        const elapsed = event.timeStamp - touchStartTime;
        if (touchStartOnFrame && elapsed <= 260) {
          const now = event.timeStamp;
          if (
            lastTap !== null &&
            now - lastTap.time <= DOUBLE_TAP_WINDOW_MS &&
            Math.hypot(touchStartX - lastTap.x, touchStartY - lastTap.y) <= DOUBLE_TAP_DISTANCE_PX
          ) {
            lastTap = null;
            zoomedFromDoubleTap = true;
            if (event.cancelable) event.preventDefault();
            onSuppressMaskMouse?.(performance.now() + 450);
            runDoubleTapAt(touchStartX, touchStartY);
          } else {
            lastTap = { time: now, x: touchStartX, y: touchStartY };
          }
        }
      }
      if (!zoomedFromDoubleTap) settlePendingRelease();
    }
  };

  // --- Desktop wheel, mouse drag-pan, and double-click ---

  const onWheel = (event: WheelEvent): void => {
    if (isInteractiveControl(event.target)) return;
    event.preventDefault();
    event.stopPropagation();
    const interruptedGallery = committedGalleryDirection !== null;
    stopAnimations(true);
    if (interruptedGallery) return;
    measureBounds();
    if (imgWidth <= 0 || imgHeight <= 0) return;

    if (event.shiftKey && !event.ctrlKey) {
      if (scale <= LIGHTBOX_ZOOM_SNAP) return;
      const dx = -normalizeWheelDelta(
        event.deltaX,
        event.deltaMode,
        viewWidth || window.innerWidth,
      );
      const dy = -normalizeWheelDelta(
        event.deltaY,
        event.deltaMode,
        viewHeight || window.innerHeight,
      );
      x += dx;
      y += dy;
      clampAndDraw();
      return;
    }

    const next = computeWheelZoom(
      scale,
      event.deltaY,
      event.deltaMode,
      Boolean(event.ctrlKey),
      LIGHTBOX_MIN_ZOOM,
      LIGHTBOX_MAX_ZOOM,
      viewHeight || window.innerHeight,
    );
    if (next <= LIGHTBOX_ZOOM_SNAP) {
      applyImmediate(1, 0, 0);
      return;
    }
    const anchorX = event.clientX - imgCenterClientX;
    const anchorY = event.clientY - imgCenterClientY;
    const ratio = next / scale;
    x = anchorX + (x - anchorX) * ratio;
    y = anchorY + (y - anchorY) * ratio;
    scale = next;
    clampAndDraw();
  };

  const endMouseDrag = (pointerId?: number): void => {
    if (mouseDrag === null) return;
    if (pointerId !== undefined && mouseDrag.pointerId !== pointerId) return;
    const activeId = mouseDrag.pointerId;
    mouseDrag = null;
    try {
      if (frame.hasPointerCapture?.(activeId)) frame.releasePointerCapture(activeId);
    } catch {
      // Capture may already have been released by the browser.
    }
    setPanning(false);
  };

  const onPointerDown = (event: PointerEvent): void => {
    if (event.pointerType !== "mouse" || event.button !== 0 || scale <= LIGHTBOX_ZOOM_SNAP) return;
    stopAnimations(true);
    event.preventDefault();
    event.stopPropagation();
    measureBounds();
    mouseDrag = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      originX: x,
      originY: y,
      bounds: panBoundsFor(scale),
    };
    try {
      frame.setPointerCapture?.(event.pointerId);
    } catch {
      // Ignore synthetic events without an active pointer.
    }
    setPanning(true);
  };

  const onPointerMove = (event: PointerEvent): void => {
    if (mouseDrag === null || event.pointerId !== mouseDrag.pointerId) return;
    event.preventDefault();
    const clamped = clampPanOffset(
      mouseDrag.originX + (event.clientX - mouseDrag.startX),
      mouseDrag.originY + (event.clientY - mouseDrag.startY),
      mouseDrag.bounds,
    );
    applyImmediate(scale, clamped.x, clamped.y);
  };

  const onPointerUp = (event: PointerEvent): void => {
    endMouseDrag(event.pointerId);
  };

  const onWindowBlur = (): void => {
    endMouseDrag();
  };

  const onDoubleClick = (event: MouseEvent): void => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    runDoubleTapAt(event.clientX, event.clientY, LIGHTBOX_DESKTOP_DBLCLICK_ZOOM);
  };

  // Slide in after a touch gallery swipe. Reduced motion fades opacity only.
  if (enterDirection !== 0 && typeof frame.animate === "function") {
    const reduced = prefersReducedMotion();
    const gen = ++animGen;
    try {
      let duration: number;
      if (reduced) {
        duration = REDUCED_MOTION_FADE_MS;
        frameAnim = frame.animate([{ opacity: 0 }, { opacity: 1 }], {
          duration,
          easing: "ease-out",
          fill: "backwards",
        });
      } else {
        const startOffset = enterDirection * 56;
        const curve = computeSpringCurve(startOffset, 0, {
          omegaN: 22,
          zeta: 0.98,
          minSec: 0.18,
          maxSec: 0.28,
        });
        duration = curve.duration;
        frameAnim = frame.animate(
          [
            { transform: `translate3d(${startOffset}px, 0, 0)`, opacity: 0.4 },
            { transform: "translate3d(0px, 0, 0)", opacity: 1 },
          ],
          { duration, easing: curve.easing },
        );
      }
      const finishEnter = (): void => {
        if (gen !== animGen) return;
        clearSettleTimer();
        frameAnim = null;
      };
      frameAnim.onfinish = finishEnter;
      settleTimer = setTimeout(finishEnter, duration + 90);
    } catch {
      // Ignore unsupported WAAPI environments.
    }
  }

  view.removeAttribute("data-swipe-dismissed");
  measureBounds();
  const resize =
    typeof ResizeObserver === "function"
      ? new ResizeObserver(() => {
          measureBounds();
          if (touchMode === "idle" && frameAnim === null) clampAndDraw();
        })
      : null;
  resize?.observe(view);
  resize?.observe(frame);

  view.addEventListener("touchstart", onTouchStart, { passive: false });
  view.addEventListener("touchmove", onTouchMove, { passive: false });
  view.addEventListener("touchend", onTouchEndOrCancel, { passive: false });
  view.addEventListener("touchcancel", onTouchEndOrCancel, { passive: false });
  view.addEventListener("wheel", onWheel, { passive: false });
  frame.addEventListener("pointerdown", onPointerDown);
  frame.addEventListener("dblclick", onDoubleClick);
  window.addEventListener("pointermove", onPointerMove);
  window.addEventListener("pointerup", onPointerUp);
  window.addEventListener("pointercancel", onPointerUp);
  window.addEventListener("blur", onWindowBlur);

  return () => {
    unbindingGestures = true;
    resize?.disconnect();
    stopAnimations(false);
    endMouseDrag();
    view.removeEventListener("touchstart", onTouchStart);
    view.removeEventListener("touchmove", onTouchMove);
    view.removeEventListener("touchend", onTouchEndOrCancel);
    view.removeEventListener("touchcancel", onTouchEndOrCancel);
    view.removeEventListener("wheel", onWheel);
    frame.removeEventListener("pointerdown", onPointerDown);
    frame.removeEventListener("dblclick", onDoubleClick);
    window.removeEventListener("pointermove", onPointerMove);
    window.removeEventListener("pointerup", onPointerUp);
    window.removeEventListener("pointercancel", onPointerUp);
    window.removeEventListener("blur", onWindowBlur);
    view.style.removeProperty("pointer-events");
    frame.style.removeProperty("transform");
    frame.style.removeProperty("opacity");
    mask?.style.removeProperty("opacity");
    setDismissing(false);
    setZoomed(false);
    setPanning(false);
    frame.dispatchEvent(new Event("lightboxtransform"));
  };
}
