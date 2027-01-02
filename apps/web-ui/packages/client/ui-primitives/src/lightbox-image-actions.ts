/**
 * Lightweight original-image download and clipboard copy helpers for ImageLightbox.
 * Kept strictly independent of `ImageAnnotator.tsx` so opening a preview or using
 * first-layer download/copy never loads the lazy annotation bundle.
 */
import {
  saveExportedBlob,
  type SaveBlobDownloadRequest,
  type SaveExportedBlobOutcome,
} from "./mobile-download-bridge.ts";

/** Custom DOM event dispatched by the desktop shell when native context menu Copy/Save targets a lightbox image. */
export const LIGHTBOX_IMAGE_CONTEXT_ACTION_EVENT = "codexhost:lightbox-image-context-action";

/** Resolution communicated back to the desktop shell for a native image context-menu Copy/Save click. */
export type LightboxImageContextActionOutcome = "handled" | "cancel" | "fallback";

export interface LightboxImageContextActionDetail {
  readonly action: "copy" | "save";
  readonly srcUrl?: string | undefined;
  readonly x?: number | undefined;
  readonly y?: number | undefined;
  outcome?: LightboxImageContextActionOutcome | undefined;
}

/** Thrown when an in-flight preview download or copy is invalidated by navigation or dismissal. */
export class LightboxActionCancelledError extends Error {
  constructor() {
    super("LIGHTBOX_ACTION_CANCELLED");
    this.name = "LightboxActionCancelledError";
  }
}

export type LightboxActionFailureKind =
  "original-load-failed" | "cors" | "clipboard-unsupported" | "clipboard-denied" | "failed";

/** Typed failure surfaced by preview original-image download or clipboard copy actions. */
export class LightboxImageActionError extends Error {
  readonly kind: LightboxActionFailureKind;

  constructor(kind: LightboxActionFailureKind, message?: string) {
    super(message ?? kind);
    this.name = "LightboxImageActionError";
    this.kind = kind;
  }
}

const MIME_TO_EXT: Readonly<Record<string, string>> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/avif": "avif",
  "image/bmp": "bmp",
  "image/svg+xml": "svg",
  "image/x-icon": "ico",
  "image/vnd.microsoft.icon": "ico",
};

const EXT_TO_MIME: Readonly<Record<string, string>> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  avif: "image/avif",
  bmp: "image/bmp",
  svg: "image/svg+xml",
  ico: "image/x-icon",
};

const KNOWN_IMAGE_EXTENSIONS = new Set(Object.keys(EXT_TO_MIME));

function normalizeMimeType(raw: string | undefined | null): string {
  if (typeof raw !== "string") return "";
  return raw.split(";")[0]?.trim().toLowerCase() ?? "";
}

/** True when `rawUrl` is an HTTP(S) URL whose origin differs from `baseHref`. */
export function isCrossOriginHttpUrl(
  rawUrl: string,
  baseHref: string | undefined = typeof window === "undefined" ? undefined : window.location?.href,
): boolean {
  if (!rawUrl || /^(?:blob|data):/iu.test(rawUrl)) return false;
  try {
    const parsed = baseHref ? new URL(rawUrl, baseHref) : new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    if (!baseHref) return false;
    const base = new URL(baseHref);
    if (base.protocol !== "http:" && base.protocol !== "https:") return false;
    return parsed.origin !== base.origin;
  } catch {
    return false;
  }
}

function normalizeContextImageUrl(
  raw: string | undefined | null,
  baseHref: string | undefined = typeof window === "undefined" ? undefined : window.location?.href,
): string {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (trimmed === "") return "";
  if (/^(?:blob|data):/iu.test(trimmed)) return trimmed;
  try {
    return (baseHref ? new URL(trimmed, baseHref) : new URL(trimmed)).href;
  } catch {
    return trimmed;
  }
}

/** True when two URLs refer to the same context-menu target image. */
export function sameContextImageUrl(
  a: string | undefined | null,
  b: string | undefined | null,
  baseHref?: string | undefined,
): boolean {
  const normA = normalizeContextImageUrl(a, baseHref);
  const normB = normalizeContextImageUrl(b, baseHref);
  return normA !== "" && normA === normB;
}

export type ActiveLightboxContextActionHandler = (
  detail: LightboxImageContextActionDetail,
  recorded: { readonly overlayKey: string | number | null; readonly srcUrl: string },
) => LightboxImageContextActionOutcome;

interface RecordedLightboxContextMenu {
  readonly ownerId: number;
  readonly overlayKey: string | number | null;
  readonly srcUrl: string;
  valid: boolean;
}

let nextLightboxContextOwnerId = 1;
let lastLightboxContextMenu: RecordedLightboxContextMenu | null = null;
const activeLightboxContextOwners = new Map<number, ActiveLightboxContextActionHandler>();
let lightboxContextListenersAttached = false;

function isVisibleLightboxImageElement(target: EventTarget | null): target is HTMLImageElement {
  return (
    target instanceof HTMLImageElement &&
    !target.hidden &&
    target.hasAttribute("data-lightbox-image") &&
    target.closest('[role="dialog"]:not([data-leaving="true"])') !== null
  );
}

function onGlobalLightboxContextMenuCapture(event: MouseEvent): void {
  const deepest =
    typeof event.composedPath === "function"
      ? (event.composedPath()[0] ?? event.target)
      : event.target;
  if (!isVisibleLightboxImageElement(deepest)) {
    clearLightboxContextMenu();
  }
}

function onGlobalLightboxMouseDownCapture(event: MouseEvent): void {
  if (event.button !== 2) {
    invalidateLightboxContextMenu();
  }
}

function onGlobalLightboxContextAction(rawEvent: Event): void {
  if (!(rawEvent instanceof CustomEvent)) return;
  const detail = rawEvent.detail as LightboxImageContextActionDetail | null | undefined;
  if (detail === null || detail === undefined) return;
  if (detail.action !== "copy" && detail.action !== "save") return;

  const record = lastLightboxContextMenu;
  if (record === null) {
    detail.outcome = "fallback";
    return;
  }

  const matchesRecordUrl =
    detail.srcUrl === undefined || sameContextImageUrl(detail.srcUrl, record.srcUrl);
  if (!matchesRecordUrl) {
    clearLightboxContextMenu();
    detail.outcome = "fallback";
    return;
  }

  if (!record.valid) {
    // Menu belonged to a lightbox image whose session/slide/tool is no longer valid — cancel instead of falling back.
    detail.outcome = "cancel";
    return;
  }

  // Consume once so any stale replay of the same menu is cancelled rather than falling back natively.
  record.valid = false;
  const handler = activeLightboxContextOwners.get(record.ownerId);
  if (handler === undefined) {
    detail.outcome = "cancel";
    return;
  }

  const outcome = handler(detail, { overlayKey: record.overlayKey, srcUrl: record.srcUrl });
  detail.outcome = outcome;
  if (outcome === "handled") {
    rawEvent.preventDefault();
  }
}

function syncLightboxContextListeners(): void {
  if (typeof window === "undefined") return;
  const shouldAttach = activeLightboxContextOwners.size > 0 || lastLightboxContextMenu !== null;
  if (shouldAttach && !lightboxContextListenersAttached) {
    lightboxContextListenersAttached = true;
    window.addEventListener("contextmenu", onGlobalLightboxContextMenuCapture, true);
    window.addEventListener("mousedown", onGlobalLightboxMouseDownCapture, true);
    window.addEventListener(LIGHTBOX_IMAGE_CONTEXT_ACTION_EVENT, onGlobalLightboxContextAction);
  } else if (!shouldAttach && lightboxContextListenersAttached) {
    lightboxContextListenersAttached = false;
    window.removeEventListener("contextmenu", onGlobalLightboxContextMenuCapture, true);
    window.removeEventListener("mousedown", onGlobalLightboxMouseDownCapture, true);
    window.removeEventListener(LIGHTBOX_IMAGE_CONTEXT_ACTION_EVENT, onGlobalLightboxContextAction);
  }
}

/** Allocate a unique lightbox instance ID for desktop image context-menu tracking. */
export function allocateLightboxContextOwnerId(): number {
  return nextLightboxContextOwnerId++;
}

/** Register an active ImageLightbox to receive desktop Copy/Save context-menu delegations. */
export function registerLightboxContextOwner(
  ownerId: number,
  handler: ActiveLightboxContextActionHandler,
): () => void {
  activeLightboxContextOwners.set(ownerId, handler);
  syncLightboxContextListeners();
  return () => {
    activeLightboxContextOwners.delete(ownerId);
    invalidateLightboxContextMenu(ownerId);
    syncLightboxContextListeners();
  };
}

/** Record that the latest right-click hit an active lightbox image. */
export function recordLightboxContextMenu(
  ownerId: number,
  overlayKey: string | number | null,
  srcUrl: string,
): void {
  lastLightboxContextMenu = { ownerId, overlayKey, srcUrl, valid: true };
  syncLightboxContextListeners();
}

/** Mark the latest lightbox right-click as expired so delayed menu clicks cancel cleanly without native fallback. */
export function invalidateLightboxContextMenu(ownerId?: number): void {
  if (
    lastLightboxContextMenu !== null &&
    (ownerId === undefined || lastLightboxContextMenu.ownerId === ownerId)
  ) {
    lastLightboxContextMenu.valid = false;
  }
  syncLightboxContextListeners();
}

/** Clear any recorded lightbox right-click (used when a new right-click targets a non-lightbox element). */
export function clearLightboxContextMenu(): void {
  lastLightboxContextMenu = null;
  syncLightboxContextListeners();
}

/** Decode a `data:` URI directly into a `Blob` without relying on `fetch` support for `data:`. */
export function decodeDataUrlToBlob(dataUrl: string): Blob {
  const comma = dataUrl.indexOf(",");
  if (comma === -1 || !dataUrl.startsWith("data:")) {
    throw new LightboxImageActionError("original-load-failed", "Invalid data URL");
  }
  const meta = dataUrl.slice(5, comma);
  const payload = dataUrl.slice(comma + 1);
  const parts = meta.split(";").map((part) => part.trim());
  const isBase64 = parts.some((part) => part.toLowerCase() === "base64");
  const mime = normalizeMimeType(parts[0]) || "application/octet-stream";

  if (isBase64) {
    const binary = atob(payload.replace(/\s+/gu, ""));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return new Blob([bytes], { type: mime });
  }
  return new Blob([decodeURIComponent(payload)], { type: mime });
}

function parseContentDispositionFileName(header: string | undefined | null): string | undefined {
  if (typeof header !== "string" || header.trim() === "") return undefined;
  let starName: string | undefined;
  let plainName: string | undefined;
  for (const segment of header.split(";").slice(1)) {
    const eq = segment.indexOf("=");
    if (eq === -1) continue;
    const key = segment.slice(0, eq).trim().toLowerCase();
    const raw = segment.slice(eq + 1).trim();
    if (key === "filename*") {
      const stripped = raw.replace(/^"+|"+$/gu, "");
      const tick = stripped.indexOf("''");
      const encoded = tick === -1 ? stripped : stripped.slice(tick + 2);
      try {
        const decoded = decodeURIComponent(encoded).trim();
        if (decoded) starName = decoded;
      } catch {
        // Ignore malformed percent-encoding.
      }
    } else if (key === "filename") {
      const unquoted = raw
        .replace(/^"+|"+$/gu, "")
        .replace(/\\"/gu, '"')
        .trim();
      if (unquoted) plainName = unquoted;
    }
  }
  return starName ?? plainName;
}

function extractFileNameFromUrl(rawUrl: string | undefined): string | undefined {
  if (!rawUrl || /^(?:blob|data):/iu.test(rawUrl)) return undefined;
  try {
    const parsed = new URL(rawUrl, "http://localhost");
    const pathParam = parsed.searchParams.get("path");
    if (pathParam) {
      const leaf = pathParam.split(/[/\\]/u).filter(Boolean).pop();
      if (leaf) return leaf;
    }
    const seg = parsed.pathname.split("/").filter(Boolean).pop();
    if (seg && seg.includes(".")) {
      try {
        return decodeURIComponent(seg);
      } catch {
        return seg;
      }
    }
  } catch {
    // Ignore non-URL strings.
  }
  return undefined;
}

function sanitizeBaseFileName(raw: string | undefined): string {
  if (typeof raw !== "string") return "";
  const leaf = raw.replace(/\\/gu, "/").split("/").pop() ?? "";
  return leaf
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]+/gu, "-")
    .replace(/\s+/gu, " ")
    .trim()
    .replace(/^\.+|\.+$/gu, "")
    .slice(0, 120);
}

/** Resolve a safe filename for downloading the original image, preserving its original extension when present. */
export function resolveOriginalImageFileName(options: {
  readonly fileName?: string | undefined;
  readonly alt?: string | undefined;
  readonly url?: string | undefined;
  readonly mimeType?: string | undefined;
  readonly contentDisposition?: string | undefined;
}): string {
  const candidates = [
    sanitizeBaseFileName(options.fileName),
    sanitizeBaseFileName(parseContentDispositionFileName(options.contentDisposition)),
    sanitizeBaseFileName(extractFileNameFromUrl(options.url)),
    sanitizeBaseFileName(options.alt),
  ].filter((name) => name.length > 0);

  const chosen = candidates[0] ?? "image";
  const dot = chosen.lastIndexOf(".");
  const currentExt = dot > 0 ? chosen.slice(dot + 1).toLowerCase() : "";
  if (currentExt !== "" && KNOWN_IMAGE_EXTENSIONS.has(currentExt)) {
    return chosen;
  }

  const normalizedMime = normalizeMimeType(options.mimeType);
  const inferredExt = MIME_TO_EXT[normalizedMime] ?? "png";
  return `${chosen}.${inferredExt}`;
}

function inferMimeTypeFromName(fileName: string): string | undefined {
  const dot = fileName.lastIndexOf(".");
  if (dot <= 0) return undefined;
  const ext = fileName.slice(dot + 1).toLowerCase();
  return EXT_TO_MIME[ext];
}

function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    void promise.catch(() => undefined);
    return Promise.reject(new LightboxActionCancelledError());
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(new LightboxActionCancelledError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        if (signal.aborted) {
          reject(new LightboxActionCancelledError());
          return;
        }
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        if (signal.aborted) {
          reject(new LightboxActionCancelledError());
          return;
        }
        reject(error);
      },
    );
  });
}

export interface ResolveOriginalImageBlobOptions {
  readonly currentSrc: string;
  readonly originalReady: boolean;
  readonly originalPending?: boolean | undefined;
  readonly originalFailed?: boolean | undefined;
  readonly originalImg?: HTMLImageElement | null | undefined;
  readonly ensureOriginalReady?: (() => Promise<string | null>) | undefined;
  readonly signal: AbortSignal;
  readonly fetchImpl?: typeof fetch | undefined;
}

export interface ResolvedOriginalImageBlob {
  readonly blob: Blob;
  readonly url: string;
  readonly mimeType: string;
  readonly contentDisposition?: string | undefined;
}

/**
 * Wait for the full-resolution original URL (when still loading or retrying after failure)
 * and fetch its raw original bytes, cancelling immediately if `signal` aborts.
 */
export async function resolveOriginalImageBlob(
  options: ResolveOriginalImageBlobOptions,
): Promise<ResolvedOriginalImageBlob> {
  const {
    currentSrc,
    originalReady,
    originalPending = false,
    originalFailed = false,
    originalImg = null,
    ensureOriginalReady,
    signal,
    fetchImpl = fetch,
  } = options;

  if (signal.aborted) throw new LightboxActionCancelledError();

  let targetUrl = currentSrc;
  const shouldAwaitOriginal =
    ensureOriginalReady !== undefined &&
    (targetUrl === "" || !originalReady || originalPending || originalFailed);

  if (shouldAwaitOriginal) {
    let resolvedUrl: string | null;
    try {
      resolvedUrl = await abortable(ensureOriginalReady(), signal);
    } catch (error) {
      if (error instanceof LightboxActionCancelledError || signal.aborted) {
        throw new LightboxActionCancelledError();
      }
      throw new LightboxImageActionError("original-load-failed");
    }
    if (signal.aborted) throw new LightboxActionCancelledError();
    if (typeof resolvedUrl === "string" && resolvedUrl !== "") {
      targetUrl = resolvedUrl;
    } else {
      throw new LightboxImageActionError("original-load-failed");
    }
  }

  if (targetUrl === "") {
    throw new LightboxImageActionError("original-load-failed");
  }

  if (targetUrl.startsWith("data:")) {
    const blob = decodeDataUrlToBlob(targetUrl);
    return {
      blob,
      url: targetUrl,
      mimeType: normalizeMimeType(blob.type) || "image/png",
    };
  }

  const crossOrigin = isCrossOriginHttpUrl(targetUrl);
  try {
    const init: RequestInit = targetUrl.startsWith("blob:")
      ? { signal }
      : { credentials: "same-origin", signal };
    const response = await abortable(fetchImpl(targetUrl, init), signal);
    if (!response.ok) {
      throw new LightboxImageActionError("original-load-failed", `HTTP ${String(response.status)}`);
    }
    const blob = await abortable(response.blob(), signal);
    if (blob.size === 0) {
      throw new LightboxImageActionError("original-load-failed");
    }
    const headerMime = normalizeMimeType(response.headers?.get?.("content-type"));
    const blobMime = normalizeMimeType(blob.type);
    const mimeType =
      blobMime && blobMime !== "application/octet-stream"
        ? blobMime
        : headerMime && headerMime !== "application/octet-stream"
          ? headerMime
          : blobMime || headerMime;
    const contentDisposition = response.headers?.get?.("content-disposition") ?? undefined;
    return { blob, url: targetUrl, mimeType, contentDisposition };
  } catch (error) {
    if (
      signal.aborted ||
      error instanceof LightboxActionCancelledError ||
      (error instanceof DOMException && error.name === "AbortError")
    ) {
      throw new LightboxActionCancelledError();
    }
    if (error instanceof LightboxImageActionError) throw error;
    if (
      crossOrigin &&
      originalImg !== null &&
      originalImg.complete &&
      originalImg.naturalWidth > 0
    ) {
      throw new LightboxImageActionError("cors");
    }
    throw new LightboxImageActionError("original-load-failed");
  }
}

async function encodeSurfaceToPng(surface: OffscreenCanvas | HTMLCanvasElement): Promise<Blob> {
  if ("convertToBlob" in surface && typeof surface.convertToBlob === "function") {
    const blob = await surface.convertToBlob({ type: "image/png" });
    if (blob.size > 0) return blob;
  }
  const htmlCanvas = surface as HTMLCanvasElement;
  const blob = await new Promise<Blob | null>((resolve) => {
    try {
      htmlCanvas.toBlob((out) => resolve(out), "image/png");
    } catch {
      resolve(null);
    }
  });
  if (blob === null || blob.size === 0) {
    throw new LightboxImageActionError("failed", "PNG conversion failed");
  }
  return blob;
}

function drawToPngCanvas(source: CanvasImageSource, width: number, height: number): Promise<Blob> {
  if (
    typeof OffscreenCanvas === "function" &&
    typeof OffscreenCanvas.prototype.convertToBlob === "function"
  ) {
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext("2d");
    if (ctx === null) {
      canvas.width = 0;
      canvas.height = 0;
      throw new LightboxImageActionError("failed", "Canvas context unavailable");
    }
    ctx.drawImage(source, 0, 0, width, height);
    return encodeSurfaceToPng(canvas).finally(() => {
      canvas.width = 0;
      canvas.height = 0;
    });
  }
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (ctx === null) {
    canvas.width = 0;
    canvas.height = 0;
    throw new LightboxImageActionError("failed", "Canvas context unavailable");
  }
  ctx.drawImage(source, 0, 0, width, height);
  return encodeSurfaceToPng(canvas).finally(() => {
    canvas.width = 0;
    canvas.height = 0;
  });
}

/**
 * Convert an image Blob into a full-resolution `image/png` Blob for OS clipboard compatibility.
 * Passes existing `image/png` Blobs straight through without re-encoding.
 */
export async function convertImageBlobToClipboardPng(
  blob: Blob,
  mimeType: string,
  signal: AbortSignal,
): Promise<Blob> {
  if (signal.aborted) throw new LightboxActionCancelledError();
  const normalized = normalizeMimeType(mimeType || blob.type);
  if (normalized === "image/png") {
    return blob.type === "image/png" ? blob : new Blob([blob], { type: "image/png" });
  }

  if (normalized !== "image/svg+xml" && typeof createImageBitmap === "function") {
    let bitmap: ImageBitmap | null = null;
    try {
      bitmap = await abortable(createImageBitmap(blob), signal);
      if (bitmap.width > 0 && bitmap.height > 0) {
        return await abortable(drawToPngCanvas(bitmap, bitmap.width, bitmap.height), signal);
      }
    } catch (error) {
      if (error instanceof LightboxActionCancelledError || signal.aborted) {
        throw new LightboxActionCancelledError();
      }
      // Fall back to HTMLImageElement decode below.
    } finally {
      bitmap?.close();
    }
  }

  if (typeof Image !== "function" || typeof URL === "undefined") {
    throw new LightboxImageActionError("failed", "Image conversion unavailable");
  }
  const objectUrl = URL.createObjectURL(blob);
  try {
    const img = await abortable(
      new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image();
        el.onload = () => {
          if (el.naturalWidth > 0 && el.naturalHeight > 0) resolve(el);
          else reject(new LightboxImageActionError("failed", "Decoded image has empty dimensions"));
        };
        el.onerror = () => reject(new LightboxImageActionError("failed", "Failed to decode image"));
        el.src = objectUrl;
      }),
      signal,
    );
    return await abortable(drawToPngCanvas(img, img.naturalWidth, img.naturalHeight), signal);
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

export type DownloadOriginalImageSaveBlob = (
  request: SaveBlobDownloadRequest,
  options?: { readonly targetWindow?: Window; readonly doc?: Document },
) => Promise<SaveExportedBlobOutcome | void> | SaveExportedBlobOutcome | void;

export interface DownloadOriginalImageOptions extends ResolveOriginalImageBlobOptions {
  readonly fileName?: string | undefined;
  readonly alt?: string | undefined;
  readonly doc?: Document | undefined;
  readonly saveBlob?: DownloadOriginalImageSaveBlob | undefined;
}

/** Resolve the full-resolution original file and save it via the active platform download channel. */
export async function downloadOriginalImage(options: DownloadOriginalImageOptions): Promise<{
  readonly fileName: string;
  readonly mimeType: string;
  readonly outcome: SaveExportedBlobOutcome;
}> {
  const { blob, url, mimeType, contentDisposition } = await resolveOriginalImageBlob(options);
  if (options.signal.aborted) throw new LightboxActionCancelledError();
  const resolvedName = resolveOriginalImageFileName({
    fileName: options.fileName,
    alt: options.alt,
    url,
    mimeType,
    contentDisposition,
  });
  const effectiveMime =
    mimeType || inferMimeTypeFromName(resolvedName) || "application/octet-stream";
  const save = options.saveBlob ?? saveExportedBlob;
  const doc = options.doc ?? (typeof document === "undefined" ? undefined : document);
  const rawOutcome = await abortable(
    Promise.resolve(
      save(
        { blob, fileName: resolvedName, mimeType: effectiveMime, signal: options.signal },
        { doc, targetWindow: doc?.defaultView ?? undefined },
      ),
    ),
    options.signal,
  );
  if (options.signal.aborted) throw new LightboxActionCancelledError();
  return { fileName: resolvedName, mimeType: effectiveMime, outcome: rawOutcome ?? "saved" };
}

export interface CopyOriginalImageOptions extends ResolveOriginalImageBlobOptions {
  readonly convertToPng?: typeof convertImageBlobToClipboardPng | undefined;
}

/**
 * Copy the full-resolution original image to the OS clipboard as `image/png`.
 * Passes a Promise-backed `ClipboardItem` synchronously during the user gesture so
 * Safari/WebKit and Electron preserve transient clipboard activation across slow loads.
 */
export async function copyOriginalImageToClipboard(
  options: CopyOriginalImageOptions,
): Promise<void> {
  if (options.signal.aborted) throw new LightboxActionCancelledError();
  if (
    typeof navigator === "undefined" ||
    !navigator.clipboard ||
    typeof navigator.clipboard.write !== "function" ||
    typeof ClipboardItem !== "function"
  ) {
    throw new LightboxImageActionError("clipboard-unsupported");
  }

  const convert = options.convertToPng ?? convertImageBlobToClipboardPng;
  const pngBlobPromise = resolveOriginalImageBlob(options).then(({ blob, mimeType }) =>
    convert(blob, mimeType, options.signal),
  );
  // Prevent unhandled rejections if the browser rejects clipboard.write before consuming the promise.
  void pngBlobPromise.catch(() => undefined);

  try {
    await navigator.clipboard.write([new ClipboardItem({ "image/png": pngBlobPromise })]);
    await pngBlobPromise;
    if (options.signal.aborted) throw new LightboxActionCancelledError();
    return;
  } catch (firstError) {
    if (options.signal.aborted || firstError instanceof LightboxActionCancelledError) {
      throw new LightboxActionCancelledError();
    }
    // Always surface underlying original-load / CORS / cancellation errors over clipboard errors.
    const resolvedBlob = await pngBlobPromise;
    if (options.signal.aborted) throw new LightboxActionCancelledError();

    // Retry with the resolved Blob for runtimes that reject Promise-valued ClipboardItems.
    try {
      await navigator.clipboard.write([new ClipboardItem({ "image/png": resolvedBlob })]);
      if (options.signal.aborted) throw new LightboxActionCancelledError();
      return;
    } catch (secondError) {
      if (options.signal.aborted || secondError instanceof LightboxActionCancelledError) {
        throw new LightboxActionCancelledError();
      }
      const err = secondError ?? firstError;
      if (
        err instanceof DOMException &&
        (err.name === "NotAllowedError" || err.name === "SecurityError")
      ) {
        throw new LightboxImageActionError("clipboard-denied");
      }
      throw new LightboxImageActionError("clipboard-unsupported");
    }
  }
}
