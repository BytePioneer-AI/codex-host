import { describe, expect, it } from "vitest";
import { computeSpringCurve, evaluateSpringProgress } from "../src/gesture-spring.ts";
import {
  LIGHTBOX_MAX_ZOOM,
  LIGHTBOX_MIN_ZOOM,
  buildInertialPanTrajectory,
  computeDismissDragVisuals,
  computeDoubleTapZoomTarget,
  computePanLimits,
  computePinchSettleTarget,
  resolveGallerySwipeDirection,
  rubberBandZoom,
  shouldCommitVerticalDismiss,
} from "../src/image-lightbox-physics.ts";
import {
  computeSidebarUnderlayOffset,
  shouldCommitSidebarSwipeBack,
} from "../src/phone-sidebar-view-motion.ts";
import { computeToastDragVisuals, shouldCommitToastSwipeUp } from "../src/toast-gesture.ts";

describe("viewer gesture physics", () => {
  it("evaluates damped springs smoothly from 0 toward 1 for both critically and under-damped ratios", () => {
    expect(evaluateSpringProgress(0, 0, 19, 1)).toBe(0);
    expect(evaluateSpringProgress(0.6, 0, 19, 1)).toBeCloseTo(1, 2);
    expect(evaluateSpringProgress(0.6, 4, 19, 0.9)).toBeCloseTo(1, 2);
    const curve = computeSpringCurve(240, 300);
    expect(curve.duration).toBeGreaterThanOrEqual(120);
    expect(curve.easing.length).toBeGreaterThan(0);
  });

  it("rubber-bands pinch scale past min/max bounds and settles back inside [1, 8]", () => {
    const under = rubberBandZoom(0.5);
    expect(under).toBeGreaterThan(0.5);
    expect(under).toBeLessThan(LIGHTBOX_MIN_ZOOM);

    const over = rubberBandZoom(12);
    expect(over).toBeGreaterThan(LIGHTBOX_MAX_ZOOM);
    expect(over).toBeLessThan(12);

    expect(rubberBandZoom(3)).toBe(3);

    const settledUnder = computePinchSettleTarget(
      { scale: 0.7, x: 40, y: -30 },
      20,
      -10,
      390,
      844,
      360,
      480,
    );
    expect(settledUnder).toEqual({ scale: 1, x: 0, y: 0 });

    const settledOver = computePinchSettleTarget(
      { scale: 10, x: 4000, y: -4000 },
      0,
      0,
      390,
      844,
      360,
      480,
    );
    const maxLimits = computePanLimits(390, 844, 360, 480, LIGHTBOX_MAX_ZOOM);
    expect(settledOver.scale).toBe(LIGHTBOX_MAX_ZOOM);
    expect(settledOver.x).toBe(maxLimits.limitX);
    expect(settledOver.y).toBe(-maxLimits.limitY);
  });

  it("anchors double-tap zoom at tap coordinates and resets when already zoomed", () => {
    const zoomed = computeDoubleTapZoomTarget(
      { scale: 1, x: 0, y: 0 },
      100,
      -80,
      390,
      844,
      360,
      480,
      2.5,
    );
    expect(zoomed.scale).toBe(2.5);
    // Zooming on a point right/above center shifts the image left/down to keep the point stationary.
    expect(zoomed.x).toBeLessThan(0);
    expect(zoomed.y).toBeGreaterThan(0);

    const reset = computeDoubleTapZoomTarget(zoomed, 100, -80, 390, 844, 360, 480);
    expect(reset).toEqual({ scale: 1, x: 0, y: 0 });
  });

  it("projects inertial zoomed pan with soft boundary bounce-back", () => {
    const limits = computePanLimits(390, 844, 360, 480, 3);
    const traj = buildInertialPanTrajectory(
      limits.limitX - 10,
      0,
      1.8, // fast flick past right edge
      0.1,
      limits,
      390,
      844,
    );
    expect(traj.samples.length).toBeGreaterThan(3);
    // Overshoots softly past the boundary before settling cleanly back at limitX.
    const maxObservedX = Math.max(...traj.samples.map((s) => s.x));
    expect(maxObservedX).toBeGreaterThan(limits.limitX);
    expect(traj.finalX).toBeCloseTo(limits.limitX, 1);
    expect(Math.abs(traj.finalY)).toBeLessThanOrEqual(limits.limitY + 0.01);
  });

  it("shrinks and dims on vertical dismiss drag and respects velocity/reversal", () => {
    const drag = computeDismissDragVisuals(10, 140, 844);
    expect(drag.scale).toBeLessThan(1);
    expect(drag.maskOpacity).toBeLessThan(1);

    expect(shouldCommitVerticalDismiss(140, 0.2, 844)).toBe(true);
    expect(shouldCommitVerticalDismiss(36, 0.9, 844)).toBe(true);
    expect(shouldCommitVerticalDismiss(40, 0, 844)).toBe(false);
    // Reversing upward cancels a small downward drag.
    expect(shouldCommitVerticalDismiss(80, -0.6, 844)).toBe(false);
  });

  it("resolves horizontal gallery swipe direction from distance and velocity", () => {
    expect(resolveGallerySwipeDirection(-150, -0.1, 390)).toBe(1);
    expect(resolveGallerySwipeDirection(150, 0.1, 390)).toBe(-1);
    expect(resolveGallerySwipeDirection(-24, -0.8, 390)).toBe(1);
    expect(resolveGallerySwipeDirection(-20, 0, 390)).toBe(0);
  });

  it("computes sidebar subview swipe-back commit and underlay parallax", () => {
    expect(shouldCommitSidebarSwipeBack(140, 0, 300)).toBe(true);
    expect(shouldCommitSidebarSwipeBack(30, 0.6, 300)).toBe(true);
    expect(shouldCommitSidebarSwipeBack(40, -0.4, 300)).toBe(false);
    expect(computeSidebarUnderlayOffset(300, 1)).toBe(-72);
    expect(computeSidebarUnderlayOffset(300, 0)).toBe(-0);
  });

  it("rubber-bands downward toast drag and commits upward swipe with momentum", () => {
    const down = computeToastDragVisuals(80, 46);
    expect(down.y).toBeGreaterThan(0);
    expect(down.y).toBeLessThan(80);
    expect(down.opacity).toBe(1);

    const up = computeToastDragVisuals(-40, 46);
    expect(up.y).toBe(-40);
    expect(up.opacity).toBeLessThan(1);

    expect(shouldCommitToastSwipeUp(-36, -0.1, 46)).toBe(true);
    expect(shouldCommitToastSwipeUp(-12, -0.6, 46)).toBe(true);
    expect(shouldCommitToastSwipeUp(-10, 0, 46)).toBe(false);
    expect(shouldCommitToastSwipeUp(20, -0.5, 46)).toBe(false);
  });
});
