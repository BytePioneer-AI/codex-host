/**
 * Pure download formatting, MIME inference, HTTP error mapping, and streaming transfer
 * helpers shared by `WorkspaceDownloadManager`.
 */
import {
  MOBILE_DOWNLOAD_CHUNK_BYTES,
  bytesToBase64,
  type MobileDownloadBridge,
  type MobileDownloadFinishResult,
} from "@deepseek-ai/dsh-client-ui-primitives";

export const SPEED_SAMPLE_MIN_MS = 180;
const SPEED_EMA_ALPHA = 0.3;

const EXTENSION_MIME: Readonly<Record<string, string>> = {
  aac: "audio/aac",
  avif: "image/avif",
  bmp: "image/bmp",
  css: "text/css",
  csv: "text/csv",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  flac: "audio/flac",
  gif: "image/gif",
  gz: "application/gzip",
  htm: "text/html",
  html: "text/html",
  jpeg: "image/jpeg",
  jpg: "image/jpeg",
  js: "text/javascript",
  json: "application/json",
  log: "text/plain",
  m4a: "audio/mp4",
  md: "text/markdown",
  mjs: "text/javascript",
  mov: "video/quicktime",
  mp3: "audio/mpeg",
  mp4: "video/mp4",
  ogg: "audio/ogg",
  opus: "audio/ogg",
  pdf: "application/pdf",
  png: "image/png",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  py: "text/plain",
  sh: "text/plain",
  svg: "image/svg+xml",
  tar: "application/x-tar",
  ts: "text/plain",
  tsx: "text/plain",
  txt: "text/plain",
  wav: "audio/wav",
  webm: "video/webm",
  webp: "image/webp",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  xml: "application/xml",
  yaml: "text/plain",
  yml: "text/plain",
  zip: "application/zip",
};

export type DownloadErrorCode =
  | "auth"
  | "forbidden"
  | "not_found"
  | "rate_limited"
  | "upgrade_required"
  | "remote_unavailable"
  | "too_large"
  | "http_error"
  | "network"
  | "native"
  | "unknown";

export interface FileSystemWritableFileStreamLike {
  write(data: Uint8Array<ArrayBuffer> | Blob): Promise<void>;
  close(): Promise<void>;
  abort?(reason?: unknown): Promise<void>;
}

export interface FileSystemFileHandleLike {
  createWritable(): Promise<FileSystemWritableFileStreamLike>;
}

export function workspaceDownloadKey(sessionId: string, filePath: string): string {
  return `${sessionId}\0${filePath}`;
}

export function workspaceDownloadUrl(sessionId: string, filePath: string): string {
  const query = new URLSearchParams({ sessionId, path: filePath });
  return `/api/workspace-file/download?${query}`;
}

export function fileBaseName(filePath: string): string {
  const trimmed = filePath.replace(/[\\/]+$/u, "");
  const parts = trimmed.split(/[\\/]/u);
  return parts[parts.length - 1] || "download";
}

export function inferFileNameFromUrl(url: string): string {
  try {
    const parsed = new URL(url, "http://localhost");
    const nameParam = parsed.searchParams.get("name")?.trim();
    if (nameParam) {
      const sanitized = sanitizeDisplayFileName(nameParam);
      if (sanitized) return sanitized;
    }
    const pathParam = parsed.searchParams.get("path")?.trim();
    if (pathParam) {
      const sanitized = sanitizeDisplayFileName(pathParam);
      if (sanitized) return sanitized;
    }
    const rawSegment = parsed.pathname.split("/").filter(Boolean).pop();
    if (rawSegment) {
      try {
        const decoded = decodeURIComponent(rawSegment);
        const sanitized = sanitizeDisplayFileName(decoded);
        if (sanitized) return sanitized;
      } catch {
        const sanitized = sanitizeDisplayFileName(rawSegment);
        if (sanitized) return sanitized;
      }
    }
  } catch {
    // Fall through to default.
  }
  return "download";
}

export function inferMimeType(name: string): string {
  const dot = name.lastIndexOf(".");
  if (dot <= 0 || dot === name.length - 1) return "application/octet-stream";
  const ext = name.slice(dot + 1).toLowerCase();
  return EXTENSION_MIME[ext] ?? "application/octet-stream";
}

/** Smooth instantaneous throughput using an exponential moving average. */
export function updateEmaSpeed(
  previous: number | null,
  instant: number,
  alpha = SPEED_EMA_ALPHA,
): number {
  if (!Number.isFinite(instant) || instant < 0) return previous ?? 0;
  if (previous === null || !Number.isFinite(previous) || previous <= 0) return instant;
  return previous * (1 - alpha) + instant * alpha;
}

export function computeEtaSeconds(
  downloadedBytes: number,
  totalBytes: number | null,
  speedBytesPerSec: number | null,
): number | null {
  if (
    totalBytes === null ||
    totalBytes <= 0 ||
    downloadedBytes >= totalBytes ||
    speedBytesPerSec === null ||
    !Number.isFinite(speedBytesPerSec) ||
    speedBytesPerSec <= 0
  ) {
    return null;
  }
  return Math.max(1, Math.ceil((totalBytes - downloadedBytes) / speedBytesPerSec));
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(bytes >= 100 * 1024 ? 0 : 1)} KB`;
  return `${Math.round(bytes)} B`;
}

export function formatSpeed(bytesPerSec: number): string {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return "0 KB/s";
  if (bytesPerSec >= 1024 * 1024 * 1024) {
    return `${(bytesPerSec / (1024 * 1024 * 1024)).toFixed(2)} GB/s`;
  }
  if (bytesPerSec >= 1024 * 1024) {
    return `${(bytesPerSec / (1024 * 1024)).toFixed(1)} MB/s`;
  }
  if (bytesPerSec >= 1024) {
    return `${(bytesPerSec / 1024).toFixed(bytesPerSec >= 100 * 1024 ? 0 : 1)} KB/s`;
  }
  return `${Math.round(bytesPerSec)} B/s`;
}

export function parseContentDispositionFilename(header: string | null): string | null {
  if (!header) return null;
  const starMatch = /filename\*\s*=\s*(?:UTF-8|utf-8)''([^;]+)/u.exec(header);
  if (starMatch?.[1]) {
    try {
      const decoded = decodeURIComponent(starMatch[1].trim().replace(/^"(.*)"$/u, "$1"));
      const base = sanitizeDisplayFileName(decoded);
      if (base) return base;
    } catch {
      // Fall through to plain filename parameter.
    }
  }
  const plainMatch = /filename\s*=\s*(?:"([^"]+)"|([^;\s]+))/iu.exec(header);
  const raw = plainMatch?.[1] ?? plainMatch?.[2];
  if (raw) {
    const base = sanitizeDisplayFileName(raw);
    if (base) return base;
  }
  return null;
}

function sanitizeDisplayFileName(raw: string): string | null {
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]/gu, "").trim();
  if (!cleaned) return null;
  const parts = cleaned.split(/[\\/]/u);
  const base = parts[parts.length - 1]?.trim();
  if (!base || base === "." || base === "..") return null;
  return base;
}

export function mapHttpStatusToErrorCode(status: number): DownloadErrorCode {
  if (status === 401) return "auth";
  if (status === 403) return "forbidden";
  if (status === 404) return "not_found";
  if (status === 429) return "rate_limited";
  if (status === 501) return "upgrade_required";
  if (status === 502 || status === 503 || status === 504) return "remote_unavailable";
  return "http_error";
}

export async function readShortErrorText(response: Response): Promise<string | undefined> {
  try {
    const text = (await response.text()).trim();
    if (!text) return undefined;
    return text.length > 180 ? `${text.slice(0, 180)}…` : text;
  } catch {
    return undefined;
  }
}

export interface StreamProgressSnapshot {
  readonly downloadedBytes: number;
  readonly speedBytesPerSec: number | null;
  readonly etaSeconds: number | null;
}

export interface MobileStreamResponseResult {
  readonly kind: "completed";
  readonly downloadedBytes: number;
  readonly finishResult: MobileDownloadFinishResult;
}

export interface MobileStreamErrorResult {
  readonly kind: "error";
  readonly errorCode: "network" | "native";
  readonly detail: string;
}

export type MobileResponseStreamOutcome =
  MobileStreamResponseResult | MobileStreamErrorResult | { readonly kind: "aborted" };

/**
 * Stream a `Response` to `MobileDownloadBridge` in `<= 256 KiB` base64 chunks.
 * Guarantees `bridge.abort({ id })` is invoked at most once on cancellation or error after `begin`.
 */
export async function streamResponseToMobileBridge(params: {
  readonly bridge: MobileDownloadBridge;
  readonly id: string;
  readonly response: Response;
  readonly fileName: string;
  readonly mimeType: string;
  readonly totalBytes: number | null;
  readonly controller: AbortController;
  readonly now: () => number;
  readonly registerAbort: (abortFn: () => void) => void;
  readonly onProgress: (progress: StreamProgressSnapshot) => void;
}): Promise<MobileResponseStreamOutcome> {
  const {
    bridge,
    id,
    response,
    fileName,
    mimeType,
    totalBytes,
    controller,
    now,
    registerAbort,
    onProgress,
  } = params;

  let bridgeStarted = false;
  let bridgeAborted = false;

  const abortBridgeOnce = (): Promise<void> => {
    if (!bridgeStarted || bridgeAborted) return Promise.resolve();
    bridgeAborted = true;
    return bridge.abort({ id }).catch(() => undefined);
  };

  registerAbort(() => {
    void abortBridgeOnce();
  });

  try {
    await bridge.begin({
      id,
      fileName,
      mimeType,
      totalBytes,
    });
    bridgeStarted = true;
  } catch (error) {
    if (controller.signal.aborted) return { kind: "aborted" };
    return {
      kind: "error",
      errorCode: "native",
      detail: error instanceof Error ? error.message : String(error),
    };
  }

  if (controller.signal.aborted) {
    await abortBridgeOnce();
    return { kind: "aborted" };
  }

  let downloadedBytes = 0;
  let lastSampleTime = now();
  let lastSampleBytes = 0;
  let emaSpeed: number | null = null;

  const emitProgress = (force = false): void => {
    const nowMs = now();
    const deltaMs = nowMs - lastSampleTime;
    if (!force && deltaMs < SPEED_SAMPLE_MIN_MS) return;
    if (deltaMs > 0) {
      const deltaBytes = downloadedBytes - lastSampleBytes;
      const instant = (deltaBytes * 1000) / deltaMs;
      emaSpeed = updateEmaSpeed(emaSpeed, instant);
      lastSampleTime = nowMs;
      lastSampleBytes = downloadedBytes;
    }
    onProgress({
      downloadedBytes,
      speedBytesPerSec: emaSpeed,
      etaSeconds: computeEtaSeconds(downloadedBytes, totalBytes, emaSpeed),
    });
  };

  const writeSlicedBytes = async (
    bytes: Uint8Array,
  ): Promise<MobileStreamErrorResult | { readonly kind: "aborted" } | null> => {
    for (let offset = 0; offset < bytes.byteLength; offset += MOBILE_DOWNLOAD_CHUNK_BYTES) {
      if (controller.signal.aborted) {
        await abortBridgeOnce();
        return { kind: "aborted" };
      }
      const end = Math.min(offset + MOBILE_DOWNLOAD_CHUNK_BYTES, bytes.byteLength);
      const slice = bytes.subarray(offset, end);
      try {
        await bridge.writeChunk({
          id,
          dataBase64: bytesToBase64(slice),
        });
      } catch (error) {
        await abortBridgeOnce();
        if (controller.signal.aborted) return { kind: "aborted" };
        return {
          kind: "error",
          errorCode: "native",
          detail: error instanceof Error ? error.message : String(error),
        };
      }
      if (controller.signal.aborted) {
        await abortBridgeOnce();
        return { kind: "aborted" };
      }
      downloadedBytes += slice.byteLength;
      emitProgress();
    }
    return null;
  };

  if (!response.body || typeof response.body.getReader !== "function") {
    let buffer: ArrayBuffer;
    try {
      buffer = await response.arrayBuffer();
    } catch (error) {
      await abortBridgeOnce();
      if (controller.signal.aborted) return { kind: "aborted" };
      return {
        kind: "error",
        errorCode: "network",
        detail: error instanceof Error ? error.message : String(error),
      };
    }
    if (controller.signal.aborted) {
      await abortBridgeOnce();
      return { kind: "aborted" };
    }
    const writeProblem = await writeSlicedBytes(new Uint8Array(buffer));
    if (writeProblem !== null) return writeProblem;
  } else {
    const reader = response.body.getReader();
    try {
      while (true) {
        let step: ReadableStreamReadResult<Uint8Array>;
        try {
          step = await reader.read();
        } catch (error) {
          await abortBridgeOnce();
          if (controller.signal.aborted) return { kind: "aborted" };
          return {
            kind: "error",
            errorCode: "network",
            detail: error instanceof Error ? error.message : String(error),
          };
        }
        if (controller.signal.aborted) {
          void reader.cancel().catch(() => undefined);
          await abortBridgeOnce();
          return { kind: "aborted" };
        }
        if (step.done) break;
        if (step.value && step.value.byteLength > 0) {
          const writeProblem = await writeSlicedBytes(step.value);
          if (writeProblem !== null) {
            void reader.cancel().catch(() => undefined);
            return writeProblem;
          }
        }
      }
    } finally {
      reader.releaseLock();
    }
  }

  if (controller.signal.aborted) {
    await abortBridgeOnce();
    return { kind: "aborted" };
  }

  try {
    const finishResult = await bridge.finish({ id });
    if (controller.signal.aborted) {
      await abortBridgeOnce();
      return { kind: "aborted" };
    }
    return {
      kind: "completed",
      downloadedBytes,
      finishResult,
    };
  } catch (error) {
    await abortBridgeOnce();
    if (controller.signal.aborted) return { kind: "aborted" };
    return {
      kind: "error",
      errorCode: "native",
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}

export type BufferedStreamOutcome =
  | { readonly kind: "ok"; readonly chunks: Uint8Array<ArrayBuffer>[]; readonly bytes: number }
  | { readonly kind: "exceeded" }
  | null;

export async function readResponseStreamWithProgress(params: {
  readonly response: Response;
  readonly totalBytes: number | null;
  readonly memoryLimit: number;
  readonly controller: AbortController;
  readonly now: () => number;
  readonly onStart: () => void;
  readonly onProgress: (progress: StreamProgressSnapshot) => void;
}): Promise<BufferedStreamOutcome> {
  const { response, totalBytes, memoryLimit, controller, now, onStart, onProgress } = params;
  onStart();

  if (!response.body || typeof response.body.getReader !== "function") {
    const buffer = await response.arrayBuffer();
    if (controller.signal.aborted) return null;
    if (buffer.byteLength > memoryLimit) {
      return { kind: "exceeded" };
    }
    return {
      kind: "ok",
      chunks: [new Uint8Array(buffer)],
      bytes: buffer.byteLength,
    };
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let downloadedBytes = 0;
  let lastSampleTime = now();
  let lastSampleBytes = 0;
  let emaSpeed: number | null = null;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (controller.signal.aborted) {
        void reader.cancel().catch(() => undefined);
        return null;
      }
      if (done) break;
      if (value && value.byteLength > 0) {
        downloadedBytes += value.byteLength;
        if (downloadedBytes > memoryLimit) {
          controller.abort();
          void reader.cancel().catch(() => undefined);
          return { kind: "exceeded" };
        }
        const copy = new Uint8Array(new ArrayBuffer(value.byteLength));
        copy.set(value);
        chunks.push(copy);

        const nowMs = now();
        const deltaMs = nowMs - lastSampleTime;
        if (deltaMs >= SPEED_SAMPLE_MIN_MS) {
          const deltaBytes = downloadedBytes - lastSampleBytes;
          const instant = (deltaBytes * 1000) / deltaMs;
          emaSpeed = updateEmaSpeed(emaSpeed, instant);
          lastSampleTime = nowMs;
          lastSampleBytes = downloadedBytes;
          onProgress({
            downloadedBytes,
            speedBytesPerSec: emaSpeed,
            etaSeconds: computeEtaSeconds(downloadedBytes, totalBytes, emaSpeed),
          });
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
  return { kind: "ok", chunks, bytes: downloadedBytes };
}

export async function streamResponseToWritableHandle(params: {
  readonly response: Response;
  readonly totalBytes: number | null;
  readonly handle: FileSystemFileHandleLike;
  readonly controller: AbortController;
  readonly now: () => number;
  readonly onStart: () => void;
  readonly onProgress: (progress: StreamProgressSnapshot) => void;
}): Promise<
  { readonly completed: true; readonly downloadedBytes: number } | { readonly completed: false }
> {
  const { response, totalBytes, handle, controller, now, onStart, onProgress } = params;
  onStart();

  const writable = await handle.createWritable();
  let downloadedBytes = 0;
  let lastSampleTime = now();
  let lastSampleBytes = 0;
  let emaSpeed: number | null = null;
  let completed = false;

  try {
    if (!response.body || typeof response.body.getReader !== "function") {
      const buffer = await response.arrayBuffer();
      if (controller.signal.aborted) return { completed: false };
      downloadedBytes = buffer.byteLength;
      await writable.write(new Uint8Array(buffer));
    } else {
      const reader = response.body.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (controller.signal.aborted) {
            void reader.cancel().catch(() => undefined);
            return { completed: false };
          }
          if (done) break;
          if (value && value.byteLength > 0) {
            const copy = new Uint8Array(new ArrayBuffer(value.byteLength));
            copy.set(value);
            await writable.write(copy);
            if (controller.signal.aborted) {
              void reader.cancel().catch(() => undefined);
              return { completed: false };
            }
            downloadedBytes += value.byteLength;
            const nowMs = now();
            const deltaMs = nowMs - lastSampleTime;
            if (deltaMs >= SPEED_SAMPLE_MIN_MS) {
              const deltaBytes = downloadedBytes - lastSampleBytes;
              const instant = (deltaBytes * 1000) / deltaMs;
              emaSpeed = updateEmaSpeed(emaSpeed, instant);
              lastSampleTime = nowMs;
              lastSampleBytes = downloadedBytes;
              onProgress({
                downloadedBytes,
                speedBytesPerSec: emaSpeed,
                etaSeconds: computeEtaSeconds(downloadedBytes, totalBytes, emaSpeed),
              });
            }
          }
        }
      } finally {
        reader.releaseLock();
      }
    }
    await writable.close();
    completed = true;
    return { completed: true, downloadedBytes };
  } finally {
    if (!completed) {
      await (writable.abort?.() ?? writable.close()).catch(() => undefined);
    }
  }
}
