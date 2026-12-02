/** Pure geometry and drawing for marking up a desktop screenshot. */

/** Quarter turns the viewer can apply to read a screenshot in landscape on a portrait phone. */
export type Rotation = 0 | 90 | 270;
export type AnnotationTool = "pen" | "rect" | "arrow" | "text";

export interface Point {
  readonly x: number;
  readonly y: number;
}

export interface ImageBounds {
  readonly width: number;
  readonly height: number;
}

/** One mark in image pixels: a pen path, two corners of a box/arrow, or a text anchor. */
export interface Annotation {
  readonly tool: AnnotationTool;
  readonly color: string;
  readonly points: readonly Point[];
  readonly text?: string;
}

export const ANNOTATION_COLORS = ["#ff3b30", "#ffcc00", "#0a84ff"] as const;

/**
 * Express a screen-space offset from the canvas center in the canvas's own
 * (unrotated) axes. The canvas sits in a stage rotated clockwise by `rotation`.
 * @param dx - horizontal offset in screen pixels.
 * @param dy - vertical offset in screen pixels.
 * @param rotation - clockwise stage rotation.
 * @returns the offset along the canvas's own x/y axes.
 */
export function screenToLocal(dx: number, dy: number, rotation: Rotation): Point {
  if (rotation === 90) return { x: dy, y: -dx };
  if (rotation === 270) return { x: -dy, y: dx };
  return { x: dx, y: dy };
}

/** Text being typed at an anchor before it is added to the marks. */
export interface PendingText {
  readonly point: Point;
  readonly text: string;
}

/** Place the text anchor: the first tap starts empty; later taps move it and keep the typed text. */
export function placeTextAnchor(current: PendingText | undefined, point: Point): PendingText {
  return { point, text: current?.text ?? "" };
}

export function clampImagePoint(point: Point, bounds: ImageBounds): Point {
  return {
    x: Math.min(Math.max(point.x, 0), bounds.width),
    y: Math.min(Math.max(point.y, 0), bounds.height),
  };
}

/**
 * Convert a viewport pointer position to clamped natural image pixel coordinates,
 * accounting for stage rotation, pan, zoom, and CSS fit scale.
 */
export function clientToImagePoint(params: {
  readonly clientX: number;
  readonly clientY: number;
  readonly rect: {
    readonly left: number;
    readonly top: number;
    readonly width: number;
    readonly height: number;
  };
  readonly rotation: Rotation;
  readonly pan: Point;
  readonly zoom: number;
  readonly scale: number;
  readonly bounds: ImageBounds;
}): Point | undefined {
  const { clientX, clientY, rect, rotation, pan, zoom, scale, bounds } = params;
  if (scale <= 0 || zoom <= 0 || bounds.width <= 0 || bounds.height <= 0) return undefined;
  const local = screenToLocal(
    clientX - (rect.left + rect.width / 2),
    clientY - (rect.top + rect.height / 2),
    rotation,
  );
  return clampImagePoint(
    {
      x: (local.x - pan.x) / (zoom * scale) + bounds.width / 2,
      y: (local.y - pan.y) / (zoom * scale) + bounds.height / 2,
    },
    bounds,
  );
}

/**
 * Compute backing-store dimensions for exporting a natural-pixel canvas.
 * Native captures already carry full physical pixels (e.g. 2x Retina), so
 * export preserves natural pixels rather than multiplying again by CSS DPR;
 * `cssWidth`/`cssHeight` conversion is only applied when scaling logical units.
 */
export function canvasExportDimensions(
  naturalWidth: number,
  naturalHeight: number,
  scaleFactor = 1,
): ImageBounds {
  const factor = Number.isFinite(scaleFactor) && scaleFactor > 0 ? scaleFactor : 1;
  return {
    width: Math.max(1, Math.round(naturalWidth * factor)),
    height: Math.max(1, Math.round(naturalHeight * factor)),
  };
}

/**
 * Stroke width that reads the same on a 4K capture and a small window.
 * @param imageWidth - natural image width in pixels.
 */
export function strokeWidthFor(imageWidth: number): number {
  return Math.max(4, Math.round(imageWidth / 250));
}

/**
 * Font size in natural image pixels that stays legible across 1080p and 4K/Retina captures.
 * @param imageWidth - natural image width in pixels.
 */
export function fontSizeFor(imageWidth: number): number {
  return Math.max(20, Math.round(imageWidth / 45));
}

/**
 * Paint one annotation onto an image-sized canvas context.
 * @param context - target 2D context in image pixels.
 * @param annotation - the mark to draw.
 * @param width - stroke width in image pixels.
 */
export function drawAnnotation(
  context: CanvasRenderingContext2D,
  annotation: Annotation,
  width: number,
): void {
  const [first, ...rest] = annotation.points;
  if (first === undefined) return;
  const last = rest.at(-1) ?? first;
  context.save();
  context.strokeStyle = annotation.color;
  context.fillStyle = annotation.color;
  context.lineWidth = width;
  context.lineCap = "round";
  context.lineJoin = "round";
  if (annotation.tool === "text") {
    const label = annotation.text?.trim() ?? "";
    if (label !== "") {
      const fontSize = Math.max(20, Math.round(width * 5.5));
      const lineHeight = Math.round(fontSize * 1.25);
      context.font = `600 ${String(fontSize)}px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif`;
      context.textBaseline = "top";
      context.textAlign = "left";
      context.lineWidth = Math.max(3, Math.round(fontSize / 7));
      context.strokeStyle = "rgba(0, 0, 0, 0.72)";
      context.fillStyle = annotation.color;
      const lines = label.split(/\r?\n/u);
      lines.forEach((line, index) => {
        const y = first.y + index * lineHeight;
        context.strokeText(line, first.x, y);
        context.fillText(line, first.x, y);
      });
    }
    context.restore();
    return;
  }
  context.beginPath();
  if (annotation.tool === "pen") {
    context.moveTo(first.x, first.y);
    if (rest.length === 0) context.lineTo(first.x + 0.01, first.y);
    for (const point of rest) context.lineTo(point.x, point.y);
    context.stroke();
  } else if (annotation.tool === "rect") {
    context.rect(
      Math.min(first.x, last.x),
      Math.min(first.y, last.y),
      Math.abs(last.x - first.x),
      Math.abs(last.y - first.y),
    );
    context.stroke();
  } else {
    const angle = Math.atan2(last.y - first.y, last.x - first.x);
    const head = width * 4;
    context.moveTo(first.x, first.y);
    context.lineTo(last.x, last.y);
    context.stroke();
    context.beginPath();
    context.moveTo(last.x, last.y);
    for (const side of [-1, 1]) {
      context.lineTo(
        last.x - head * Math.cos(angle + (side * Math.PI) / 7),
        last.y - head * Math.sin(angle + (side * Math.PI) / 7),
      );
      context.moveTo(last.x, last.y);
    }
    context.stroke();
  }
  context.restore();
}

/** Paint a subtle placement marker while the user is typing a text annotation. */
export function drawTextAnchor(
  context: CanvasRenderingContext2D,
  point: Point,
  color: string,
  unit: number,
): void {
  context.save();
  context.fillStyle = color;
  context.strokeStyle = "#fff";
  context.lineWidth = 2 * unit;
  context.beginPath();
  context.arc(point.x, point.y, 6 * unit, 0, Math.PI * 2);
  context.fill();
  context.stroke();
  context.restore();
}

/** Crop rectangle in image pixels. */
export interface CropRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}
export type CropHit = "tl" | "tr" | "bl" | "br" | "inside";

/** Smallest crop edge in image pixels. */
export const MIN_CROP = 24;

/**
 * The rectangle spanned by two corner points, kept inside the image.
 * @param a - one corner.
 * @param b - the opposite corner.
 * @param bounds - image size.
 */
export function cropBetween(
  a: Point,
  b: Point,
  bounds: { readonly width: number; readonly height: number },
): CropRect {
  const left = Math.min(Math.max(Math.min(a.x, b.x), 0), bounds.width);
  const right = Math.min(Math.max(Math.max(a.x, b.x), 0), bounds.width);
  const top = Math.min(Math.max(Math.min(a.y, b.y), 0), bounds.height);
  const bottom = Math.min(Math.max(Math.max(a.y, b.y), 0), bounds.height);
  return { x: left, y: top, width: right - left, height: bottom - top };
}

/**
 * Which part of a crop a point grabs: a corner within `tolerance`, the body, or nothing.
 * @param crop - current crop.
 * @param point - pointer in image pixels.
 * @param tolerance - corner grab radius in image pixels.
 */
export function hitCrop(crop: CropRect, point: Point, tolerance: number): CropHit | undefined {
  const corners: ReadonlyArray<readonly [CropHit, number, number]> = [
    ["tl", crop.x, crop.y],
    ["tr", crop.x + crop.width, crop.y],
    ["bl", crop.x, crop.y + crop.height],
    ["br", crop.x + crop.width, crop.y + crop.height],
  ];
  for (const [hit, x, y] of corners)
    if (Math.hypot(point.x - x, point.y - y) <= tolerance) return hit;
  const inside =
    point.x >= crop.x &&
    point.x <= crop.x + crop.width &&
    point.y >= crop.y &&
    point.y <= crop.y + crop.height;
  return inside ? "inside" : undefined;
}

/**
 * The corner opposite to a grabbed one; it stays fixed while resizing.
 * @param crop - current crop.
 * @param hit - the corner being dragged.
 */
export function oppositeCorner(crop: CropRect, hit: Exclude<CropHit, "inside">): Point {
  return {
    x: hit === "tl" || hit === "bl" ? crop.x + crop.width : crop.x,
    y: hit === "tl" || hit === "tr" ? crop.y + crop.height : crop.y,
  };
}

/**
 * Slide a crop by an offset without leaving the image.
 * @param crop - crop at drag start.
 * @param dx - horizontal offset in image pixels.
 * @param dy - vertical offset in image pixels.
 * @param bounds - image size.
 */
export function moveCrop(crop: CropRect, dx: number, dy: number, bounds: ImageBounds): CropRect {
  return {
    ...crop,
    x: Math.min(Math.max(crop.x + dx, 0), bounds.width - crop.width),
    y: Math.min(Math.max(crop.y + dy, 0), bounds.height - crop.height),
  };
}

/** Clamp and round a crop rectangle into valid integer natural-pixel export coordinates. */
export function normalizedCropExportRect(crop: CropRect, bounds: ImageBounds): CropRect {
  const x = Math.min(Math.max(Math.round(crop.x), 0), Math.max(0, bounds.width - 1));
  const y = Math.min(Math.max(Math.round(crop.y), 0), Math.max(0, bounds.height - 1));
  const width = Math.min(Math.max(1, Math.round(crop.width)), Math.max(1, bounds.width - x));
  const height = Math.min(Math.max(1, Math.round(crop.height)), Math.max(1, bounds.height - y));
  return { x, y, width, height };
}

/**
 * Dim everything outside the crop and mark its border and corners.
 * @param context - target 2D context in image pixels.
 * @param crop - rectangle to keep.
 * @param bounds - image size.
 * @param unit - one screen pixel in image pixels, so marks keep a constant on-screen size.
 */
export function drawCropOverlay(
  context: CanvasRenderingContext2D,
  crop: CropRect,
  bounds: { readonly width: number; readonly height: number },
  unit: number,
): void {
  context.save();
  context.fillStyle = "rgba(0, 0, 0, 0.55)";
  context.beginPath();
  context.rect(0, 0, bounds.width, bounds.height);
  context.rect(crop.x, crop.y, crop.width, crop.height);
  context.fill("evenodd");
  context.strokeStyle = "#fff";
  context.lineWidth = 2 * unit;
  context.strokeRect(crop.x, crop.y, crop.width, crop.height);
  context.fillStyle = "#fff";
  for (const [x, y] of [
    [crop.x, crop.y],
    [crop.x + crop.width, crop.y],
    [crop.x, crop.y + crop.height],
    [crop.x + crop.width, crop.y + crop.height],
  ] as const) {
    context.beginPath();
    context.arc(x, y, 7 * unit, 0, Math.PI * 2);
    context.fill();
  }
  context.restore();
}
