/**
 * Native mobile shell streaming download bridge (`window.__codexhostMobileDownloads`, v1)
 * and cross-package Blob save hook so `ui-primitives` exporters (Mermaid, ImageAnnotator)
 * route into the unified download tray without depending on `ui-codexhost`.
 */

export const MOBILE_DOWNLOAD_CHUNK_BYTES = 256 * 1024;
const FALLBACK_OBJECT_URL_REVOKE_DELAY_MS = 30_000;
const BASE64_ENCODE_SLICE_BYTES = 0x4000;

export interface MobileDownloadBeginParams {
  readonly id: string;
  readonly fileName: string;
  readonly mimeType?: string;
  readonly totalBytes?: number | null;
}

export interface MobileDownloadWriteChunkParams {
  readonly id: string;
  readonly dataBase64: string;
}

export interface MobileDownloadFinishResult {
  readonly savedPath?: string;
  readonly destination?: "downloads" | "share_sheet";
  readonly canOpen?: boolean;
}

export interface MobileDownloadBridge {
  readonly version: 1;
  readonly platform: "ios" | "android";
  begin(params: MobileDownloadBeginParams): Promise<void>;
  writeChunk(params: MobileDownloadWriteChunkParams): Promise<void>;
  finish(params: { readonly id: string }): Promise<MobileDownloadFinishResult>;
  open(params: { readonly id: string }): Promise<void>;
  abort(params: { readonly id: string }): Promise<void>;
}

export interface SaveBlobDownloadRequest {
  readonly blob: Blob;
  readonly fileName: string;
  readonly mimeType?: string;
  readonly signal?: AbortSignal | undefined;
}

/** Outcome reported by a Blob save channel so callers avoid false "saved" toasts on cancel or deferred iOS actions. */
export type SaveExportedBlobOutcome = "saved" | "cancelled" | "pending_user_action";

export type UnifiedBlobDownloadHandler = (
  request: SaveBlobDownloadRequest,
) => Promise<SaveExportedBlobOutcome | void> | SaveExportedBlobOutcome | void;

const UNIFIED_BLOB_DOWNLOAD_HANDLER_KEY = Symbol.for("codexhost.unifiedBlobDownloadHandler");

type MobileDownloadWindow = Window & {
  __codexhostMobileDownloads?: Partial<MobileDownloadBridge>;
  [UNIFIED_BLOB_DOWNLOAD_HANDLER_KEY]?: UnifiedBlobDownloadHandler;
};

export function getMobileDownloadBridge(
  targetWindow: Window | undefined = typeof window === "undefined" ? undefined : window,
): MobileDownloadBridge | undefined {
  const candidate = (targetWindow as MobileDownloadWindow | undefined)?.__codexhostMobileDownloads;
  if (
    candidate === undefined ||
    candidate === null ||
    candidate.version !== 1 ||
    (candidate.platform !== "ios" && candidate.platform !== "android") ||
    typeof candidate.begin !== "function" ||
    typeof candidate.writeChunk !== "function" ||
    typeof candidate.finish !== "function" ||
    typeof candidate.open !== "function" ||
    typeof candidate.abort !== "function"
  ) {
    return undefined;
  }
  return candidate as MobileDownloadBridge;
}

export function bytesToBase64(bytes: Uint8Array): string {
  if (bytes.byteLength === 0) return "";
  let binary = "";
  for (let offset = 0; offset < bytes.byteLength; offset += BASE64_ENCODE_SLICE_BYTES) {
    const slice = bytes.subarray(
      offset,
      Math.min(offset + BASE64_ENCODE_SLICE_BYTES, bytes.byteLength),
    );
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

export interface StreamBlobToMobileBridgeOptions {
  readonly fileName: string;
  readonly mimeType?: string;
  readonly signal?: AbortSignal;
  readonly onProgress?: (writtenBytes: number) => void;
}

export async function streamBlobToMobileBridge(
  bridge: MobileDownloadBridge,
  id: string,
  blob: Blob,
  options: StreamBlobToMobileBridgeOptions,
): Promise<MobileDownloadFinishResult> {
  const mimeType = options.mimeType ?? (blob.type || undefined);
  let bridgeStarted = false;
  let bridgeAborted = false;

  const abortBridgeOnce = async (): Promise<void> => {
    if (!bridgeStarted || bridgeAborted) return;
    bridgeAborted = true;
    await bridge.abort({ id }).catch(() => undefined);
  };

  try {
    if (options.signal?.aborted) {
      throw new DOMException("Download aborted", "AbortError");
    }
    await bridge.begin({
      id,
      fileName: options.fileName,
      ...(mimeType !== undefined ? { mimeType } : {}),
      totalBytes: blob.size,
    });
    bridgeStarted = true;

    for (let offset = 0; offset < blob.size; offset += MOBILE_DOWNLOAD_CHUNK_BYTES) {
      if (options.signal?.aborted) {
        await abortBridgeOnce();
        throw new DOMException("Download aborted", "AbortError");
      }
      const end = Math.min(offset + MOBILE_DOWNLOAD_CHUNK_BYTES, blob.size);
      const buffer = await blob.slice(offset, end).arrayBuffer();
      if (options.signal?.aborted) {
        await abortBridgeOnce();
        throw new DOMException("Download aborted", "AbortError");
      }
      await bridge.writeChunk({
        id,
        dataBase64: bytesToBase64(new Uint8Array(buffer)),
      });
      options.onProgress?.(end);
    }

    if (options.signal?.aborted) {
      await abortBridgeOnce();
      throw new DOMException("Download aborted", "AbortError");
    }
    return await bridge.finish({ id });
  } catch (error) {
    await abortBridgeOnce();
    throw error;
  }
}

export function registerUnifiedBlobDownloadHandler(
  handler: UnifiedBlobDownloadHandler,
  targetWindow: Window | undefined = typeof window === "undefined" ? undefined : window,
): () => void {
  const win = targetWindow as MobileDownloadWindow | undefined;
  if (win === undefined) return () => {};
  win[UNIFIED_BLOB_DOWNLOAD_HANDLER_KEY] = handler;
  return () => {
    if (win[UNIFIED_BLOB_DOWNLOAD_HANDLER_KEY] === handler) {
      delete win[UNIFIED_BLOB_DOWNLOAD_HANDLER_KEY];
    }
  };
}

function isIosUserAgent(): boolean {
  if (typeof navigator === "undefined") return false;
  return (
    /iPad|iPhone|iPod/u.test(navigator.userAgent) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1)
  );
}

let standaloneBlobIdSeq = 1;

/**
 * Save an in-memory Blob via the active unified download handler (DownloadTray + native mobile
 * bridge) when mounted, falling back directly to `window.__codexhostMobileDownloads`, iOS share
 * sheet, or a standard browser anchor download when used standalone.
 */
export async function saveExportedBlob(
  request: SaveBlobDownloadRequest,
  options?: { readonly targetWindow?: Window; readonly doc?: Document },
): Promise<SaveExportedBlobOutcome> {
  if (request.signal?.aborted) return "cancelled";

  const win = (options?.targetWindow ?? (typeof window === "undefined" ? undefined : window)) as
    MobileDownloadWindow | undefined;
  const handler = win?.[UNIFIED_BLOB_DOWNLOAD_HANDLER_KEY];
  if (handler !== undefined) {
    const outcome = await handler(request);
    return request.signal?.aborted ? "cancelled" : (outcome ?? "saved");
  }

  const mobileBridge = getMobileDownloadBridge(win);
  if (mobileBridge !== undefined) {
    const id = `blob-${Date.now()}-${standaloneBlobIdSeq++}`;
    try {
      const result = await streamBlobToMobileBridge(mobileBridge, id, request.blob, {
        fileName: request.fileName,
        ...(request.mimeType !== undefined ? { mimeType: request.mimeType } : {}),
        ...(request.signal !== undefined ? { signal: request.signal } : {}),
      });
      if (request.signal?.aborted) return "cancelled";
      // Native iOS `finish()` returns immediately after presenting the share sheet without awaiting save/dismissal.
      const destination =
        result?.destination ?? (mobileBridge.platform === "ios" ? "share_sheet" : "downloads");
      return destination === "share_sheet" ? "pending_user_action" : "saved";
    } catch (error) {
      if (
        request.signal?.aborted ||
        (error instanceof DOMException && error.name === "AbortError")
      ) {
        return "cancelled";
      }
      throw error;
    }
  }

  let iosShareNotAllowed = false;
  const mimeType = request.mimeType ?? (request.blob.type || "application/octet-stream");
  if (
    isIosUserAgent() &&
    typeof navigator !== "undefined" &&
    typeof navigator.share === "function" &&
    typeof navigator.canShare === "function"
  ) {
    const file = new File([request.blob], request.fileName, { type: mimeType });
    try {
      if (navigator.canShare({ files: [file] })) {
        await navigator.share({ files: [file] });
        return "saved";
      }
    } catch (cause) {
      if (cause instanceof DOMException && cause.name === "AbortError") {
        return "cancelled";
      }
      if (cause instanceof DOMException && cause.name === "NotAllowedError") {
        iosShareNotAllowed = true;
      }
    }
  }

  if (request.signal?.aborted) return "cancelled";
  const doc = options?.doc ?? (typeof document === "undefined" ? undefined : document);
  if (doc === undefined || typeof URL === "undefined") return "cancelled";
  const objectUrl = URL.createObjectURL(request.blob);
  const anchor = doc.createElement("a");
  anchor.href = objectUrl;
  anchor.download = request.fileName;
  anchor.rel = "noopener";
  anchor.style.display = "none";
  doc.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(objectUrl), FALLBACK_OBJECT_URL_REVOKE_DELAY_MS);
  return iosShareNotAllowed ? "pending_user_action" : "saved";
}
