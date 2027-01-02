/**
 * Pure gesture geometry and physics helpers for `ImageLightbox`.
 * Uses shared `gesture-physics.ts` primitives so pinch rubber-banding, anchored zoom,
 * inertial coast + boundary bounce, vertical dismiss, and horizontal gallery swipes
 * remain deterministic and unit-testable without DOM dependencies.
 */

import { projectMomentum, rubberBand, rubberBandClamp } from "./gesture-physics.ts";

export const LIGHTBOX_MIN_ZOOM = 1;
export const LIGHTBOX_MAX_ZOOM = 8;
export const LIGHTBOX_ZOOM_SNAP = 1.001;
export const LIGHTBOX_DBLCLICK_ZOOM = 2.5;
export const LIGHTBOX_DBLCLICK_EPS = 1.01;

const PINCH_UNDER_BAND = 0.55;
const PINCH_OVER_BAND = 6;
const PAN_DECELERATION_RATE = 0.996;
const DISMISS_DECELERATION_RATE = 0.99;
const SWIPE_DECELERATION_RATE = 0.992;

export interface LightboxTransform {
  readonly scale: number;
  readonly x: number;
  readonly y: number;
}

export interface PanLimits {
  readonly limitX: number;
  readonly limitY: number;
}

export function computePanLimits(
  viewWidth: number,
  viewHeight: number,
  imgWidth: number,
  imgHeight: number,
  scale: number,
): PanLimits {
  return {
    limitX: Math.max(0, (imgWidth * scale - viewWidth) / 2),
    limitY: Math.max(0, (imgHeight * scale - viewHeight) / 2),
  };
}

/** Rubber-band pinch scale outside `[LIGHTBOX_MIN_ZOOM, LIGHTBOX_MAX_ZOOM]` instead of hard-clamping. */
export function rubberBandZoom(rawScale: number): number {
  if (!Number.isFinite(rawScale) || rawScale <= 0) return LIGHTBOX_MIN_ZOOM;
  if (rawScale < LIGHTBOX_MIN_ZOOM) {
    return Math.max(
      0.35,
      LIGHTBOX_MIN_ZOOM + rubberBand(rawScale - LIGHTBOX_MIN_ZOOM, PINCH_UNDER_BAND),
    );
  }
  if (rawScale > LIGHTBOX_MAX_ZOOM) {
    return LIGHTBOX_MAX_ZOOM + rubberBand(rawScale - LIGHTBOX_MAX_ZOOM, PINCH_OVER_BAND);
  }
  return rawScale;
}

/** Clamp pan offset cleanly inside `[-limit, limit]`. */
export function clampPanOffset(
  x: number,
  y: number,
  limits: PanLimits,
): { readonly x: number; readonly y: number } {
  return {
    x: Math.max(-limits.limitX, Math.min(limits.limitX, x)),
    y: Math.max(-limits.limitY, Math.min(limits.limitY, y)),
  };
}

/** Apply progressive rubber-band resistance when panning past image edges. */
export function rubberBandPanOffset(
  x: number,
  y: number,
  limits: PanLimits,
  viewWidth: number,
  viewHeight: number,
): { readonly x: number; readonly y: number } {
  const dimX = Math.max(120, viewWidth);
  const dimY = Math.max(120, viewHeight);
  return {
    x: rubberBandClamp(x, -limits.limitX, limits.limitX, dimX),
    y: rubberBandClamp(y, -limits.limitY, limits.limitY, dimY),
  };
}

/**
 * Compute target `(scale, x, y)` for a double-tap / double-click anchored at `(anchorX, anchorY)`
 * relative to the resting image center.
 */
export function computeDoubleTapZoomTarget(
  current: LightboxTransform,
  anchorX: number,
  anchorY: number,
  viewWidth: number,
  viewHeight: number,
  imgWidth: number,
  imgHeight: number,
  zoomTarget = LIGHTBOX_DBLCLICK_ZOOM,
): LightboxTransform {
  if (current.scale > LIGHTBOX_DBLCLICK_EPS) {
    return { scale: 1, x: 0, y: 0 };
  }
  const nextScale = Math.max(LIGHTBOX_MIN_ZOOM, Math.min(LIGHTBOX_MAX_ZOOM, zoomTarget));
  const ratio = nextScale / Math.max(0.001, current.scale);
  const rawX = anchorX + (current.x - anchorX) * ratio;
  const rawY = anchorY + (current.y - anchorY) * ratio;
  const limits = computePanLimits(viewWidth, viewHeight, imgWidth, imgHeight, nextScale);
  const clamped = clampPanOffset(rawX, rawY, limits);
  return { scale: nextScale, x: clamped.x, y: clamped.y };
}

/**
 * Compute settled target after a pinch release: snaps scale back into `[1, 8]` around the last
 * pinch anchor and clamps pan within the settled scale's bounds.
 */
export function computePinchSettleTarget(
  current: LightboxTransform,
  anchorX: number,
  anchorY: number,
  viewWidth: number,
  viewHeight: number,
  imgWidth: number,
  imgHeight: number,
): LightboxTransform {
  if (current.scale <= LIGHTBOX_ZOOM_SNAP) {
    return { scale: 1, x: 0, y: 0 };
  }
  const settledScale = Math.max(LIGHTBOX_MIN_ZOOM, Math.min(LIGHTBOX_MAX_ZOOM, current.scale));
  const ratio = settledScale / current.scale;
  const nextX = anchorX + (current.x - anchorX) * ratio;
  const nextY = anchorY + (current.y - anchorY) * ratio;
  const limits = computePanLimits(viewWidth, viewHeight, imgWidth, imgHeight, settledScale);
  const clamped = clampPanOffset(nextX, nextY, limits);
  return { scale: settledScale, x: clamped.x, y: clamped.y };
}

export interface DismissDragVisuals {
  readonly x: number;
  readonly y: number;
  readonly scale: number;
  readonly maskOpacity: number;
}

/** Visual state while dragging an unzoomed image vertically to dismiss. */
export function computeDismissDragVisuals(
  dx: number,
  dy: number,
  viewHeight: number,
): DismissDragVisuals {
  const height = Math.max(320, viewHeight);
  const absY = Math.abs(dy);
  const progress = Math.min(1, absY / (height * 0.52));
  const scale = Math.max(0.72, 1 - progress * 0.24);
  const maskOpacity = Math.max(0.12, 1 - progress * 0.84);
  return {
    x: dx * 0.85,
    y: dy,
    scale,
    maskOpacity,
  };
}

/** Decide whether releasing a vertical dismiss drag commits close or springs back. */
export function shouldCommitVerticalDismiss(
  dy: number,
  vyPxPerMs: number,
  viewHeight: number,
): boolean {
  const absY = Math.abs(dy);
  if (absY < 16) return false;
  const threshold = Math.max(96, Math.min(130, viewHeight * 0.16));
  const projected = dy + projectMomentum(vyPxPerMs, DISMISS_DECELERATION_RATE);
  // Pulling back sharply in the opposite direction cancels dismiss unless already dragged far.
  if (vyPxPerMs !== 0 && Math.sign(vyPxPerMs) !== Math.sign(dy) && absY < viewHeight * 0.32) {
    return false;
  }
  return (
    Math.abs(projected) >= threshold ||
    (Math.abs(vyPxPerMs) >= 0.55 && Math.sign(vyPxPerMs) === Math.sign(dy))
  );
}

/** Decide whether releasing a horizontal gallery swipe commits prev (-1), next (+1), or cancels (0). */
export function resolveGallerySwipeDirection(
  dx: number,
  vxPxPerMs: number,
  viewWidth: number,
): -1 | 0 | 1 {
  if (Math.abs(dx) < 12) return 0;
  const threshold = Math.max(72, Math.min(160, viewWidth * 0.3));
  const projected = dx + projectMomentum(vxPxPerMs, SWIPE_DECELERATION_RATE);
  if (projected <= -threshold || (vxPxPerMs <= -0.45 && dx < -12)) return 1;
  if (projected >= threshold || (vxPxPerMs >= 0.45 && dx > 12)) return -1;
  return 0;
}

export interface InertialTrajectorySample {
  readonly x: number;
  readonly y: number;
}

export interface InertialPanTrajectory {
  readonly durationMs: number;
  readonly finalX: number;
  readonly finalY: number;
  readonly samples: readonly InertialTrajectorySample[];
}

/**
 * Simulate one axis of post-release inertial coasting with soft boundary bounce-back.
 * Returns position samples across fixed `dtMs` steps until the axis settles inside `[-limit, limit]`.
 */
function simulateAxis(
  startPos: number,
  startVelPxPerMs: number,
  limit: number,
  dimension: number,
  dtMs: number,
  maxSteps: number,
): number[] {
  const positions: number[] = [startPos];
  let pos = startPos;
  let vel = startVelPxPerMs;
  const clampedDim = Math.max(120, dimension);
  const decayPerStep = Math.pow(PAN_DECELERATION_RATE, dtMs);
  // Spring constants in ms^-2 / ms^-1 for crisp iOS-like boundary return (~0.32s settle).
  const stiffness = 0.00038;
  const damping = 0.038;

  for (let i = 0; i < maxSteps; i += 1) {
    const overshoot = pos > limit ? pos - limit : pos < -limit ? pos + limit : 0;
    if (overshoot !== 0) {
      // Softly resist outward velocity and pull back toward the boundary.
      const movingOutward = Math.sign(vel) === Math.sign(overshoot);
      if (movingOutward) {
        vel *= Math.pow(0.96, dtMs);
      }
      const accel = -stiffness * overshoot - damping * vel;
      vel += accel * dtMs;
      pos += vel * dtMs;
      // Keep physical excursion bounded by rubber-band envelope.
      const maxOvershoot = Math.abs(rubberBand(clampedDim, clampedDim));
      if (pos > limit + maxOvershoot) {
        pos = limit + maxOvershoot;
        vel = Math.min(0, vel);
      } else if (pos < -limit - maxOvershoot) {
        pos = -limit - maxOvershoot;
        vel = Math.max(0, vel);
      }
    } else {
      vel *= decayPerStep;
      pos += vel * dtMs;
    }
    positions.push(pos);

    const nextOvershoot = pos > limit ? pos - limit : pos < -limit ? pos + limit : 0;
    if (Math.abs(nextOvershoot) < 0.35 && Math.abs(vel) < 0.015) {
      break;
    }
  }
  const finalClamped = Math.max(-limit, Math.min(limit, pos));
  positions[positions.length - 1] = finalClamped;
  return positions;
}

/**
 * Generate a 2D WAAPI-ready inertial coast + boundary bounce trajectory.
 * Each axis runs independently so diagonal flicks hitting one edge glide naturally along it.
 */
export function buildInertialPanTrajectory(
  startX: number,
  startY: number,
  vxPxPerMs: number,
  vyPxPerMs: number,
  limits: PanLimits,
  viewWidth: number,
  viewHeight: number,
): InertialPanTrajectory {
  const dtMs = 16;
  const maxSteps = 55; // up to ~880ms
  const xs = simulateAxis(startX, vxPxPerMs, limits.limitX, viewWidth, dtMs, maxSteps);
  const ys = simulateAxis(startY, vyPxPerMs, limits.limitY, viewHeight, dtMs, maxSteps);
  const count = Math.max(xs.length, ys.length);
  const finalX = xs[xs.length - 1] ?? startX;
  const finalY = ys[ys.length - 1] ?? startY;

  // Downsample to <= 32 evenly spaced keyframes so WAAPI stays compact while staying smooth.
  const targetSamples = Math.min(count, 32);
  const samples: InertialTrajectorySample[] = [];
  for (let i = 0; i < targetSamples; i += 1) {
    const idx = targetSamples <= 1 ? 0 : Math.round((i / (targetSamples - 1)) * (count - 1));
    const sx = xs[Math.min(idx, xs.length - 1)] ?? finalX;
    const sy = ys[Math.min(idx, ys.length - 1)] ?? finalY;
    samples.push({
      x: Math.round(sx * 100) / 100,
      y: Math.round(sy * 100) / 100,
    });
  }

  return {
    durationMs: Math.max(120, (count - 1) * dtMs),
    finalX: Math.round(finalX * 100) / 100,
    finalY: Math.round(finalY * 100) / 100,
    samples,
  };
}
