/**
 * Controlled host-side download registry and authenticated HTTP endpoint for the sidebar browser.
 *
 * Files triggered inside the headless Chromium instance are staged under an isolated directory,
 * validated against per-file and total byte quotas, persisted under opaque `downloadId` names
 * (never untrusted suggested filenames), and streamed back to authenticated same-origin viewers.
 */

import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, readdir, realpath, rm, stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import {
  SIDEBAR_BROWSER_DOWNLOADS_PATH,
  isSidebarBrowserDownloadId,
  type SidebarBrowserDownloadEvent,
} from "@codexhost/shared-contracts/sidebar-browser";

import type { RequestTrust } from "./request-trust.ts";
import { formatAttachmentContentDisposition } from "./workspace-file-actions.ts";

export const DEFAULT_SIDEBAR_BROWSER_MAX_DOWNLOAD_BYTES = 100 * 1024 * 1024;
export const DEFAULT_SIDEBAR_BROWSER_MAX_TOTAL_BYTES = 500 * 1024 * 1024;
export const DEFAULT_SIDEBAR_BROWSER_MAX_ENTRIES = 64;
export const DEFAULT_SIDEBAR_BROWSER_MAX_CONCURRENT_DOWNLOADS = 8;
export const DEFAULT_SIDEBAR_BROWSER_DOWNLOAD_TTL_MS = 30 * 60_000;

const MAX_FILENAME_LENGTH = 180;
const STAGING_WATCH_INTERVAL_MS = 500;
const CONTROL_AND_BIDI_PATTERN = /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/gu;
const ILLEGAL_FILENAME_CHARS_PATTERN = /[<>:"|?*]/gu;

const DOWNLOAD_SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "Cache-Control": "no-store",
  "Content-Security-Policy": "sandbox; default-src 'none'",
} as const;

/** Minimal subset of Playwright's `Download` needed by the download manager. */
export interface SidebarBrowserDownloadLike {
  suggestedFilename(): string;
  failure(): Promise<string | null>;
  path?(): Promise<string | null>;
  saveAs(path: string): Promise<void>;
  cancel(): Promise<void>;
  delete(): Promise<void>;
}

export interface SidebarBrowserDownloadEntry {
  readonly downloadId: string;
  readonly tabId: string;
  readonly fileName: string;
  readonly filePath: string;
  readonly sizeBytes: number;
  readonly createdAt: number;
  readonly expiresAt: number;
}

export interface SidebarBrowserDownloadsOptions {
  readonly rootDirectory: string;
  readonly maxFileBytes?: number;
  readonly maxTotalBytes?: number;
  readonly maxEntries?: number;
  readonly maxConcurrentDownloads?: number;
  readonly ttlMs?: number;
  readonly now?: () => number;
  readonly watchIntervalMs?: number;
}

interface ActiveDownloadState {
  readonly download: SidebarBrowserDownloadLike;
  exceededSizeLimit: boolean;
}

/**
 * Sanitize an untrusted `suggestedFilename` for display and `Content-Disposition`.
 * Strips path separators, traversal segments, control/bidi characters, and reserved punctuation.
 */
export function sanitizeSidebarBrowserDownloadFilename(raw: string | undefined): string {
  const cleaned = (raw ?? "").replace(CONTROL_AND_BIDI_PATTERN, "").trim();
  if (!cleaned) return "download";
  const segments = cleaned
    .split(/[\\/]+/u)
    .map((part) => part.trim())
    .filter((part) => part.length > 0 && part !== "." && part !== "..");
  const leaf = segments.at(-1);
  if (!leaf) return "download";
  const normalized = leaf
    .replace(/\.\.+/gu, ".")
    .replace(ILLEGAL_FILENAME_CHARS_PATTERN, "_")
    .replace(/^[.\s]+|[.\s]+$/gu, "");
  if (!normalized || /^\.+$/u.test(normalized)) return "download";
  if (normalized.length <= MAX_FILENAME_LENGTH) return normalized;
  const dot = normalized.lastIndexOf(".");
  if (dot > 0 && dot < normalized.length - 1) {
    const ext = normalized.slice(dot);
    if (ext.length <= 24) {
      const stem = normalized.slice(0, MAX_FILENAME_LENGTH - ext.length).replace(/[.\s]+$/u, "");
      if (stem.length > 0) return `${stem}${ext}`;
    }
  }
  return normalized.slice(0, MAX_FILENAME_LENGTH);
}

function formatSizeLimitError(maxFileBytes: number): string {
  const mib = maxFileBytes / (1024 * 1024);
  const label =
    maxFileBytes >= 1024 * 1024
      ? `${Number.isInteger(mib) ? String(mib) : mib.toFixed(1)} MB`
      : `${String(maxFileBytes)} bytes`;
  return `File exceeds the ${label} download limit.`;
}

function formatDownloadFailure(reason: string): string {
  const trimmed = reason.trim();
  if (!trimmed || trimmed.toLowerCase() === "canceled") return "Download was canceled.";
  return trimmed.slice(0, 240);
}

export class SidebarBrowserDownloads {
  readonly rootDirectory: string;
  readonly stagingDirectory: string;
  readonly filesDirectory: string;

  private readonly maxFileBytes: number;
  private readonly maxTotalBytes: number;
  private readonly maxEntries: number;
  private readonly maxConcurrentDownloads: number;
  private readonly ttlMs: number;
  private readonly nowFn: () => number;
  private readonly watchIntervalMs: number;
  private readonly entries = new Map<string, SidebarBrowserDownloadEntry>();
  private readonly activeDownloads = new Set<ActiveDownloadState>();
  private readonly handledOversizedStagingFiles = new Set<string>();
  private stagingWatcher: ReturnType<typeof setInterval> | undefined;
  private totalBytes = 0;
  private browserEpoch = 0;
  private closed = false;

  constructor(options: SidebarBrowserDownloadsOptions) {
    this.rootDirectory = options.rootDirectory;
    this.stagingDirectory = join(options.rootDirectory, "staging");
    this.filesDirectory = join(options.rootDirectory, "files");
    this.maxFileBytes = Math.max(
      1,
      options.maxFileBytes ?? DEFAULT_SIDEBAR_BROWSER_MAX_DOWNLOAD_BYTES,
    );
    this.maxTotalBytes = Math.max(
      this.maxFileBytes,
      options.maxTotalBytes ?? DEFAULT_SIDEBAR_BROWSER_MAX_TOTAL_BYTES,
    );
    this.maxEntries = Math.max(1, options.maxEntries ?? DEFAULT_SIDEBAR_BROWSER_MAX_ENTRIES);
    this.maxConcurrentDownloads = Math.max(
      1,
      options.maxConcurrentDownloads ?? DEFAULT_SIDEBAR_BROWSER_MAX_CONCURRENT_DOWNLOADS,
    );
    this.ttlMs = Math.max(1, options.ttlMs ?? DEFAULT_SIDEBAR_BROWSER_DOWNLOAD_TTL_MS);
    this.nowFn = options.now ?? (() => Date.now());
    this.watchIntervalMs = Math.max(25, options.watchIntervalMs ?? STAGING_WATCH_INTERVAL_MS);
  }

  get entryCount(): number {
    return this.entries.size;
  }

  get storedBytes(): number {
    return this.totalBytes;
  }

  /** Clear stale artifacts from previous runs and create fresh staging and storage directories. */
  async prepareForLaunch(): Promise<void> {
    if (this.closed) return;
    this.browserEpoch += 1;
    this.handledOversizedStagingFiles.clear();
    await this.clearStoredEntries();
    await rm(this.stagingDirectory, { recursive: true, force: true }).catch(() => undefined);
    await rm(this.filesDirectory, { recursive: true, force: true }).catch(() => undefined);
    await mkdir(this.stagingDirectory, { recursive: true });
    await mkdir(this.filesDirectory, { recursive: true });
  }

  /** Track one Playwright `download` event from start through validation and persistence. */
  async handleDownload(
    tabId: string,
    download: SidebarBrowserDownloadLike,
    emit: (event: SidebarBrowserDownloadEvent) => void,
  ): Promise<void> {
    if (this.closed) {
      await download.cancel().catch(() => undefined);
      await download.delete().catch(() => undefined);
      return;
    }
    const downloadId = randomUUID();
    const fileName = sanitizeSidebarBrowserDownloadFilename(download.suggestedFilename());
    if (this.activeDownloads.size >= this.maxConcurrentDownloads) {
      await download.cancel().catch(() => undefined);
      await download.delete().catch(() => undefined);
      emit({
        type: "download",
        downloadId,
        tabId,
        fileName,
        state: "failed",
        error: "Too many concurrent downloads.",
      });
      return;
    }

    const epoch = this.browserEpoch;
    emit({
      type: "download",
      downloadId,
      tabId,
      fileName,
      state: "started",
    });

    const active: ActiveDownloadState = { download, exceededSizeLimit: false };
    this.activeDownloads.add(active);
    this.ensureStagingWatcher();

    try {
      let failure: string | null = null;
      try {
        failure = await download.failure();
      } catch (error) {
        failure = error instanceof Error ? error.message : String(error);
      }

      if (this.closed || epoch !== this.browserEpoch) {
        await download.delete().catch(() => undefined);
        return;
      }

      if (active.exceededSizeLimit) {
        await download.delete().catch(() => undefined);
        emit({
          type: "download",
          downloadId,
          tabId,
          fileName,
          state: "failed",
          error: formatSizeLimitError(this.maxFileBytes),
        });
        return;
      }

      if (failure !== null) {
        await download.delete().catch(() => undefined);
        emit({
          type: "download",
          downloadId,
          tabId,
          fileName,
          state: "failed",
          error: formatDownloadFailure(failure),
        });
        return;
      }

      // Check staged file size before copying into controlled storage when a local path is exposed.
      if (typeof download.path === "function") {
        const stagedPath = await download.path().catch(() => null);
        if (stagedPath !== null) {
          const stagedMeta = await stat(stagedPath).catch(() => undefined);
          if (stagedMeta !== undefined && stagedMeta.size > this.maxFileBytes) {
            await download.delete().catch(() => undefined);
            emit({
              type: "download",
              downloadId,
              tabId,
              fileName,
              state: "failed",
              error: formatSizeLimitError(this.maxFileBytes),
            });
            return;
          }
        }
      }

      const destPath = join(this.filesDirectory, downloadId);
      try {
        await mkdir(this.filesDirectory, { recursive: true });
        await download.saveAs(destPath);
        await download.delete().catch(() => undefined);

        const meta = await stat(destPath);
        if (!meta.isFile()) {
          await rm(destPath, { force: true }).catch(() => undefined);
          emit({
            type: "download",
            downloadId,
            tabId,
            fileName,
            state: "failed",
            error: "Downloaded item is not a regular file.",
          });
          return;
        }
        if (meta.size > this.maxFileBytes) {
          await rm(destPath, { force: true }).catch(() => undefined);
          emit({
            type: "download",
            downloadId,
            tabId,
            fileName,
            state: "failed",
            error: formatSizeLimitError(this.maxFileBytes),
          });
          return;
        }
        if (this.closed || epoch !== this.browserEpoch) {
          await rm(destPath, { force: true }).catch(() => undefined);
          return;
        }

        await this.prune();
        await this.evictToFit(meta.size);
        if (this.closed || epoch !== this.browserEpoch) {
          await rm(destPath, { force: true }).catch(() => undefined);
          return;
        }

        const now = this.nowFn();
        this.entries.set(downloadId, {
          downloadId,
          tabId,
          fileName,
          filePath: destPath,
          sizeBytes: meta.size,
          createdAt: now,
          expiresAt: now + this.ttlMs,
        });
        this.totalBytes += meta.size;

        emit({
          type: "download",
          downloadId,
          tabId,
          fileName,
          state: "completed",
          sizeBytes: meta.size,
        });
      } catch (error) {
        await rm(destPath, { force: true }).catch(() => undefined);
        await download.delete().catch(() => undefined);
        if (this.closed || epoch !== this.browserEpoch) return;
        emit({
          type: "download",
          downloadId,
          tabId,
          fileName,
          state: "failed",
          error: formatDownloadFailure(error instanceof Error ? error.message : String(error)),
        });
      }
    } finally {
      this.activeDownloads.delete(active);
      this.stopStagingWatcherIfIdle();
      if (this.activeDownloads.size === 0 && !this.closed && epoch === this.browserEpoch) {
        await this.cleanupStagingDirectory();
      }
    }
  }

  /** Look up one active, non-expired download entry by opaque ID. */
  async resolve(downloadId: string): Promise<SidebarBrowserDownloadEntry | undefined> {
    if (this.closed || !isSidebarBrowserDownloadId(downloadId)) return undefined;
    const entry = this.entries.get(downloadId);
    if (entry === undefined) return undefined;
    if (this.nowFn() >= entry.expiresAt) {
      await this.removeEntry(downloadId);
      return undefined;
    }
    return entry;
  }

  /** Remove TTL-expired entries and delete their backing files. */
  async prune(): Promise<number> {
    const now = this.nowFn();
    const expired: string[] = [];
    for (const [id, entry] of this.entries) {
      if (now >= entry.expiresAt) expired.push(id);
    }
    for (const id of expired) {
      await this.removeEntry(id);
    }
    return expired.length;
  }

  /** Clean up staging and stored files when the idle browser instance stops. */
  async clearOnBrowserStop(): Promise<void> {
    this.browserEpoch += 1;
    this.handledOversizedStagingFiles.clear();
    await this.cancelActiveDownloads();
    await this.clearStoredEntries();
    await rm(this.stagingDirectory, { recursive: true, force: true }).catch(() => undefined);
    await rm(this.filesDirectory, { recursive: true, force: true }).catch(() => undefined);
  }

  async close(): Promise<void> {
    this.closed = true;
    this.handledOversizedStagingFiles.clear();
    this.stopStagingWatcher();
    await this.cancelActiveDownloads();
    await this.clearStoredEntries();
    await rm(this.rootDirectory, { recursive: true, force: true }).catch(() => undefined);
  }

  private async cancelActiveDownloads(): Promise<void> {
    const pending = [...this.activeDownloads];
    this.activeDownloads.clear();
    this.stopStagingWatcher();
    await Promise.all(
      pending.map(async (item) => {
        await item.download.cancel().catch(() => undefined);
        await item.download.delete().catch(() => undefined);
      }),
    );
  }

  private async clearStoredEntries(): Promise<void> {
    const paths = [...this.entries.values()].map((entry) => entry.filePath);
    this.entries.clear();
    this.totalBytes = 0;
    await Promise.all(
      paths.map((filePath) => rm(filePath, { force: true }).catch(() => undefined)),
    );
  }

  private async removeEntry(downloadId: string): Promise<void> {
    const entry = this.entries.get(downloadId);
    if (entry === undefined) return;
    this.entries.delete(downloadId);
    this.totalBytes = Math.max(0, this.totalBytes - entry.sizeBytes);
    await rm(entry.filePath, { force: true }).catch(() => undefined);
  }

  private async evictToFit(incomingBytes: number): Promise<void> {
    while (
      this.entries.size > 0 &&
      (this.entries.size >= this.maxEntries || this.totalBytes + incomingBytes > this.maxTotalBytes)
    ) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      await this.removeEntry(oldestKey);
    }
  }

  private ensureStagingWatcher(): void {
    if (this.stagingWatcher !== undefined || this.activeDownloads.size === 0) return;
    this.stagingWatcher = setInterval(() => {
      void this.checkStagingSizes();
    }, this.watchIntervalMs);
    this.stagingWatcher.unref();
  }

  private stopStagingWatcherIfIdle(): void {
    if (this.activeDownloads.size === 0) this.stopStagingWatcher();
  }

  private stopStagingWatcher(): void {
    if (this.stagingWatcher !== undefined) {
      clearInterval(this.stagingWatcher);
      this.stagingWatcher = undefined;
    }
  }

  private async cleanupStagingDirectory(): Promise<void> {
    const names = await readdir(this.stagingDirectory).catch(() => []);
    await Promise.all(
      names.map(async (name) => {
        const removed = await rm(join(this.stagingDirectory, name), {
          recursive: true,
          force: true,
        }).then(
          () => true,
          () => false,
        );
        if (removed) this.handledOversizedStagingFiles.delete(name);
      }),
    );
  }

  /** Abort in-flight browser downloads early if a staged file grows past the per-file cap. */
  private async checkStagingSizes(): Promise<void> {
    if (this.activeDownloads.size === 0 || this.closed) return;
    const names = await readdir(this.stagingDirectory).catch(() => []);
    let exceeded = false;
    for (const name of names) {
      if (this.handledOversizedStagingFiles.has(name)) continue;
      const info = await stat(join(this.stagingDirectory, name)).catch(() => undefined);
      if (info !== undefined && info.isFile() && info.size > this.maxFileBytes) {
        this.handledOversizedStagingFiles.add(name);
        exceeded = true;
      }
    }
    if (exceeded) {
      for (const active of [...this.activeDownloads]) {
        if (!active.exceededSizeLimit) {
          active.exceededSizeLimit = true;
          void active.download.cancel().catch(() => undefined);
        }
      }
    }
  }
}

/**
 * Serve `GET` / `HEAD` `/api/sidebar-browser/downloads/:downloadId` for authenticated callers.
 * Caller must have already passed the server's auth gate (`AccessAuth.gate`).
 * @returns `true` when the pathname matched the downloads prefix and the response was handled.
 */
export async function serveSidebarBrowserDownload(
  downloads: SidebarBrowserDownloads,
  request: IncomingMessage,
  response: ServerResponse,
  pathname: string,
  trust?: Pick<RequestTrust, "sameOrigin">,
): Promise<boolean> {
  const prefix = `${SIDEBAR_BROWSER_DOWNLOADS_PATH}/`;
  if (!pathname.startsWith(prefix)) return false;

  const isHead = request.method === "HEAD";
  if (request.method !== "GET" && !isHead) {
    response.writeHead(405, DOWNLOAD_SECURITY_HEADERS).end();
    return true;
  }

  if (trust !== undefined && !trust.sameOrigin(request)) {
    response
      .writeHead(403, { "content-type": "text/plain", ...DOWNLOAD_SECURITY_HEADERS })
      .end(isHead ? undefined : "cross-origin request rejected");
    return true;
  }

  const rawId = pathname.slice(prefix.length);
  if (!isSidebarBrowserDownloadId(rawId)) {
    response.writeHead(404, DOWNLOAD_SECURITY_HEADERS).end();
    return true;
  }

  const entry = await downloads.resolve(rawId);
  if (entry === undefined) {
    response.writeHead(404, DOWNLOAD_SECURITY_HEADERS).end();
    return true;
  }

  let file;
  try {
    const [realRoot, realTarget] = await Promise.all([
      realpath(downloads.filesDirectory),
      realpath(entry.filePath),
    ]);
    const boundedPrefix = realRoot.endsWith(sep) ? realRoot : `${realRoot}${sep}`;
    if (!realTarget.startsWith(boundedPrefix)) {
      response.writeHead(404, DOWNLOAD_SECURITY_HEADERS).end();
      return true;
    }

    file = await open(realTarget, constants.O_RDONLY | constants.O_NONBLOCK);
    const meta = await file.stat();
    if (!meta.isFile()) {
      response.writeHead(404, DOWNLOAD_SECURITY_HEADERS).end();
      return true;
    }

    response.writeHead(200, {
      "Content-Type": "application/octet-stream",
      "Content-Disposition": formatAttachmentContentDisposition(entry.fileName),
      "Content-Length": String(meta.size),
      ...DOWNLOAD_SECURITY_HEADERS,
    });

    if (isHead || meta.size === 0) {
      response.end();
      return true;
    }

    await pipeline(
      file.createReadStream({ autoClose: false, end: Math.max(0, meta.size - 1) }),
      response,
    );
  } catch {
    if (!response.headersSent && !response.destroyed && !response.writableEnded) {
      response.writeHead(404, DOWNLOAD_SECURITY_HEADERS).end();
    } else if (!response.destroyed) {
      response.destroy();
    }
  } finally {
    await file?.close();
  }
  return true;
}
