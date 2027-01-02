/**
 * Pure geometry, rendering, and composer-routing helpers for inline image annotation.
 * Kept framework-independent so drawing math and filename logic can be tested without React.
 */

export type AnnotationTool =
  "view" | "rect" | "ellipse" | "arrow" | "pen" | "highlighter" | "text" | "number" | "mosaic";

export type AnnotationSizeKey = "s" | "m" | "l";

export interface AnnotationPoint {
  readonly x: number;
  readonly y: number;
}

export interface RectAnnotation {
  readonly type: "rect";
  readonly x1: number;
  readonly y1: number;
  readonly x2: number;
  readonly y2: number;
  readonly color: string;
  readonly width: number;
}

export interface EllipseAnnotation {
  readonly type: "ellipse";
  readonly x1: number;
  readonly y1: number;
  readonly x2: number;
  readonly y2: number;
  readonly color: string;
  readonly width: number;
}

export interface ArrowAnnotation {
  readonly type: "arrow";
  readonly x1: number;
  readonly y1: number;
  readonly x2: number;
  readonly y2: number;
  readonly color: string;
  readonly width: number;
}

export interface StrokeAnnotation {
  readonly type: "pen" | "highlighter";
  readonly points: readonly AnnotationPoint[];
  readonly color: string;
  readonly width: number;
}

export interface TextAnnotation {
  readonly type: "text";
  readonly x: number;
  readonly y: number;
  readonly text: string;
  readonly color: string;
  readonly fontSize: number;
}

export interface NumberAnnotation {
  readonly type: "number";
  readonly x: number;
  readonly y: number;
  readonly num: number;
  readonly color: string;
  readonly radius: number;
}

export interface MosaicAnnotation {
  readonly type: "mosaic";
  readonly points: readonly AnnotationPoint[];
  readonly radius: number;
  readonly blockSize: number;
}

export type AnnotationItem =
  | RectAnnotation
  | EllipseAnnotation
  | ArrowAnnotation
  | StrokeAnnotation
  | TextAnnotation
  | NumberAnnotation
  | MosaicAnnotation;

export interface AnnotationSizePreset {
  readonly key: AnnotationSizeKey;
  readonly factor: number;
  readonly dot: number;
  readonly bar: number;
}

/** Curated ink palette designed to read cleanly on both light and dark screenshots. */
export const ANNOTATION_COLORS = [
  "#ef4444",
  "#f97316",
  "#eab308",
  "#22c55e",
  "#3b82f6",
  "#8b5cf6",
  "#ffffff",
  "#18181b",
] as const;

export const ANNOTATION_SIZE_PRESETS: readonly AnnotationSizePreset[] = [
  { key: "s", factor: 2.2, dot: 5, bar: 1.5 },
  { key: "m", factor: 4.0, dot: 8, bar: 2.5 },
  { key: "l", factor: 7.4, dot: 11, bar: 4 },
] as const;

/** Localized labels for the inline image annotator toolbar and status feedback. */
export interface ImageAnnotatorLabels {
  readonly annotate?: string;
  readonly toolbarAria: string;
  readonly toolsGroupAria: string;
  readonly historyGroupAria: string;
  readonly exportGroupAria: string;
  readonly stylePopoverAria: string;
  readonly colorsGroupAria: string;
  readonly sizesGroupAria: string;
  readonly view: string;
  readonly rect: string;
  readonly ellipse: string;
  readonly arrow: string;
  readonly pen: string;
  readonly highlighter: string;
  readonly text: string;
  readonly number: string;
  readonly mosaic: string;
  readonly more?: string;
  readonly style: string;
  readonly undo: string;
  readonly redo: string;
  readonly clear: string;
  readonly copy: string;
  readonly save: string;
  readonly insert: string;
  readonly insertTip: string;
  readonly replace: string;
  readonly replaceTip: string;
  readonly addAsNewTip: string;
  readonly sizeSmall: string;
  readonly sizeMedium: string;
  readonly sizeLarge: string;
  readonly textPlaceholder: string;
  readonly toastInserted: string;
  readonly toastReplaced: string;
  readonly toastCopied: string;
  readonly toastSaved: string;
  readonly toastFallbackCopy: string;
  readonly toastCorsError: string;
  readonly toastExportError: string;
  readonly toastTextTooTall?: string;
  readonly zoomIn?: string;
  readonly zoomOut?: string;
  readonly zoomToggle?: string;
  readonly zoomFit?: string;
  readonly zoomFitTip?: string;
  readonly zoomActual?: string;
  readonly zoomActualTip?: string;
  readonly zoomWidth?: string;
  readonly zoomWidthTip?: string;
  readonly zoomHudAria?: string;
  readonly dimTitle?: string;
}

/** Default English labels used when an opener supplies only partial or omitted annotator labels. */
export const DEFAULT_IMAGE_ANNOTATOR_LABELS: ImageAnnotatorLabels = {
  annotate: "Annotate",
  toolbarAria: "Image annotation tools",
  toolsGroupAria: "Drawing tools",
  historyGroupAria: "Edit history",
  exportGroupAria: "Export and insert",
  stylePopoverAria: "Color and stroke width",
  colorsGroupAria: "Annotation color",
  sizesGroupAria: "Stroke width",
  view: "Pan & Read · V (Hold Space or Middle-drag while annotating)",
  rect: "Rectangle · R",
  ellipse: "Ellipse · O",
  arrow: "Arrow · A",
  pen: "Pen · P",
  highlighter: "Highlighter · H",
  text: "Text · T",
  number: "Number · N",
  mosaic: "Mosaic · M",
  more: "More tools",
  style: "Color & stroke",
  undo: "Undo · Ctrl+Z",
  redo: "Redo · Ctrl+Y",
  clear: "Clear all",
  copy: "Copy PNG · Ctrl+C",
  save: "Save PNG",
  insert: "Insert",
  insertTip: "Insert into composer · Ctrl+Enter",
  replace: "Replace",
  replaceTip: "Replace staged image · Ctrl+Enter",
  addAsNewTip: "Insert as new attachment",
  sizeSmall: "Thin",
  sizeMedium: "Medium",
  sizeLarge: "Bold",
  textPlaceholder: "Type text, Enter to commit",
  toastInserted: "Annotated image inserted into composer",
  toastReplaced: "Replaced staged composer image",
  toastCopied: "Annotated image copied to clipboard",
  toastSaved: "Saved annotated image",
  toastFallbackCopy: "Composer unavailable — annotations kept; click Copy or Save to export",
  toastCorsError: "This cross-origin image cannot be exported due to CORS",
  toastExportError: "Failed to export annotated image",
  toastTextTooTall: "Text is taller than the image; shorten it or use a smaller size",
  zoomIn: "Zoom in · +",
  zoomOut: "Zoom out · -",
  zoomToggle: "Toggle Fit / 1:1",
  zoomFit: "Fit",
  zoomFitTip: "Fit & stretch to window · F / 0",
  zoomActual: "1:1",
  zoomActualTip: "Actual pixels · 1",
  zoomWidth: "Width",
  zoomWidthTip: "Fit width & top-align (long images) · W",
  zoomHudAria: "Image zoom and reading controls",
  dimTitle: "Original image dimensions",
};

/** Merge optional caller-provided labels onto the English defaults. */
export function resolveImageAnnotatorLabels(
  partial?: Partial<ImageAnnotatorLabels>,
): ImageAnnotatorLabels {
  if (partial === undefined) return DEFAULT_IMAGE_ANNOTATOR_LABELS;
  return { ...DEFAULT_IMAGE_ANNOTATOR_LABELS, ...partial };
}

/**
 * Callback contract for lightboxes that enable inline image annotation.
 * Returning `false` from `onInsert` signals that no active composer accepted the file
 * so the annotator can fall back to copying the exported PNG to the clipboard.
 */
export interface ImageLightboxAnnotateProps {
  /** Base file name used when naming the exported annotated image. */
  readonly fileName?: string | undefined;
  /** Insert the annotated image into the active composer as a new attachment. */
  readonly onInsert?: ((file: File) => boolean | void | Promise<boolean | void>) | undefined;
  /** Replace the currently previewed staged composer image with the annotated export. */
  readonly onReplace?: ((file: File) => boolean | void | Promise<boolean | void>) | undefined;
  /**
   * Optional async hook that resolves to the full-resolution original URL once any in-flight
   * thumbnail-to-original upgrade finishes, preventing exports from capturing a low-res preview.
   */
  readonly ensureOriginalReady?: (() => Promise<string | null>) | undefined;
}

/** Scale a stroke preset factor proportionally to the image's natural resolution. */
export function scaleStrokeWidth(
  factor: number,
  naturalWidth: number,
  naturalHeight: number,
): number {
  const longestEdge = Math.max(naturalWidth, naturalHeight, 600);
  return Math.max(2, Math.round(factor * (longestEdge / 1000) * 10) / 10);
}

/**
 * Constrain a drag endpoint when Shift is held:
 * - `rect` / `ellipse`: equal width and height (square / circle)
 * - `arrow`: snap to the nearest 45-degree increment
 */
export function constrainDragPoint(
  tool: "rect" | "ellipse" | "arrow",
  start: AnnotationPoint,
  end: AnnotationPoint,
  shiftKey: boolean,
  bounds?: { readonly width: number; readonly height: number },
): AnnotationPoint {
  if (!shiftKey) return end;
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const hasBounds = bounds !== undefined && bounds.width > 0 && bounds.height > 0;
  if (tool === "rect" || tool === "ellipse") {
    const sx = dx !== 0 ? Math.sign(dx) : hasBounds && start.x > bounds.width - start.x ? -1 : 1;
    const sy = dy !== 0 ? Math.sign(dy) : hasBounds && start.y > bounds.height - start.y ? -1 : 1;
    let side = Math.max(Math.abs(dx), Math.abs(dy));
    if (hasBounds) {
      const maxX = sx > 0 ? Math.max(0, bounds.width - start.x) : Math.max(0, start.x);
      const maxY = sy > 0 ? Math.max(0, bounds.height - start.y) : Math.max(0, start.y);
      side = Math.min(side, maxX, maxY);
    }
    return {
      x: start.x + sx * side,
      y: start.y + sy * side,
    };
  }
  const distance = Math.hypot(dx, dy);
  if (distance === 0) return end;
  const snappedAngle = Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) * (Math.PI / 4);
  const cos = Math.cos(snappedAngle);
  const sin = Math.sin(snappedAngle);
  let clampedDist = distance;
  if (hasBounds) {
    let maxDist = Number.POSITIVE_INFINITY;
    if (cos > 1e-6) maxDist = Math.min(maxDist, Math.max(0, bounds.width - start.x) / cos);
    else if (cos < -1e-6) maxDist = Math.min(maxDist, Math.max(0, start.x) / -cos);
    if (sin > 1e-6) maxDist = Math.min(maxDist, Math.max(0, bounds.height - start.y) / sin);
    else if (sin < -1e-6) maxDist = Math.min(maxDist, Math.max(0, start.y) / -sin);
    clampedDist = Math.min(distance, maxDist);
  }
  return {
    x: start.x + cos * clampedDist,
    y: start.y + sin * clampedDist,
  };
}

/** Next sequential number badge value for the current annotation list. */
export function nextAnnotationNumber(items: readonly AnnotationItem[]): number {
  let max = 0;
  for (const item of items) {
    if (item.type === "number" && item.num > max) max = item.num;
  }
  return max + 1;
}

/** Build a filesystem-safe annotated filename preserving the original base name when present. */
export function buildAnnotatedFilename(
  baseName: string | undefined,
  now: Date = new Date(),
  extension: "png" | "jpg" | "webp" = "png",
): string {
  const clean = String(baseName ?? "")
    .replace(/\.[^.]+$/u, "")
    .replace(/[\\/:*?"<>|\s]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 36);
  const stamp = now.toISOString().replace(/[-:T]/gu, "").slice(0, 14);
  return `${clean || "annotated"}-${stamp}.${extension}`;
}

/**
 * Proportionally rescale an annotation item when the underlying preview image upgrades
 * from a smaller thumbnail to its full-resolution original.
 */
export function scaleAnnotationItem(
  item: AnnotationItem,
  scaleX: number,
  scaleY: number,
): AnnotationItem {
  if (
    !Number.isFinite(scaleX) ||
    !Number.isFinite(scaleY) ||
    scaleX <= 0 ||
    scaleY <= 0 ||
    (Math.abs(scaleX - 1) < 1e-6 && Math.abs(scaleY - 1) < 1e-6)
  ) {
    return item;
  }
  const uniform = (scaleX + scaleY) / 2;
  switch (item.type) {
    case "rect":
    case "ellipse":
    case "arrow":
      return {
        ...item,
        x1: item.x1 * scaleX,
        y1: item.y1 * scaleY,
        x2: item.x2 * scaleX,
        y2: item.y2 * scaleY,
        width: Math.max(1, item.width * uniform),
      };
    case "pen":
    case "highlighter":
      return {
        ...item,
        points: item.points.map((pt) => ({ x: pt.x * scaleX, y: pt.y * scaleY })),
        width: Math.max(1, item.width * uniform),
      };
    case "text":
      return {
        ...item,
        x: item.x * scaleX,
        y: item.y * scaleY,
        fontSize: Math.max(12, Math.round(item.fontSize * uniform)),
      };
    case "number":
      return {
        ...item,
        x: item.x * scaleX,
        y: item.y * scaleY,
        radius: Math.max(8, Math.round(item.radius * uniform)),
      };
    case "mosaic":
      return {
        ...item,
        points: item.points.map((pt) => ({ x: pt.x * scaleX, y: pt.y * scaleY })),
        radius: Math.max(4, Math.round(item.radius * uniform)),
        blockSize: Math.max(4, Math.round(item.blockSize * uniform)),
      };
  }
}

/**
 * Densify mosaic brush points along each consecutive segment so fast drags never leave
 * unpixelated gaps of sensitive content between pointer samples.
 */
export function interpolateMosaicPoints(
  points: readonly AnnotationPoint[],
  radius: number,
): AnnotationPoint[] {
  const first = points[0];
  if (first === undefined) return [];
  if (points.length === 1) return [first];
  const step = Math.max(2, radius * 0.45);
  const dense: AnnotationPoint[] = [first];
  for (let i = 1; i < points.length; i += 1) {
    const prev = points[i - 1]!;
    const curr = points[i]!;
    const dist = Math.hypot(curr.x - prev.x, curr.y - prev.y);
    if (dist > step) {
      const steps = Math.ceil(dist / step);
      for (let s = 1; s < steps; s += 1) {
        const t = s / steps;
        dense.push({
          x: prev.x + (curr.x - prev.x) * t,
          y: prev.y + (curr.y - prev.y) * t,
        });
      }
    }
    dense.push(curr);
  }
  return dense;
}

function drawArrow(
  ctx: CanvasRenderingContext2D,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  width: number,
  color: string,
): void {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const length = Math.hypot(dx, dy);
  if (length < 2) return;
  const angle = Math.atan2(dy, dx);
  const headLen = Math.max(width * 4.2, Math.min(length * 0.42, width * 6.5));
  const headHalfW = headLen * 0.48;
  const neckHalfW = Math.max(width * 0.55, headHalfW * 0.34);
  const tailHalfW = Math.max(width * 0.22, neckHalfW * 0.38);
  const shaftLen = Math.max(0, length - headLen * 0.82);

  ctx.save();
  ctx.translate(x1, y1);
  ctx.rotate(angle);
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.moveTo(0, -tailHalfW);
  ctx.lineTo(shaftLen, -neckHalfW);
  ctx.lineTo(shaftLen - headLen * 0.12, -headHalfW);
  ctx.lineTo(length, 0);
  ctx.lineTo(shaftLen - headLen * 0.12, headHalfW);
  ctx.lineTo(shaftLen, neckHalfW);
  ctx.lineTo(0, tailHalfW);
  ctx.closePath();
  ctx.fill();
  ctx.restore();
}

function drawSmoothPath(
  ctx: CanvasRenderingContext2D,
  points: readonly AnnotationPoint[],
  width: number,
  color: string,
  alpha: number,
): void {
  const first = points[0];
  if (first === undefined) return;
  ctx.save();
  ctx.globalAlpha = alpha;
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = width;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  if (points.length === 1) {
    ctx.beginPath();
    ctx.arc(first.x, first.y, width / 2, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
    return;
  }
  ctx.beginPath();
  ctx.moveTo(first.x, first.y);
  for (let i = 1; i < points.length - 1; i += 1) {
    const current = points[i]!;
    const next = points[i + 1]!;
    ctx.quadraticCurveTo(current.x, current.y, (current.x + next.x) / 2, (current.y + next.y) / 2);
  }
  const last = points[points.length - 1]!;
  ctx.lineTo(last.x, last.y);
  ctx.stroke();
  ctx.restore();
}

function wrapCanvasTextLine(
  ctx: CanvasRenderingContext2D,
  line: string,
  maxWidth: number,
): string[] {
  if (line.length === 0 || maxWidth <= 0 || typeof ctx.measureText !== "function") return [line];
  if (ctx.measureText(line).width <= maxWidth) return [line];
  const wrapped: string[] = [];
  let current = "";
  for (const ch of Array.from(line)) {
    const candidate = current + ch;
    if (current.length > 0 && ctx.measureText(candidate).width > maxWidth) {
      const lastSpace = current.lastIndexOf(" ");
      if (lastSpace > 0 && ch !== " ") {
        wrapped.push(current.slice(0, lastSpace));
        current = current.slice(lastSpace + 1) + ch;
      } else {
        wrapped.push(current);
        current = ch === " " ? "" : ch;
      }
    } else {
      current = candidate;
    }
  }
  if (current.length > 0 || wrapped.length === 0) wrapped.push(current);
  return wrapped;
}

export interface TextAnnotationLayout {
  readonly lines: readonly string[];
  readonly lineHeight: number;
  readonly startX: number;
  readonly startY: number;
  readonly totalHeight: number;
  readonly overflowsHeight: boolean;
}

/**
 * Compute wrapped lines and clamped horizontal/vertical start offsets for a text annotation
 * so both live canvas preview and PNG export share identical edge clamping and overflow detection.
 */
export function layoutTextAnnotation(
  ctx: CanvasRenderingContext2D,
  item: Pick<TextAnnotation, "x" | "y" | "text" | "fontSize">,
  naturalWidth: number,
  naturalHeight: number,
): TextAnnotationLayout {
  const fontSize = item.fontSize;
  const lineHeight = fontSize * 1.25;
  const rightPad = Math.max(8, fontSize * 0.4);
  const minDrawableWidth = naturalWidth > 0 ? Math.min(naturalWidth, fontSize * 2) : 0;
  const startX =
    naturalWidth > 0
      ? Math.max(0, Math.min(item.x, Math.max(0, naturalWidth - minDrawableWidth - rightPad)))
      : item.x;
  ctx.save();
  ctx.font = `700 ${fontSize}px -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif`;
  const maxWidth = naturalWidth > 0 ? Math.max(fontSize, naturalWidth - startX - rightPad) : 0;
  const lines = item.text
    .split(/\r?\n/u)
    .flatMap((paragraph) => wrapCanvasTextLine(ctx, paragraph, maxWidth));
  ctx.restore();
  const totalHeight = lines.length * lineHeight;
  const bottomPad = Math.max(6, fontSize * 0.2);
  const overflowsHeight = naturalHeight > 0 && totalHeight > naturalHeight;
  const startY =
    naturalHeight > 0
      ? Math.max(0, Math.min(item.y, Math.max(0, naturalHeight - totalHeight - bottomPad)))
      : item.y;
  return { lines, lineHeight, startX, startY, totalHeight, overflowsHeight };
}

function drawTextAnnotation(
  ctx: CanvasRenderingContext2D,
  item: TextAnnotation,
  naturalWidth: number,
  naturalHeight: number,
): void {
  const fontSize = item.fontSize;
  const layout = layoutTextAnnotation(ctx, item, naturalWidth, naturalHeight);
  ctx.save();
  ctx.font = `700 ${fontSize}px -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif`;
  ctx.textBaseline = "top";
  ctx.lineJoin = "round";
  const lower = item.color.toLowerCase();
  const isLight = lower === "#ffffff" || lower === "#eab308";
  ctx.strokeStyle = isLight ? "rgba(0, 0, 0, 0.78)" : "rgba(255, 255, 255, 0.92)";
  ctx.lineWidth = Math.max(2.5, fontSize * 0.16);
  ctx.fillStyle = item.color;
  for (let i = 0; i < layout.lines.length; i += 1) {
    const line = layout.lines[i]!;
    const y = layout.startY + i * layout.lineHeight;
    ctx.strokeText(line, layout.startX, y);
    ctx.fillText(line, layout.startX, y);
  }
  ctx.restore();
}

function drawNumberBadge(ctx: CanvasRenderingContext2D, item: NumberAnnotation): void {
  const r = item.radius;
  const isWhite = item.color.toLowerCase() === "#ffffff";
  ctx.save();
  ctx.beginPath();
  ctx.arc(item.x, item.y, r, 0, Math.PI * 2);
  ctx.fillStyle = item.color;
  ctx.fill();
  ctx.lineWidth = Math.max(2, r * 0.16);
  ctx.strokeStyle = isWhite ? "#18181b" : "#ffffff";
  ctx.stroke();
  ctx.fillStyle = isWhite ? "#18181b" : "#ffffff";
  ctx.font = `700 ${Math.round(r * 1.22)}px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(String(item.num), item.x, item.y + r * 0.05);
  ctx.restore();
}

function drawMosaicStroke(
  ctx: CanvasRenderingContext2D,
  item: MosaicAnnotation,
  sourceImageData: ImageData | null,
  naturalWidth: number,
  naturalHeight: number,
): void {
  if (sourceImageData === null || item.points.length === 0) return;
  const block = item.blockSize;
  const radius = item.radius;
  const visited = new Set<string>();
  const data = sourceImageData.data;

  const sampledPoints = interpolateMosaicPoints(item.points, radius);
  for (const pt of sampledPoints) {
    const minBx = Math.max(0, Math.floor((pt.x - radius) / block));
    const maxBx = Math.min(
      Math.floor((naturalWidth - 1) / block),
      Math.floor((pt.x + radius) / block),
    );
    const minBy = Math.max(0, Math.floor((pt.y - radius) / block));
    const maxBy = Math.min(
      Math.floor((naturalHeight - 1) / block),
      Math.floor((pt.y + radius) / block),
    );
    for (let by = minBy; by <= maxBy; by += 1) {
      for (let bx = minBx; bx <= maxBx; bx += 1) {
        const cx = bx * block + block / 2;
        const cy = by * block + block / 2;
        if (Math.hypot(cx - pt.x, cy - pt.y) > radius + block * 0.35) continue;
        const key = `${bx},${by}`;
        if (visited.has(key)) continue;
        visited.add(key);

        const sx = bx * block;
        const sy = by * block;
        const sw = Math.min(block, naturalWidth - sx);
        const sh = Math.min(block, naturalHeight - sy);
        let rSum = 0;
        let gSum = 0;
        let bSum = 0;
        let count = 0;
        const step = Math.max(1, Math.floor(block / 4));
        for (let py = sy; py < sy + sh; py += step) {
          for (let px = sx; px < sx + sw; px += step) {
            const idx = (py * naturalWidth + px) * 4;
            rSum += data[idx] ?? 0;
            gSum += data[idx + 1] ?? 0;
            bSum += data[idx + 2] ?? 0;
            count += 1;
          }
        }
        if (count > 0) {
          ctx.fillStyle = `rgb(${Math.round(rSum / count)},${Math.round(gSum / count)},${Math.round(bSum / count)})`;
          ctx.fillRect(sx, sy, sw, sh);
        }
      }
    }
  }
}

/** Render one annotation primitive onto a natural-resolution 2D canvas context. */
export function renderAnnotationItem(
  ctx: CanvasRenderingContext2D,
  item: AnnotationItem,
  sourceImageData: ImageData | null,
  naturalWidth: number,
  naturalHeight: number,
): void {
  switch (item.type) {
    case "rect": {
      const x = Math.min(item.x1, item.x2);
      const y = Math.min(item.y1, item.y2);
      const w = Math.abs(item.x2 - item.x1);
      const h = Math.abs(item.y2 - item.y1);
      if (w < 1 && h < 1) return;
      ctx.save();
      ctx.strokeStyle = item.color;
      ctx.lineWidth = item.width;
      ctx.lineJoin = "round";
      ctx.strokeRect(x, y, w, h);
      ctx.restore();
      return;
    }
    case "ellipse": {
      const rx = Math.abs(item.x2 - item.x1) / 2;
      const ry = Math.abs(item.y2 - item.y1) / 2;
      if (rx < 1 && ry < 1) return;
      const cx = (item.x1 + item.x2) / 2;
      const cy = (item.y1 + item.y2) / 2;
      ctx.save();
      ctx.strokeStyle = item.color;
      ctx.lineWidth = item.width;
      ctx.beginPath();
      ctx.ellipse(cx, cy, Math.max(0.5, rx), Math.max(0.5, ry), 0, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
      return;
    }
    case "arrow":
      drawArrow(ctx, item.x1, item.y1, item.x2, item.y2, item.width, item.color);
      return;
    case "pen":
      drawSmoothPath(ctx, item.points, item.width, item.color, 1);
      return;
    case "highlighter":
      drawSmoothPath(ctx, item.points, item.width * 3.4, item.color, 0.34);
      return;
    case "text":
      drawTextAnnotation(ctx, item, naturalWidth, naturalHeight);
      return;
    case "number":
      drawNumberBadge(ctx, item);
      return;
    case "mosaic":
      drawMosaicStroke(ctx, item, sourceImageData, naturalWidth, naturalHeight);
  }
}

/**
 * Render a mosaic annotation onto a downscaled export canvas by projecting every block covered in
 * the original natural-resolution preview onto the output canvas using conservative outward bounds
 * (`floor`/`ceil`), guaranteeing zero unredacted edge leakage when downscaling oversized images.
 */
export function renderScaledMosaicStroke(
  ctx: CanvasRenderingContext2D,
  item: MosaicAnnotation,
  outImageData: ImageData,
  srcWidth: number,
  srcHeight: number,
  outWidth: number,
  outHeight: number,
): void {
  if (
    item.points.length === 0 ||
    srcWidth <= 0 ||
    srcHeight <= 0 ||
    outWidth <= 0 ||
    outHeight <= 0
  ) {
    return;
  }
  const block = item.blockSize;
  const radius = item.radius;
  const scaleX = outWidth / srcWidth;
  const scaleY = outHeight / srcHeight;
  const visited = new Set<string>();
  const data = outImageData.data;

  const sampledPoints = interpolateMosaicPoints(item.points, radius);
  for (const pt of sampledPoints) {
    const minBx = Math.max(0, Math.floor((pt.x - radius) / block));
    const maxBx = Math.min(Math.floor((srcWidth - 1) / block), Math.floor((pt.x + radius) / block));
    const minBy = Math.max(0, Math.floor((pt.y - radius) / block));
    const maxBy = Math.min(
      Math.floor((srcHeight - 1) / block),
      Math.floor((pt.y + radius) / block),
    );
    for (let by = minBy; by <= maxBy; by += 1) {
      for (let bx = minBx; bx <= maxBx; bx += 1) {
        const cx = (bx + 0.5) * block;
        const cy = (by + 0.5) * block;
        if (Math.hypot(cx - pt.x, cy - pt.y) > radius + block * 0.5) continue;
        const key = `${bx},${by}`;
        if (visited.has(key)) continue;
        visited.add(key);

        const srcX0 = bx * block;
        const srcY0 = by * block;
        const srcX1 = Math.min(srcWidth, srcX0 + block);
        const srcY1 = Math.min(srcHeight, srcY0 + block);

        const x0 = Math.max(0, Math.floor(srcX0 * scaleX));
        const y0 = Math.max(0, Math.floor(srcY0 * scaleY));
        const x1 = Math.min(outWidth, Math.ceil(srcX1 * scaleX));
        const y1 = Math.min(outHeight, Math.ceil(srcY1 * scaleY));
        if (x1 <= x0 || y1 <= y0) continue;

        let r = 0;
        let g = 0;
        let b = 0;
        let a = 0;
        let count = 0;
        for (let py = y0; py < y1; py += 1) {
          for (let px = x0; px < x1; px += 1) {
            const idx = (py * outWidth + px) * 4;
            r += data[idx] ?? 0;
            g += data[idx + 1] ?? 0;
            b += data[idx + 2] ?? 0;
            a += data[idx + 3] ?? 255;
            count += 1;
          }
        }
        if (count > 0) {
          ctx.fillStyle = `rgba(${Math.round(r / count)},${Math.round(g / count)},${Math.round(b / count)},${(a / count / 255).toFixed(3)})`;
          ctx.fillRect(x0, y0, x1 - x0, y1 - y0);
        }
      }
    }
  }
}

/** Custom DOM event dispatched by lightboxes outside a composer tree to insert an annotated PNG. */
export const ANNOTATED_IMAGE_INSERT_EVENT = "dsh:insert-annotated-image";

/** Mutable payload carried by `ANNOTATED_IMAGE_INSERT_EVENT` so the receiving composer reports acceptance. */
export interface AnnotatedImageInsertDetail {
  readonly file: File;
  /** True when the event originated inside a specific conversation/pane and must not spill to other panes. */
  readonly scoped?: boolean | undefined;
  accepted?: boolean | Promise<boolean> | undefined;
}

const SCOPED_SURFACE_SELECTOR =
  "[data-conversation-content], [data-split-pane-id], [data-group-chat-page]";

/**
 * Route an exported annotated PNG into the owning conversation's composer when the opener
 * does not have a direct `onAddFiles` prop (such as message history or Markdown images).
 * Temporarily marks any open native image-annotator lightbox dialog inert during synchronous
 * dispatch so composer routers can address the underlying composer, binds strictly to the
 * originating conversation/pane when present, and returns the composer's actual acceptance result.
 */
export async function routeAnnotatedFileToComposer(
  file: File,
  originElement: Element | null,
  doc: Document = document,
): Promise<boolean> {
  if (typeof CustomEvent === "undefined") return false;

  const openLightboxes = Array.from(
    doc.querySelectorAll<HTMLElement>(
      '[role="dialog"][aria-modal="true"][data-image-annotator-native]',
    ),
  ).filter((dialog) => !dialog.hasAttribute("inert"));
  for (const dialog of openLightboxes) dialog.setAttribute("inert", "");

  let handledDetail: AnnotatedImageInsertDetail | null = null;
  const dispatchTo = (target: EventTarget, scoped: boolean): boolean => {
    const detail: AnnotatedImageInsertDetail = scoped ? { file, scoped: true } : { file };
    const event = new CustomEvent<AnnotatedImageInsertDetail>(ANNOTATED_IMAGE_INSERT_EVENT, {
      bubbles: true,
      cancelable: true,
      detail,
    });
    target.dispatchEvent(event);
    if (event.defaultPrevented) {
      handledDetail = detail;
      return true;
    }
    return false;
  };

  try {
    // Strictly bind to the owning conversation/pane when the image lives inside one so a locked
    // pane A never silently spills an annotated image into a writable pane B.
    const ownerSurface = originElement?.closest(SCOPED_SURFACE_SELECTOR) ?? null;
    if (ownerSurface !== null) {
      const scopedSeat = ownerSurface.querySelector<HTMLElement>("[data-composer-seat]") ?? null;
      dispatchTo(scopedSeat ?? ownerSurface, true);
    } else if (doc.body !== null && dispatchTo(doc.body, false)) {
      // Handled by document-level composer intake router.
    } else {
      const seats = doc.querySelectorAll<HTMLElement>("[data-composer-seat]");
      for (const seat of seats) {
        const rect = seat.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) continue;
        if (dispatchTo(seat, false)) break;
      }
    }
  } finally {
    for (const dialog of openLightboxes) dialog.removeAttribute("inert");
  }

  if (handledDetail === null) return false;
  try {
    return (await (handledDetail as AnnotatedImageInsertDetail).accepted) === true;
  } catch {
    return false;
  }
}
