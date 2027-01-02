/**
 * Owning-host image thumbnail codec pipeline backed by `pngjs` (PNG) and `jpeg-js` (JPEG),
 * with animated/vector detection, pre-decode dimension & pixel caps, EXIF 1-8 orientation
 * normalization, and 2-pass separable Lanczos-2 resizing.
 */
import jpeg from "jpeg-js";
import { PNG } from "pngjs";

export const MIN_PREVIEW_WIDTH_PX = 128;
export const DEFAULT_PREVIEW_WIDTH_PX = 768;
export const MAX_PREVIEW_WIDTH_PX = 1600;
export const MAX_THUMBNAIL_HEIGHT_PX = 4096;
export const MAX_THUMBNAIL_PIXELS = 2_400_000;
export const MAX_SOURCE_DECODE_PIXELS = 32_000_000;

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_MAX_MEMORY_MB = 256;
const JPEG_THUMBNAIL_QUALITY = 82;
const NO_RESIZE_SAVINGS_RATIO = 0.85;

export interface DecodedRgbaImage {
  readonly width: number;
  readonly height: number;
  /** Tightly packed RGBA bytes (`width * height * 4`). */
  readonly data: Uint8Array;
  /** Whether any pixel has `alpha < 255`. */
  readonly hasAlpha: boolean;
}

export interface ThumbnailTransformInput {
  readonly bytes: Uint8Array;
  readonly mediaType: string;
  readonly previewWidth: number;
  readonly maxDecodePixels: number;
}

export type ThumbnailTransformOutput =
  | {
      readonly kind: "thumbnail";
      readonly bytes: Uint8Array;
      readonly mediaType: "image/jpeg" | "image/png";
      readonly width: number;
      readonly height: number;
      readonly originalWidth: number;
      readonly originalHeight: number;
    }
  | { readonly kind: "passthrough" };

/* =========================== Format & Animation Guards =========================== */

function hasPngSignature(bytes: Uint8Array): boolean {
  if (bytes.length < PNG_SIGNATURE.length) return false;
  for (let i = 0; i < PNG_SIGNATURE.length; i += 1) {
    if (bytes[i] !== PNG_SIGNATURE[i]) return false;
  }
  return true;
}

function readU32BE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset]! << 24) |
      (bytes[offset + 1]! << 16) |
      (bytes[offset + 2]! << 8) |
      bytes[offset + 3]!) >>>
    0
  );
}

function readU16BE(bytes: Uint8Array, offset: number): number {
  return (bytes[offset]! << 8) | bytes[offset + 1]!;
}

function readU16LE(bytes: Uint8Array, offset: number): number {
  return bytes[offset]! | (bytes[offset + 1]! << 8);
}

function readU32LE(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset]! |
      (bytes[offset + 1]! << 8) |
      (bytes[offset + 2]! << 16) |
      (bytes[offset + 3]! << 24)) >>>
    0
  );
}

/** Detect APNG (`acTL` chunk before the first `IDAT` chunk). */
function isAnimatedPng(bytes: Uint8Array): boolean {
  if (!hasPngSignature(bytes)) return false;
  let offset = 8;
  while (offset + 12 <= bytes.length) {
    const length = readU32BE(bytes, offset);
    const type = String.fromCharCode(
      bytes[offset + 4]!,
      bytes[offset + 5]!,
      bytes[offset + 6]!,
      bytes[offset + 7]!,
    );
    if (type === "acTL") return true;
    if (type === "IDAT" || type === "IEND") return false;
    const next = offset + 12 + length;
    if (next <= offset || next > bytes.length) return false;
    offset = next;
  }
  return false;
}

/** Detect animated WebP (`VP8X` animation flag bit 0x02 or `ANIM` chunk). */
function isAnimatedWebp(bytes: Uint8Array): boolean {
  if (bytes.length < 12) return false;
  if (
    bytes[0] !== 0x52 ||
    bytes[1] !== 0x49 ||
    bytes[2] !== 0x46 ||
    bytes[3] !== 0x46 ||
    bytes[8] !== 0x57 ||
    bytes[9] !== 0x45 ||
    bytes[10] !== 0x42 ||
    bytes[11] !== 0x50
  ) {
    return false;
  }
  let offset = 12;
  while (offset + 8 <= bytes.length) {
    const chunkType = String.fromCharCode(
      bytes[offset]!,
      bytes[offset + 1]!,
      bytes[offset + 2]!,
      bytes[offset + 3]!,
    );
    const chunkSize = readU32LE(bytes, offset + 4);
    if (chunkType === "ANIM") return true;
    if (chunkType === "VP8X" && offset + 9 <= bytes.length) {
      if ((bytes[offset + 8]! & 0x02) !== 0) return true;
    }
    const padded = chunkSize + (chunkSize & 1);
    const next = offset + 8 + padded;
    if (next <= offset || next > bytes.length) return false;
    offset = next;
  }
  return false;
}

/** Whether `bytes` / `mediaType` is animated (GIF, APNG, animated WebP) or vector (SVG). */
export function isAnimatedOrVectorImage(bytes: Uint8Array, mediaType: string): boolean {
  const normalized = mediaType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (normalized === "image/gif" || normalized === "image/svg+xml") return true;
  if (normalized === "image/png") return isAnimatedPng(bytes);
  if (normalized === "image/webp") return isAnimatedWebp(bytes);
  return false;
}

/* =========================== EXIF Orientation (1-8) =========================== */

/** Parse EXIF orientation tag (1..8) from JPEG APP1 segment; defaults to 1. */
export function parseExifOrientation(bytes: Uint8Array): number {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return 1;
  let offset = 2;
  while (offset + 4 <= bytes.length) {
    if (bytes[offset] !== 0xff) return 1;
    while (offset < bytes.length && bytes[offset] === 0xff) offset += 1;
    if (offset >= bytes.length) return 1;
    const marker = bytes[offset]!;
    offset += 1;
    if (marker === 0xd9 || marker === 0xda) return 1;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
    if (offset + 2 > bytes.length) return 1;
    const segLen = readU16BE(bytes, offset);
    if (segLen < 2 || offset + segLen > bytes.length) return 1;
    if (
      marker === 0xe1 &&
      segLen >= 16 &&
      bytes[offset + 2] === 0x45 && // E
      bytes[offset + 3] === 0x78 && // x
      bytes[offset + 4] === 0x69 && // i
      bytes[offset + 5] === 0x66 && // f
      bytes[offset + 6] === 0x00 &&
      bytes[offset + 7] === 0x00
    ) {
      const tiffStart = offset + 8;
      const segEnd = offset + segLen;
      if (tiffStart + 8 > segEnd) return 1;
      const littleEndian = bytes[tiffStart] === 0x49 && bytes[tiffStart + 1] === 0x49;
      const bigEndian = bytes[tiffStart] === 0x4d && bytes[tiffStart + 1] === 0x4d;
      if (!littleEndian && !bigEndian) return 1;
      const u16 = (pos: number) => (littleEndian ? readU16LE(bytes, pos) : readU16BE(bytes, pos));
      const u32 = (pos: number) => (littleEndian ? readU32LE(bytes, pos) : readU32BE(bytes, pos));
      if (u16(tiffStart + 2) !== 42) return 1;
      const ifd0Offset = u32(tiffStart + 4);
      const ifdStart = tiffStart + ifd0Offset;
      if (ifdStart + 2 > segEnd) return 1;
      const count = u16(ifdStart);
      for (let i = 0; i < count; i += 1) {
        const entry = ifdStart + 2 + i * 12;
        if (entry + 12 > segEnd) break;
        if (u16(entry) === 0x0112) {
          const val = u16(entry + 8);
          return val >= 1 && val <= 8 ? val : 1;
        }
      }
      return 1;
    }
    offset += segLen;
  }
  return 1;
}

/** Apply EXIF orientation (1..8) to RGBA pixel buffer so output pixels are upright. */
export function applyExifOrientation(
  image: DecodedRgbaImage,
  orientation: number,
): DecodedRgbaImage {
  if (orientation <= 1 || orientation > 8) return image;
  const { width: srcW, height: srcH, data: src, hasAlpha } = image;
  const swap = orientation >= 5;
  const dstW = swap ? srcH : srcW;
  const dstH = swap ? srcW : srcH;
  const dst = new Uint8Array(dstW * dstH * 4);

  for (let sy = 0; sy < srcH; sy += 1) {
    for (let sx = 0; sx < srcW; sx += 1) {
      let dx = sx;
      let dy = sy;
      switch (orientation) {
        case 2:
          dx = srcW - 1 - sx;
          dy = sy;
          break;
        case 3:
          dx = srcW - 1 - sx;
          dy = srcH - 1 - sy;
          break;
        case 4:
          dx = sx;
          dy = srcH - 1 - sy;
          break;
        case 5:
          dx = sy;
          dy = sx;
          break;
        case 6:
          dx = srcH - 1 - sy;
          dy = sx;
          break;
        case 7:
          dx = srcH - 1 - sy;
          dy = srcW - 1 - sx;
          break;
        case 8:
          dx = sy;
          dy = srcW - 1 - sx;
          break;
        default:
          break;
      }
      const sp = (sy * srcW + sx) * 4;
      const dp = (dy * dstW + dx) * 4;
      dst[dp] = src[sp]!;
      dst[dp + 1] = src[sp + 1]!;
      dst[dp + 2] = src[sp + 2]!;
      dst[dp + 3] = src[sp + 3]!;
    }
  }
  return { width: dstW, height: dstH, data: dst, hasAlpha };
}

/* =========================== PNG & JPEG Codecs =========================== */

function readPngIhdrDimensions(
  bytes: Uint8Array,
): { readonly width: number; readonly height: number } | undefined {
  if (bytes.length < 33 || !hasPngSignature(bytes)) return undefined;
  const ihdrLen = readU32BE(bytes, 8);
  if (
    ihdrLen < 13 ||
    bytes[12] !== 0x49 || // I
    bytes[13] !== 0x48 || // H
    bytes[14] !== 0x44 || // D
    bytes[15] !== 0x52 // R
  ) {
    return undefined;
  }
  const width = readU32BE(bytes, 16);
  const height = readU32BE(bytes, 20);
  if (width === 0 || height === 0) return undefined;
  return { width, height };
}

function scanHasRealAlpha(rgba: Uint8Array): boolean {
  for (let i = 3; i < rgba.length; i += 4) {
    if (rgba[i]! < 255) return true;
  }
  return false;
}

/** Decode a static PNG via `pngjs` after enforcing upfront IHDR pixel caps. */
export function decodePngToRgba(
  bytes: Uint8Array,
  maxPixels = MAX_SOURCE_DECODE_PIXELS,
): DecodedRgbaImage | undefined {
  if (isAnimatedPng(bytes)) return undefined;
  const dims = readPngIhdrDimensions(bytes);
  if (!dims || dims.width * dims.height > maxPixels) return undefined;
  try {
    const parsed = PNG.sync.read(Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes));
    if (
      parsed.width <= 0 ||
      parsed.height <= 0 ||
      parsed.width * parsed.height > maxPixels ||
      parsed.data.length !== parsed.width * parsed.height * 4
    ) {
      return undefined;
    }
    const data = new Uint8Array(parsed.data.buffer, parsed.data.byteOffset, parsed.data.byteLength);
    return {
      width: parsed.width,
      height: parsed.height,
      data,
      hasAlpha: parsed.alpha ? scanHasRealAlpha(data) : false,
    };
  } catch {
    return undefined;
  }
}

/** Encode an RGBA image to PNG via `pngjs` using adaptive row filtering. */
export function encodeRgbaToPng(image: DecodedRgbaImage): Buffer {
  const png = new PNG({ width: image.width, height: image.height });
  png.data = Buffer.from(image.data.buffer, image.data.byteOffset, image.data.byteLength);
  return PNG.sync.write(png, {
    colorType: 6,
    inputColorType: 6,
    inputHasAlpha: true,
    bitDepth: 8,
    filterType: -1,
    deflateLevel: 6,
  });
}

/** Decode a JPEG via `jpeg-js` with resolution/memory caps and EXIF 1-8 rotation. */
export function decodeJpegToRgba(
  bytes: Uint8Array,
  maxPixels = MAX_SOURCE_DECODE_PIXELS,
): DecodedRgbaImage | undefined {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return undefined;
  const orientation = parseExifOrientation(bytes);
  try {
    const decoded = jpeg.decode(bytes, {
      useTArray: true,
      formatAsRGBA: true,
      tolerantDecoding: true,
      maxResolutionInMP: Math.max(0.01, maxPixels / 1_000_000),
      maxMemoryUsageInMB: JPEG_MAX_MEMORY_MB,
    });
    if (
      decoded.width <= 0 ||
      decoded.height <= 0 ||
      decoded.width * decoded.height > maxPixels ||
      decoded.data.length !== decoded.width * decoded.height * 4
    ) {
      return undefined;
    }
    const base: DecodedRgbaImage = {
      width: decoded.width,
      height: decoded.height,
      data: decoded.data,
      hasAlpha: false,
    };
    return orientation > 1 ? applyExifOrientation(base, orientation) : base;
  } catch {
    return undefined;
  }
}

/** Encode an opaque RGBA image to Baseline 4:4:4 JPEG via `jpeg-js`. */
export function encodeRgbaToJpeg(
  image: DecodedRgbaImage,
  quality = JPEG_THUMBNAIL_QUALITY,
): Buffer {
  return jpeg.encode(
    {
      data: image.data,
      width: image.width,
      height: image.height,
    },
    quality,
  ).data;
}

/* =========================== Sizing & Separable Lanczos-2 =========================== */

/**
 * Compute target thumbnail dimensions constrained primarily by physical width so
 * tall text-heavy screenshots (e.g. 1179x2556 mobile captures) keep full readable
 * text width instead of collapsing to narrow strips, while bounding extreme height
 * and total pixel count. Never upscales.
 */
export function computeThumbnailTargetSize(
  srcWidth: number,
  srcHeight: number,
  targetWidth: number,
): { readonly width: number; readonly height: number; readonly resized: boolean } {
  const safeW = Math.max(1, Math.floor(srcWidth));
  const safeH = Math.max(1, Math.floor(srcHeight));
  const safeTargetW = Math.max(MIN_PREVIEW_WIDTH_PX, Math.min(MAX_PREVIEW_WIDTH_PX, targetWidth));
  const maxHeight = Math.min(MAX_THUMBNAIL_HEIGHT_PX, Math.max(2048, safeTargetW * 4));

  let dstW = safeW;
  let dstH = safeH;

  if (dstW > safeTargetW) {
    dstW = safeTargetW;
    dstH = Math.max(1, Math.round((safeH * dstW) / safeW));
  }
  if (dstH > maxHeight) {
    dstH = maxHeight;
    dstW = Math.max(1, Math.round((safeW * dstH) / safeH));
  }
  if (dstW * dstH > MAX_THUMBNAIL_PIXELS) {
    const scale = Math.sqrt(MAX_THUMBNAIL_PIXELS / (dstW * dstH));
    dstW = Math.max(1, Math.floor(dstW * scale));
    dstH = Math.max(1, Math.floor(dstH * scale));
  }
  dstW = Math.min(safeW, dstW);
  dstH = Math.min(safeH, dstH);
  return {
    width: dstW,
    height: dstH,
    resized: dstW < safeW || dstH < safeH,
  };
}

function lanczos2(x: number): number {
  const ax = Math.abs(x);
  if (ax === 0) return 1;
  if (ax >= 2) return 0;
  const px = Math.PI * ax;
  const px2 = px * 0.5;
  return (Math.sin(px) / px) * (Math.sin(px2) / px2);
}

interface AxisWeights {
  readonly starts: Int32Array;
  readonly counts: Int32Array;
  readonly offsets: Int32Array;
  readonly weights: Float32Array;
}

function buildLanczosWeights(srcLen: number, dstLen: number): AxisWeights {
  const scale = srcLen / dstLen;
  const filterScale = scale > 1 ? scale : 1;
  const radius = 2 * filterScale;
  const maxTaps = Math.ceil(radius * 2) + 2;

  const starts = new Int32Array(dstLen);
  const counts = new Int32Array(dstLen);
  const offsets = new Int32Array(dstLen);
  const tempWeights = new Float32Array(dstLen * maxTaps);
  let cursor = 0;

  for (let dst = 0; dst < dstLen; dst += 1) {
    const center = (dst + 0.5) * scale - 0.5;
    const left = Math.max(0, Math.floor(center - radius));
    const right = Math.min(srcLen - 1, Math.ceil(center + radius));
    starts[dst] = left;
    offsets[dst] = cursor;

    let sum = 0;
    let count = 0;
    for (let src = left; src <= right; src += 1) {
      const w = lanczos2((src - center) / filterScale);
      tempWeights[cursor + count] = w;
      sum += w;
      count += 1;
    }
    if (sum === 0) {
      const nearest = Math.max(left, Math.min(right, Math.round(center)));
      for (let i = 0; i < count; i += 1) tempWeights[cursor + i] = left + i === nearest ? 1 : 0;
    } else {
      const inv = 1 / sum;
      for (let i = 0; i < count; i += 1) tempWeights[cursor + i] = tempWeights[cursor + i]! * inv;
    }
    counts[dst] = count;
    cursor += count;
  }

  return {
    starts,
    counts,
    offsets,
    weights: tempWeights.subarray(0, cursor),
  };
}

function clampByte(v: number): number {
  return v <= 0 ? 0 : v >= 255 ? 255 : Math.round(v);
}

/** High-quality 2-pass separable Lanczos-2 resizer with premultiplied alpha support. */
export function resizeRgbaImage(
  image: DecodedRgbaImage,
  dstWidth: number,
  dstHeight: number,
): DecodedRgbaImage {
  const { width: srcW, height: srcH, data: src, hasAlpha } = image;
  if (dstWidth === srcW && dstHeight === srcH) return image;

  const hTable = buildLanczosWeights(srcW, dstWidth);
  const vTable = buildLanczosWeights(srcH, dstHeight);

  const mid = new Float32Array(dstWidth * srcH * 4);
  if (!hasAlpha) {
    for (let y = 0; y < srcH; y += 1) {
      const srcRow = y * srcW * 4;
      const midRow = y * dstWidth * 4;
      for (let x = 0; x < dstWidth; x += 1) {
        const start = hTable.starts[x]!;
        const count = hTable.counts[x]!;
        const wOff = hTable.offsets[x]!;
        let r = 0;
        let g = 0;
        let b = 0;
        for (let k = 0; k < count; k += 1) {
          const w = hTable.weights[wOff + k]!;
          const p = srcRow + (start + k) * 4;
          r += src[p]! * w;
          g += src[p + 1]! * w;
          b += src[p + 2]! * w;
        }
        const d = midRow + x * 4;
        mid[d] = r;
        mid[d + 1] = g;
        mid[d + 2] = b;
        mid[d + 3] = 255;
      }
    }
  } else {
    for (let y = 0; y < srcH; y += 1) {
      const srcRow = y * srcW * 4;
      const midRow = y * dstWidth * 4;
      for (let x = 0; x < dstWidth; x += 1) {
        const start = hTable.starts[x]!;
        const count = hTable.counts[x]!;
        const wOff = hTable.offsets[x]!;
        let r = 0;
        let g = 0;
        let b = 0;
        let a = 0;
        for (let k = 0; k < count; k += 1) {
          const w = hTable.weights[wOff + k]!;
          const p = srcRow + (start + k) * 4;
          const alpha = src[p + 3]! / 255;
          const wa = w * alpha;
          r += src[p]! * wa;
          g += src[p + 1]! * wa;
          b += src[p + 2]! * wa;
          a += src[p + 3]! * w;
        }
        const d = midRow + x * 4;
        mid[d] = r;
        mid[d + 1] = g;
        mid[d + 2] = b;
        mid[d + 3] = a;
      }
    }
  }

  const out = new Uint8Array(dstWidth * dstHeight * 4);
  let outHasAlpha = false;
  if (!hasAlpha) {
    for (let y = 0; y < dstHeight; y += 1) {
      const start = vTable.starts[y]!;
      const count = vTable.counts[y]!;
      const wOff = vTable.offsets[y]!;
      const outRow = y * dstWidth * 4;
      for (let x = 0; x < dstWidth; x += 1) {
        let r = 0;
        let g = 0;
        let b = 0;
        const x4 = x * 4;
        for (let k = 0; k < count; k += 1) {
          const w = vTable.weights[wOff + k]!;
          const p = (start + k) * dstWidth * 4 + x4;
          r += mid[p]! * w;
          g += mid[p + 1]! * w;
          b += mid[p + 2]! * w;
        }
        const d = outRow + x4;
        out[d] = clampByte(r);
        out[d + 1] = clampByte(g);
        out[d + 2] = clampByte(b);
        out[d + 3] = 255;
      }
    }
  } else {
    for (let y = 0; y < dstHeight; y += 1) {
      const start = vTable.starts[y]!;
      const count = vTable.counts[y]!;
      const wOff = vTable.offsets[y]!;
      const outRow = y * dstWidth * 4;
      for (let x = 0; x < dstWidth; x += 1) {
        let r = 0;
        let g = 0;
        let b = 0;
        let a = 0;
        const x4 = x * 4;
        for (let k = 0; k < count; k += 1) {
          const w = vTable.weights[wOff + k]!;
          const p = (start + k) * dstWidth * 4 + x4;
          r += mid[p]! * w;
          g += mid[p + 1]! * w;
          b += mid[p + 2]! * w;
          a += mid[p + 3]! * w;
        }
        const alphaByte = clampByte(a);
        const d = outRow + x4;
        if (alphaByte === 0) {
          out[d] = 0;
          out[d + 1] = 0;
          out[d + 2] = 0;
          out[d + 3] = 0;
          outHasAlpha = true;
        } else {
          const invA = 255 / alphaByte;
          out[d] = clampByte(r * invA);
          out[d + 1] = clampByte(g * invA);
          out[d + 2] = clampByte(b * invA);
          out[d + 3] = alphaByte;
          if (alphaByte < 255) outHasAlpha = true;
        }
      }
    }
  }

  return { width: dstWidth, height: dstHeight, data: out, hasAlpha: outHasAlpha };
}

/* =========================== Full Transform Pipeline =========================== */

/** Execute decode -> EXIF normalize -> Lanczos-2 resize -> encode with byte-savings guard. */
export function transformImageThumbnail(input: ThumbnailTransformInput): ThumbnailTransformOutput {
  const mediaType = input.mediaType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (
    (mediaType !== "image/png" && mediaType !== "image/jpeg") ||
    isAnimatedOrVectorImage(input.bytes, mediaType)
  ) {
    return { kind: "passthrough" };
  }

  const decoded =
    mediaType === "image/png"
      ? decodePngToRgba(input.bytes, input.maxDecodePixels)
      : decodeJpegToRgba(input.bytes, input.maxDecodePixels);
  if (!decoded) return { kind: "passthrough" };

  const target = computeThumbnailTargetSize(decoded.width, decoded.height, input.previewWidth);
  const resized = target.resized ? resizeRgbaImage(decoded, target.width, target.height) : decoded;

  let encoded: Buffer;
  let outMediaType: "image/jpeg" | "image/png";
  if (resized.hasAlpha) {
    encoded = encodeRgbaToPng(resized);
    outMediaType = "image/png";
  } else {
    encoded = encodeRgbaToJpeg(resized, JPEG_THUMBNAIL_QUALITY);
    outMediaType = "image/jpeg";
  }

  const maxAcceptableBytes = target.resized
    ? input.bytes.length - 1
    : Math.floor(input.bytes.length * NO_RESIZE_SAVINGS_RATIO);
  if (encoded.length === 0 || encoded.length > maxAcceptableBytes) {
    return { kind: "passthrough" };
  }

  return {
    kind: "thumbnail",
    bytes: new Uint8Array(encoded.buffer, encoded.byteOffset, encoded.byteLength),
    mediaType: outMediaType,
    width: resized.width,
    height: resized.height,
    originalWidth: decoded.width,
    originalHeight: decoded.height,
  };
}
