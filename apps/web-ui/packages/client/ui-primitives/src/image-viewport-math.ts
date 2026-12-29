/**
 * Pure viewport math for the unified high-clarity image reader & precision annotator.
 * Keeps zoom, pan, fit/actual/fit-width presets, wheel normalization, and coordinate
 * conversions deterministic and unit-testable without DOM or React dependencies.
 */

export const ZOOM_STEPS: readonly number[] = [
  0.1, 0.15, 0.25, 0.33, 0.5, 0.67, 0.75, 0.9, 1, 1.25, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10, 12, 16,
];

export const PAN_EDGE_PADDING = 40;
export const SMALL_AUTO_MAX_ZOOM = 3;
export const TALL_IMAGE_MIN_RATIO = 2.2;

export type ZoomPreset = "fit" | "actual" | "width" | "custom";
export type InitialViewportMode = "fit" | "fit-width" | "smart-small";

export interface StageBounds {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly width: number;
  readonly height: number;
  readonly cx: number;
  readonly cy: number;
}

export interface ZoomLimits {
  readonly fitScale: number;
  readonly fitWidthScale: number;
  readonly minZoom: number;
  readonly maxZoom: number;
}

export interface ViewportState {
  readonly zoom: number;
  readonly panX: number;
  readonly panY: number;
}

export interface InitialViewportResult extends ViewportState {
  readonly mode: InitialViewportMode;
}

export interface VisualRect {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
  readonly right: number;
  readonly bottom: number;
}

export function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  if (max < min) return min;
  return Math.max(min, Math.min(max, value));
}

export function computeStageBounds(
  viewportW: number,
  viewportH: number,
  customBottomInset?: number,
  windowTopInset = 0,
): StageBounds {
  const vw = Math.max(1, Number(viewportW) || 1);
  const vh = Math.max(1, Number(viewportH) || 1);
  const compact = vw <= 720;
  const top = (compact ? 62 : 68) + Math.max(0, Number(windowTopInset) || 0);
  const defaultBottomInset = compact ? 112 : 96;
  const bottomInset =
    typeof customBottomInset === "number" && Number.isFinite(customBottomInset)
      ? Math.max(defaultBottomInset, Math.min(Math.round(vh * 0.45), customBottomInset))
      : defaultBottomInset;
  const side = compact ? 16 : 32;
  const width = Math.max(160, vw - side * 2);
  const height = Math.max(120, vh - top - bottomInset);
  return {
    left: side,
    top,
    right: vw - side,
    bottom: vh - bottomInset,
    width,
    height,
    cx: vw / 2,
    cy: top + height / 2,
  };
}

export function computeZoomLimits(natW: number, natH: number, stage: StageBounds): ZoomLimits {
  const w = Math.max(1, Number(natW) || 1);
  const h = Math.max(1, Number(natH) || 1);
  const fitScale = Math.min(stage.width / w, stage.height / h);
  const fitWidthScale = stage.width / w;
  const minZoom = Math.max(0.05, Math.min(0.2, fitScale * 0.25));
  const maxZoom = 20;
  return { fitScale, fitWidthScale, minZoom, maxZoom };
}

export function clampPan(
  panX: number,
  panY: number,
  zoom: number,
  natW: number,
  natH: number,
  stage: StageBounds,
): { readonly panX: number; readonly panY: number } {
  const visW = Math.max(1, natW) * zoom;
  const visH = Math.max(1, natH) * zoom;
  let clampedX = 0;
  let clampedY = 0;
  if (visW > stage.width + 0.5) {
    const maxPanX = (visW - stage.width) / 2 + PAN_EDGE_PADDING;
    clampedX = clamp(panX, -maxPanX, maxPanX);
  }
  if (visH > stage.height + 0.5) {
    const maxPanY = (visH - stage.height) / 2 + PAN_EDGE_PADDING;
    clampedY = clamp(panY, -maxPanY, maxPanY);
  }
  return { panX: clampedX, panY: clampedY };
}

export function computeInitialViewport(
  natW: number,
  natH: number,
  stage: StageBounds,
): InitialViewportResult {
  const w = Math.max(1, Number(natW) || 1);
  const h = Math.max(1, Number(natH) || 1);
  const { fitScale, fitWidthScale, minZoom, maxZoom } = computeZoomLimits(w, h, stage);

  // Tall screenshots / long documents: open at readable width, top-aligned.
  if (h / w >= TALL_IMAGE_MIN_RATIO && fitScale < 0.72 && w >= 240) {
    const targetWidthZoom =
      fitWidthScale >= 1 ? Math.min(fitWidthScale * 0.85, 2.2) : Math.min(1, fitWidthScale * 0.94);
    const zoom = clamp(Math.max(fitScale, targetWidthZoom), minZoom, maxZoom);
    const visH = h * zoom;
    const rawPanY = visH > stage.height ? (visH - stage.height) / 2 : 0;
    const clamped = clampPan(0, rawPanY, zoom, w, h, stage);
    return { zoom, panX: clamped.panX, panY: clamped.panY, mode: "fit-width" };
  }

  // Small images: auto-stretch smoothly so small text/details are immediately legible.
  if (fitScale > 1) {
    const zoom = clamp(Math.min(fitScale, SMALL_AUTO_MAX_ZOOM), minZoom, maxZoom);
    return {
      zoom,
      panX: 0,
      panY: 0,
      mode: Math.abs(zoom - fitScale) / fitScale < 0.01 ? "fit" : "smart-small",
    };
  }

  // Standard / large images: fit cleanly inside the stage.
  return { zoom: clamp(fitScale, minZoom, maxZoom), panX: 0, panY: 0, mode: "fit" };
}

export function computeFitTarget(natW: number, natH: number, stage: StageBounds): ViewportState {
  const { fitScale, minZoom, maxZoom } = computeZoomLimits(natW, natH, stage);
  return { zoom: clamp(fitScale, minZoom, maxZoom), panX: 0, panY: 0 };
}

export function computeActualTarget(natW: number, natH: number, stage: StageBounds): ViewportState {
  const { minZoom, maxZoom } = computeZoomLimits(natW, natH, stage);
  const zoom = clamp(1, minZoom, maxZoom);
  const visH = Math.max(1, natH) * zoom;
  const rawPanY =
    natH / Math.max(1, natW) >= TALL_IMAGE_MIN_RATIO && visH > stage.height
      ? (visH - stage.height) / 2
      : 0;
  const clamped = clampPan(0, rawPanY, zoom, natW, natH, stage);
  return { zoom, panX: clamped.panX, panY: clamped.panY };
}

export function computeFitWidthTarget(
  natW: number,
  natH: number,
  stage: StageBounds,
): ViewportState {
  const { fitWidthScale, minZoom, maxZoom } = computeZoomLimits(natW, natH, stage);
  const zoom = clamp(fitWidthScale, minZoom, maxZoom);
  const visH = Math.max(1, natH) * zoom;
  const rawPanY = visH > stage.height ? (visH - stage.height) / 2 : 0;
  const clamped = clampPan(0, rawPanY, zoom, natW, natH, stage);
  return { zoom, panX: clamped.panX, panY: clamped.panY };
}

export function getImageVisualRect(
  zoom: number,
  panX: number,
  panY: number,
  natW: number,
  natH: number,
  stage: StageBounds,
): VisualRect {
  const width = Math.max(1, natW) * zoom;
  const height = Math.max(1, natH) * zoom;
  const left = stage.cx + panX - width / 2;
  const top = stage.cy + panY - height / 2;
  return {
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
  };
}

export function zoomAtAnchor(
  state: ViewportState,
  targetZoom: number,
  anchorX: number,
  anchorY: number,
  natW: number,
  natH: number,
  stage: StageBounds,
): ViewportState {
  const { minZoom, maxZoom } = computeZoomLimits(natW, natH, stage);
  const nextZoom = clamp(targetZoom, minZoom, maxZoom);
  const rect = getImageVisualRect(state.zoom, state.panX, state.panY, natW, natH, stage);
  const imgX = (anchorX - rect.left) / state.zoom;
  const imgY = (anchorY - rect.top) / state.zoom;
  const nextW = Math.max(1, natW) * nextZoom;
  const nextH = Math.max(1, natH) * nextZoom;
  const rawPanX = anchorX - imgX * nextZoom - stage.cx + nextW / 2;
  const rawPanY = anchorY - imgY * nextZoom - stage.cy + nextH / 2;
  const clamped = clampPan(rawPanX, rawPanY, nextZoom, natW, natH, stage);
  return { zoom: nextZoom, panX: clamped.panX, panY: clamped.panY };
}

export function stepZoom(
  currentZoom: number,
  direction: number,
  minZoom: number,
  maxZoom: number,
): number {
  const eps = 0.02;
  if (direction > 0) {
    for (const step of ZOOM_STEPS) {
      if (step > currentZoom * (1 + eps)) {
        return clamp(step, minZoom, maxZoom);
      }
    }
    return clamp(currentZoom * 1.25, minZoom, maxZoom);
  }
  for (let i = ZOOM_STEPS.length - 1; i >= 0; i -= 1) {
    const step = ZOOM_STEPS[i]!;
    if (step < currentZoom * (1 - eps)) {
      return clamp(step, minZoom, maxZoom);
    }
  }
  return clamp(currentZoom / 1.25, minZoom, maxZoom);
}

export function normalizeWheelDelta(delta: number, deltaMode = 0, pageExtent = 900): number {
  let d = Number(delta) || 0;
  if (!Number.isFinite(d)) return 0;
  if (deltaMode === 1) d *= 32;
  else if (deltaMode === 2) d *= Math.max(300, Number(pageExtent) || 900);
  return d;
}

export function computeWheelZoom(
  currentZoom: number,
  deltaY: number,
  deltaMode: number,
  isPinch: boolean,
  minZoom: number,
  maxZoom: number,
  viewportH = 900,
): number {
  const dy = normalizeWheelDelta(deltaY, deltaMode, viewportH);
  const sensitivity = isPinch ? 0.0085 : 0.0018;
  const clampedDy = clamp(dy, -260, 260);
  const factor = Math.exp(-clampedDy * sensitivity);
  return clamp(currentZoom * factor, minZoom, maxZoom);
}

export function computeDoubleClickTarget(
  state: ViewportState,
  anchorX: number,
  anchorY: number,
  natW: number,
  natH: number,
  stage: StageBounds,
): ViewportState {
  const { fitScale, minZoom, maxZoom } = computeZoomLimits(natW, natH, stage);
  const effectiveFit = clamp(fitScale, minZoom, maxZoom);
  const nearFit = Math.abs(state.zoom - effectiveFit) / Math.max(0.001, effectiveFit) < 0.08;
  const isZoomedBeyondBaseline =
    !nearFit && (state.zoom > Math.max(effectiveFit, 1) * 1.12 || state.zoom > effectiveFit * 1.15);

  if (isZoomedBeyondBaseline) {
    return computeFitTarget(natW, natH, stage);
  }
  const desired =
    effectiveFit < 0.85
      ? Math.min(maxZoom, Math.max(1, effectiveFit * 2))
      : Math.min(maxZoom, Math.max(state.zoom * 1.8, effectiveFit * 1.5));
  if (Math.abs(desired - state.zoom) / Math.max(0.001, state.zoom) < 0.02) {
    return computeActualTarget(natW, natH, stage);
  }
  return zoomAtAnchor(state, desired, anchorX, anchorY, natW, natH, stage);
}

export function isPointInRect(x: number, y: number, rect: VisualRect, margin = 0): boolean {
  return (
    x >= rect.left - margin &&
    x <= rect.right + margin &&
    y >= rect.top - margin &&
    y <= rect.bottom + margin
  );
}

export function clientToImagePoint(
  clientX: number,
  clientY: number,
  rect: VisualRect,
  natW: number,
  natH: number,
): { readonly x: number; readonly y: number } {
  const x = ((clientX - rect.left) / Math.max(1e-6, rect.width)) * natW;
  const y = ((clientY - rect.top) / Math.max(1e-6, rect.height)) * natH;
  return {
    x: clamp(x, 0, natW),
    y: clamp(y, 0, natH),
  };
}

export function detectZoomPreset(
  zoom: number,
  natW: number,
  natH: number,
  stage: StageBounds,
): ZoomPreset {
  const { fitScale, fitWidthScale, minZoom, maxZoom } = computeZoomLimits(natW, natH, stage);
  const effectiveFit = clamp(fitScale, minZoom, maxZoom);
  const effectiveActual = clamp(1, minZoom, maxZoom);
  const effectiveWidth = clamp(fitWidthScale, minZoom, maxZoom);
  const near = (a: number, b: number) => Math.abs(a - b) / Math.max(0.001, b) < 0.025;
  if (near(zoom, effectiveFit)) return "fit";
  if (near(zoom, effectiveActual)) return "actual";
  if (near(zoom, effectiveWidth)) return "width";
  return "custom";
}
