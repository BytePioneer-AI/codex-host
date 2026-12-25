/**
 * Loopback-authenticated streaming workspace file downloads for the Electron
 * desktop shell.
 *
 * Requests `/api/workspace-file/download` on CodexHost's own loopback Web
 * server, streams the body into an exclusive `.codexhost-<id>.part` file in the
 * user's Downloads folder and atomically commits it under a sanitized,
 * never-overwriting name (`name (1).ext`, …). A `will-download` fallback keeps
 * `<a download>` exports (for example `blob:` images) on the same rules.
 */

import {
  constants as fsConstants,
  existsSync,
  mkdirSync,
  promises as fsp,
  statSync,
} from "node:fs";
import type { WriteStream } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { once } from "node:events";
import http from "node:http";
import type { IncomingMessage } from "node:http";
import os from "node:os";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

import type { DownloadItem, Session, WebContents } from "electron";

import type {
  DownloadEventPayload,
  DownloadStartParams,
  NativeDownloadController,
  ShellCoreHostContext,
} from "../../shared/contracts.js";

export const DOWNLOAD_EVENT_CHANNEL = "codexhost:download-event";
export const WORKSPACE_DOWNLOAD_PATH = "/api/workspace-file/download";
export const MAX_CONCURRENT_DOWNLOADS = 8;

const CONNECT_TIMEOUT_MS = 10_000;
const HANDSHAKE_TIMEOUT_MS = 35_000;
const STREAM_IDLE_TIMEOUT_MS = 35_000;
const PROGRESS_EMIT_INTERVAL_MS = 100;
const PROGRESS_EMIT_MIN_BYTES = 256 * 1024;
const MAX_HEADER_BYTES = 32 * 1024;
const MAX_ERROR_BODY_BYTES = 256;
const MAX_COMPLETED_RECORDS = 200;
const MAX_ID_LEN = 128;
const MAX_FILE_NAME_BYTES = 255;
const MAX_COMMIT_ATTEMPTS = 10_000;

/** Contract download event plus the transfer details the Web UI download tray renders. */
export interface NativeDownloadEvent extends DownloadEventPayload {
  speedBytesPerSec?: number | null;
  httpStatus?: number;
}

/** Event shape consumed by the Web UI `ShellDownloadBridge` (`workspace-downloads.ts`). */
export interface WebUiDownloadEvent {
  id: string;
  phase: "downloading" | "completed" | "failed" | "cancelled";
  fileName?: string;
  downloadedBytes?: number;
  totalBytes?: number | null;
  speedBytesPerSec?: number | null;
  savedPath?: string;
  error?: string;
  httpStatus?: number;
}

export function toWebUiDownloadEvent(event: NativeDownloadEvent): WebUiDownloadEvent {
  const phase =
    event.phase === "started" || event.phase === "progress" ? "downloading" : event.phase;
  return {
    id: event.id,
    phase,
    ...(event.fileName !== undefined ? { fileName: event.fileName } : {}),
    ...(event.receivedBytes !== undefined ? { downloadedBytes: event.receivedBytes } : {}),
    ...(event.totalBytes !== undefined ? { totalBytes: event.totalBytes } : {}),
    ...(event.speedBytesPerSec !== undefined ? { speedBytesPerSec: event.speedBytesPerSec } : {}),
    ...(event.filePath !== undefined ? { savedPath: event.filePath } : {}),
    ...(event.error !== undefined ? { error: event.error } : {}),
    ...(event.httpStatus !== undefined ? { httpStatus: event.httpStatus } : {}),
  };
}

// --------------------------------------------------------------------------
// File name safety
// --------------------------------------------------------------------------

/**
 * Accepts only a single plain file name: strips control characters, rejects
 * separators, drive prefixes, `.`/`..` and names longer than 255 UTF-8 bytes.
 */
export function sanitizeFileName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  // eslint-disable-next-line no-control-regex
  const trimmed = raw.replace(/[\u0000-\u001f\u007f-\u009f]/g, "").trim();
  if (trimmed.length === 0 || trimmed === "." || trimmed === "..") return null;
  if (/[/\\:]/.test(trimmed)) return null;
  if (Buffer.byteLength(trimmed, "utf8") > MAX_FILE_NAME_BYTES) return null;
  return trimmed;
}

/** Strict percent-decoding of a URL path segment; malformed escapes or invalid UTF-8 yield `null`. */
export function decodeUrlBasename(value: string): string | null {
  const bytes: number[] = [];
  for (let index = 0; index < value.length;) {
    const char = value[index]!;
    if (char === "%") {
      const hex = value.slice(index + 1, index + 3);
      if (!/^[0-9a-fA-F]{2}$/.test(hex)) return null;
      bytes.push(Number.parseInt(hex, 16));
      index += 3;
    } else {
      bytes.push(...Buffer.from(char, "utf8"));
      index += 1;
    }
  }
  try {
    const decoded = new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(bytes));
    return decoded.length > 0 ? decoded : null;
  } catch {
    return null;
  }
}

/**
 * Parses a file name from `Content-Disposition`, preferring RFC 5987
 * `filename*=UTF-8''…` over `filename=`; traversal and control characters are rejected.
 */
export function parseContentDispositionFilename(header: unknown): string | null {
  if (typeof header !== "string") return null;
  let starValue: string | null = null;
  let plainValue: string | null = null;
  for (const part of header.split(";").slice(1)) {
    const separator = part.indexOf("=");
    if (separator === -1) continue;
    const key = part.slice(0, separator).trim().toLowerCase();
    const value = part.slice(separator + 1).trim();
    if (key === "filename*") {
      const stripped = value.replace(/^"+|"+$/g, "");
      const quoteIndex = stripped.indexOf("''");
      const encoded = quoteIndex === -1 ? stripped : stripped.slice(quoteIndex + 2);
      const decoded = decodeUrlBasename(encoded);
      const clean = decoded === null ? null : sanitizeFileName(decoded);
      if (clean) starValue = clean;
    } else if (key === "filename") {
      const unquoted = value.replace(/^"+|"+$/g, "").replace(/\\"/g, '"');
      const clean = sanitizeFileName(unquoted);
      if (clean) plainValue = clean;
    }
  }
  return starValue ?? plainValue;
}

/** Suggested name first, then the workspace path basename, then `download`. */
export function resolveFallbackFileName(
  suggestedName: string | null | undefined,
  workspacePath: string,
): string {
  const basename = workspacePath.replace(/\\/g, "/").split("/").pop() ?? "";
  return sanitizeFileName(suggestedName) ?? sanitizeFileName(basename) ?? "download";
}

/** `report.pdf` → `report (2).pdf`; dot-files and extensionless names keep the suffix at the end. */
export function candidateFileName(name: string, counter: number): string {
  if (counter === 0) return name;
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return `${name} (${counter})`;
  return `${name.slice(0, dot)} (${counter})${name.slice(dot)}`;
}

/** Synchronous first free `name (n).ext` path; used where Electron needs a save path immediately. */
export function uniqueDownloadPath(dir: string, name: string): string {
  for (let counter = 0; counter < MAX_COMMIT_ATTEMPTS; counter += 1) {
    const candidate = path.join(dir, candidateFileName(name, counter));
    if (!existsSync(candidate)) return candidate;
  }
  throw new Error("Could not allocate a non-conflicting download filename");
}

/** Prefers the platform Downloads folder when it exists or can be created, otherwise the home folder. */
export function resolveDownloadsDir(
  preferred: string | null | undefined,
  fallback: string,
): string {
  if (preferred) {
    try {
      if (statSync(preferred).isDirectory()) return preferred;
    } catch {
      try {
        mkdirSync(preferred, { recursive: true });
        return preferred;
      } catch {}
    }
  }
  return fallback;
}

export async function createPartFile(
  dir: string,
  id: string,
): Promise<{ partPath: string; handle: FileHandle }> {
  const safeId = id.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 48) || "item";
  for (let attempt = 0; attempt < 1000; attempt += 1) {
    const name =
      attempt === 0 ? `.codexhost-${safeId}.part` : `.codexhost-${safeId}-${attempt}.part`;
    const partPath = path.join(dir, name);
    try {
      return { partPath, handle: await fsp.open(partPath, "wx") };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  throw new Error("Could not allocate a unique temporary download file");
}

const LINK_UNSUPPORTED_CODES = new Set(["EXDEV", "EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS"]);

/**
 * Atomically commits `partPath` into `dir` as `fileName` (or `name (n).ext`)
 * without ever overwriting an existing file: hard-links first (atomic, fails on
 * existing names) and falls back to an exclusive copy on file systems without
 * hard links (FAT32/exFAT).
 */
export async function commitPartFileWithoutOverwrite(
  dir: string,
  partPath: string,
  fileName: string,
): Promise<string> {
  let useExclusiveCopy = false;
  for (let counter = 0; counter < MAX_COMMIT_ATTEMPTS; counter += 1) {
    const candidate = path.join(dir, candidateFileName(fileName, counter));
    if (path.dirname(candidate) !== path.resolve(dir)) throw new Error("Invalid download path");
    if (!useExclusiveCopy) {
      try {
        await fsp.link(partPath, candidate);
        await fsp.rm(partPath, { force: true });
        return candidate;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code ?? "";
        if (code === "EEXIST") continue;
        if (!LINK_UNSUPPORTED_CODES.has(code)) throw error;
        useExclusiveCopy = true;
      }
    }
    try {
      await fsp.copyFile(partPath, candidate, fsConstants.COPYFILE_EXCL);
      await fsp.rm(partPath, { force: true });
      return candidate;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
      await fsp.rm(candidate, { force: true }).catch(() => {});
      throw error;
    }
  }
  throw new Error("Could not allocate a non-conflicting download filename");
}

// --------------------------------------------------------------------------
// Loopback endpoint and origin rules
// --------------------------------------------------------------------------

export interface LoopbackEndpoint {
  /** Connect targets tried in order (`localhost` tries IPv4 then IPv6). */
  hosts: string[];
  port: number;
  hostHeader: string;
  headers: Record<string, string>;
}

/**
 * Resolves CodexHost's own loopback Web server from its home origin. Only
 * plain `http:` on `127.0.0.1`, `[::1]` or `localhost` is accepted. The login
 * URL `token` query becomes a Bearer header; a main-window session cookie is
 * forwarded as-is. At least one credential is required.
 */
export function resolveLoopbackEndpoint(
  homeOrigin: string,
  sessionCookieHeader?: string,
): LoopbackEndpoint {
  let url: URL;
  try {
    url = new URL(homeOrigin);
  } catch {
    throw new Error("Downloads require a local loopback HTTP Web server");
  }
  if (url.protocol !== "http:" || url.username !== "" || url.password !== "") {
    throw new Error("Downloads require a local loopback HTTP Web server");
  }
  const port = url.port === "" ? 80 : Number(url.port);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error("Invalid local Web server port");
  }
  let hosts: string[];
  let hostHeader: string;
  switch (url.hostname.toLowerCase()) {
    case "127.0.0.1":
      hosts = ["127.0.0.1"];
      hostHeader = `127.0.0.1:${port}`;
      break;
    case "[::1]":
      hosts = ["::1"];
      hostHeader = `[::1]:${port}`;
      break;
    case "localhost":
      hosts = ["127.0.0.1", "::1"];
      hostHeader = `localhost:${port}`;
      break;
    default:
      throw new Error("Downloads are restricted to the local loopback Web server");
  }
  const headers: Record<string, string> = {
    Host: hostHeader,
    "Accept-Encoding": "identity",
    Connection: "close",
    "User-Agent": "CodexHostDesktop",
  };
  const token = url.searchParams.get("token");
  if (token) headers.Authorization = `Bearer ${token}`;
  const cookie = sessionCookieHeader?.trim();
  if (cookie && !/[\r\n]/.test(cookie)) headers.Cookie = cookie;
  if (!headers.Authorization && !headers.Cookie) {
    throw new Error("Missing local authentication token");
  }
  return { hosts, port, hostHeader, headers };
}

function isSameHttpOrigin(candidate: URL, origin: URL): boolean {
  return (
    (candidate.protocol === "http:" || candidate.protocol === "https:") &&
    candidate.username === "" &&
    candidate.password === "" &&
    candidate.origin === origin.origin
  );
}

/**
 * A browser-initiated download may write to disk only for an exact same-origin
 * HTTP(S) URL, a same-origin `blob:` URL, or a `data:` URL, once the requesting
 * document itself is confirmed to be on the live CodexHost Web origin.
 */
export function isDownloadUrlPermitted(documentOrigin: string, downloadUrl: string): boolean {
  let origin: URL;
  let target: URL;
  try {
    origin = new URL(documentOrigin);
    target = new URL(downloadUrl);
  } catch {
    return false;
  }
  if (
    (origin.protocol !== "http:" && origin.protocol !== "https:") ||
    origin.username !== "" ||
    origin.password !== ""
  ) {
    return false;
  }
  if (target.username !== "" || target.password !== "") return false;
  switch (target.protocol) {
    case "http:":
    case "https:":
      return isSameHttpOrigin(target, origin);
    case "blob:":
      try {
        return isSameHttpOrigin(new URL(target.pathname), origin);
      } catch {
        return false;
      }
    case "data:":
      return true;
    default:
      return false;
  }
}

// --------------------------------------------------------------------------
// Controller
// --------------------------------------------------------------------------

class HttpFailure extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

interface ActiveDownload {
  abort: AbortController;
  cancelled: boolean;
}

export interface DownloadControllerDeps {
  /** Resolves the target directory synchronously (default: Electron Downloads, else home). */
  getDownloadsDir(): string;
  showItemInFolder(filePath: string): void;
  /** Receives every contract-typed event (in addition to the renderer emission). */
  onEvent?(event: NativeDownloadEvent): void;
  /** Overrides the renderer emission (default: Web UI shape on `DOWNLOAD_EVENT_CHANNEL`). */
  emit?(event: NativeDownloadEvent): void;
  now?(): number;
  maxConcurrent?: number;
}

export interface DownloadController extends NativeDownloadController {
  hasActiveDownloads(): boolean;
  /**
   * Routes Chromium `will-download` events of `session` (for example `<a download>`
   * blob exports) into the Downloads folder when `resolveDocumentOrigin` confirms
   * the requesting document is on the live CodexHost Web origin. Returns a detach function.
   */
  attachSessionFallback(
    session: Session,
    resolveDocumentOrigin: (webContents?: WebContents) => string | null,
    isMainHomeWeb?: (webContents?: WebContents) => boolean,
  ): () => void;
}

export function createDownloadController(
  ctx: Pick<ShellCoreHostContext, "emitToMainRenderer">,
  deps: DownloadControllerDeps,
): DownloadController {
  const active = new Map<string, ActiveDownload>();
  const completed = new Map<string, string>();
  const now = deps.now ?? Date.now;
  const maxConcurrent = deps.maxConcurrent ?? MAX_CONCURRENT_DOWNLOADS;
  let commitQueue: Promise<unknown> = Promise.resolve();
  let fallbackSeq = 1;
  let fallbackInflight = 0;
  const reservedFallbackPaths = new Set<string>();

  const emit = (event: NativeDownloadEvent) => {
    deps.onEvent?.(event);
    if (deps.emit) deps.emit(event);
    else ctx.emitToMainRenderer(DOWNLOAD_EVENT_CHANNEL, toWebUiDownloadEvent(event));
  };

  const recordCompleted = (id: string, filePath: string) => {
    completed.delete(id);
    completed.set(id, filePath);
    while (completed.size > MAX_COMPLETED_RECORDS) {
      const oldest = completed.keys().next().value;
      if (oldest === undefined) break;
      completed.delete(oldest);
    }
  };

  /** Serializes commits so concurrent downloads never race for the same `name (n)` slot. */
  const commit = (dir: string, partPath: string, fileName: string) => {
    const next = commitQueue.then(() => commitPartFileWithoutOverwrite(dir, partPath, fileName));
    commitQueue = next.catch(() => {});
    return next;
  };

  const requestOnce = (
    endpoint: LoopbackEndpoint,
    host: string,
    requestPath: string,
    signal: AbortSignal,
  ) =>
    new Promise<IncomingMessage>((resolve, reject) => {
      let connected = false;
      const request = http.request({
        host,
        port: endpoint.port,
        method: "GET",
        path: requestPath,
        headers: endpoint.headers,
        agent: false,
        maxHeaderSize: MAX_HEADER_BYTES,
        signal,
      });
      const handshakeTimer = setTimeout(
        () => request.destroy(new Error("Timed out waiting for the local server response")),
        HANDSHAKE_TIMEOUT_MS,
      );
      request.on("socket", (socket) => {
        if (!socket.connecting) {
          connected = true;
          return;
        }
        const connectTimer = setTimeout(
          () => request.destroy(new Error("Timed out connecting to the local server")),
          CONNECT_TIMEOUT_MS,
        );
        socket.once("connect", () => {
          connected = true;
          clearTimeout(connectTimer);
        });
        socket.once("close", () => clearTimeout(connectTimer));
      });
      request.once("response", (response) => {
        clearTimeout(handshakeTimer);
        resolve(response);
      });
      request.once("error", (error) => {
        clearTimeout(handshakeTimer);
        Object.assign(error, { beforeConnect: !connected });
        reject(error);
      });
      request.end();
    });

  const connect = async (endpoint: LoopbackEndpoint, requestPath: string, signal: AbortSignal) => {
    let lastError: unknown = null;
    for (const host of endpoint.hosts) {
      try {
        return await requestOnce(endpoint, host, requestPath, signal);
      } catch (error) {
        lastError = error;
        if (signal.aborted || !(error as { beforeConnect?: boolean }).beforeConnect) throw error;
      }
    }
    throw lastError ?? new Error("No loopback address available");
  };

  const readErrorSnippet = async (response: IncomingMessage): Promise<string> => {
    const chunks: Buffer[] = [];
    let size = 0;
    try {
      for await (const chunk of response) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
        chunks.push(buffer);
        size += buffer.length;
        if (size >= MAX_ERROR_BODY_BYTES) break;
      }
    } catch {}
    response.destroy();
    return Buffer.concat(chunks)
      .subarray(0, MAX_ERROR_BODY_BYTES)
      .toString("utf8")
      .replace(/\uFFFD+$/, "")
      .trim();
  };

  const run = async (
    id: string,
    job: ActiveDownload,
    endpoint: LoopbackEndpoint,
    dir: string,
    params: DownloadStartParams,
    fallbackName: string,
  ): Promise<void> => {
    const query = new URLSearchParams({ sessionId: params.sessionId, path: params.path });
    const requestPath = `${WORKSPACE_DOWNLOAD_PATH}?${query.toString()}`;
    let partPath: string | null = null;
    let handle: FileHandle | null = null;
    let output: WriteStream | null = null;
    let committed = false;
    try {
      const response = await connect(endpoint, requestPath, job.abort.signal);
      if (response.statusCode !== 200) {
        const status = response.statusCode ?? 0;
        const detail = await readErrorSnippet(response);
        throw new HttpFailure(status, detail || `HTTP ${status}`);
      }
      const lengthHeader = response.headers["content-length"];
      const totalBytes =
        typeof lengthHeader === "string" && /^\d+$/.test(lengthHeader)
          ? Number(lengthHeader)
          : null;
      const fileName =
        parseContentDispositionFilename(response.headers["content-disposition"]) ?? fallbackName;

      await fsp.mkdir(dir, { recursive: true });
      ({ partPath, handle } = await createPartFile(dir, id));
      emit({ id, phase: "started", fileName, receivedBytes: 0, totalBytes });

      let received = 0;
      let lastEmitAt = now();
      let lastEmitBytes = 0;
      const progress = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          received += chunk.length;
          const at = now();
          const elapsed = at - lastEmitAt;
          const sinceBytes = received - lastEmitBytes;
          if (elapsed >= PROGRESS_EMIT_INTERVAL_MS || sinceBytes >= PROGRESS_EMIT_MIN_BYTES) {
            const speed = elapsed > 0 ? (sinceBytes * 1000) / elapsed : null;
            lastEmitAt = at;
            lastEmitBytes = received;
            emit({
              id,
              phase: "progress",
              fileName,
              receivedBytes: received,
              totalBytes,
              speedBytesPerSec: speed,
            });
          }
          callback(null, chunk);
        },
      });
      response.setTimeout(STREAM_IDLE_TIMEOUT_MS, () =>
        response.destroy(new Error("Download stalled: the local server stopped sending data")),
      );
      // The stream owns the handle from here on and fsyncs it before closing.
      output = handle.createWriteStream({ flush: true });
      handle = null;
      await pipeline(response, progress, output, { signal: job.abort.signal });

      if (totalBytes !== null && received !== totalBytes) {
        throw new Error(`Download ended early (${received} of ${totalBytes} bytes)`);
      }
      const savedPath = await commit(dir, partPath, fileName);
      committed = true;
      recordCompleted(id, savedPath);
      emit({
        id,
        phase: "completed",
        fileName: path.basename(savedPath),
        receivedBytes: received,
        totalBytes: totalBytes ?? received,
        filePath: savedPath,
      });
    } catch (error) {
      if (job.cancelled) {
        emit({ id, phase: "cancelled", fileName: fallbackName });
      } else if (error instanceof HttpFailure) {
        emit({
          id,
          phase: "failed",
          fileName: fallbackName,
          error: error.message,
          httpStatus: error.status,
        });
      } else {
        const message = error instanceof Error ? error.message : String(error);
        emit({ id, phase: "failed", fileName: fallbackName, error: message });
      }
    } finally {
      active.delete(id);
      if (output && !output.closed) {
        // The part file must be closed before it can be removed on Windows.
        const closed = once(output, "close").catch(() => {});
        output.destroy();
        await closed;
      }
      if (handle) await handle.close().catch(() => {});
      if (partPath && !committed) await fsp.rm(partPath, { force: true }).catch(() => {});
    }
  };

  return {
    async start(params, homeOrigin, sessionCookieHeader) {
      const id = typeof params?.id === "string" ? params.id : "";
      if (id.trim().length === 0 || id.length > MAX_ID_LEN) {
        throw new Error("Invalid download identifier");
      }
      const sessionId = typeof params.sessionId === "string" ? params.sessionId : "";
      const workspacePath = typeof params.path === "string" ? params.path : "";
      if (
        sessionId.trim().length === 0 ||
        workspacePath.trim().length === 0 ||
        workspacePath.includes("\0") ||
        sessionId.includes("\0")
      ) {
        throw new Error("Invalid workspace file download request");
      }
      const endpoint = resolveLoopbackEndpoint(homeOrigin, sessionCookieHeader);
      if (active.has(id)) throw new Error("A download with this ID is already in progress");
      if (active.size >= maxConcurrent) throw new Error("Too many concurrent downloads");
      const dir = deps.getDownloadsDir();
      const fallbackName = resolveFallbackFileName(params.suggestedName, workspacePath);
      const job: ActiveDownload = { abort: new AbortController(), cancelled: false };
      active.set(id, job);
      void run(id, job, endpoint, dir, { ...params, sessionId, path: workspacePath }, fallbackName);
    },

    cancel(id) {
      const job = active.get(id);
      if (!job) return false;
      job.cancelled = true;
      job.abort.abort();
      return true;
    },

    async reveal(id) {
      const filePath = completed.get(id);
      if (!filePath) throw new Error("Download path is not available");
      if (!path.isAbsolute(filePath) || !existsSync(filePath)) {
        throw new Error("Downloaded file no longer exists");
      }
      deps.showItemInFolder(filePath);
    },

    cancelAll() {
      for (const job of active.values()) {
        job.cancelled = true;
        job.abort.abort();
      }
    },

    hasActiveDownloads() {
      return active.size > 0 || fallbackInflight > 0;
    },

    attachSessionFallback(session, resolveDocumentOrigin, isMainHomeWeb) {
      const allocateFallbackPath = (dir: string, name: string): string => {
        for (let counter = 0; counter < MAX_COMMIT_ATTEMPTS; counter += 1) {
          const candidate = path.join(dir, candidateFileName(name, counter));
          if (!existsSync(candidate) && !reservedFallbackPaths.has(candidate)) {
            return candidate;
          }
        }
        throw new Error("Could not allocate a non-conflicting download filename");
      };

      const onWillDownload = (
        event: { preventDefault(): void },
        item: DownloadItem,
        webContents: WebContents | undefined,
      ) => {
        const rawOrigin = resolveDocumentOrigin(webContents);
        const origin = typeof rawOrigin === "string" ? rawOrigin.trim() : "";
        const url = item.getURL();
        if (!origin || !isDownloadUrlPermitted(origin, url)) {
          // Never log the URL: it can carry tokens.
          event.preventDefault();
          return;
        }
        const emitLocalUiEvents = isMainHomeWeb ? Boolean(isMainHomeWeb(webContents)) : true;
        let target: string;
        try {
          const dir = deps.getDownloadsDir();
          mkdirSync(dir, { recursive: true });
          const name =
            sanitizeFileName(item.getFilename()) ??
            sanitizeFileName(decodeUrlBasename(new URL(url).pathname.split("/").pop() ?? "")) ??
            "download";
          target = allocateFallbackPath(dir, name);
        } catch {
          event.preventDefault();
          return;
        }
        reservedFallbackPaths.add(target);
        item.setSavePath(target);
        fallbackInflight += 1;
        item.once("done", (_doneEvent, state) => {
          reservedFallbackPaths.delete(target);
          fallbackInflight = Math.max(0, fallbackInflight - 1);
          if (!emitLocalUiEvents || (isMainHomeWeb && !isMainHomeWeb(webContents))) return;
          const id = `webview-download-${fallbackSeq++}`;
          const savedPath = item.getSavePath() || target;
          const fileName = path.basename(savedPath);
          if (state === "completed") {
            recordCompleted(id, savedPath);
            const size = item.getReceivedBytes();
            emit({
              id,
              phase: "completed",
              fileName,
              receivedBytes: size,
              totalBytes: size,
              filePath: savedPath,
            });
          } else if (state === "cancelled") {
            emit({ id, phase: "cancelled", fileName });
          } else {
            emit({ id, phase: "failed", fileName, error: "Download failed" });
          }
        });
      };
      session.on("will-download", onWillDownload);
      return () => {
        session.removeListener("will-download", onWillDownload);
      };
    },
  };
}

/** Default downloads directory resolver backed by Electron `app.getPath("downloads")`. */
export function defaultDownloadsDirResolver(getPath: (name: "downloads" | "home") => string) {
  return () => {
    let preferred: string | null = null;
    try {
      preferred = getPath("downloads");
    } catch {}
    let home = os.homedir();
    try {
      home = getPath("home");
    } catch {}
    return resolveDownloadsDir(preferred, home);
  };
}
