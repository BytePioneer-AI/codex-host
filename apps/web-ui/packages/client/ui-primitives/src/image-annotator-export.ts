/** Canvas pixel probing, composite PNG export, clipboard write, and file download helpers. */
import {
  renderAnnotationItem,
  renderScaledMosaicStroke,
  scaleAnnotationItem,
  type AnnotationItem,
} from "./image-annotator-core.ts";
import { saveExportedBlob, type SaveExportedBlobOutcome } from "./mobile-download-bridge.ts";

/** Cap exported longest edge to guard against browser canvas OOM on ultra-high-res photos. */
export const MAX_ANNOTATOR_EXPORT_EDGE = 4096;

/** Upper longest-edge cap for tall or wide screenshots that still fit within the 4096x4096 pixel budget. */
export const MAX_ANNOTATOR_LONG_EXPORT_EDGE = 16384;

/**
 * Pixel-area budget (~6.6 MP) for composer-bound annotated exports:
 * preserves 1:1 native clarity on 2K/3K displays and tall UI screenshots (e.g. 2560x1440,
 * 3072x1920, 1440x4500) while gently scaling 4K/6K photos to keep LLM vision token load bounded.
 */
export const COMPOSER_ANNOTATOR_PIXEL_BUDGET = 6_600_000;

/** Upper longest-edge cap for composer-bound tall/wide screenshots. */
export const COMPOSER_ANNOTATOR_MAX_LONG_EDGE = 8192;

/**
 * Soft byte threshold for composer-bound lossless PNG exports.
 * Normal UI screenshots stay crisp lossless PNG; only dense noisy photos/renders exceeding
 * this limit re-encode the already-drawn canvas to high-clarity JPEG/WebP to stay fast and
 * well within Desktop RPC upload caps.
 */
export const COMPOSER_PNG_SOFT_LIMIT_BYTES = 4 * 1024 * 1024;
const COMPOSER_JPEG_QUALITY = 0.94;
const COMPOSER_WEBP_QUALITY = 0.94;

export type AnnotatorExportProfile = "archive" | "composer";

const preOptimizedImageFiles = new WeakSet<File>();

/** Mark a File as already sized and encoded by the annotator so upload pipelines skip redundant re-encoding. */
export function markPreOptimizedImageFile<T extends File>(file: T): T {
  preOptimizedImageFiles.add(file);
  return file;
}

/** Whether a File was already sized and encoded by the annotator for direct upload. */
export function isPreOptimizedImageFile(file: File): boolean {
  return preOptimizedImageFiles.has(file);
}

/**
 * Compute crisp export dimensions while keeping total pixels within the browser canvas safety budget.
 * Tall/wide screenshots whose total pixel count stays within `MAX_ANNOTATOR_EXPORT_EDGE^2` and whose
 * longest edge does not exceed `MAX_ANNOTATOR_LONG_EXPORT_EDGE` export at native 1:1 resolution.
 */
export function resolveAnnotatorExportDimensions(
  natW: number,
  natH: number,
  maxExportEdge?: number,
): { readonly width: number; readonly height: number; readonly scale: number } {
  const longest = Math.max(natW, natH);
  const shortest = Math.max(1, Math.min(natW, natH));
  const pixelBudget = MAX_ANNOTATOR_EXPORT_EDGE * MAX_ANNOTATOR_EXPORT_EDGE;
  if (
    maxExportEdge === undefined &&
    longest <= MAX_ANNOTATOR_LONG_EXPORT_EDGE &&
    natW * natH > pixelBudget &&
    longest / shortest >= 2.2
  ) {
    const scale = Math.sqrt(pixelBudget / (natW * natH));
    return {
      width: Math.max(1, Math.round(natW * scale)),
      height: Math.max(1, Math.round(natH * scale)),
      scale,
    };
  }
  const maxEdge =
    maxExportEdge ??
    (longest <= MAX_ANNOTATOR_LONG_EXPORT_EDGE && natW * natH <= pixelBudget
      ? Math.max(MAX_ANNOTATOR_EXPORT_EDGE, longest)
      : MAX_ANNOTATOR_EXPORT_EDGE);
  const scale = longest > maxEdge ? maxEdge / longest : 1;
  return {
    width: Math.max(1, Math.round(natW * scale)),
    height: Math.max(1, Math.round(natH * scale)),
    scale,
  };
}

/**
 * Compute balanced high-clarity export dimensions for composer insertion/replacement.
 * Uses a pixel-area budget instead of a flat 2048px longest-edge cap so 2K/3K UI screenshots
 * and tall mobile/page captures retain readable native resolution without blowing up vision context.
 */
export function resolveComposerAnnotatorDimensions(
  natW: number,
  natH: number,
): { readonly width: number; readonly height: number; readonly scale: number } {
  const safeW = Math.max(1, natW);
  const safeH = Math.max(1, natH);
  const longest = Math.max(safeW, safeH);
  const pixels = safeW * safeH;
  let scale = 1;
  if (longest > COMPOSER_ANNOTATOR_MAX_LONG_EDGE) {
    scale = Math.min(scale, COMPOSER_ANNOTATOR_MAX_LONG_EDGE / longest);
  }
  if (pixels > COMPOSER_ANNOTATOR_PIXEL_BUDGET) {
    scale = Math.min(scale, Math.sqrt(COMPOSER_ANNOTATOR_PIXEL_BUDGET / pixels));
  }
  return {
    width: Math.max(1, Math.round(safeW * scale)),
    height: Math.max(1, Math.round(safeH * scale)),
    scale,
  };
}

/** Upper bound for anonymous CORS image reload during export so commit locks never hang forever. */
const CORS_RELOAD_TIMEOUT_MS = 15_000;

/** Total deadline covering both `ensureOriginalReady()` and subsequent full-res `Image` decode. */
export const ORIGINAL_READY_TIMEOUT_MS = 8_000;

/** Thrown when an in-flight export is invalidated by navigation, image change, or unmount. */
export class ExportCancelledError extends Error {
  constructor() {
    super("EXPORT_CANCELLED");
    this.name = "ExportCancelledError";
  }
}

function raceWithTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T | null> {
  if (timeoutMs <= 0) {
    void promise.catch(() => undefined);
    return Promise.resolve(null);
  }
  return new Promise<T | null>((resolve, reject) => {
    let settled = false;
    const timer = globalThis.setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve(null);
    }, timeoutMs);
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        globalThis.clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        globalThis.clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function loadOriginalImageElement(
  url: string,
  timeoutMs: number,
): Promise<HTMLImageElement | null> {
  if (timeoutMs <= 0) return Promise.resolve(null);
  return new Promise<HTMLImageElement | null>((resolve) => {
    const loader = new Image();
    const cleanup = () => {
      globalThis.clearTimeout(timer);
      loader.onload = null;
      loader.onerror = null;
    };
    const timer = globalThis.setTimeout(() => {
      cleanup();
      resolve(null);
    }, timeoutMs);
    loader.onload = () => {
      cleanup();
      resolve(loader.naturalWidth > 0 && loader.naturalHeight > 0 ? loader : null);
    };
    loader.onerror = () => {
      cleanup();
      resolve(null);
    };
    loader.src = url;
  });
}

export interface ResolveOriginalExportSourceOptions {
  readonly initialImg: HTMLImageElement;
  readonly initialSrc: string;
  readonly getCurrentImg: () => HTMLImageElement | null;
  readonly isStillActive: () => boolean;
  readonly ensureOriginalReady?: (() => Promise<string | null>) | undefined;
  readonly timeoutMs?: number | undefined;
  readonly loadImage?:
    ((url: string, timeoutMs: number) => Promise<HTMLImageElement | null>) | undefined;
}

/**
 * Resolve the image element and fallback URL to export, bounding both `ensureOriginalReady()` and
 * original-image decode under one shared timeout while aborting stale exports if the lightbox
 * unmounted or switched to a different image while awaiting.
 */
export async function resolveOriginalExportSource(
  options: ResolveOriginalExportSourceOptions,
): Promise<{ readonly img: HTMLImageElement; readonly fallbackSrc: string }> {
  const {
    initialImg,
    initialSrc,
    getCurrentImg,
    isStillActive,
    ensureOriginalReady,
    timeoutMs = ORIGINAL_READY_TIMEOUT_MS,
    loadImage = loadOriginalImageElement,
  } = options;
  const expectedSrc = initialImg.currentSrc || initialImg.src || initialSrc;
  const assertStillActive = () => {
    if (!isStillActive()) throw new ExportCancelledError();
  };

  assertStillActive();
  if (ensureOriginalReady === undefined) {
    return { img: initialImg, fallbackSrc: initialSrc };
  }

  const deadline = Date.now() + Math.max(0, timeoutMs);
  let originalUrl: string | null = null;
  try {
    originalUrl = await raceWithTimeout(ensureOriginalReady(), Math.max(0, timeoutMs));
  } catch {
    originalUrl = null;
  }
  assertStillActive();

  if (originalUrl !== null && originalUrl !== "") {
    const currentImg = getCurrentImg() ?? initialImg;
    const currentSrc = currentImg.currentSrc || currentImg.src || initialSrc;
    if (
      originalUrl === currentSrc &&
      currentImg.complete &&
      currentImg.naturalWidth > 0 &&
      currentImg.naturalHeight > 0
    ) {
      return { img: currentImg, fallbackSrc: originalUrl };
    }
    const remainingMs = Math.max(0, deadline - Date.now());
    if (remainingMs > 0) {
      const loadedOriginal = await loadImage(originalUrl, remainingMs);
      assertStillActive();
      if (loadedOriginal !== null) {
        return { img: loadedOriginal, fallbackSrc: originalUrl };
      }
    }
  }

  assertStillActive();
  const fallbackImg = getCurrentImg() ?? initialImg;
  const fallbackCurrentSrc = fallbackImg.currentSrc || fallbackImg.src || initialSrc;
  if (fallbackCurrentSrc !== expectedSrc) {
    throw new ExportCancelledError();
  }
  return { img: fallbackImg, fallbackSrc: initialSrc };
}

/**
 * Cheaply probe whether `sourceImg` allows canvas pixel reads using a 1x1 offscreen canvas
 * so opening a large image in the lightbox never allocates a full-resolution RGBA buffer.
 */
export function probeImagePixelReadable(sourceImg: HTMLImageElement): boolean {
  try {
    const probe = document.createElement("canvas");
    probe.width = 1;
    probe.height = 1;
    const ctx = probe.getContext("2d", { willReadFrequently: true });
    if (ctx === null) return false;
    ctx.drawImage(sourceImg, 0, 0, 1, 1);
    ctx.getImageData(0, 0, 1, 1);
    return true;
  } catch {
    return false;
  }
}

/** Read full natural-resolution RGBA pixels (only invoked lazily when the Mosaic tool is used). */
export function readImagePixels(
  sourceImg: HTMLImageElement,
  natW: number,
  natH: number,
): ImageData | null {
  try {
    const offscreen = document.createElement("canvas");
    offscreen.width = natW;
    offscreen.height = natH;
    const ctx = offscreen.getContext("2d", { willReadFrequently: true });
    if (ctx === null) return null;
    ctx.drawImage(sourceImg, 0, 0, natW, natH);
    return ctx.getImageData(0, 0, natW, natH);
  } catch {
    return null;
  }
}

export async function copyPngPromiseToClipboard(blobPromise: Promise<Blob>): Promise<boolean> {
  if (
    typeof navigator === "undefined" ||
    !navigator.clipboard ||
    typeof ClipboardItem === "undefined"
  ) {
    // Ensure caller still observes rejection if encoding itself failed.
    await blobPromise;
    return false;
  }
  try {
    // Pass the PNG Blob Promise synchronously inside the user gesture so Safari/WebKit
    // preserves clipboard activation across async canvas encoding.
    await navigator.clipboard.write([new ClipboardItem({ "image/png": blobPromise })]);
    return true;
  } catch (writeError) {
    // Rethrow underlying encoding/CORS errors so the caller surfaces the real export error.
    const blob = await blobPromise;
    try {
      await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
      return true;
    } catch {
      void writeError;
      return false;
    }
  }
}

export async function downloadPngBlob(
  blob: Blob,
  filename: string,
  doc: Document,
): Promise<SaveExportedBlobOutcome> {
  return saveExportedBlob(
    { blob, fileName: filename, mimeType: "image/png" },
    { doc, targetWindow: doc.defaultView ?? undefined },
  );
}

type ExportCanvasSurface = OffscreenCanvas | HTMLCanvasElement;

function createExportCanvas(
  width: number,
  height: number,
  willReadFrequently: boolean,
): {
  readonly canvas: ExportCanvasSurface;
  readonly ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
} {
  if (
    typeof OffscreenCanvas === "function" &&
    typeof OffscreenCanvas.prototype.convertToBlob === "function"
  ) {
    const canvas = new OffscreenCanvas(width, height);
    const ctx = willReadFrequently
      ? canvas.getContext("2d", { willReadFrequently: true })
      : canvas.getContext("2d");
    return { canvas, ctx };
  }
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = willReadFrequently
    ? canvas.getContext("2d", { willReadFrequently: true })
    : canvas.getContext("2d");
  return { canvas, ctx };
}

async function encodeExportCanvas(
  canvas: ExportCanvasSurface,
  type: string,
  quality?: number,
): Promise<Blob | null> {
  if ("convertToBlob" in canvas && typeof canvas.convertToBlob === "function") {
    try {
      return await canvas.convertToBlob(quality === undefined ? { type } : { type, quality });
    } catch {
      return null;
    }
  }
  const htmlCanvas = canvas as HTMLCanvasElement;
  return new Promise<Blob | null>((resolve) => {
    try {
      htmlCanvas.toBlob((blob) => resolve(blob), type, quality);
    } catch {
      resolve(null);
    }
  });
}

/**
 * Cheaply check whether an exported canvas is opaque by downsampling onto a tiny 64x64 surface
 * so dense 4K photo exports can take the fast JPEG path without full-res GPU readback.
 */
function isExportCanvasOpaque(canvas: ExportCanvasSurface): boolean {
  try {
    const probeW = 64;
    const probeH = 64;
    const { canvas: probe, ctx } = createExportCanvas(probeW, probeH, true);
    if (ctx === null) return false;
    try {
      ctx.clearRect(0, 0, probeW, probeH);
      ctx.drawImage(canvas, 0, 0, probeW, probeH);
      const data = ctx.getImageData(0, 0, probeW, probeH).data;
      for (let i = 3; i < data.length; i += 4) {
        if ((data[i] ?? 255) < 252) return false;
      }
      return true;
    } finally {
      probe.width = 0;
      probe.height = 0;
    }
  } catch {
    return false;
  }
}

export async function exportCompositePng(options: {
  readonly img: HTMLImageElement;
  readonly fallbackSrc: string;
  readonly readableSource: HTMLImageElement | null;
  readonly items: readonly AnnotationItem[];
  readonly onCorsImageLoaded?: (corsImage: HTMLImageElement) => void;
  readonly maxExportEdge?: number;
  readonly profile?: AnnotatorExportProfile;
  readonly pngSoftLimitBytes?: number;
}): Promise<{
  readonly blob: Blob;
  readonly width: number;
  readonly height: number;
  readonly mimeType: string;
}> {
  const {
    img,
    fallbackSrc,
    readableSource,
    items,
    onCorsImageLoaded,
    profile = "archive",
    pngSoftLimitBytes = COMPOSER_PNG_SOFT_LIMIT_BYTES,
  } = options;
  const natW = img.naturalWidth;
  const natH = img.naturalHeight;
  const {
    width: outW,
    height: outH,
    scale,
  } = profile === "composer" && options.maxExportEdge === undefined
    ? resolveComposerAnnotatorDimensions(natW, natH)
    : resolveAnnotatorExportDimensions(natW, natH, options.maxExportEdge);
  const scaledItems =
    scale < 1 ? items.map((item) => scaleAnnotationItem(item, outW / natW, outH / natH)) : items;

  const hasMosaic = items.some((item) => item.type === "mosaic");

  const drawFrom = async (
    sourceImg: HTMLImageElement,
  ): Promise<{ blob: Blob; width: number; height: number; mimeType: string }> => {
    const { canvas: out, ctx } = createExportCanvas(outW, outH, hasMosaic);
    if (ctx === null) {
      out.width = 0;
      out.height = 0;
      throw new Error("Canvas 2D context unavailable");
    }
    try {
      ctx.imageSmoothingEnabled = true;
      if ("imageSmoothingQuality" in ctx) {
        ctx.imageSmoothingQuality = "high";
      }
      ctx.drawImage(sourceImg, 0, 0, outW, outH);
      let sourceData: ImageData | null = null;
      if (hasMosaic) {
        // Propagate SecurityError / pixel-read failure rather than silently exporting unredacted pixels.
        sourceData = ctx.getImageData(0, 0, outW, outH);
      }
      const drawCtx = ctx as unknown as CanvasRenderingContext2D;
      for (let i = 0; i < items.length; i += 1) {
        const original = items[i]!;
        if (scale < 1 && original.type === "mosaic" && sourceData !== null) {
          renderScaledMosaicStroke(drawCtx, original, sourceData, natW, natH, outW, outH);
        } else {
          renderAnnotationItem(drawCtx, scaledItems[i]!, sourceData, outW, outH);
        }
      }
      const pngBlob = await encodeExportCanvas(out, "image/png");
      if (pngBlob === null || pngBlob.size === 0) {
        throw new Error("PNG export returned empty blob");
      }
      if (profile === "composer" && pngBlob.size > pngSoftLimitBytes) {
        if (isExportCanvasOpaque(out)) {
          const jpegBlob = await encodeExportCanvas(out, "image/jpeg", COMPOSER_JPEG_QUALITY);
          if (
            jpegBlob !== null &&
            jpegBlob.type === "image/jpeg" &&
            jpegBlob.size > 0 &&
            jpegBlob.size < pngBlob.size
          ) {
            return { blob: jpegBlob, width: outW, height: outH, mimeType: "image/jpeg" };
          }
        } else {
          const webpBlob = await encodeExportCanvas(out, "image/webp", COMPOSER_WEBP_QUALITY);
          if (
            webpBlob !== null &&
            webpBlob.type === "image/webp" &&
            webpBlob.size > 0 &&
            webpBlob.size < pngBlob.size
          ) {
            return { blob: webpBlob, width: outW, height: outH, mimeType: "image/webp" };
          }
        }
      }
      return { blob: pngBlob, width: outW, height: outH, mimeType: "image/png" };
    } finally {
      out.width = 0;
      out.height = 0;
    }
  };

  const preferredSource = readableSource ?? img;
  try {
    return await drawFrom(preferredSource);
  } catch (firstError) {
    const candidateSrc = img.currentSrc || fallbackSrc;
    if (/^(?:data|blob):/iu.test(candidateSrc)) throw firstError;
    const corsImage = await new Promise<HTMLImageElement>((resolve, reject) => {
      const reloaded = new Image();
      reloaded.crossOrigin = "anonymous";
      const cleanup = () => {
        window.clearTimeout(timer);
        reloaded.onload = null;
        reloaded.onerror = null;
      };
      const timer = window.setTimeout(() => {
        cleanup();
        reject(firstError);
      }, CORS_RELOAD_TIMEOUT_MS);
      reloaded.onload = () => {
        cleanup();
        resolve(reloaded);
      };
      reloaded.onerror = () => {
        cleanup();
        reject(firstError);
      };
      reloaded.src = candidateSrc;
    });
    onCorsImageLoaded?.(corsImage);
    return drawFrom(corsImage);
  }
}
