/** Canvas pixel probing, composite PNG export, clipboard write, and file download helpers. */
import {
  renderAnnotationItem,
  renderScaledMosaicStroke,
  scaleAnnotationItem,
  type AnnotationItem,
} from "./image-annotator-core.ts";

/** Cap exported longest edge to guard against browser canvas OOM on ultra-high-res photos. */
export const MAX_ANNOTATOR_EXPORT_EDGE = 4096;

/** Upper longest-edge cap for tall or wide screenshots that still fit within the 4096x4096 pixel budget. */
export const MAX_ANNOTATOR_LONG_EXPORT_EDGE = 16384;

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
  const pixelBudget = MAX_ANNOTATOR_EXPORT_EDGE * MAX_ANNOTATOR_EXPORT_EDGE;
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

/** Upper bound for anonymous CORS image reload during export so commit locks never hang forever. */
const CORS_RELOAD_TIMEOUT_MS = 15_000;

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

export function downloadPngBlob(blob: Blob, filename: string, doc: Document): void {
  const url = URL.createObjectURL(blob);
  const anchor = doc.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  doc.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 4000);
}

export async function exportCompositePng(options: {
  readonly img: HTMLImageElement;
  readonly fallbackSrc: string;
  readonly readableSource: HTMLImageElement | null;
  readonly items: readonly AnnotationItem[];
  readonly onCorsImageLoaded?: (corsImage: HTMLImageElement) => void;
  readonly maxExportEdge?: number;
}): Promise<{ readonly blob: Blob; readonly width: number; readonly height: number }> {
  const { img, fallbackSrc, readableSource, items, onCorsImageLoaded } = options;
  const natW = img.naturalWidth;
  const natH = img.naturalHeight;
  const {
    width: outW,
    height: outH,
    scale,
  } = resolveAnnotatorExportDimensions(natW, natH, options.maxExportEdge);
  const scaledItems =
    scale < 1 ? items.map((item) => scaleAnnotationItem(item, outW / natW, outH / natH)) : items;

  const hasMosaic = items.some((item) => item.type === "mosaic");

  const drawFrom = (
    sourceImg: HTMLImageElement,
  ): Promise<{ blob: Blob; width: number; height: number }> =>
    new Promise((resolve, reject) => {
      try {
        const out = document.createElement("canvas");
        out.width = outW;
        out.height = outH;
        const ctx = out.getContext("2d", { willReadFrequently: true });
        if (ctx === null) {
          reject(new Error("Canvas 2D context unavailable"));
          return;
        }
        ctx.drawImage(sourceImg, 0, 0, outW, outH);
        let sourceData: ImageData | null = null;
        if (hasMosaic) {
          // Propagate SecurityError / pixel-read failure rather than silently exporting unredacted pixels.
          sourceData = ctx.getImageData(0, 0, outW, outH);
        }
        for (let i = 0; i < items.length; i += 1) {
          const original = items[i]!;
          if (scale < 1 && original.type === "mosaic" && sourceData !== null) {
            renderScaledMosaicStroke(ctx, original, sourceData, natW, natH, outW, outH);
          } else {
            renderAnnotationItem(ctx, scaledItems[i]!, sourceData, outW, outH);
          }
        }
        out.toBlob((blob) => {
          if (blob === null) reject(new Error("PNG export returned empty blob"));
          else resolve({ blob, width: outW, height: outH });
        }, "image/png");
      } catch (error) {
        reject(error);
      }
    });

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
