/**
 * Pure TypeScript numeric unread badge renderer shared by the Windows taskbar
 * overlay icon (`BrowserWindow.setOverlayIcon`) and the tray icon badge.
 *
 * Renders an anti-aliased 32x32 RGBA badge (`1`..`99`, `99+`) with signed
 * distance fields and 4x4 supersampling, without font or image dependencies,
 * so it runs (and is tested) on every platform.
 */

/** Width and height in pixels of the generated badge; crisp at 100%–200% taskbar DPI. */
export const BADGE_ICON_SIZE = 32;

/** Counts above this cap render as `"99+"`. */
export const MAX_BADGE_DISPLAY_COUNT = 99;

const SUPERSAMPLE = 4;

// Vivid notification red (#EF4444) with a darker crimson rim (#991B1B) so the
// badge stays crisp against both light and dark taskbars.
const FILL_RGB = [239, 68, 68] as const;
const BORDER_RGB = [153, 27, 27] as const;
const GLYPH_RGB = [255, 255, 255] as const;

function normalizeCount(count: number): number {
  if (!Number.isFinite(count) || count <= 0) return 0;
  return Math.floor(count);
}

/** Formats an unread count for a badge, returning `null` when the badge should be cleared. */
export function formatBadgeLabel(count: number): string | null {
  const value = normalizeCount(count);
  if (value === 0) return null;
  return value > MAX_BADGE_DISPLAY_COUNT ? "99+" : String(value);
}

/** Formats the tray tooltip so hidden-to-tray users still see the unread count. */
export function formatTrayTooltip(count: number): string {
  const label = formatBadgeLabel(count);
  return label === null ? "CodexHost" : `CodexHost (${label})`;
}

interface GlyphBox {
  ch: string;
  x: number;
  y: number;
  w: number;
  h: number;
  stroke: number;
}

function sdRoundedBox(px: number, py: number, bx: number, by: number, radius: number): number {
  const r = Math.min(radius, bx, by);
  const qx = Math.abs(px) - (bx - r);
  const qy = Math.abs(py) - (by - r);
  const outside = Math.hypot(Math.max(qx, 0), Math.max(qy, 0));
  const inside = Math.min(Math.max(qx, qy), 0);
  return outside + inside - r;
}

function sdSegment(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const pax = px - ax;
  const pay = py - ay;
  const bax = bx - ax;
  const bay = by - ay;
  const denom = bax * bax + bay * bay;
  const t = denom > 0 ? Math.min(Math.max((pax * bax + pay * bay) / denom, 0), 1) : 0;
  return Math.hypot(pax - bax * t, pay - bay * t);
}

function backgroundSdf(x: number, y: number, isPill: boolean): number {
  const dx = x - 16;
  const dy = y - 16;
  return isPill ? sdRoundedBox(dx, dy, 15.5, 13.0, 12.5) : Math.hypot(dx, dy) - 15.4;
}

type Point = readonly [number, number];

/** Distance (in icon pixels) from normalized glyph coordinates `(u, v)` to the stroke centerline of `ch`. */
function glyphSdf(ch: string, u: number, v: number, w: number, h: number): number {
  const seg = (x1: number, y1: number, x2: number, y2: number) =>
    sdSegment(u * w, v * h, x1 * w, y1 * h, x2 * w, y2 * h);
  const polyline = (points: readonly Point[]) => {
    let best = Number.POSITIVE_INFINITY;
    for (let index = 1; index < points.length; index += 1) {
      const a = points[index - 1]!;
      const b = points[index]!;
      best = Math.min(best, seg(a[0], a[1], b[0], b[1]));
    }
    return best;
  };
  const minWH = Math.min(w, h);

  switch (ch) {
    case "0":
      return Math.abs(sdRoundedBox((u - 0.5) * w, (v - 0.5) * h, 0.46 * w, 0.48 * h, 0.38 * minWH));
    case "1":
      return Math.min(
        seg(0.54, 0.04, 0.54, 0.96),
        seg(0.2, 0.24, 0.54, 0.04),
        seg(0.2, 0.96, 0.86, 0.96),
      );
    case "2":
      return polyline([
        [0.1, 0.24],
        [0.24, 0.06],
        [0.54, 0.04],
        [0.82, 0.14],
        [0.9, 0.3],
        [0.84, 0.44],
        [0.1, 0.96],
        [0.92, 0.96],
      ]);
    case "3":
      return Math.min(
        polyline([
          [0.14, 0.18],
          [0.36, 0.04],
          [0.72, 0.06],
          [0.88, 0.2],
          [0.86, 0.36],
          [0.66, 0.48],
          [0.42, 0.48],
        ]),
        polyline([
          [0.66, 0.48],
          [0.9, 0.6],
          [0.9, 0.8],
          [0.7, 0.96],
          [0.34, 0.96],
          [0.12, 0.82],
        ]),
      );
    case "4":
      return Math.min(
        seg(0.72, 0.04, 0.06, 0.66),
        seg(0.06, 0.66, 0.94, 0.66),
        seg(0.72, 0.04, 0.72, 0.96),
      );
    case "5":
      return polyline([
        [0.86, 0.04],
        [0.16, 0.04],
        [0.12, 0.46],
        [0.42, 0.38],
        [0.74, 0.42],
        [0.9, 0.58],
        [0.9, 0.78],
        [0.7, 0.96],
        [0.32, 0.96],
        [0.12, 0.82],
      ]);
    case "6":
      return glyphSixSdf(u, v, w, h);
    case "7":
      return Math.min(seg(0.1, 0.04, 0.92, 0.04), seg(0.92, 0.04, 0.36, 0.96));
    case "8": {
      const top = Math.abs(
        sdRoundedBox((u - 0.5) * w, (v - 0.27) * h, 0.38 * w, 0.23 * h, 0.21 * minWH),
      );
      const bottom = Math.abs(
        sdRoundedBox((u - 0.5) * w, (v - 0.72) * h, 0.44 * w, 0.24 * h, 0.23 * minWH),
      );
      return Math.min(top, bottom);
    }
    case "9":
      return glyphSixSdf(1 - u, 1 - v, w, h);
    case "+":
      return Math.min(seg(0.06, 0.5, 0.94, 0.5), seg(0.5, 0.06, 0.5, 0.94));
    default:
      return Number.POSITIVE_INFINITY;
  }
}

function glyphSixSdf(u: number, v: number, w: number, h: number): number {
  const points: readonly Point[] = [
    [0.8, 0.14],
    [0.58, 0.04],
    [0.32, 0.08],
    [0.12, 0.28],
    [0.08, 0.68],
  ];
  let stem = Number.POSITIVE_INFINITY;
  for (let index = 1; index < points.length; index += 1) {
    const a = points[index - 1]!;
    const b = points[index]!;
    stem = Math.min(stem, sdSegment(u * w, v * h, a[0] * w, a[1] * h, b[0] * w, b[1] * h));
  }
  const bowl = Math.abs(
    sdRoundedBox((u - 0.5) * w, (v - 0.7) * h, 0.42 * w, 0.26 * h, 0.24 * Math.min(w, h)),
  );
  return Math.min(stem, bowl);
}

function glyphContains(glyph: GlyphBox, px: number, py: number): boolean {
  const pad = glyph.stroke + 0.5;
  if (
    px < glyph.x - pad ||
    px > glyph.x + glyph.w + pad ||
    py < glyph.y - pad ||
    py > glyph.y + glyph.h + pad
  ) {
    return false;
  }
  const u = (px - glyph.x) / glyph.w;
  const v = (py - glyph.y) / glyph.h;
  return glyphSdf(glyph.ch, u, v, glyph.w, glyph.h) <= glyph.stroke;
}

function layoutGlyphs(chars: readonly string[]): GlyphBox[] {
  if (chars.length === 1) {
    const w = 11.2;
    const h = 16.2;
    return [{ ch: chars[0]!, x: 16 - w * 0.5, y: 16 - h * 0.5, w, h, stroke: 1.75 }];
  }
  if (chars.length === 2) {
    const w = 8.4;
    const h = 13.4;
    const gap = 3.2;
    const startX = 16 - (w * 2 + gap) * 0.5;
    const y = 16 - h * 0.5;
    return [
      { ch: chars[0]!, x: startX, y, w, h, stroke: 1.45 },
      { ch: chars[1]!, x: startX + w + gap, y, w, h, stroke: 1.45 },
    ];
  }
  // "99+" layout inside the 31x26 rounded pill.
  const digitW = 6.2;
  const digitH = 11.0;
  const plusW = 5.6;
  const plusH = 5.6;
  const gap1 = 2.4;
  const gap2 = 1.8;
  const startX = 16 - (digitW + gap1 + digitW + gap2 + plusW) * 0.5;
  const digitY = 16 - digitH * 0.5;
  const plusY = 16 - plusH * 0.5;
  return [
    { ch: chars[0]!, x: startX, y: digitY, w: digitW, h: digitH, stroke: 1.2 },
    { ch: chars[1]!, x: startX + digitW + gap1, y: digitY, w: digitW, h: digitH, stroke: 1.2 },
    {
      ch: chars[2]!,
      x: startX + digitW * 2 + gap1 + gap2,
      y: plusY,
      w: plusW,
      h: plusH,
      stroke: 1.1,
    },
  ];
}

function clampByte(value: number): number {
  return Math.min(Math.max(Math.round(value), 0), 255);
}

/** Renders a 32x32 straight-alpha RGBA badge for `count`, or `null` for `0`. */
export function renderBadgeRgba(count: number): Uint8Array | null {
  const label = formatBadgeLabel(count);
  if (label === null) return null;
  const chars = Array.from(label);
  const isPill = chars.length >= 3;
  const size = BADGE_ICON_SIZE;
  const rgba = new Uint8Array(size * size * 4);
  const invSs = 1 / SUPERSAMPLE;
  const sampleWeight = 1 / (SUPERSAMPLE * SUPERSAMPLE);
  const glyphs = layoutGlyphs(chars);

  for (let py = 0; py < size; py += 1) {
    for (let px = 0; px < size; px += 1) {
      let accR = 0;
      let accG = 0;
      let accB = 0;
      let accA = 0;
      for (let sy = 0; sy < SUPERSAMPLE; sy += 1) {
        const y = py + (sy + 0.5) * invSs;
        for (let sx = 0; sx < SUPERSAMPLE; sx += 1) {
          const x = px + (sx + 0.5) * invSs;
          const bgDist = backgroundSdf(x, y, isPill);
          if (bgDist > 0) continue;
          const color = glyphs.some((glyph) => glyphContains(glyph, x, y))
            ? GLYPH_RGB
            : bgDist > -1.2
              ? BORDER_RGB
              : FILL_RGB;
          accR += color[0] * sampleWeight;
          accG += color[1] * sampleWeight;
          accB += color[2] * sampleWeight;
          accA += sampleWeight;
        }
      }
      if (accA > 0) {
        const index = (py * size + px) * 4;
        const invA = 1 / accA;
        rgba[index] = clampByte(accR * invA);
        rgba[index + 1] = clampByte(accG * invA);
        rgba[index + 2] = clampByte(accB * invA);
        rgba[index + 3] = clampByte(accA * 255);
      }
    }
  }
  return rgba;
}

/**
 * Composites the numeric badge onto the bottom-right 66% of a straight-alpha
 * RGBA tray icon. Returns `null` for `count === 0` or invalid base dimensions.
 */
export function renderBadgedTrayIconRgba(
  baseRgba: Uint8Array,
  baseWidth: number,
  baseHeight: number,
  count: number,
): Uint8Array | null {
  const badge = renderBadgeRgba(count);
  if (badge === null) return null;
  if (
    !Number.isInteger(baseWidth) ||
    !Number.isInteger(baseHeight) ||
    baseWidth <= 0 ||
    baseHeight <= 0 ||
    baseRgba.length !== baseWidth * baseHeight * 4
  ) {
    return null;
  }

  const out = Uint8Array.from(baseRgba);
  const badgeW = Math.min(Math.max(Math.round(baseWidth * 0.66), 1), baseWidth);
  const badgeH = Math.min(Math.max(Math.round(baseHeight * 0.66), 1), baseHeight);
  const offX = baseWidth - badgeW;
  const offY = baseHeight - badgeH;
  const src = BADGE_ICON_SIZE;

  for (let dy = 0; dy < badgeH; dy += 1) {
    const sy0 = Math.floor((dy * src) / badgeH);
    const sy1 = Math.min(Math.max(Math.ceil(((dy + 1) * src) / badgeH), sy0 + 1), src);
    for (let dx = 0; dx < badgeW; dx += 1) {
      const sx0 = Math.floor((dx * src) / badgeW);
      const sx1 = Math.min(Math.max(Math.ceil(((dx + 1) * src) / badgeW), sx0 + 1), src);
      let accR = 0;
      let accG = 0;
      let accB = 0;
      let accA = 0;
      let samples = 0;
      for (let sy = sy0; sy < sy1; sy += 1) {
        for (let sx = sx0; sx < sx1; sx += 1) {
          const sIndex = (sy * src + sx) * 4;
          const sa = badge[sIndex + 3]! / 255;
          accR += badge[sIndex]! * sa;
          accG += badge[sIndex + 1]! * sa;
          accB += badge[sIndex + 2]! * sa;
          accA += sa;
          samples += 1;
        }
      }
      if (samples === 0 || accA <= 0) continue;
      const srcA = Math.min(Math.max(accA / samples, 0), 1);
      const srcR = accR / accA;
      const srcG = accG / accA;
      const srcB = accB / accA;

      const dIndex = ((offY + dy) * baseWidth + (offX + dx)) * 4;
      const dstA = out[dIndex + 3]! / 255;
      const outA = srcA + dstA * (1 - srcA);
      if (outA <= 0) continue;
      const blend = (srcChannel: number, dstChannel: number) =>
        clampByte((srcChannel * srcA + dstChannel * dstA * (1 - srcA)) / outA);
      out[dIndex] = blend(srcR, out[dIndex]!);
      out[dIndex + 1] = blend(srcG, out[dIndex + 1]!);
      out[dIndex + 2] = blend(srcB, out[dIndex + 2]!);
      out[dIndex + 3] = clampByte(outA * 255);
    }
  }
  return out;
}

/**
 * Converts straight-alpha RGBA into the premultiplied BGRA (Skia N32) layout
 * expected by Electron `nativeImage.createFromBitmap`.
 */
export function rgbaToPremultipliedBgra(rgba: Uint8Array): Uint8Array {
  const out = new Uint8Array(rgba.length);
  for (let index = 0; index + 3 < rgba.length; index += 4) {
    const alpha = rgba[index + 3]!;
    const scale = alpha / 255;
    out[index] = Math.round(rgba[index + 2]! * scale);
    out[index + 1] = Math.round(rgba[index + 1]! * scale);
    out[index + 2] = Math.round(rgba[index]! * scale);
    out[index + 3] = alpha;
  }
  return out;
}

/** Converts premultiplied BGRA (`nativeImage.toBitmap()`) into straight-alpha RGBA. */
export function premultipliedBgraToRgba(bgra: Uint8Array): Uint8Array {
  const out = new Uint8Array(bgra.length);
  for (let index = 0; index + 3 < bgra.length; index += 4) {
    const alpha = bgra[index + 3]!;
    if (alpha === 0) continue;
    const scale = 255 / alpha;
    out[index] = clampByte(bgra[index + 2]! * scale);
    out[index + 1] = clampByte(bgra[index + 1]! * scale);
    out[index + 2] = clampByte(bgra[index]! * scale);
    out[index + 3] = alpha;
  }
  return out;
}
