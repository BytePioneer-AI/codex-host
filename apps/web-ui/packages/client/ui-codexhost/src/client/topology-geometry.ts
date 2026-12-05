/** Shared layout and curved-beam geometry for remote peer topology graphs. */

const CAPSULE_PAD = 6;
const CHEVRON_LEN = 5.4;
const CHEVRON_SPREAD = 2.8;

export type TopologyNodeId = "local" | string;

export function topologyEdgeKey(from: TopologyNodeId, to: TopologyNodeId): string {
  return `${from}->${to}`;
}

export interface RatioPos {
  rx: number;
  ry: number;
}

export interface Point2D {
  x: number;
  y: number;
}

export interface NodeBox {
  cx: number;
  cy: number;
  hx: number;
  hy: number;
}

export interface CurvedArcGeometry {
  pathD: string;
  start: Point2D;
  mid: Point2D;
  end: Point2D;
  endChevron: string;
  startChevron: string;
}

export function stageHeightFor(totalNodes: number, compact: boolean): number {
  if (totalNodes <= 2) return compact ? 116 : 128;
  if (totalNodes === 3) return compact ? 170 : 182;
  if (totalNodes === 4) return compact ? 198 : 212;
  if (totalNodes <= 6) return compact ? 224 : 238;
  return compact ? 248 : 262;
}

export function defaultRatioPosition(index: number, total: number): RatioPos {
  if (total <= 2) {
    return index === 0 ? { rx: 0.24, ry: 0.5 } : { rx: 0.76, ry: 0.5 };
  }
  if (total === 3) {
    const coords: RatioPos[] = [
      { rx: 0.2, ry: 0.5 },
      { rx: 0.76, ry: 0.27 },
      { rx: 0.76, ry: 0.73 },
    ];
    return coords[index] ?? { rx: 0.5, ry: 0.5 };
  }
  if (total === 4) {
    const coords: RatioPos[] = [
      { rx: 0.16, ry: 0.52 },
      { rx: 0.5, ry: 0.2 },
      { rx: 0.83, ry: 0.48 },
      { rx: 0.52, ry: 0.82 },
    ];
    return coords[index] ?? { rx: 0.5, ry: 0.5 };
  }
  if (total === 5) {
    const coords: RatioPos[] = [
      { rx: 0.16, ry: 0.5 },
      { rx: 0.44, ry: 0.18 },
      { rx: 0.82, ry: 0.3 },
      { rx: 0.78, ry: 0.77 },
      { rx: 0.39, ry: 0.82 },
    ];
    return coords[index] ?? { rx: 0.5, ry: 0.5 };
  }
  const angle = Math.PI + (2 * Math.PI * index) / total;
  return {
    rx: 0.5 + 0.35 * Math.cos(angle),
    ry: 0.5 + 0.34 * Math.sin(angle),
  };
}

export function clampPosition(
  x: number,
  y: number,
  width: number,
  height: number,
  hx: number,
  hy: number,
): Point2D {
  const padX = Math.min(width / 2, Math.max(24, hx + 10));
  const padY = Math.min(height / 2, Math.max(18, hy + 8));
  return {
    x: Math.max(padX, Math.min(width - padX, x)),
    y: Math.max(padY, Math.min(height - padY, y)),
  };
}

export function qPoint(p0: Point2D, p1: Point2D, p2: Point2D, t: number): Point2D {
  const m = 1 - t;
  return {
    x: m * m * p0.x + 2 * m * t * p1.x + t * t * p2.x,
    y: m * m * p0.y + 2 * m * t * p1.y + t * t * p2.y,
  };
}

export function qTangent(p0: Point2D, p1: Point2D, p2: Point2D, t: number): Point2D {
  const dx = 2 * (1 - t) * (p1.x - p0.x) + 2 * t * (p2.x - p1.x);
  const dy = 2 * (1 - t) * (p1.y - p0.y) + 2 * t * (p2.y - p1.y);
  const len = Math.hypot(dx, dy) || 1;
  return { x: dx / len, y: dy / len };
}

function qSubcurve(
  p0: Point2D,
  p1: Point2D,
  p2: Point2D,
  t0: number,
  t1: number,
): [Point2D, Point2D, Point2D] {
  const split = (a: Point2D, b: Point2D, c: Point2D, t: number) => {
    const ab = { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
    const bc = { x: b.x + (c.x - b.x) * t, y: b.y + (c.y - b.y) * t };
    const abc = { x: ab.x + (bc.x - ab.x) * t, y: ab.y + (bc.y - ab.y) * t };
    return {
      left: [a, ab, abc] as const,
      right: [abc, bc, c] as const,
    };
  };
  const right = split(p0, p1, p2, t0).right;
  const u = (t1 - t0) / Math.max(1e-5, 1 - t0);
  const left = split(right[0], right[1], right[2], u).left;
  return [left[0], left[1], left[2]];
}

/** Exact signed distance to a horizontal stadium/pill centered at `(box.cx, box.cy)`. */
function insideStadium(pt: Point2D, box: NodeBox, pad: number): boolean {
  const r = box.hy;
  const straight = Math.max(0, box.hx - r);
  const dx = Math.max(0, Math.abs(pt.x - box.cx) - straight);
  const dy = pt.y - box.cy;
  return Math.hypot(dx, dy) <= r + pad;
}

export function trimCurveToPills(
  p0: Point2D,
  p1: Point2D,
  p2: Point2D,
  boxA: NodeBox,
  boxB: NodeBox,
): [Point2D, Point2D, Point2D] | null {
  let lo = 0;
  let hi = 0.49;
  for (let i = 0; i < 14; i += 1) {
    const mid = (lo + hi) / 2;
    if (insideStadium(qPoint(p0, p1, p2, mid), boxA, CAPSULE_PAD)) lo = mid;
    else hi = mid;
  }
  const t0 = hi;

  lo = 0.51;
  hi = 1;
  for (let i = 0; i < 14; i += 1) {
    const mid = (lo + hi) / 2;
    if (insideStadium(qPoint(p0, p1, p2, mid), boxB, CAPSULE_PAD)) hi = mid;
    else lo = mid;
  }
  const t1 = lo;

  if (t1 <= t0 + 0.04) return null;
  const sub = qSubcurve(p0, p1, p2, t0, t1);
  if (Math.hypot(sub[2].x - sub[0].x, sub[2].y - sub[0].y) < 12) return null;
  return sub;
}

export function chevronPath(tipX: number, tipY: number, dirX: number, dirY: number): string {
  const nx = -dirY;
  const ny = dirX;
  const bx = tipX - dirX * CHEVRON_LEN;
  const by = tipY - dirY * CHEVRON_LEN;
  return `M ${(bx + nx * CHEVRON_SPREAD).toFixed(2)} ${(by + ny * CHEVRON_SPREAD).toFixed(2)} L ${tipX.toFixed(2)} ${tipY.toFixed(2)} L ${(bx - nx * CHEVRON_SPREAD).toFixed(2)} ${(by - ny * CHEVRON_SPREAD).toFixed(2)}`;
}

/**
 * Compute a pill-trimmed quadratic arc from `boxFrom` to `boxTo`.
 * Pass `forcedBow` (signed pixels along the left normal of `from -> to`) to separate twin directed arcs.
 */
export function computeCurvedArc(
  boxFrom: NodeBox,
  boxTo: NodeBox,
  centerX: number,
  centerY: number,
  forcedBow?: number,
): CurvedArcGeometry | null {
  const p0 = { x: boxFrom.cx, y: boxFrom.cy };
  const p2 = { x: boxTo.cx, y: boxTo.cy };
  const dx = p2.x - p0.x;
  const dy = p2.y - p0.y;
  const dist = Math.hypot(dx, dy);
  if (dist < 1) return null;

  const nx = -dy / dist;
  const ny = dx / dist;
  const midX = (p0.x + p2.x) / 2;
  const midY = (p0.y + p2.y) / 2;

  let signedBow: number;
  if (forcedBow !== undefined) {
    signedBow = forcedBow;
  } else {
    const outDot = (midX - centerX) * nx + (midY - centerY) * ny;
    const bowSign = outDot >= 0 ? 1 : -1;
    signedBow = bowSign * Math.min(22, Math.max(9, dist * 0.085));
  }

  const ctrl = {
    x: midX + nx * signedBow,
    y: midY + ny * signedBow,
  };

  const trimmed = trimCurveToPills(p0, ctrl, p2, boxFrom, boxTo);
  if (!trimmed) return null;

  const [s0, s1, s2] = trimmed;
  const pathD = `M ${s0.x.toFixed(1)} ${s0.y.toFixed(1)} Q ${s1.x.toFixed(1)} ${s1.y.toFixed(1)} ${s2.x.toFixed(1)} ${s2.y.toFixed(1)}`;
  const tanStart = qTangent(s0, s1, s2, 0);
  const tanEnd = qTangent(s0, s1, s2, 1);

  return {
    pathD,
    start: s0,
    mid: qPoint(s0, s1, s2, 0.5),
    end: s2,
    endChevron: chevronPath(s2.x, s2.y, tanEnd.x, tanEnd.y),
    startChevron: chevronPath(s0.x, s0.y, -tanStart.x, -tanStart.y),
  };
}
