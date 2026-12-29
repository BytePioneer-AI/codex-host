import { describe, expect, it } from "vitest";
import {
  clampPan,
  clientToImagePoint,
  computeActualTarget,
  computeDoubleClickTarget,
  computeFitTarget,
  computeFitWidthTarget,
  computeInitialViewport,
  computeStageBounds,
  computeWheelZoom,
  computeZoomLimits,
  detectZoomPreset,
  getImageVisualRect,
  isPointInRect,
  normalizeWheelDelta,
  stepZoom,
  zoomAtAnchor,
} from "../src/image-viewport-math.ts";

const DESKTOP_STAGE = computeStageBounds(1440, 900);

describe("image-viewport-math", () => {
  it("auto-stretches small images on open and stretches to full stage on Fit", () => {
    const init = computeInitialViewport(300, 180, DESKTOP_STAGE);
    expect(init.zoom).toBe(3);
    expect(init.panX).toBe(0);
    expect(init.panY).toBe(0);

    const fit = computeFitTarget(300, 180, DESKTOP_STAGE);
    const { fitScale } = computeZoomLimits(300, 180, DESKTOP_STAGE);
    expect(fit.zoom).toBeGreaterThan(3);
    expect(fit.zoom).toBeCloseTo(fitScale, 6);

    const actual = computeActualTarget(300, 180, DESKTOP_STAGE);
    expect(actual.zoom).toBe(1);
    expect(detectZoomPreset(actual.zoom, 300, 180, DESKTOP_STAGE)).toBe("actual");
    expect(detectZoomPreset(fit.zoom, 300, 180, DESKTOP_STAGE)).toBe("fit");
  });

  it("fills stage cleanly for medium-small images without exceeding fitScale", () => {
    const init = computeInitialViewport(640, 420, DESKTOP_STAGE);
    const { fitScale } = computeZoomLimits(640, 420, DESKTOP_STAGE);
    expect(fitScale).toBeGreaterThan(1);
    expect(fitScale).toBeLessThan(3);
    expect(init.zoom).toBeCloseTo(fitScale, 6);
    expect(init.mode).toBe("fit");
  });

  it("fits large images within stage and zooms accurately around cursor anchor", () => {
    const natW = 2400;
    const natH = 1600;
    const init = computeInitialViewport(natW, natH, DESKTOP_STAGE);
    const rectBefore = getImageVisualRect(
      init.zoom,
      init.panX,
      init.panY,
      natW,
      natH,
      DESKTOP_STAGE,
    );
    expect(rectBefore.width).toBeLessThanOrEqual(DESKTOP_STAGE.width + 0.5);
    expect(rectBefore.height).toBeLessThanOrEqual(DESKTOP_STAGE.height + 0.5);

    const anchorX = rectBefore.left + rectBefore.width * 0.73;
    const anchorY = rectBefore.top + rectBefore.height * 0.28;
    const imgPtBefore = clientToImagePoint(anchorX, anchorY, rectBefore, natW, natH);

    const after = zoomAtAnchor(init, 2.5, anchorX, anchorY, natW, natH, DESKTOP_STAGE);
    const rectAfter = getImageVisualRect(
      after.zoom,
      after.panX,
      after.panY,
      natW,
      natH,
      DESKTOP_STAGE,
    );
    const imgPtAfter = clientToImagePoint(anchorX, anchorY, rectAfter, natW, natH);

    expect(after.zoom).toBe(2.5);
    expect(imgPtAfter.x).toBeCloseTo(imgPtBefore.x, 2);
    expect(imgPtAfter.y).toBeCloseTo(imgPtBefore.y, 2);
  });

  it("opens tall screenshots at readable width aligned to stage top", () => {
    const natW = 600;
    const natH = 3200;
    const init = computeInitialViewport(natW, natH, DESKTOP_STAGE);
    const { fitScale } = computeZoomLimits(natW, natH, DESKTOP_STAGE);
    expect(init.zoom).toBeGreaterThan(fitScale * 2);
    expect(init.mode).toBe("fit-width");

    const rect = getImageVisualRect(init.zoom, init.panX, init.panY, natW, natH, DESKTOP_STAGE);
    expect(Math.abs(rect.top - DESKTOP_STAGE.top)).toBeLessThan(1);

    const fitWidth = computeFitWidthTarget(natW, natH, DESKTOP_STAGE);
    const widthRect = getImageVisualRect(
      fitWidth.zoom,
      fitWidth.panX,
      fitWidth.panY,
      natW,
      natH,
      DESKTOP_STAGE,
    );
    expect(Math.abs(widthRect.width - DESKTOP_STAGE.width)).toBeLessThan(1);
    expect(Math.abs(widthRect.top - DESKTOP_STAGE.top)).toBeLessThan(1);
    expect(detectZoomPreset(fitWidth.zoom, natW, natH, DESKTOP_STAGE)).toBe("width");
  });

  it("centers images smaller than stage and clamps overflow with edge padding", () => {
    expect(clampPan(250, -180, 1, 400, 300, DESKTOP_STAGE)).toEqual({ panX: 0, panY: 0 });

    const zoomed = clampPan(99999, -99999, 2, 1200, 900, DESKTOP_STAGE);
    const maxX = (2400 - DESKTOP_STAGE.width) / 2 + 40;
    const maxY = (1800 - DESKTOP_STAGE.height) / 2 + 40;
    expect(zoomed.panX).toBeCloseTo(maxX, 6);
    expect(zoomed.panY).toBeCloseTo(-maxY, 6);
  });

  it("toggles between zoomed-in reading and fit-to-window on double-click", () => {
    const natW = 2000;
    const natH = 1200;
    const fit = computeFitTarget(natW, natH, DESKTOP_STAGE);
    const zoomed = computeDoubleClickTarget(
      fit,
      DESKTOP_STAGE.cx + 120,
      DESKTOP_STAGE.cy - 60,
      natW,
      natH,
      DESKTOP_STAGE,
    );
    expect(zoomed.zoom).toBeGreaterThanOrEqual(1);
    expect(zoomed.zoom).toBeGreaterThan(fit.zoom * 1.2);

    const reset = computeDoubleClickTarget(
      zoomed,
      DESKTOP_STAGE.cx,
      DESKTOP_STAGE.cy,
      natW,
      natH,
      DESKTOP_STAGE,
    );
    expect(reset.zoom).toBeCloseTo(fit.zoom, 6);
    expect(reset.panX).toBe(0);
    expect(reset.panY).toBe(0);
  });

  it("keeps stepZoom and wheelZoom monotonic within zoom bounds", () => {
    const { minZoom, maxZoom } = computeZoomLimits(320, 200, DESKTOP_STAGE);
    expect(maxZoom).toBe(20);
    expect(computeZoomLimits(2400, 1600, DESKTOP_STAGE).maxZoom).toBe(20);
    const up1 = stepZoom(1, 1, minZoom, maxZoom);
    const up2 = stepZoom(up1, 1, minZoom, maxZoom);
    const down1 = stepZoom(up2, -1, minZoom, maxZoom);
    expect(up1).toBe(1.25);
    expect(up2).toBe(1.5);
    expect(down1).toBe(1.25);

    const wUp = computeWheelZoom(1, -120, 0, false, minZoom, maxZoom);
    const wDown = computeWheelZoom(1, 120, 0, false, minZoom, maxZoom);
    expect(wUp).toBeGreaterThan(1.1);
    expect(wUp).toBeLessThan(1.5);
    expect(wDown).toBeLessThan(0.9);
    expect(wDown).toBeGreaterThan(0.65);

    expect(computeWheelZoom(maxZoom, -1000, 0, true, minZoom, maxZoom)).toBe(maxZoom);
  });

  it("moves the stage below a desktop title bar without touching its bottom edge", () => {
    const inset = computeStageBounds(1440, 900, undefined, 36);
    expect(inset.top).toBe(DESKTOP_STAGE.top + 36);
    expect(inset.bottom).toBe(DESKTOP_STAGE.bottom);
    expect(inset.height).toBe(DESKTOP_STAGE.height - 36);
    expect(inset.cy).toBe(DESKTOP_STAGE.cy + 18);
    expect(computeStageBounds(1440, 900, undefined, Number.NaN)).toEqual(DESKTOP_STAGE);
  });

  it("handles hit testing, image coordinate conversion, and custom dock bottom insets", () => {
    const rect = getImageVisualRect(4, 100, -50, 200, 100, DESKTOP_STAGE);
    expect(isPointInRect(rect.left + 10, rect.top + 10, rect)).toBe(true);
    expect(isPointInRect(rect.left - 20, rect.top + 10, rect, 0)).toBe(false);
    expect(isPointInRect(rect.left - 10, rect.top + 10, rect, 14)).toBe(true);

    const pt = clientToImagePoint(
      rect.left + rect.width * 0.25,
      rect.top + rect.height * 0.75,
      rect,
      200,
      100,
    );
    expect(pt.x).toBeCloseTo(50, 6);
    expect(pt.y).toBeCloseTo(75, 6);

    const tallerDockStage = computeStageBounds(1440, 900, 160);
    expect(tallerDockStage.bottom).toBe(740);
    expect(tallerDockStage.height).toBe(740 - tallerDockStage.top);
  });

  it("preserves preset detection and double-click escape for extreme tiny and ultra-tall images", () => {
    const tinyFit = computeFitTarget(32, 32, DESKTOP_STAGE);
    expect(tinyFit.zoom).toBe(20);
    expect(detectZoomPreset(tinyFit.zoom, 32, 32, DESKTOP_STAGE)).toBe("fit");

    const dblEscape = computeDoubleClickTarget(
      tinyFit,
      DESKTOP_STAGE.cx,
      DESKTOP_STAGE.cy,
      32,
      32,
      DESKTOP_STAGE,
    );
    expect(dblEscape.zoom).toBe(1);

    const ultraTallFit = computeFitTarget(600, 20000, DESKTOP_STAGE);
    expect(ultraTallFit.zoom).toBe(0.05);
    expect(detectZoomPreset(ultraTallFit.zoom, 600, 20000, DESKTOP_STAGE)).toBe("fit");
  });

  it("normalizes line and page wheel deltas to pixels", () => {
    expect(normalizeWheelDelta(120, 0, 900)).toBe(120);
    expect(normalizeWheelDelta(3, 1, 900)).toBe(96);
    expect(normalizeWheelDelta(1, 2, 900)).toBe(900);
    expect(normalizeWheelDelta(Number.NaN, 1, 900)).toBe(0);
  });
});
