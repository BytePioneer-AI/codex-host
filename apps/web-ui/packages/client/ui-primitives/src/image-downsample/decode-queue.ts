/**
 * Browser-safe raster image downsampling and bounded decode scheduling.
 * Keeps concurrent decodes, decoded pixel footprint, and queued raw Blob bytes
 * under strict caps while preserving alpha channels, EXIF orientation, and
 * animated/vector sources.
 */

const DESKTOP_MAX_CONCURRENT_DECODES = 2;
const MOBILE_MAX_CONCURRENT_DECODES = 1;
const DESKTOP_MAX_CONCURRENT_DOWNLOADS = 4;
const MOBILE_MAX_CONCURRENT_DOWNLOADS = 2;
const DEFAULT_MAX_CONCURRENT_DECODE_PIXELS = 12_000_000;
const DEFAULT_MAX_QUEUED_RAW_BYTES = 16 * 1024 * 1024;
const DEFAULT_RAW_BYTE_ESTIMATE = 256 * 1024;
const MAX_THUMBNAIL_DPR = 3;
const MAX_INLINE_LONG_EDGE_PX = 1280;
const THUMBNAIL_WEBP_QUALITY = 0.9;
const THUMBNAIL_JPEG_QUALITY = 0.9;
const DECODED_BYTES_PER_PIXEL = 4;
const UNKNOWN_DIMENSION_DECODED_MULTIPLIER = 8;
const ANIMATION_HEADER_SCAN_BYTES = 65_536;
const MAX_PNG_ANIMATION_PROBE_BYTES = 512 * 1024;
const MAX_PNG_ANIMATION_PROBE_CHUNKS = 64;

export type AnimatedImageHeaderStatus = "animated" | "static" | "unknown";

export interface RawByteBudgetLease {
  /** Update the accounted raw byte reservation once actual size (Content-Length or Blob size) is known. */
  readonly adjust: (actualBytes: number) => void;
  /** Release the download slot and reserved raw bytes (idempotent). */
  readonly release: () => void;
}

export interface ImageDownsampleOptions {
  /** Logical CSS display width (px); multiplied by DPR (capped at 3x) unless `targetMaxEdgePx` is set. */
  readonly displayWidthPx?: number | undefined;
  /** Explicit physical pixel ceiling for the thumbnail's long edge. */
  readonly targetMaxEdgePx?: number | undefined;
  /** Maximum physical long edge cap (default 1280px). */
  readonly maxLongEdgePx?: number | undefined;
  /** Known intrinsic width of the source image, when available. */
  readonly knownWidth?: number | undefined;
  /** Known intrinsic height of the source image, when available. */
  readonly knownHeight?: number | undefined;
  /** MIME media type override (falls back to `blob.type`). */
  readonly mediaType?: string | undefined;
  /** Optional abort signal to cancel pending or in-flight decode work. */
  readonly signal?: AbortSignal | undefined;
  /** True when the caller already holds a `RawByteBudgetLease` for this Blob across decode. */
  readonly rawBytesBudgeted?: boolean | undefined;
}

export interface PreparedImageBlob {
  readonly blob: Blob;
  readonly isOriginal: boolean;
  readonly naturalWidth: number | undefined;
  readonly naturalHeight: number | undefined;
  readonly decodedWidth: number | undefined;
  readonly decodedHeight: number | undefined;
}

export interface BoundedImageDecodeQueueOptions {
  /** Maximum concurrent decodes (auto-detected: 2 desktop, 1 narrow/touch mobile). */
  readonly maxConcurrency?: number | undefined;
  /** Maximum concurrent raw image downloads/reads (auto-detected: 4 desktop, 2 mobile). */
  readonly maxConcurrentDownloads?: number | undefined;
  /** Maximum sum of known source pixels decoded concurrently across active tasks. */
  readonly maxConcurrentPixels?: number | undefined;
  /** Maximum total raw Blob bytes waiting in the queue before gating new admissions. */
  readonly maxQueuedRawBytes?: number | undefined;
}

export interface DecodeQueueStats {
  readonly activeCount: number;
  readonly activePixels: number;
  readonly activeDownloads: number;
  readonly queuedCount: number;
  readonly queuedRawBytes: number;
  readonly reservedRawBytes: number;
  readonly maxConcurrency: number;
  readonly maxConcurrentDownloads: number;
}

export function createAbortError(signal?: AbortSignal): Error {
  if (signal?.reason instanceof Error) return signal.reason;
  if (typeof DOMException === "function") {
    return new DOMException("The operation was aborted.", "AbortError");
  }
  const error = new Error("The operation was aborted.");
  error.name = "AbortError";
  return error;
}

export function isAbortError(error: unknown): boolean {
  if (error instanceof Error && error.name === "AbortError") return true;
  return (
    typeof error === "object" &&
    error !== null &&
    "name" in error &&
    (error as { readonly name?: unknown }).name === "AbortError"
  );
}

/** Detect narrow or coarse-pointer (mobile/touch) viewports that should decode sequentially. */
export function isMobileDecodeEnvironment(): boolean {
  if (typeof globalThis.matchMedia !== "function") return false;
  try {
    return (
      globalThis.matchMedia("(pointer: coarse)").matches ||
      globalThis.matchMedia("(max-width: 767px)").matches
    );
  } catch {
    return false;
  }
}

export function defaultDecodeConcurrency(): number {
  return isMobileDecodeEnvironment()
    ? MOBILE_MAX_CONCURRENT_DECODES
    : DESKTOP_MAX_CONCURRENT_DECODES;
}

export function defaultDownloadConcurrency(): number {
  return isMobileDecodeEnvironment()
    ? MOBILE_MAX_CONCURRENT_DOWNLOADS
    : DESKTOP_MAX_CONCURRENT_DOWNLOADS;
}

export function normalizePositiveBytes(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

export function normalizePositiveDimension(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : undefined;
}

export function estimateDecodedImageBytes(
  compressedBytes: number,
  width: number | undefined,
  height: number | undefined,
): number {
  const w = normalizePositiveDimension(width);
  const h = normalizePositiveDimension(height);
  if (w !== undefined && h !== undefined) {
    return Math.min(Number.MAX_SAFE_INTEGER, w * h * DECODED_BYTES_PER_PIXEL);
  }
  return compressedBytes * UNKNOWN_DIMENSION_DECODED_MULTIPLIER;
}

export function currentDevicePixelRatio(): number {
  return typeof globalThis.devicePixelRatio === "number" &&
    Number.isFinite(globalThis.devicePixelRatio) &&
    globalThis.devicePixelRatio > 0
    ? globalThis.devicePixelRatio
    : 1;
}

/** Compute the physical target long edge from logical display width and DPR (capped at 3x). */
export function computeThumbnailTargetMaxEdge(
  displayWidthPx: number,
  maxLongEdgePx = MAX_INLINE_LONG_EDGE_PX,
): number {
  const safeDisplay = Math.max(1, Math.floor(displayWidthPx));
  const safeCap = Math.max(1, Math.floor(maxLongEdgePx));
  const scaled = Math.max(
    1,
    Math.round(safeDisplay * Math.min(currentDevicePixelRatio(), MAX_THUMBNAIL_DPR)),
  );
  return Math.min(safeCap, scaled);
}

/**
 * Compute downsampled dimensions that never upscale and protect extreme wide/tall
 * panoramas (> 4:1) from becoming overly narrow blurry strips.
 */
export function computeThumbnailDimensions(
  naturalWidth: number,
  naturalHeight: number,
  targetMax: number,
): { readonly width: number; readonly height: number } | undefined {
  if (naturalWidth <= targetMax && naturalHeight <= targetMax) return undefined;
  if (naturalWidth >= naturalHeight) {
    let width = Math.min(naturalWidth, targetMax);
    let height = Math.max(1, Math.round((naturalHeight * width) / naturalWidth));
    const minCroppedHeight = Math.min(naturalHeight, Math.max(1, Math.round(targetMax / 4)));
    if (height < minCroppedHeight) {
      height = minCroppedHeight;
      width = Math.max(1, Math.round((naturalWidth * height) / naturalHeight));
    }
    return width < naturalWidth || height < naturalHeight ? { width, height } : undefined;
  }
  let height = Math.min(naturalHeight, targetMax);
  let width = Math.max(1, Math.round((naturalWidth * height) / naturalHeight));
  const minCroppedWidth = Math.min(naturalWidth, Math.max(1, Math.round(targetMax / 4)));
  if (width < minCroppedWidth) {
    width = minCroppedWidth;
    height = Math.max(1, Math.round((naturalHeight * width) / naturalWidth));
  }
  return width < naturalWidth || height < naturalHeight ? { width, height } : undefined;
}

export function normalizeImageMediaType(mediaType: string | undefined): string {
  return (mediaType ?? "").split(";", 1)[0]?.trim().toLowerCase() ?? "";
}

/** Whether the runtime exposes image decode and canvas encoding primitives. */
export function supportsBrowserImageDownsample(): boolean {
  if (typeof globalThis.createImageBitmap !== "function") return false;
  if (typeof globalThis.OffscreenCanvas === "function") return true;
  return typeof document !== "undefined" && typeof document.createElement === "function";
}

/** Quick synchronous check before enqueuing background downsample work. */
export function shouldAttemptImageDownsample(
  mediaType: string | undefined,
  knownWidth: number | undefined,
  knownHeight: number | undefined,
  targetMax: number,
): boolean {
  if (!supportsBrowserImageDownsample()) return false;
  const normalized = normalizeImageMediaType(mediaType);
  if (normalized === "image/svg+xml" || normalized === "image/gif") return false;
  const w = normalizePositiveDimension(knownWidth);
  const h = normalizePositiveDimension(knownHeight);
  if (w !== undefined && h !== undefined && w <= targetMax && h <= targetMax) {
    return false;
  }
  return true;
}

function readUint32BE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset]! << 24) |
      (bytes[offset + 1]! << 16) |
      (bytes[offset + 2]! << 8) |
      bytes[offset + 3]!) >>>
    0
  );
}

function matchesAscii(bytes: Uint8Array, offset: number, text: string): boolean {
  if (offset < 0 || offset + text.length > bytes.length) return false;
  for (let i = 0; i < text.length; i += 1) {
    if (bytes[offset + i] !== text.charCodeAt(i)) return false;
  }
  return true;
}

function isPngSignature(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  );
}

/**
 * Classify animated PNG (APNG `acTL` before `IDAT`) and animated WebP
 * (`VP8X` animation bit or `ANIM` chunk) from a header prefix into three states:
 * `"animated"`, `"static"`, or `"unknown"` (metadata exceeded the scanned prefix
 * before reaching `acTL`/`IDAT`).
 */
export function detectAnimatedImageHeader(
  bytes: Uint8Array,
  mediaType?: string,
): AnimatedImageHeaderStatus {
  const normalized = normalizeImageMediaType(mediaType);
  if (normalized === "image/gif") return "animated";

  // GIF signature fallback when MIME is missing/generic.
  if (bytes.length >= 6 && (matchesAscii(bytes, 0, "GIF87a") || matchesAscii(bytes, 0, "GIF89a"))) {
    return "animated";
  }

  // PNG / APNG: 8-byte signature followed by length(4) + type(4) + data(length) + crc(4).
  if (isPngSignature(bytes)) {
    // A payload shorter than 24 bytes cannot even contain an IHDR + acTL chunk.
    if (bytes.length < 24) return "static";
    let offset = 8;
    while (offset + 8 <= bytes.length) {
      const length = readUint32BE(bytes, offset);
      if (matchesAscii(bytes, offset + 4, "acTL")) return "animated";
      if (matchesAscii(bytes, offset + 4, "IDAT") || matchesAscii(bytes, offset + 4, "IEND")) {
        return "static";
      }
      const next = offset + 12 + length;
      if (!Number.isSafeInteger(next) || next <= offset) return "unknown";
      offset = next;
    }
    return "unknown";
  }

  // RIFF / WEBP: check VP8X flags bit 1 (0x02) or ANIM chunk.
  if (bytes.length >= 12 && matchesAscii(bytes, 0, "RIFF") && matchesAscii(bytes, 8, "WEBP")) {
    if (bytes.length >= 21 && matchesAscii(bytes, 12, "VP8X")) {
      return (bytes[20]! & 0x02) !== 0 ? "animated" : "static";
    }
    let offset = 12;
    while (offset + 8 <= bytes.length) {
      if (matchesAscii(bytes, offset, "ANIM")) return "animated";
      if (matchesAscii(bytes, offset, "VP8 ") || matchesAscii(bytes, offset, "VP8L")) {
        return "static";
      }
      const chunkSize =
        (bytes[offset + 4]! |
          (bytes[offset + 5]! << 8) |
          (bytes[offset + 6]! << 16) |
          (bytes[offset + 7]! << 24)) >>>
        0;
      const padded = chunkSize + (chunkSize & 1);
      const next = offset + 8 + padded;
      if (!Number.isSafeInteger(next) || next <= offset) return "unknown";
      offset = next;
    }
    return "unknown";
  }

  return "static";
}

/**
 * Detect animated PNG (APNG `acTL` chunk before `IDAT`) and animated WebP
 * (`VP8X` animation bit or `ANIM` chunk) from a header prefix without decoding.
 */
export function isAnimatedImageHeader(bytes: Uint8Array, mediaType?: string): boolean {
  return detectAnimatedImageHeader(bytes, mediaType) === "animated";
}

async function probePngAnimationBeyondPrefix(
  blob: Blob,
  prefix: Uint8Array,
): Promise<AnimatedImageHeaderStatus> {
  if (typeof blob.slice !== "function" || blob.size <= prefix.length) {
    return "unknown";
  }
  let offset = 8;
  let chunksScanned = 0;
  while (offset + 8 <= prefix.length) {
    const length = readUint32BE(prefix, offset);
    if (matchesAscii(prefix, offset + 4, "acTL")) return "animated";
    if (matchesAscii(prefix, offset + 4, "IDAT") || matchesAscii(prefix, offset + 4, "IEND")) {
      return "static";
    }
    const next = offset + 12 + length;
    if (!Number.isSafeInteger(next) || next <= offset) return "unknown";
    offset = next;
    chunksScanned += 1;
    if (chunksScanned >= MAX_PNG_ANIMATION_PROBE_CHUNKS) return "unknown";
  }

  while (
    chunksScanned < MAX_PNG_ANIMATION_PROBE_CHUNKS &&
    offset < MAX_PNG_ANIMATION_PROBE_BYTES &&
    offset + 8 <= blob.size
  ) {
    const headerSlice = blob.slice(offset, offset + 8);
    if (typeof headerSlice.arrayBuffer !== "function") return "unknown";
    const hdr = new Uint8Array(await headerSlice.arrayBuffer());
    if (hdr.length < 8) return "unknown";
    const length = readUint32BE(hdr, 0);
    if (matchesAscii(hdr, 4, "acTL")) return "animated";
    if (matchesAscii(hdr, 4, "IDAT") || matchesAscii(hdr, 4, "IEND")) {
      return "static";
    }
    const next = offset + 12 + length;
    if (!Number.isSafeInteger(next) || next <= offset) return "unknown";
    offset = next;
    chunksScanned += 1;
  }

  return "unknown";
}

/**
 * Determine whether downsampling should be skipped because the Blob is animated
 * or its PNG/WebP header remains indeterminate within safe probe bounds.
 */
async function shouldSkipDownsampleForAnimation(blob: Blob, mediaType: string): Promise<boolean> {
  if (mediaType === "image/gif") return true;
  if (mediaType !== "image/png" && mediaType !== "image/webp" && mediaType !== "") {
    return false;
  }
  try {
    const head =
      typeof blob.slice === "function" ? blob.slice(0, ANIMATION_HEADER_SCAN_BYTES) : blob;
    if (typeof head.arrayBuffer !== "function") return false;
    const bytes = new Uint8Array(await head.arrayBuffer());
    const status = detectAnimatedImageHeader(bytes, mediaType);
    if (status === "animated") return true;
    if (status === "static") return false;
    if (isPngSignature(bytes)) {
      const probed = await probePngAnimationBeyondPrefix(blob, bytes);
      return probed !== "static";
    }
    // Conservatively skip downsampling when animation status remains unknown.
    return true;
  } catch {
    return mediaType === "image/png" || mediaType === "image/webp";
  }
}

async function decodeBitmapForThumbnail(
  originalBlob: Blob,
  resizeWidth: number,
): Promise<ImageBitmap> {
  try {
    return await globalThis.createImageBitmap(originalBlob, {
      resizeWidth,
      resizeQuality: "high",
    });
  } catch {
    return globalThis.createImageBitmap(originalBlob);
  }
}

function mayHaveAlphaChannel(mediaType: string): boolean {
  return mediaType === "image/png" || mediaType === "image/webp" || mediaType === "image/avif";
}

function configureHighQualitySmoothing(
  ctx2d: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D,
): void {
  if ("imageSmoothingEnabled" in ctx2d) {
    ctx2d.imageSmoothingEnabled = true;
  }
  if ("imageSmoothingQuality" in ctx2d) {
    ctx2d.imageSmoothingQuality = "high";
  }
}

async function encodeOffscreenCanvas(canvas: OffscreenCanvas, mediaType: string): Promise<Blob> {
  const opaqueSource = mediaType === "image/jpeg";
  const alphaCapable = mayHaveAlphaChannel(mediaType);
  try {
    const webp = await canvas.convertToBlob({
      type: "image/webp",
      quality: THUMBNAIL_WEBP_QUALITY,
    });
    if (webp.size > 0 && (webp.type === "image/webp" || webp.type === "")) {
      return webp;
    }
    // WebKit/Safari silently returns image/png when WebP encoding is unavailable.
    // Reuse that downsampled PNG for alpha-capable sources so transparent PNGs never turn black.
    if (!opaqueSource && webp.size > 0 && webp.type === "image/png") {
      return webp;
    }
  } catch {
    // WebP encoding unsupported; fall through to format-appropriate fallback.
  }
  if (!opaqueSource) {
    try {
      const png = await canvas.convertToBlob({ type: "image/png" });
      if (png.size > 0 && (png.type === "image/png" || png.type === "")) {
        return png;
      }
    } catch {
      // Fall through below when alpha channel preservation is not required.
    }
  }
  if (alphaCapable) {
    throw new Error("Alpha-capable thumbnail encoding failed; preserving original Blob");
  }
  const jpeg = await canvas.convertToBlob({
    type: "image/jpeg",
    quality: THUMBNAIL_JPEG_QUALITY,
  });
  if (jpeg.size > 0 && (jpeg.type === "image/jpeg" || jpeg.type === "")) {
    return jpeg;
  }
  throw new Error("Thumbnail canvas conversion produced an unsupported Blob");
}

function htmlCanvasToBlob(
  canvas: HTMLCanvasElement,
  type: string,
  quality?: number,
): Promise<Blob | null> {
  return new Promise<Blob | null>((resolve) => {
    try {
      canvas.toBlob((blob) => resolve(blob), type, quality);
    } catch {
      resolve(null);
    }
  });
}

async function encodeHtmlCanvas(canvas: HTMLCanvasElement, mediaType: string): Promise<Blob> {
  const opaqueSource = mediaType === "image/jpeg";
  const alphaCapable = mayHaveAlphaChannel(mediaType);
  const webp = await htmlCanvasToBlob(canvas, "image/webp", THUMBNAIL_WEBP_QUALITY);
  if (webp !== null && webp.size > 0 && (webp.type === "image/webp" || webp.type === "")) {
    return webp;
  }
  if (!opaqueSource && webp !== null && webp.size > 0 && webp.type === "image/png") {
    return webp;
  }
  if (!opaqueSource) {
    const png = await htmlCanvasToBlob(canvas, "image/png");
    if (png !== null && png.size > 0 && (png.type === "image/png" || png.type === "")) {
      return png;
    }
  }
  if (alphaCapable) {
    throw new Error("Alpha-capable HTMLCanvasElement encoding failed; preserving original Blob");
  }
  const jpeg = await htmlCanvasToBlob(canvas, "image/jpeg", THUMBNAIL_JPEG_QUALITY);
  if (jpeg !== null && jpeg.size > 0 && (jpeg.type === "image/jpeg" || jpeg.type === "")) {
    return jpeg;
  }
  throw new Error("HTMLCanvasElement thumbnail conversion produced an unsupported Blob");
}

async function drawAndEncodeThumbnail(
  bitmap: ImageBitmap,
  outWidth: number,
  outHeight: number,
  mediaType: string,
  closeBitmap: () => void,
): Promise<Blob> {
  if (typeof globalThis.OffscreenCanvas === "function") {
    const canvas = new globalThis.OffscreenCanvas(outWidth, outHeight);
    try {
      const ctx2d = canvas.getContext("2d");
      if (ctx2d === null) throw new Error("OffscreenCanvas 2d context unavailable");
      configureHighQualitySmoothing(ctx2d);
      ctx2d.drawImage(bitmap, 0, 0, outWidth, outHeight);
      closeBitmap();
      return await encodeOffscreenCanvas(canvas, mediaType);
    } finally {
      canvas.width = 0;
      canvas.height = 0;
    }
  }
  if (typeof document !== "undefined" && typeof document.createElement === "function") {
    const canvas = document.createElement("canvas");
    canvas.width = outWidth;
    canvas.height = outHeight;
    try {
      const ctx2d = canvas.getContext("2d");
      if (ctx2d === null) throw new Error("HTMLCanvasElement 2d context unavailable");
      configureHighQualitySmoothing(ctx2d);
      ctx2d.drawImage(bitmap, 0, 0, outWidth, outHeight);
      closeBitmap();
      return await encodeHtmlCanvas(canvas, mediaType);
    } finally {
      canvas.width = 0;
      canvas.height = 0;
    }
  }
  throw new Error("No canvas implementation available");
}

/**
 * Downsample a single raster Blob safely across Chromium, Safari, and WKWebView.
 * Always closes any decoded `ImageBitmap` in `finally` and falls back to the
 * original Blob on unsupported codecs or decode/canvas failures.
 */
export async function downsampleImageBlob(
  originalBlob: Blob,
  options: ImageDownsampleOptions = {},
): Promise<PreparedImageBlob> {
  const signal = options.signal;
  if (signal?.aborted) throw createAbortError(signal);

  const mediaType = normalizeImageMediaType(options.mediaType ?? originalBlob.type);
  let naturalWidth = normalizePositiveDimension(options.knownWidth);
  let naturalHeight = normalizePositiveDimension(options.knownHeight);
  const maxLongEdgePx = options.maxLongEdgePx ?? MAX_INLINE_LONG_EDGE_PX;
  const targetMax =
    options.targetMaxEdgePx !== undefined
      ? Math.min(maxLongEdgePx, Math.max(1, Math.floor(options.targetMaxEdgePx)))
      : computeThumbnailTargetMaxEdge(options.displayWidthPx ?? 240, maxLongEdgePx);

  if (
    mediaType !== "image/svg+xml" &&
    mediaType !== "image/gif" &&
    supportsBrowserImageDownsample()
  ) {
    if (await shouldSkipDownsampleForAnimation(originalBlob, mediaType)) {
      if (signal?.aborted) throw createAbortError(signal);
      return {
        blob: originalBlob,
        isOriginal: true,
        naturalWidth,
        naturalHeight,
        decodedWidth: naturalWidth,
        decodedHeight: naturalHeight,
      };
    }
    if (signal?.aborted) throw createAbortError(signal);

    let bitmap: ImageBitmap | null = null;
    const closeBitmap = (): void => {
      if (bitmap !== null) {
        const current = bitmap;
        bitmap = null;
        current.close();
      }
    };
    try {
      if (naturalWidth === undefined || naturalHeight === undefined) {
        bitmap = await globalThis.createImageBitmap(originalBlob);
        if (signal?.aborted) {
          closeBitmap();
          throw createAbortError(signal);
        }
        naturalWidth = normalizePositiveDimension(bitmap.width);
        naturalHeight = normalizePositiveDimension(bitmap.height);
      }
      const targetSize =
        naturalWidth !== undefined && naturalHeight !== undefined
          ? computeThumbnailDimensions(naturalWidth, naturalHeight, targetMax)
          : undefined;
      if (targetSize === undefined) {
        closeBitmap();
        return {
          blob: originalBlob,
          isOriginal: true,
          naturalWidth,
          naturalHeight,
          decodedWidth: naturalWidth,
          decodedHeight: naturalHeight,
        };
      }
      if (bitmap === null) {
        bitmap = await decodeBitmapForThumbnail(originalBlob, targetSize.width);
        if (signal?.aborted) {
          closeBitmap();
          throw createAbortError(signal);
        }
      }

      let outWidth = targetSize.width;
      let outHeight = targetSize.height;
      // Guard EXIF-rotated images where decoded bitmap orientation differs from unrotated metadata.
      const bw = normalizePositiveDimension(bitmap.width);
      const bh = normalizePositiveDimension(bitmap.height);
      if (bw !== undefined && bh !== undefined) {
        const bitmapLandscape = bw > bh;
        const targetLandscape = outWidth > outHeight;
        if (bw !== bh && outWidth !== outHeight && bitmapLandscape !== targetLandscape) {
          const oriented = computeThumbnailDimensions(bw, bh, targetMax) ?? {
            width: bw,
            height: bh,
          };
          outWidth = oriented.width;
          outHeight = oriented.height;
          if (naturalWidth !== undefined && naturalHeight !== undefined) {
            const swappedW = naturalHeight;
            const swappedH = naturalWidth;
            naturalWidth = swappedW;
            naturalHeight = swappedH;
          }
        }
      }

      const thumbBlob = await drawAndEncodeThumbnail(
        bitmap,
        outWidth,
        outHeight,
        mediaType,
        closeBitmap,
      );
      if (signal?.aborted) throw createAbortError(signal);
      return {
        blob: thumbBlob,
        isOriginal: false,
        naturalWidth,
        naturalHeight,
        decodedWidth: outWidth,
        decodedHeight: outHeight,
      };
    } catch (error) {
      if (isAbortError(error) || signal?.aborted) {
        throw createAbortError(signal);
      }
      // Gracefully fall back to original bytes on any decode/canvas error.
    } finally {
      closeBitmap();
    }
  }

  return {
    blob: originalBlob,
    isOriginal: true,
    naturalWidth,
    naturalHeight,
    decodedWidth: naturalWidth,
    decodedHeight: naturalHeight,
  };
}

interface QueuedDecodeTask<T> {
  readonly run: () => Promise<T>;
  readonly rawBytes: number;
  readonly pixels: number;
  readonly signal: AbortSignal | undefined;
  readonly resolve: (value: T) => void;
  readonly reject: (reason?: unknown) => void;
  readonly onAbort?: (() => void) | undefined;
  settled: boolean;
}

interface ByteBudgetWaiter {
  readonly estimatedBytes: number;
  readonly signal: AbortSignal | undefined;
  readonly resolve: (lease: RawByteBudgetLease) => void;
  readonly reject: (reason?: unknown) => void;
  readonly onAbort?: (() => void) | undefined;
  settled: boolean;
}

/**
 * Bounded image decode scheduler enforcing:
 * - Concurrency ceiling (2 on desktop, 1 on narrow/touch mobile)
 * - Raw download/read concurrency ceiling (4 on desktop, 2 on mobile)
 * - Concurrent decoded pixel budget when dimensions are known
 * - Queued raw Blob byte budget with synchronous waiter reservation
 * - AbortSignal cancellation while queued or in-flight
 */
export class BoundedImageDecodeQueue {
  private readonly explicitMaxConcurrency: number | undefined;
  private readonly explicitMaxConcurrentDownloads: number | undefined;
  private readonly maxConcurrentPixels: number;
  private readonly maxQueuedRawBytes: number;
  private readonly decodeQueue: Array<QueuedDecodeTask<unknown>> = [];
  private readonly budgetWaiters: ByteBudgetWaiter[] = [];
  private activeCount = 0;
  private activePixels = 0;
  private activeDownloads = 0;
  private queuedRawBytes = 0;
  private reservedRawBytes = 0;

  constructor(options: BoundedImageDecodeQueueOptions = {}) {
    this.explicitMaxConcurrency =
      options.maxConcurrency !== undefined
        ? Math.max(1, Math.floor(options.maxConcurrency))
        : undefined;
    this.explicitMaxConcurrentDownloads =
      options.maxConcurrentDownloads !== undefined
        ? Math.max(1, Math.floor(options.maxConcurrentDownloads))
        : undefined;
    this.maxConcurrentPixels = Math.max(
      1,
      Math.floor(options.maxConcurrentPixels ?? DEFAULT_MAX_CONCURRENT_DECODE_PIXELS),
    );
    this.maxQueuedRawBytes = Math.max(
      1,
      Math.floor(options.maxQueuedRawBytes ?? DEFAULT_MAX_QUEUED_RAW_BYTES),
    );
  }

  private currentMaxConcurrency(): number {
    return this.explicitMaxConcurrency ?? defaultDecodeConcurrency();
  }

  private currentMaxConcurrentDownloads(): number {
    return this.explicitMaxConcurrentDownloads ?? defaultDownloadConcurrency();
  }

  stats(): DecodeQueueStats {
    return {
      activeCount: this.activeCount,
      activePixels: this.activePixels,
      activeDownloads: this.activeDownloads,
      queuedCount: this.decodeQueue.length,
      queuedRawBytes: this.queuedRawBytes,
      reservedRawBytes: this.reservedRawBytes,
      maxConcurrency: this.currentMaxConcurrency(),
      maxConcurrentDownloads: this.currentMaxConcurrentDownloads(),
    };
  }

  /**
   * Synchronously acquire raw-byte budget and a download slot when immediately available.
   * Returns `undefined` when the caller must queue via `acquireRawByteBudget`.
   */
  tryAcquireRawByteBudget(
    estimatedBytes: number,
    signal?: AbortSignal,
  ): RawByteBudgetLease | undefined {
    if (signal?.aborted) throw createAbortError(signal);
    const bytes = Math.max(1, normalizePositiveBytes(estimatedBytes) || DEFAULT_RAW_BYTE_ESTIMATE);
    if (this.budgetWaiters.length > 0 || !this.canReserveRawBytes(bytes)) {
      return undefined;
    }
    this.reservedRawBytes += bytes;
    this.activeDownloads += 1;
    return this.createRawBudgetLease(bytes);
  }

  /**
   * Gate a download/read + decode pipeline so raw Blobs cannot accumulate above
   * `maxQueuedRawBytes` or exceed `maxConcurrentDownloads`.
   * Quota is synchronously deducted at admission time (including inside `drainBudgetWaiters`)
   * and owned exclusively by the returned `RawByteBudgetLease`.
   */
  async acquireRawByteBudget(
    estimatedBytes: number,
    signal?: AbortSignal,
  ): Promise<RawByteBudgetLease> {
    const immediate = this.tryAcquireRawByteBudget(estimatedBytes, signal);
    if (immediate !== undefined) return immediate;

    const bytes = Math.max(1, normalizePositiveBytes(estimatedBytes) || DEFAULT_RAW_BYTE_ESTIMATE);
    const lease = await new Promise<RawByteBudgetLease>((resolve, reject) => {
      const waiter: ByteBudgetWaiter = {
        estimatedBytes: bytes,
        signal,
        resolve,
        reject,
        settled: false,
      };
      if (signal !== undefined) {
        const onAbort = (): void => {
          if (waiter.settled) return;
          waiter.settled = true;
          const idx = this.budgetWaiters.indexOf(waiter);
          if (idx !== -1) {
            this.budgetWaiters.splice(idx, 1);
            this.drainBudgetWaiters();
          }
          reject(createAbortError(signal));
        };
        (waiter as { onAbort?: () => void }).onAbort = onAbort;
        signal.addEventListener("abort", onAbort, { once: true });
      }
      this.budgetWaiters.push(waiter);
    });

    if (signal?.aborted) {
      lease.release();
      throw createAbortError(signal);
    }
    return lease;
  }

  /**
   * Run an async download/read + decode pipeline under a `RawByteBudgetLease`.
   * Starts synchronously when budget is immediately available so uncontended callers
   * incur no extra microtask hop, and always releases the lease on settlement or error.
   */
  runWithRawByteBudget<T>(
    estimatedBytes: number,
    signal: AbortSignal | undefined,
    fn: (lease: RawByteBudgetLease) => Promise<T>,
  ): Promise<T> {
    let syncLease: RawByteBudgetLease | undefined;
    try {
      syncLease = this.tryAcquireRawByteBudget(estimatedBytes, signal);
    } catch (error) {
      return Promise.reject(error);
    }
    if (syncLease !== undefined) {
      const lease = syncLease;
      try {
        return Promise.resolve(fn(lease)).finally(() => {
          lease.release();
        });
      } catch (error) {
        lease.release();
        return Promise.reject(error);
      }
    }
    return this.acquireRawByteBudget(estimatedBytes, signal).then((lease) => {
      try {
        return Promise.resolve(fn(lease)).finally(() => {
          lease.release();
        });
      } catch (error) {
        lease.release();
        throw error;
      }
    });
  }

  /** Schedule a decode task under concurrency, pixel, and queued raw-byte limits. */
  schedule<T>(
    run: () => Promise<T>,
    options: {
      readonly rawBytes?: number | undefined;
      readonly width?: number | undefined;
      readonly height?: number | undefined;
      readonly signal?: AbortSignal | undefined;
    } = {},
  ): Promise<T> {
    const signal = options.signal;
    if (signal?.aborted) {
      return Promise.reject(createAbortError(signal));
    }
    const rawBytes = normalizePositiveBytes(options.rawBytes);
    const w = normalizePositiveDimension(options.width);
    const h = normalizePositiveDimension(options.height);
    const pixels = w !== undefined && h !== undefined ? w * h : 0;

    return new Promise<T>((resolve, reject) => {
      const task: QueuedDecodeTask<T> = {
        run,
        rawBytes,
        pixels,
        signal,
        resolve,
        reject,
        settled: false,
      };
      if (signal !== undefined) {
        const onAbort = (): void => {
          if (task.settled) return;
          const idx = this.decodeQueue.indexOf(task as QueuedDecodeTask<unknown>);
          if (idx !== -1) {
            task.settled = true;
            this.decodeQueue.splice(idx, 1);
            this.queuedRawBytes = Math.max(0, this.queuedRawBytes - task.rawBytes);
            this.drainBudgetWaiters();
            reject(createAbortError(signal));
          }
        };
        (task as { onAbort?: () => void }).onAbort = onAbort;
        signal.addEventListener("abort", onAbort, { once: true });
      }
      this.decodeQueue.push(task as QueuedDecodeTask<unknown>);
      this.queuedRawBytes += rawBytes;
      this.pump();
    });
  }

  /** Convenience helper: downsample a Blob through this bounded decode queue. */
  downsample(blob: Blob, options: ImageDownsampleOptions = {}): Promise<PreparedImageBlob> {
    return this.schedule(() => downsampleImageBlob(blob, options), {
      rawBytes: options.rawBytesBudgeted ? 0 : blob.size,
      width: options.knownWidth,
      height: options.knownHeight,
      signal: options.signal,
    });
  }

  private createRawBudgetLease(initialBytes: number): RawByteBudgetLease {
    let accountedBytes = initialBytes;
    let released = false;
    return {
      adjust: (actualBytes: number) => {
        if (released) return;
        const normalized = normalizePositiveBytes(actualBytes);
        if (normalized <= 0 || normalized === accountedBytes) return;
        const previousBytes = accountedBytes;
        this.reservedRawBytes = Math.max(0, this.reservedRawBytes - previousBytes + normalized);
        accountedBytes = normalized;
        if (normalized < previousBytes) {
          this.drainBudgetWaiters();
        }
      },
      release: () => {
        if (released) return;
        released = true;
        this.reservedRawBytes = Math.max(0, this.reservedRawBytes - accountedBytes);
        this.activeDownloads = Math.max(0, this.activeDownloads - 1);
        this.drainBudgetWaiters();
      },
    };
  }

  private canReserveRawBytes(bytes: number): boolean {
    if (this.activeDownloads >= this.currentMaxConcurrentDownloads()) return false;
    const inFlightRaw = this.queuedRawBytes + this.reservedRawBytes;
    if (inFlightRaw === 0 && this.activeCount === 0 && this.activeDownloads === 0) return true;
    return inFlightRaw + bytes <= this.maxQueuedRawBytes;
  }

  private drainBudgetWaiters(): void {
    while (this.budgetWaiters.length > 0) {
      const next = this.budgetWaiters[0]!;
      if (next.settled) {
        this.budgetWaiters.shift();
        continue;
      }
      if (next.signal?.aborted) {
        this.budgetWaiters.shift();
        next.settled = true;
        if (next.onAbort !== undefined) {
          next.signal.removeEventListener("abort", next.onAbort);
        }
        next.reject(createAbortError(next.signal));
        continue;
      }
      if (!this.canReserveRawBytes(next.estimatedBytes)) break;
      this.budgetWaiters.shift();
      next.settled = true;
      if (next.signal !== undefined && next.onAbort !== undefined) {
        next.signal.removeEventListener("abort", next.onAbort);
      }
      this.reservedRawBytes += next.estimatedBytes;
      this.activeDownloads += 1;
      const lease = this.createRawBudgetLease(next.estimatedBytes);
      next.resolve(lease);
    }
  }

  private canStartDecode(pixels: number): boolean {
    const limit = this.currentMaxConcurrency();
    if (this.activeCount >= limit) return false;
    if (this.activeCount === 0) return true;
    if (pixels <= 0) return true;
    return this.activePixels + pixels <= this.maxConcurrentPixels;
  }

  private pump(): void {
    const limit = this.currentMaxConcurrency();
    while (this.activeCount < limit && this.decodeQueue.length > 0) {
      // Find the first runnable task (always FIFO when pixel budget permits).
      const index = this.decodeQueue.findIndex((task) => this.canStartDecode(task.pixels));
      if (index === -1) break;
      const [task] = this.decodeQueue.splice(index, 1);
      if (task === undefined) break;
      this.queuedRawBytes = Math.max(0, this.queuedRawBytes - task.rawBytes);
      this.drainBudgetWaiters();

      if (task.signal !== undefined && task.onAbort !== undefined) {
        task.signal.removeEventListener("abort", task.onAbort);
      }
      if (task.settled) continue;
      if (task.signal?.aborted) {
        task.settled = true;
        task.reject(createAbortError(task.signal));
        continue;
      }

      this.activeCount += 1;
      this.activePixels += task.pixels;
      let runPromise: Promise<unknown>;
      try {
        runPromise = Promise.resolve(task.run());
      } catch (error) {
        runPromise = Promise.reject(error);
      }
      void runPromise
        .then(
          (result) => {
            if (!task.settled) {
              task.settled = true;
              if (task.signal?.aborted) {
                task.reject(createAbortError(task.signal));
              } else {
                task.resolve(result);
              }
            }
          },
          (error: unknown) => {
            if (!task.settled) {
              task.settled = true;
              task.reject(error);
            }
          },
        )
        .finally(() => {
          this.activeCount = Math.max(0, this.activeCount - 1);
          this.activePixels = Math.max(0, this.activePixels - task.pixels);
          this.pump();
          this.drainBudgetWaiters();
        });
    }
  }
}

export const sharedImageDecodeQueue = new BoundedImageDecodeQueue();
