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
  projectVelocityTowardTarget,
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

  it("computes asymmetric pan bounds when the resting image center is offset by safe-area padding", () => {
    // Viewport 390x844, image 360x480 scaled 2x -> 720x960, resting center shifted down +20px (y=442).
    const bounds = computePanLimits(390, 844, 360, 480, 2, 195, 442);
    // Horizontal is symmetric: (720 - 390) / 2 = 165
    expect(bounds.minX).toBe(-165);
    expect(bounds.maxX).toBe(165);
    // Top edge at rest: 442 - 480 = -38 -> maxY = +38 brings top flush with 0.
    // Bottom edge at rest: 442 + 480 = 922 -> minY = 844 - 922 = -78 brings bottom flush with 844.
    expect(bounds.maxY).toBe(38);
    expect(bounds.minY).toBe(-78);
    expect(bounds.maxY - bounds.minY).toBe(960 - 844);
  });

  it("projects velocity with sign along the current-to-target vector", () => {
    // Dragged to +80 (target 0 -> dx = -80), still moving outward (+0.5 px/ms) => negative velocity.
    expect(projectVelocityTowardTarget(-80, 0, 0.5, 0)).toBeCloseTo(-500, 3);
    // Flicked back inward (-0.5 px/ms) => positive velocity toward target.
    expect(projectVelocityTowardTarget(-80, 0, -0.5, 0)).toBeCloseTo(500, 3);
    // Perpendicular motion contributes zero component along travel axis.
    expect(projectVelocityTowardTarget(-80, 0, 0, 0.8)).toBeCloseTo(0, 3);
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
    const maxBounds = computePanLimits(390, 844, 360, 480, LIGHTBOX_MAX_ZOOM);
    expect(settledOver.scale).toBe(LIGHTBOX_MAX_ZOOM);
    expect(settledOver.x).toBe(maxBounds.maxX);
    expect(settledOver.y).toBe(maxBounds.minY);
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
    expect(zoomed.x).toBeLessThan(0);
    expect(zoomed.y).toBeGreaterThan(0);

    const reset = computeDoubleTapZoomTarget(zoomed, 100, -80, 390, 844, 360, 480);
    expect(reset).toEqual({ scale: 1, x: 0, y: 0 });
  });

  it("projects inertial zoomed pan with soft boundary bounce-back", () => {
    const bounds = computePanLimits(390, 844, 360, 480, 3, 195, 442);
    const traj = buildInertialPanTrajectory(
      bounds.maxX - 10,
      0,
      1.8, // fast flick past right edge
      0.1,
      bounds,
      390,
      844,
    );
    expect(traj.samples.length).toBeGreaterThan(3);
    const maxObservedX = Math.max(...traj.samples.map((s) => s.x));
    expect(maxObservedX).toBeGreaterThan(bounds.maxX);
    expect(traj.finalX).toBeCloseTo(bounds.maxX, 1);
    expect(traj.finalY).toBeGreaterThanOrEqual(bounds.minY - 0.01);
    expect(traj.finalY).toBeLessThanOrEqual(bounds.maxY + 0.01);
  });

  it("shrinks and dims on vertical dismiss drag and respects velocity/reversal", () => {
    const drag = computeDismissDragVisuals(10, 140, 844);
    expect(drag.scale).toBeLessThan(1);
    expect(drag.maskOpacity).toBeLessThan(1);

    expect(shouldCommitVerticalDismiss(140, 0.2, 844)).toBe(true);
    expect(shouldCommitVerticalDismiss(36, 0.9, 844)).toBe(true);
    expect(shouldCommitVerticalDismiss(40, 0, 844)).toBe(false);
    expect(shouldCommitVerticalDismiss(80, -0.6, 844)).toBe(false);
  });

  it("resolves horizontal gallery swipe direction and respects blocked ends", () => {
    expect(resolveGallerySwipeDirection(-150, -0.1, 390)).toBe(1);
    expect(resolveGallerySwipeDirection(150, 0.1, 390)).toBe(-1);
    expect(resolveGallerySwipeDirection(-24, -0.8, 390)).toBe(1);
    expect(resolveGallerySwipeDirection(-20, 0, 390)).toBe(0);
    // Blocked directions never commit navigation.
    expect(resolveGallerySwipeDirection(150, 0.5, 390, false, true)).toBe(0);
    expect(resolveGallerySwipeDirection(-150, -0.5, 390, true, false)).toBe(0);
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
