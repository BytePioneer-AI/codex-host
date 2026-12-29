/**
 * Pure TypeScript Excalidraw v2 scene parser, geometry/binding engine, and SVG renderer.
 * Zero external dependencies; preserves unknown JSON properties losslessly across edits.
 */

export type ExcalidrawPoint = readonly [number, number];

export interface ExcalidrawBinding {
  readonly elementId: string;
  readonly focus?: number | undefined;
  readonly gap?: number | undefined;
  readonly fixedPoint?: readonly [number, number] | null | undefined;
  readonly [key: string]: unknown;
}

export interface ExcalidrawBoundElementRef {
  readonly id: string;
  readonly type: string;
  readonly [key: string]: unknown;
}

export interface ExcalidrawRoundness {
  readonly type: number;
  readonly value?: number | undefined;
}

export interface ExcalidrawElement {
  readonly id: string;
  readonly type: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly angle?: number | undefined;
  readonly strokeColor?: string | undefined;
  readonly backgroundColor?: string | undefined;
  readonly fillStyle?: string | undefined;
  readonly strokeWidth?: number | undefined;
  readonly strokeStyle?: string | undefined;
  readonly roughness?: number | undefined;
  readonly opacity?: number | undefined;
  readonly roundness?: ExcalidrawRoundness | null | undefined;
  readonly isDeleted?: boolean | undefined;
  readonly boundElements?: readonly ExcalidrawBoundElementRef[] | null | undefined;
  readonly containerId?: string | null | undefined;
  readonly text?: string | undefined;
  readonly originalText?: string | undefined;
  readonly fontSize?: number | undefined;
  readonly fontFamily?: number | undefined;
  readonly textAlign?: string | undefined;
  readonly verticalAlign?: string | undefined;
  readonly lineHeight?: number | undefined;
  readonly points?: readonly ExcalidrawPoint[] | undefined;
  readonly startBinding?: ExcalidrawBinding | null | undefined;
  readonly endBinding?: ExcalidrawBinding | null | undefined;
  readonly startArrowhead?: string | null | undefined;
  readonly endArrowhead?: string | null | undefined;
  readonly name?: string | null | undefined;
  readonly seed?: number | undefined;
  readonly [key: string]: unknown;
}

export interface ExcalidrawFile {
  readonly type: "excalidraw";
  readonly version: number;
  readonly source?: string | undefined;
  readonly elements: readonly ExcalidrawElement[];
  readonly appState?: Record<string, unknown> | undefined;
  readonly files?: Record<string, unknown> | undefined;
  readonly [key: string]: unknown;
}

export interface ExcalidrawBounds {
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;
  readonly width: number;
  readonly height: number;
}

export type ParseExcalidrawResult =
  | { readonly ok: true; readonly scene: ExcalidrawFile }
  | { readonly ok: false; readonly error: string };

export interface RenderExcalidrawSvgOptions {
  readonly dark?: boolean | undefined;
  readonly padding?: number | undefined;
  readonly includeBackground?: boolean | undefined;
}

const DEFAULT_PADDING = 32;
const DEFAULT_STROKE = "#1e1e1e";
const DEFAULT_LIGHT_BG = "#ffffff";
const DEFAULT_DARK_BG = "#161618";
const DEFAULT_DARK_INK = "#e8eaed";

export function isExcalidrawPath(entryPath: string, mediaType?: string): boolean {
  const lower = entryPath.trim().toLowerCase();
  if (lower.endsWith(".excalidraw") || lower.endsWith(".excalidraw.json")) return true;
  if (mediaType !== undefined && mediaType.toLowerCase().includes("excalidraw")) return true;
  return false;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizePoints(raw: unknown): readonly ExcalidrawPoint[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: ExcalidrawPoint[] = [];
  for (const item of raw) {
    if (
      Array.isArray(item) &&
      item.length >= 2 &&
      typeof item[0] === "number" &&
      Number.isFinite(item[0]) &&
      typeof item[1] === "number" &&
      Number.isFinite(item[1])
    ) {
      out.push([item[0], item[1]]);
    }
  }
  return out;
}

export function parseExcalidrawScene(rawJson: string): ParseExcalidrawResult {
  const trimmed = rawJson.trim();
  if (trimmed.length === 0) {
    return { ok: false, error: "Excalidraw scene is empty." };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    return {
      ok: false,
      error: `Invalid JSON: ${err instanceof Error ? err.message : "parse error"}`,
    };
  }
  if (!isPlainRecord(parsed)) {
    return { ok: false, error: "Excalidraw root must be a JSON object." };
  }
  if (parsed.type !== "excalidraw") {
    return { ok: false, error: 'Missing or invalid "type": expected "excalidraw".' };
  }
  if (!Array.isArray(parsed.elements)) {
    return { ok: false, error: 'Missing or invalid "elements" array.' };
  }

  const elements: ExcalidrawElement[] = [];
  for (let i = 0; i < parsed.elements.length; i += 1) {
    const rawEl = parsed.elements[i];
    if (!isPlainRecord(rawEl)) {
      return { ok: false, error: `Element at index ${i} is not an object.` };
    }
    if (typeof rawEl.id !== "string" || rawEl.id.length === 0) {
      return { ok: false, error: `Element at index ${i} is missing a valid string "id".` };
    }
    if (typeof rawEl.type !== "string" || rawEl.type.length === 0) {
      return { ok: false, error: `Element "${rawEl.id}" is missing a valid string "type".` };
    }
    if (
      typeof rawEl.x !== "number" ||
      !Number.isFinite(rawEl.x) ||
      typeof rawEl.y !== "number" ||
      !Number.isFinite(rawEl.y)
    ) {
      return { ok: false, error: `Element "${rawEl.id}" has invalid coordinates.` };
    }
    const width = typeof rawEl.width === "number" && Number.isFinite(rawEl.width) ? rawEl.width : 0;
    const height =
      typeof rawEl.height === "number" && Number.isFinite(rawEl.height) ? rawEl.height : 0;
    const points = normalizePoints(rawEl.points);
    const normalized: ExcalidrawElement = {
      ...rawEl,
      id: rawEl.id,
      type: rawEl.type,
      x: rawEl.x,
      y: rawEl.y,
      width,
      height,
      ...(points !== undefined ? { points } : {}),
    };
    elements.push(normalized);
  }

  const version =
    typeof parsed.version === "number" && Number.isFinite(parsed.version) ? parsed.version : 2;
  const scene: ExcalidrawFile = {
    ...parsed,
    type: "excalidraw",
    version,
    elements,
  };
  return { ok: true, scene };
}

export function serializeExcalidrawScene(scene: ExcalidrawFile): string {
  return `${JSON.stringify(scene, null, 2)}\n`;
}

function roundCoord(n: number): number {
  return Math.round(n * 100) / 100;
}

export function getElementBounds(element: ExcalidrawElement): ExcalidrawBounds {
  const pts = element.points;
  if (
    pts !== undefined &&
    pts.length > 0 &&
    (element.type === "arrow" || element.type === "line" || element.type === "freedraw")
  ) {
    let minX = Number.POSITIVE_INFINITY;
    let minY = Number.POSITIVE_INFINITY;
    let maxX = Number.NEGATIVE_INFINITY;
    let maxY = Number.NEGATIVE_INFINITY;
    for (const [px, py] of pts) {
      const wx = element.x + px;
      const wy = element.y + py;
      if (wx < minX) minX = wx;
      if (wy < minY) minY = wy;
      if (wx > maxX) maxX = wx;
      if (wy > maxY) maxY = wy;
    }
    const strokePad = Math.max(4, (element.strokeWidth ?? 2) * 2);
    return {
      minX: minX - strokePad,
      minY: minY - strokePad,
      maxX: maxX + strokePad,
      maxY: maxY + strokePad,
      width: Math.max(1, maxX - minX + strokePad * 2),
      height: Math.max(1, maxY - minY + strokePad * 2),
    };
  }

  const x1 = Math.min(element.x, element.x + element.width);
  const x2 = Math.max(element.x, element.x + element.width);
  const y1 = Math.min(element.y, element.y + element.height);
  const y2 = Math.max(element.y, element.y + element.height);

  const angle = element.angle ?? 0;
  if (Math.abs(angle) > 1e-4) {
    const cx = (x1 + x2) / 2;
    const cy = (y1 + y2) / 2;
    const cos = Math.cos(angle);
    const sin = Math.sin(angle);
    const corners: readonly [number, number][] = [
      [x1, y1],
      [x2, y1],
      [x2, y2],
      [x1, y2],
    ];
    let minX = Number.POSITIVE_INFINITY;
    let minY = Number.POSITIVE_INFINITY;
    let maxX = Number.NEGATIVE_INFINITY;
    let maxY = Number.NEGATIVE_INFINITY;
    for (const [px, py] of corners) {
      const rx = cx + (px - cx) * cos - (py - cy) * sin;
      const ry = cy + (px - cx) * sin + (py - cy) * cos;
      if (rx < minX) minX = rx;
      if (ry < minY) minY = ry;
      if (rx > maxX) maxX = rx;
      if (ry > maxY) maxY = ry;
    }
    return {
      minX,
      minY,
      maxX,
      maxY,
      width: Math.max(1, maxX - minX),
      height: Math.max(1, maxY - minY),
    };
  }

  const frameLabelExtra = element.type === "frame" && element.name ? 22 : 0;
  return {
    minX: x1,
    minY: y1 - frameLabelExtra,
    maxX: x2,
    maxY: y2,
    width: Math.max(1, x2 - x1),
    height: Math.max(1, y2 - (y1 - frameLabelExtra)),
  };
}

export function computeSceneBounds(
  elements: readonly ExcalidrawElement[],
  padding = DEFAULT_PADDING,
): ExcalidrawBounds {
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  let count = 0;

  for (const el of elements) {
    if (el.isDeleted) continue;
    const b = getElementBounds(el);
    if (b.minX < minX) minX = b.minX;
    if (b.minY < minY) minY = b.minY;
    if (b.maxX > maxX) maxX = b.maxX;
    if (b.maxY > maxY) maxY = b.maxY;
    count += 1;
  }

  if (count === 0) {
    return { minX: 0, minY: 0, maxX: 640, maxY: 400, width: 640, height: 400 };
  }

  const paddedMinX = minX - padding;
  const paddedMinY = minY - padding;
  const paddedMaxX = maxX + padding;
  const paddedMaxY = maxY + padding;
  return {
    minX: paddedMinX,
    minY: paddedMinY,
    maxX: paddedMaxX,
    maxY: paddedMaxY,
    width: Math.max(1, paddedMaxX - paddedMinX),
    height: Math.max(1, paddedMaxY - paddedMinY),
  };
}

function shapeCenter(el: ExcalidrawElement): readonly [number, number] {
  return [el.x + el.width / 2, el.y + el.height / 2];
}

/**
 * Compute the anchor point on `target`'s perimeter facing `refX, refY` plus binding gap.
 */
function computePerimeterAnchor(
  target: ExcalidrawElement,
  binding: ExcalidrawBinding,
  refX: number,
  refY: number,
): readonly [number, number] {
  const [cx, cy] = shapeCenter(target);
  const hw = Math.max(1, Math.abs(target.width) / 2);
  const hh = Math.max(1, Math.abs(target.height) / 2);
  const gap = typeof binding.gap === "number" && Number.isFinite(binding.gap) ? binding.gap : 4;

  if (
    Array.isArray(binding.fixedPoint) &&
    binding.fixedPoint.length === 2 &&
    Number.isFinite(binding.fixedPoint[0]) &&
    Number.isFinite(binding.fixedPoint[1])
  ) {
    const fx = target.x + binding.fixedPoint[0] * target.width;
    const fy = target.y + binding.fixedPoint[1] * target.height;
    const vx = fx - cx;
    const vy = fy - cy;
    const len = Math.hypot(vx, vy);
    if (len > 1e-4) {
      return [roundCoord(fx + (vx / len) * gap), roundCoord(fy + (vy / len) * gap)];
    }
    return [roundCoord(fx), roundCoord(fy)];
  }

  let dx = refX - cx;
  let dy = refY - cy;
  const dist = Math.hypot(dx, dy);
  if (dist < 1e-4) {
    dx = 1;
    dy = 0;
  }
  const ux = dx / (dist || 1);
  const uy = dy / (dist || 1);

  let hitX: number;
  let hitY: number;

  if (target.type === "ellipse") {
    const denom = Math.hypot(ux / hw, uy / hh) || 1;
    const t = 1 / denom;
    hitX = cx + ux * (t + gap);
    hitY = cy + uy * (t + gap);
  } else if (target.type === "diamond") {
    const denom = Math.abs(ux) / hw + Math.abs(uy) / hh || 1;
    const t = 1 / denom;
    hitX = cx + ux * (t + gap);
    hitY = cy + uy * (t + gap);
  } else {
    const tx = Math.abs(ux) > 1e-6 ? hw / Math.abs(ux) : Number.POSITIVE_INFINITY;
    const ty = Math.abs(uy) > 1e-6 ? hh / Math.abs(uy) : Number.POSITIVE_INFINITY;
    const t = Math.min(tx, ty);
    hitX = cx + ux * (t + gap);
    hitY = cy + uy * (t + gap);
  }

  return [roundCoord(hitX), roundCoord(hitY)];
}

function normalizeLinearElement(
  el: ExcalidrawElement,
  worldPoints: readonly ExcalidrawPoint[],
): ExcalidrawElement {
  const origin = worldPoints[0] ?? [el.x, el.y];
  const newX = roundCoord(origin[0]);
  const newY = roundCoord(origin[1]);
  let minLx = 0;
  let maxLx = 0;
  let minLy = 0;
  let maxLy = 0;
  const newPoints: ExcalidrawPoint[] = worldPoints.map(([wx, wy], idx) => {
    const lx = idx === 0 ? 0 : roundCoord(wx - newX);
    const ly = idx === 0 ? 0 : roundCoord(wy - newY);
    if (lx < minLx) minLx = lx;
    if (lx > maxLx) maxLx = lx;
    if (ly < minLy) minLy = ly;
    if (ly > maxLy) maxLy = ly;
    return [lx, ly];
  });
  return {
    ...el,
    x: newX,
    y: newY,
    width: roundCoord(maxLx - minLx),
    height: roundCoord(maxLy - minLy),
    points: newPoints,
  };
}

/**
 * Immutably move an element by (dx, dy), moving bound container text labels along with it
 * and recomputing bound arrow/line endpoints so connectors stay attached to shape perimeters.
 */
export function moveExcalidrawElement(
  scene: ExcalidrawFile,
  elementId: string,
  dx: number,
  dy: number,
): ExcalidrawFile {
  if ((dx === 0 && dy === 0) || !Number.isFinite(dx) || !Number.isFinite(dy)) {
    return scene;
  }
  const target = scene.elements.find((el) => el.id === elementId && !el.isDeleted);
  if (target === undefined) return scene;

  // Step 1: Move target element and any bound container text elements.
  const movedMap = new Map<string, ExcalidrawElement>();
  const movedStep1 = scene.elements.map((el) => {
    if (el.isDeleted) return el;
    if (el.id === elementId || el.containerId === elementId) {
      const updated: ExcalidrawElement = {
        ...el,
        x: roundCoord(el.x + dx),
        y: roundCoord(el.y + dy),
      };
      movedMap.set(updated.id, updated);
      return updated;
    }
    movedMap.set(el.id, el);
    return el;
  });

  // Step 2: Recompute bound arrows/lines attached to elementId.
  const updatedArrows = new Map<string, ExcalidrawElement>();
  const movedStep2 = movedStep1.map((el) => {
    if (el.isDeleted) return el;
    if (el.type !== "arrow" && el.type !== "line") return el;
    if (el.id === elementId) return el;
    const pts = el.points;
    if (pts === undefined || pts.length < 2) return el;

    const startBoundToMoved = el.startBinding?.elementId === elementId;
    const endBoundToMoved = el.endBinding?.elementId === elementId;
    if (!startBoundToMoved && !endBoundToMoved) return el;

    if (startBoundToMoved && endBoundToMoved) {
      const shifted: ExcalidrawElement = {
        ...el,
        x: roundCoord(el.x + dx),
        y: roundCoord(el.y + dy),
      };
      updatedArrows.set(shifted.id, shifted);
      return shifted;
    }

    const worldPts: [number, number][] = pts.map(([px, py]) => [el.x + px, el.y + py]);
    const lastIdx = worldPts.length - 1;
    const movedTarget = movedMap.get(elementId)!;

    if (startBoundToMoved && el.startBinding) {
      const otherEl = el.endBinding?.elementId ? movedMap.get(el.endBinding.elementId) : undefined;
      const refPoint =
        worldPts.length === 2 && otherEl !== undefined ? shapeCenter(otherEl) : worldPts[1]!;
      worldPts[0] = [
        ...computePerimeterAnchor(movedTarget, el.startBinding, refPoint[0], refPoint[1]),
      ];
      if (worldPts.length === 2 && otherEl !== undefined && el.endBinding) {
        const [mcx, mcy] = shapeCenter(movedTarget);
        worldPts[lastIdx] = [...computePerimeterAnchor(otherEl, el.endBinding, mcx, mcy)];
      }
    } else if (endBoundToMoved && el.endBinding) {
      const otherEl = el.startBinding?.elementId
        ? movedMap.get(el.startBinding.elementId)
        : undefined;
      const refPoint =
        worldPts.length === 2 && otherEl !== undefined
          ? shapeCenter(otherEl)
          : worldPts[lastIdx - 1]!;
      worldPts[lastIdx] = [
        ...computePerimeterAnchor(movedTarget, el.endBinding, refPoint[0], refPoint[1]),
      ];
      if (worldPts.length === 2 && otherEl !== undefined && el.startBinding) {
        const [mcx, mcy] = shapeCenter(movedTarget);
        worldPts[0] = [...computePerimeterAnchor(otherEl, el.startBinding, mcx, mcy)];
      }
    }

    const normalized = normalizeLinearElement(el, worldPts);
    updatedArrows.set(normalized.id, normalized);
    return normalized;
  });

  // Step 3: Reposition any text labels bound to updated arrows.
  if (updatedArrows.size === 0) {
    return { ...scene, elements: movedStep2 };
  }

  const movedStep3 = movedStep2.map((el) => {
    if (el.isDeleted || el.type !== "text" || !el.containerId) return el;
    const arrow = updatedArrows.get(el.containerId);
    if (arrow === undefined || arrow.points === undefined || arrow.points.length < 2) return el;
    const midIdx = Math.floor(arrow.points.length / 2);
    const prev = arrow.points[Math.max(0, midIdx - 1)]!;
    const curr = arrow.points[midIdx]!;
    const midX = arrow.x + (prev[0] + curr[0]) / 2;
    const midY = arrow.y + (prev[1] + curr[1]) / 2;
    return {
      ...el,
      x: roundCoord(midX - el.width / 2),
      y: roundCoord(midY - el.height / 2),
    };
  });

  return { ...scene, elements: movedStep3 };
}

/** Immutably update a text element's content (updating both `text` and `originalText`). */
export function updateExcalidrawText(
  scene: ExcalidrawFile,
  elementId: string,
  nextText: string,
): ExcalidrawFile {
  let changed = false;
  const elements = scene.elements.map((el) => {
    if (el.id !== elementId || el.isDeleted) return el;
    changed = true;
    const lines = nextText.split("\n");
    const fontSize = el.fontSize ?? 16;
    const lineHeight = el.lineHeight ?? 1.25;
    const nextHeight = roundCoord(
      Math.max(fontSize * lineHeight, lines.length * fontSize * lineHeight),
    );
    return {
      ...el,
      text: nextText,
      originalText: nextText,
      height: el.containerId ? el.height : nextHeight,
    };
  });
  return changed ? { ...scene, elements } : scene;
}

/** Resolve which element ID should move when dragging a hit element (container for bound text). */
export function resolveDraggableElementId(scene: ExcalidrawFile, elementId: string): string {
  const el = scene.elements.find((item) => item.id === elementId && !item.isDeleted);
  if (el === undefined) return elementId;
  if (el.type === "text" && typeof el.containerId === "string" && el.containerId.length > 0) {
    const parent = scene.elements.find((item) => item.id === el.containerId && !item.isDeleted);
    if (parent !== undefined && parent.type !== "arrow" && parent.type !== "line") {
      return parent.id;
    }
  }
  return elementId;
}

/** Find the editable text element for a clicked/double-clicked target (either itself or bound text). */
export function findTextElementForTarget(
  scene: ExcalidrawFile,
  elementId: string,
): ExcalidrawElement | null {
  const el = scene.elements.find((item) => item.id === elementId && !item.isDeleted);
  if (el === undefined) return null;
  if (el.type === "text") return el;
  const bound = scene.elements.find(
    (item) => !item.isDeleted && item.type === "text" && item.containerId === el.id,
  );
  return bound ?? null;
}

function pointToSegmentDist(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): number {
  const vx = bx - ax;
  const vy = by - ay;
  const lenSq = vx * vx + vy * vy;
  if (lenSq < 1e-6) return Math.hypot(px - ax, py - ay);
  const t = Math.max(0, Math.min(1, ((px - ax) * vx + (py - ay) * vy) / lenSq));
  return Math.hypot(px - (ax + t * vx), py - (ay + t * vy));
}

/** Hit-test the topmost visible Excalidraw element at world coordinates (worldX, worldY). */
export function hitTestExcalidrawElement(
  scene: ExcalidrawFile,
  worldX: number,
  worldY: number,
): ExcalidrawElement | null {
  let frameFallback: ExcalidrawElement | null = null;

  for (let i = scene.elements.length - 1; i >= 0; i -= 1) {
    const el = scene.elements[i]!;
    if (el.isDeleted) continue;

    if (
      (el.type === "arrow" || el.type === "line" || el.type === "freedraw") &&
      el.points &&
      el.points.length >= 2
    ) {
      const hitRadius = Math.max(8, (el.strokeWidth ?? 2) * 3);
      for (let p = 0; p < el.points.length - 1; p += 1) {
        const a = el.points[p]!;
        const b = el.points[p + 1]!;
        const d = pointToSegmentDist(
          worldX,
          worldY,
          el.x + a[0],
          el.y + a[1],
          el.x + b[0],
          el.y + b[1],
        );
        if (d <= hitRadius) return el;
      }
      continue;
    }

    const x1 = Math.min(el.x, el.x + el.width);
    const x2 = Math.max(el.x, el.x + el.width);
    const y1 = Math.min(el.y, el.y + el.height);
    const y2 = Math.max(el.y, el.y + el.height);

    // Transform test point into element local space if rotated.
    let lx = worldX;
    let ly = worldY;
    const angle = el.angle ?? 0;
    if (Math.abs(angle) > 1e-4) {
      const cx = (x1 + x2) / 2;
      const cy = (y1 + y2) / 2;
      const cos = Math.cos(-angle);
      const sin = Math.sin(-angle);
      lx = cx + (worldX - cx) * cos - (worldY - cy) * sin;
      ly = cy + (worldX - cx) * sin + (worldY - cy) * cos;
    }

    if (lx < x1 || lx > x2 || ly < y1 || ly > y2) continue;

    if (el.type === "frame") {
      if (frameFallback === null) frameFallback = el;
      continue;
    }

    if (el.type === "ellipse") {
      const rx = Math.max(1, (x2 - x1) / 2);
      const ry = Math.max(1, (y2 - y1) / 2);
      const nx = (lx - (x1 + rx)) / rx;
      const ny = (ly - (y1 + ry)) / ry;
      if (nx * nx + ny * ny <= 1.08) return el;
      continue;
    }

    if (el.type === "diamond") {
      const hw = Math.max(1, (x2 - x1) / 2);
      const hh = Math.max(1, (y2 - y1) / 2);
      const nx = Math.abs(lx - (x1 + hw)) / hw;
      const ny = Math.abs(ly - (y1 + hh)) / hh;
      if (nx + ny <= 1.08) return el;
      continue;
    }

    return el;
  }

  return frameFallback;
}

// ---- Color adaptation & SVG rendering ----

function escapeXml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function parseHexColor(color: string): readonly [number, number, number] | null {
  const trimmed = color.trim();
  const short = /^#([0-9a-f]{3})$/iu.exec(trimmed);
  if (short?.[1]) {
    const h = short[1];
    return [
      Number.parseInt(h[0]! + h[0]!, 16),
      Number.parseInt(h[1]! + h[1]!, 16),
      Number.parseInt(h[2]! + h[2]!, 16),
    ];
  }
  const full = /^#([0-9a-f]{6})(?:[0-9a-f]{2})?$/iu.exec(trimmed);
  if (full?.[1]) {
    const h = full[1];
    return [
      Number.parseInt(h.slice(0, 2), 16),
      Number.parseInt(h.slice(2, 4), 16),
      Number.parseInt(h.slice(4, 6), 16),
    ];
  }
  return null;
}

function rgbToHsl(r: number, g: number, b: number): [number, number, number] {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const l = (max + min) / 2;
  if (max === min) return [0, 0, l];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h = 0;
  if (max === rn) h = (gn - bn) / d + (gn < bn ? 6 : 0);
  else if (max === gn) h = (bn - rn) / d + 2;
  else h = (rn - gn) / d + 4;
  return [h / 6, s, l];
}

function hslToHex(h: number, s: number, l: number): string {
  const hue2rgb = (p: number, q: number, t: number): number => {
    let tt = t;
    if (tt < 0) tt += 1;
    if (tt > 1) tt -= 1;
    if (tt < 1 / 6) return p + (q - p) * 6 * tt;
    if (tt < 1 / 2) return q;
    if (tt < 2 / 3) return p + (q - p) * (2 / 3 - tt) * 6;
    return p;
  };
  let r: number;
  let g: number;
  let b: number;
  if (s === 0) {
    r = g = b = l;
  } else {
    const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
    const p = 2 * l - q;
    r = hue2rgb(p, q, h + 1 / 3);
    g = hue2rgb(p, q, h);
    b = hue2rgb(p, q, h - 1 / 3);
  }
  const toHex = (c: number) =>
    Math.max(0, Math.min(255, Math.round(c * 255)))
      .toString(16)
      .padStart(2, "0");
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

/** Adapt an Excalidraw color for dark mode while preserving chromatic hue. */
export function adaptExcalidrawColor(
  rawColor: string | undefined,
  dark: boolean,
  role: "stroke" | "fill",
): string {
  const color = rawColor?.trim() || (role === "stroke" ? DEFAULT_STROKE : "transparent");
  if (color === "transparent" || color === "none") return "none";
  if (!dark) return color;

  const rgb = parseHexColor(color);
  if (rgb === null) return color;
  const [h, s, l] = rgbToHsl(rgb[0], rgb[1], rgb[2]);

  if (role === "stroke") {
    if (s < 0.12 && l < 0.35) return DEFAULT_DARK_INK;
    if (l < 0.52) return hslToHex(h, Math.min(0.85, s), Math.min(0.82, 1 - l * 0.85));
    return color;
  }

  // Fill: map light pastels to rich dark-surface washes without losing hue identity.
  if (s < 0.1 && l > 0.8) return "#26282e";
  if (l > 0.55) {
    const nextL = Math.max(0.18, Math.min(0.36, 1 - l + 0.14));
    return hslToHex(h, Math.min(0.75, s * 0.85), nextL);
  }
  return color;
}

function deterministicJitter(seed: number, index: number, amplitude: number): number {
  const x = Math.sin(seed * 12.9898 + index * 78.233) * 43758.5453;
  const frac = x - Math.floor(x);
  return (frac * 2 - 1) * amplitude;
}

function hashSeed(el: ExcalidrawElement): number {
  if (typeof el.seed === "number" && Number.isFinite(el.seed)) return el.seed;
  let hash = 2166136261;
  for (let i = 0; i < el.id.length; i += 1) {
    hash ^= el.id.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return Math.abs(hash) % 100000;
}

function strokeDashArray(strokeStyle: string | undefined, strokeWidth: number): string {
  if (strokeStyle === "dashed") return ` stroke-dasharray="${strokeWidth * 4} ${strokeWidth * 3}"`;
  if (strokeStyle === "dotted") return ` stroke-dasharray="${strokeWidth} ${strokeWidth * 2.5}"`;
  return "";
}

function resolveFontFamily(fontFamily: number | undefined): string {
  switch (fontFamily) {
    case 3:
      return '"JetBrains Mono", "Cascadia Mono", Consolas, monospace';
    case 1:
      return '"Virgil", "Comic Sans MS", "Segoe Print", "PingFang SC", cursive, sans-serif';
    case 2:
    default:
      return '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Helvetica Neue", Arial, sans-serif';
  }
}

function buildSketchLinePath(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  roughness: number,
  seed: number,
  idx: number,
): string {
  if (roughness <= 0) {
    return `M ${roundCoord(x1)} ${roundCoord(y1)} L ${roundCoord(x2)} ${roundCoord(y2)}`;
  }
  const amp = Math.min(2.2, roughness * 0.9);
  const mx = (x1 + x2) / 2 + deterministicJitter(seed, idx * 3 + 1, amp);
  const my = (y1 + y2) / 2 + deterministicJitter(seed, idx * 3 + 2, amp);
  return `M ${roundCoord(x1)} ${roundCoord(y1)} Q ${roundCoord(mx)} ${roundCoord(my)} ${roundCoord(x2)} ${roundCoord(y2)}`;
}

function buildRoughRectPath(
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
  roughness: number,
  seed: number,
): string {
  const radius = Math.max(0, Math.min(r, w / 2, h / 2));
  const amp = Math.min(1.8, roughness * 0.85);
  const j = (i: number) => deterministicJitter(seed, i, amp);

  if (radius <= 0.5) {
    return [
      `M ${roundCoord(x + j(1))} ${roundCoord(y + j(2))}`,
      `Q ${roundCoord(x + w / 2 + j(3))} ${roundCoord(y + j(4))} ${roundCoord(x + w + j(5))} ${roundCoord(y + j(6))}`,
      `Q ${roundCoord(x + w + j(7))} ${roundCoord(y + h / 2 + j(8))} ${roundCoord(x + w + j(9))} ${roundCoord(y + h + j(10))}`,
      `Q ${roundCoord(x + w / 2 + j(11))} ${roundCoord(y + h + j(12))} ${roundCoord(x + j(13))} ${roundCoord(y + h + j(14))}`,
      `Q ${roundCoord(x + j(15))} ${roundCoord(y + h / 2 + j(16))} ${roundCoord(x + j(1))} ${roundCoord(y + j(2))}`,
      "Z",
    ].join(" ");
  }

  return [
    `M ${roundCoord(x + radius)} ${roundCoord(y + j(1))}`,
    `Q ${roundCoord(x + w / 2)} ${roundCoord(y + j(2))} ${roundCoord(x + w - radius)} ${roundCoord(y + j(3))}`,
    `Q ${roundCoord(x + w)} ${roundCoord(y)} ${roundCoord(x + w + j(4))} ${roundCoord(y + radius)}`,
    `Q ${roundCoord(x + w + j(5))} ${roundCoord(y + h / 2)} ${roundCoord(x + w + j(6))} ${roundCoord(y + h - radius)}`,
    `Q ${roundCoord(x + w)} ${roundCoord(y + h)} ${roundCoord(x + w - radius)} ${roundCoord(y + h + j(7))}`,
    `Q ${roundCoord(x + w / 2)} ${roundCoord(y + h + j(8))} ${roundCoord(x + radius)} ${roundCoord(y + h + j(9))}`,
    `Q ${roundCoord(x)} ${roundCoord(y + h)} ${roundCoord(x + j(10))} ${roundCoord(y + h - radius)}`,
    `Q ${roundCoord(x + j(11))} ${roundCoord(y + h / 2)} ${roundCoord(x + j(12))} ${roundCoord(y + radius)}`,
    `Q ${roundCoord(x)} ${roundCoord(y)} ${roundCoord(x + radius)} ${roundCoord(y + j(1))}`,
    "Z",
  ].join(" ");
}

function buildArrowheadSvg(
  tipX: number,
  tipY: number,
  fromX: number,
  fromY: number,
  headType: string,
  stroke: string,
  strokeWidth: number,
): string {
  const angle = Math.atan2(tipY - fromY, tipX - fromX);
  const size = Math.max(9, strokeWidth * 4.5);

  if (headType === "dot") {
    const r = Math.max(3, strokeWidth * 1.8);
    return `<circle cx="${roundCoord(tipX)}" cy="${roundCoord(tipY)}" r="${roundCoord(r)}" fill="${escapeXml(stroke)}" />`;
  }

  if (headType === "bar") {
    const perp = angle + Math.PI / 2;
    const half = size * 0.55;
    const x1 = tipX + Math.cos(perp) * half;
    const y1 = tipY + Math.sin(perp) * half;
    const x2 = tipX - Math.cos(perp) * half;
    const y2 = tipY - Math.sin(perp) * half;
    return `<line x1="${roundCoord(x1)}" y1="${roundCoord(y1)}" x2="${roundCoord(x2)}" y2="${roundCoord(y2)}" stroke="${escapeXml(stroke)}" stroke-width="${strokeWidth}" stroke-linecap="round" />`;
  }

  const spread = 0.44;
  const x1 = tipX - size * Math.cos(angle - spread);
  const y1 = tipY - size * Math.sin(angle - spread);
  const x2 = tipX - size * Math.cos(angle + spread);
  const y2 = tipY - size * Math.sin(angle + spread);

  if (headType === "triangle") {
    return `<polygon points="${roundCoord(tipX)},${roundCoord(tipY)} ${roundCoord(x1)},${roundCoord(y1)} ${roundCoord(x2)},${roundCoord(y2)}" fill="${escapeXml(stroke)}" stroke="${escapeXml(stroke)}" stroke-width="${strokeWidth}" stroke-linejoin="round" />`;
  }

  // Standard open "arrow" head
  return `<path d="M ${roundCoord(x1)} ${roundCoord(y1)} L ${roundCoord(tipX)} ${roundCoord(tipY)} L ${roundCoord(x2)} ${roundCoord(y2)}" fill="none" stroke="${escapeXml(stroke)}" stroke-width="${strokeWidth}" stroke-linecap="round" stroke-linejoin="round" />`;
}

function buildCurvePathFromPoints(
  originX: number,
  originY: number,
  points: readonly ExcalidrawPoint[],
  smooth: boolean,
  roughness: number,
  seed: number,
): string {
  if (points.length === 0) return "";
  if (points.length === 1) {
    const p = points[0]!;
    return `M ${roundCoord(originX + p[0])} ${roundCoord(originY + p[1])}`;
  }
  if (points.length === 2) {
    const a = points[0]!;
    const b = points[1]!;
    return buildSketchLinePath(
      originX + a[0],
      originY + a[1],
      originX + b[0],
      originY + b[1],
      roughness,
      seed,
      0,
    );
  }

  const world = points.map(([px, py]) => [originX + px, originY + py] as const);
  if (!smooth) {
    return world
      .map(([wx, wy], i) => `${i === 0 ? "M" : "L"} ${roundCoord(wx)} ${roundCoord(wy)}`)
      .join(" ");
  }

  const segments: string[] = [`M ${roundCoord(world[0]![0])} ${roundCoord(world[0]![1])}`];
  for (let i = 1; i < world.length - 1; i += 1) {
    const curr = world[i]!;
    const next = world[i + 1]!;
    const midX = (curr[0] + next[0]) / 2;
    const midY = (curr[1] + next[1]) / 2;
    segments.push(
      `Q ${roundCoord(curr[0])} ${roundCoord(curr[1])} ${roundCoord(midX)} ${roundCoord(midY)}`,
    );
  }
  const last = world[world.length - 1]!;
  segments.push(`L ${roundCoord(last[0])} ${roundCoord(last[1])}`);
  return segments.join(" ");
}

/** Generate a standalone, XML-safe SVG document string from an Excalidraw v2 scene. */
export function renderExcalidrawToSvgString(
  scene: ExcalidrawFile,
  options: RenderExcalidrawSvgOptions = {},
): string {
  const dark = options.dark ?? false;
  const padding = options.padding ?? DEFAULT_PADDING;
  const includeBackground = options.includeBackground ?? false;

  const activeElements = scene.elements.filter((el) => !el.isDeleted);
  const bounds = computeSceneBounds(activeElements, padding);
  const elementById = new Map<string, ExcalidrawElement>();
  for (const el of activeElements) elementById.set(el.id, el);

  const defs: string[] = [];
  const patterns = new Map<string, string>();
  const bodyParts: string[] = [];

  const resolveFill = (el: ExcalidrawElement): string => {
    const bg = adaptExcalidrawColor(el.backgroundColor, dark, "fill");
    if (bg === "none") return "none";
    const fillStyle = el.fillStyle ?? "solid";
    if (fillStyle === "solid") return bg;

    const patternKey = `${fillStyle}:${bg}`;
    const existingId = patterns.get(patternKey);
    if (existingId !== undefined) return `url(#${existingId})`;

    const patternId = `ex-pat-${patterns.size + 1}`;
    patterns.set(patternKey, patternId);
    if (fillStyle === "cross-hatch") {
      defs.push(
        `<pattern id="${patternId}" width="10" height="10" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">` +
          `<line x1="0" y1="0" x2="0" y2="10" stroke="${escapeXml(bg)}" stroke-width="1.6" />` +
          `<line x1="0" y1="0" x2="10" y2="0" stroke="${escapeXml(bg)}" stroke-width="1.6" />` +
          `</pattern>`,
      );
    } else {
      defs.push(
        `<pattern id="${patternId}" width="8" height="8" patternUnits="userSpaceOnUse" patternTransform="rotate(42)">` +
          `<line x1="0" y1="0" x2="0" y2="8" stroke="${escapeXml(bg)}" stroke-width="1.8" />` +
          `</pattern>`,
      );
    }
    return `url(#${patternId})`;
  };

  if (includeBackground) {
    const appBg =
      typeof scene.appState?.viewBackgroundColor === "string"
        ? scene.appState.viewBackgroundColor
        : undefined;
    const bgColor = dark
      ? DEFAULT_DARK_BG
      : appBg && appBg !== "transparent"
        ? appBg
        : DEFAULT_LIGHT_BG;
    bodyParts.push(
      `<rect x="${roundCoord(bounds.minX)}" y="${roundCoord(bounds.minY)}" width="${roundCoord(bounds.width)}" height="${roundCoord(bounds.height)}" fill="${escapeXml(bgColor)}" />`,
    );
  }

  for (const el of activeElements) {
    const stroke = adaptExcalidrawColor(el.strokeColor, dark, "stroke");
    const fill = resolveFill(el);
    const strokeWidth = el.strokeWidth ?? 2;
    const roughness = el.roughness ?? 1;
    const opacity = Math.max(0, Math.min(1, (el.opacity ?? 100) / 100));
    const dash = strokeDashArray(el.strokeStyle, strokeWidth);
    const seed = hashSeed(el);
    const angle = el.angle ?? 0;

    const x = Math.min(el.x, el.x + el.width);
    const y = Math.min(el.y, el.y + el.height);
    const w = Math.abs(el.width);
    const h = Math.abs(el.height);
    const cx = x + w / 2;
    const cy = y + h / 2;

    const groupAttrs: string[] = [`data-excalidraw-id="${escapeXml(el.id)}"`];
    if (opacity < 1) groupAttrs.push(`opacity="${roundCoord(opacity)}"`);
    if (Math.abs(angle) > 1e-4) {
      const deg = roundCoord((angle * 180) / Math.PI);
      groupAttrs.push(`transform="rotate(${deg} ${roundCoord(cx)} ${roundCoord(cy)})"`);
    }

    let inner = "";

    switch (el.type) {
      case "frame": {
        const frameStroke = dark ? "#525866" : "#b8bec8";
        const frameLabelColor = dark ? "#9ca3af" : "#6b7280";
        inner =
          `<rect x="${roundCoord(x)}" y="${roundCoord(y)}" width="${roundCoord(w)}" height="${roundCoord(h)}" rx="10" ry="10" fill="${escapeXml(fill === "none" ? (dark ? "rgba(255,255,255,0.02)" : "rgba(0,0,0,0.015)") : fill)}" stroke="${frameStroke}" stroke-width="1.25" stroke-dasharray="6 4" />` +
          (el.name
            ? `<text x="${roundCoord(x + 4)}" y="${roundCoord(y - 7)}" fill="${frameLabelColor}" font-size="12" font-family="${escapeXml(resolveFontFamily(2))}" font-weight="500">${escapeXml(el.name)}</text>`
            : "");
        break;
      }

      case "rectangle": {
        const radius =
          el.roundness !== null && el.roundness !== undefined
            ? (el.roundness.value ?? Math.min(32, Math.min(w, h) * 0.25))
            : 0;
        if (roughness > 0) {
          const d = buildRoughRectPath(x, y, w, h, radius, roughness, seed);
          inner = `<path d="${d}" fill="${escapeXml(fill)}" stroke="${escapeXml(stroke)}" stroke-width="${strokeWidth}" stroke-linecap="round" stroke-linejoin="round"${dash} />`;
        } else {
          inner = `<rect x="${roundCoord(x)}" y="${roundCoord(y)}" width="${roundCoord(w)}" height="${roundCoord(h)}" rx="${roundCoord(radius)}" ry="${roundCoord(radius)}" fill="${escapeXml(fill)}" stroke="${escapeXml(stroke)}" stroke-width="${strokeWidth}"${dash} />`;
        }
        break;
      }

      case "ellipse": {
        const rx = Math.max(0.5, w / 2);
        const ry = Math.max(0.5, h / 2);
        inner = `<ellipse cx="${roundCoord(cx)}" cy="${roundCoord(cy)}" rx="${roundCoord(rx)}" ry="${roundCoord(ry)}" fill="${escapeXml(fill)}" stroke="${escapeXml(stroke)}" stroke-width="${strokeWidth}"${dash} />`;
        break;
      }

      case "diamond": {
        const pts = [
          `${roundCoord(cx)},${roundCoord(y)}`,
          `${roundCoord(x + w)},${roundCoord(cy)}`,
          `${roundCoord(cx)},${roundCoord(y + h)}`,
          `${roundCoord(x)},${roundCoord(cy)}`,
        ].join(" ");
        inner = `<polygon points="${pts}" fill="${escapeXml(fill)}" stroke="${escapeXml(stroke)}" stroke-width="${strokeWidth}" stroke-linejoin="round"${dash} />`;
        break;
      }

      case "arrow":
      case "line": {
        const pts = el.points ?? [];
        if (pts.length >= 2) {
          const smooth = el.roundness !== null && el.roundness !== undefined;
          const d = buildCurvePathFromPoints(el.x, el.y, pts, smooth, roughness, seed);
          const lineFill = el.type === "line" && fill !== "none" && pts.length > 2 ? fill : "none";
          const parts: string[] = [
            `<path d="${d}" fill="${escapeXml(lineFill)}" stroke="${escapeXml(stroke)}" stroke-width="${strokeWidth}" stroke-linecap="round" stroke-linejoin="round"${dash} />`,
          ];
          const first = pts[0]!;
          const second = pts[1]!;
          const prevLast = pts[pts.length - 2]!;
          const last = pts[pts.length - 1]!;
          if (el.startArrowhead) {
            parts.push(
              buildArrowheadSvg(
                el.x + first[0],
                el.y + first[1],
                el.x + second[0],
                el.y + second[1],
                el.startArrowhead,
                stroke,
                strokeWidth,
              ),
            );
          }
          const endHead =
            el.endArrowhead !== undefined ? el.endArrowhead : el.type === "arrow" ? "arrow" : null;
          if (endHead) {
            parts.push(
              buildArrowheadSvg(
                el.x + last[0],
                el.y + last[1],
                el.x + prevLast[0],
                el.y + prevLast[1],
                endHead,
                stroke,
                strokeWidth,
              ),
            );
          }
          inner = parts.join("");
        }
        break;
      }

      case "freedraw": {
        const pts = el.points ?? [];
        if (pts.length >= 2) {
          const d = buildCurvePathFromPoints(el.x, el.y, pts, true, 0, seed);
          inner = `<path d="${d}" fill="none" stroke="${escapeXml(stroke)}" stroke-width="${Math.max(1.5, strokeWidth)}" stroke-linecap="round" stroke-linejoin="round" />`;
        }
        break;
      }

      case "text": {
        const rawText = el.text ?? "";
        const lines = rawText.split("\n");
        const fontSize = el.fontSize ?? 16;
        const lineHeightPx = fontSize * (el.lineHeight ?? 1.25);
        const fontFamily = resolveFontFamily(el.fontFamily);
        const container = el.containerId ? elementById.get(el.containerId) : undefined;
        const align = el.textAlign ?? (container ? "center" : "left");
        const vAlign = el.verticalAlign ?? (container ? "middle" : "top");

        const boxX =
          container && container.type !== "arrow" && container.type !== "line" ? container.x : x;
        const boxY =
          container && container.type !== "arrow" && container.type !== "line" ? container.y : y;
        const boxW =
          container && container.type !== "arrow" && container.type !== "line"
            ? Math.abs(container.width)
            : w;
        const boxH =
          container && container.type !== "arrow" && container.type !== "line"
            ? Math.abs(container.height)
            : Math.max(h, lines.length * lineHeightPx);

        const anchor = align === "center" ? "middle" : align === "right" ? "end" : "start";
        const textX = align === "center" ? boxX + boxW / 2 : align === "right" ? boxX + boxW : boxX;
        const totalTextHeight = lines.length * lineHeightPx;
        let startY = boxY + fontSize * 0.88;
        if (vAlign === "middle") {
          startY = boxY + (boxH - totalTextHeight) / 2 + fontSize * 0.85;
        } else if (vAlign === "bottom") {
          startY = boxY + boxH - totalTextHeight + fontSize * 0.85;
        }

        const tspans = lines
          .map((line, idx) => {
            const dyAttr = idx === 0 ? "" : ` dy="${roundCoord(lineHeightPx)}"`;
            return `<tspan x="${roundCoord(textX)}"${dyAttr}>${escapeXml(line.length > 0 ? line : " ")}</tspan>`;
          })
          .join("");

        inner = `<text x="${roundCoord(textX)}" y="${roundCoord(startY)}" fill="${escapeXml(stroke)}" font-size="${roundCoord(fontSize)}" font-family="${escapeXml(fontFamily)}" text-anchor="${anchor}" xml:space="preserve">${tspans}</text>`;
        break;
      }

      default:
        break;
    }

    if (inner.length > 0) {
      bodyParts.push(`<g ${groupAttrs.join(" ")}>${inner}</g>`);
    }
  }

  const defsBlock = defs.length > 0 ? `<defs>${defs.join("")}</defs>` : "";
  const vb = `${roundCoord(bounds.minX)} ${roundCoord(bounds.minY)} ${roundCoord(bounds.width)} ${roundCoord(bounds.height)}`;
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${vb}" width="${roundCoord(bounds.width)}" height="${roundCoord(bounds.height)}">` +
    defsBlock +
    bodyParts.join("") +
    `</svg>`
  );
}

/**
 * Mount the rendered Excalidraw SVG into a host element via DOMParser + importNode.
 * Keeps TSX components free of raw SVG tags while updating synchronously at 60fps.
 */
export function mountExcalidrawSvg(
  host: HTMLElement,
  scene: ExcalidrawFile,
  options: RenderExcalidrawSvgOptions = {},
): ExcalidrawBounds {
  const bounds = computeSceneBounds(scene.elements, options.padding ?? DEFAULT_PADDING);
  const svgMarkup = renderExcalidrawToSvgString(scene, options);
  const doc = new DOMParser().parseFromString(svgMarkup, "image/svg+xml");
  const svgEl = doc.documentElement;
  if (svgEl.localName.toLowerCase() === "svg") {
    svgEl.setAttribute("width", "100%");
    svgEl.setAttribute("height", "100%");
    svgEl.style.display = "block";
    svgEl.style.overflow = "visible";
    host.replaceChildren(host.ownerDocument.importNode(svgEl, true));
  }
  return bounds;
}
