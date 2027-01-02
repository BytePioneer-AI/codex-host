/**
 * Owning-host image thumbnail preview contract, bounded Worker-thread scheduler,
 * single-flight cancellation, and bounded LRU memory/disk cache.
 */
import { createHash, randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, realpathSync } from "node:fs";
import { readdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import {
  computeThumbnailTargetSize,
  DEFAULT_PREVIEW_WIDTH_PX,
  isAnimatedOrVectorImage,
  MAX_PREVIEW_WIDTH_PX,
  MAX_SOURCE_DECODE_PIXELS,
  MAX_THUMBNAIL_HEIGHT_PX,
  MAX_THUMBNAIL_PIXELS,
  MIN_PREVIEW_WIDTH_PX,
  parseExifOrientation,
  resizeRgbaImage,
  type DecodedRgbaImage,
  type ThumbnailTransformInput,
  type ThumbnailTransformOutput,
} from "./image-preview-codec.ts";
import type { ThumbnailWorkerRequest, ThumbnailWorkerResponse } from "./image-thumbnail-worker.ts";
import type { DataDir } from "./store.ts";

export {
  computeThumbnailTargetSize,
  DEFAULT_PREVIEW_WIDTH_PX,
  MAX_PREVIEW_WIDTH_PX,
  MAX_SOURCE_DECODE_PIXELS,
  MAX_THUMBNAIL_HEIGHT_PX,
  MAX_THUMBNAIL_PIXELS,
  MIN_PREVIEW_WIDTH_PX,
  resizeRgbaImage,
  type DecodedRgbaImage,
};

export const IMAGE_PREVIEW_QUERY_PARAM = "imagePreview";
export const IMAGE_PREVIEW_WIDTH_QUERY_PARAM = "previewWidth";
export const IMAGE_PREVIEW_THUMBNAIL_VALUE = "thumbnail";
export const IMAGE_PREVIEW_HEADER = "X-CodexHost-Image-Preview";
export const PREVIEW_WIDTH_BUCKET_PX = 64;

const THUMBNAIL_VARIANT_VERSION = "v1";
const PNG_NO_RESIZE_SKIP_BYTES = 96 * 1024;
const JPEG_NO_RESIZE_SKIP_BYTES = 128 * 1024;
const DEFAULT_MAX_MEMORY_ENTRIES = 128;
const DEFAULT_MAX_MEMORY_BYTES = 24 * 1024 * 1024;
const DEFAULT_MAX_PASSTHROUGH_ENTRIES = 512;
const DEFAULT_MAX_CONCURRENT = 2;
const DEFAULT_MAX_DISK_ENTRIES = 512;
const DEFAULT_MAX_DISK_BYTES = 64 * 1024 * 1024;
const DEFAULT_WORKER_IDLE_TIMEOUT_MS = 30_000;
const DISK_CACHE_MAGIC = Buffer.from("CHTH\x01", "binary");
const STRICT_PREVIEW_WIDTH_PATTERN = /^[1-9]\d{0,4}$/u;

export interface ImagePreviewRequest {
  readonly kind: "thumbnail";
  /** Clamped, bucketed physical target width in pixels. */
  readonly previewWidth: number;
}

export interface ImagePreviewSource {
  readonly bytes: Buffer;
  readonly leaf: string;
  readonly mediaType: string;
  readonly width: number;
  readonly height: number;
}

export interface ImagePreviewResolution {
  readonly isThumbnail: boolean;
  readonly bytes: Buffer;
  readonly mediaType: string;
  readonly width: number;
  readonly height: number;
  readonly originalWidth: number;
  readonly originalHeight: number;
  readonly etag: string;
}

export interface ImagePreviewThumbnailServiceOptions {
  readonly maxMemoryEntries?: number;
  readonly maxMemoryBytes?: number;
  readonly maxConcurrent?: number;
  readonly maxDecodePixels?: number;
  readonly cacheDir?: string;
  readonly maxDiskEntries?: number;
  readonly maxDiskBytes?: number;
  readonly workerScript?: string;
  readonly workerIdleTimeoutMs?: number;
}

/** Clamp and round up a requested physical width into 64px cache buckets. */
export function normalizePreviewWidth(rawWidth: number | undefined): number {
  if (rawWidth === undefined || !Number.isFinite(rawWidth) || rawWidth <= 0) {
    return DEFAULT_PREVIEW_WIDTH_PX;
  }
  const clamped = Math.max(
    MIN_PREVIEW_WIDTH_PX,
    Math.min(MAX_PREVIEW_WIDTH_PX, Math.ceil(rawWidth)),
  );
  return Math.min(
    MAX_PREVIEW_WIDTH_PX,
    Math.ceil(clamped / PREVIEW_WIDTH_BUCKET_PX) * PREVIEW_WIDTH_BUCKET_PX,
  );
}

/** Parse optional `imagePreview=thumbnail&previewWidth=<px>` query parameters (permissive). */
export function parseImagePreviewRequest(
  searchParams: URLSearchParams,
): ImagePreviewRequest | undefined {
  const mode = searchParams.get(IMAGE_PREVIEW_QUERY_PARAM)?.trim().toLowerCase();
  if (mode !== IMAGE_PREVIEW_THUMBNAIL_VALUE) return undefined;
  const rawWidth = searchParams.get(IMAGE_PREVIEW_WIDTH_QUERY_PARAM)?.trim();
  const parsedWidth = rawWidth ? Number(rawWidth) : undefined;
  return {
    kind: "thumbnail",
    previewWidth: normalizePreviewWidth(parsedWidth),
  };
}

/** Parse optional preview parameters under a strict whitelist (e.g. `/api/session-attachment`). */
export function parseStrictImagePreviewRequest(
  searchParams: URLSearchParams,
):
  | { readonly ok: true; readonly preview: ImagePreviewRequest | undefined }
  | { readonly ok: false; readonly message: string } {
  const modes = searchParams.getAll(IMAGE_PREVIEW_QUERY_PARAM);
  const widths = searchParams.getAll(IMAGE_PREVIEW_WIDTH_QUERY_PARAM);
  if (modes.length > 1 || widths.length > 1) {
    return { ok: false, message: "Duplicate image preview parameters are not allowed." };
  }
  if (modes.length === 0) {
    if (widths.length > 0) {
      return { ok: false, message: "previewWidth requires imagePreview=thumbnail." };
    }
    return { ok: true, preview: undefined };
  }
  const mode = modes[0]?.trim().toLowerCase();
  if (mode !== IMAGE_PREVIEW_THUMBNAIL_VALUE) {
    return { ok: false, message: "Unsupported imagePreview value." };
  }
  if (widths.length === 0) {
    return {
      ok: true,
      preview: { kind: "thumbnail", previewWidth: DEFAULT_PREVIEW_WIDTH_PX },
    };
  }
  const rawWidth = widths[0]?.trim() ?? "";
  if (!STRICT_PREVIEW_WIDTH_PATTERN.test(rawWidth)) {
    return { ok: false, message: "previewWidth must be a positive integer." };
  }
  return {
    ok: true,
    preview: {
      kind: "thumbnail",
      previewWidth: normalizePreviewWidth(Number(rawWidth)),
    },
  };
}

/** Append normalized thumbnail query parameters onto an outgoing Peer request. */
export function appendImagePreviewQuery(
  query: URLSearchParams,
  preview: ImagePreviewRequest | undefined,
): void {
  if (!preview) return;
  query.set(IMAGE_PREVIEW_QUERY_PARAM, IMAGE_PREVIEW_THUMBNAIL_VALUE);
  query.set(IMAGE_PREVIEW_WIDTH_QUERY_PARAM, String(preview.previewWidth));
}

/**
 * Deterministic variant ETag for a generated thumbnail, distinct from original `"<leaf>"`
 * and compliant with `peerImageETag` (`/^(?:W\/)?"[a-z0-9._:-]{1,128}"$/iu`).
 */
export function thumbnailVariantETag(sourceLeaf: string, previewWidth: number): string {
  const digest = createHash("sha256")
    .update(sourceLeaf)
    .update("\0")
    .update(THUMBNAIL_VARIANT_VERSION)
    .update("\0")
    .update(String(previewWidth))
    .digest("hex")
    .slice(0, 40);
  return `"thumb-${THUMBNAIL_VARIANT_VERSION}-w${previewWidth}-${digest}"`;
}

/** Whether `If-None-Match` explicitly names `etag` (excluding wildcard `*`). */
export function matchesExactNonWildcardETag(condition: string | undefined, etag: string): boolean {
  if (!condition) return false;
  const trimmed = condition.trim();
  if (trimmed === "*") return false;
  const target = etag.replace(/^W\//u, "");
  return trimmed.split(",").some((part) => part.trim().replace(/^W\//u, "") === target);
}

/* =========================== Disk Cache Serialization =========================== */

interface CachedThumbnailEntry {
  readonly bytes: Buffer;
  readonly mediaType: string;
  readonly width: number;
  readonly height: number;
  readonly originalWidth: number;
  readonly originalHeight: number;
  readonly etag: string;
}

function diskFileName(cacheKey: string): string {
  const hash = createHash("sha256").update(cacheKey).digest("hex");
  return `${hash}.chthumb`;
}

function serializeDiskEntry(entry: CachedThumbnailEntry): Buffer {
  const meta = Buffer.from(
    JSON.stringify({
      mediaType: entry.mediaType,
      width: entry.width,
      height: entry.height,
      originalWidth: entry.originalWidth,
      originalHeight: entry.originalHeight,
      etag: entry.etag,
    }),
    "utf8",
  );
  const header = Buffer.allocUnsafe(DISK_CACHE_MAGIC.length + 4);
  DISK_CACHE_MAGIC.copy(header, 0);
  header.writeUInt32BE(meta.length, DISK_CACHE_MAGIC.length);
  return Buffer.concat([header, meta, entry.bytes]);
}

function parseDiskEntry(raw: Buffer, expectedEtag: string): CachedThumbnailEntry | undefined {
  if (raw.length < DISK_CACHE_MAGIC.length + 4) return undefined;
  if (!raw.subarray(0, DISK_CACHE_MAGIC.length).equals(DISK_CACHE_MAGIC)) return undefined;
  const metaLen = raw.readUInt32BE(DISK_CACHE_MAGIC.length);
  const metaStart = DISK_CACHE_MAGIC.length + 4;
  const metaEnd = metaStart + metaLen;
  if (metaLen === 0 || metaLen > 4096 || metaEnd >= raw.length) return undefined;
  try {
    const parsed = JSON.parse(raw.subarray(metaStart, metaEnd).toString("utf8")) as Record<
      string,
      unknown
    >;
    if (
      parsed.etag !== expectedEtag ||
      (parsed.mediaType !== "image/jpeg" && parsed.mediaType !== "image/png") ||
      typeof parsed.width !== "number" ||
      typeof parsed.height !== "number" ||
      typeof parsed.originalWidth !== "number" ||
      typeof parsed.originalHeight !== "number"
    ) {
      return undefined;
    }
    return {
      bytes: raw.subarray(metaEnd),
      mediaType: parsed.mediaType,
      width: parsed.width,
      height: parsed.height,
      originalWidth: parsed.originalWidth,
      originalHeight: parsed.originalHeight,
      etag: parsed.etag,
    };
  } catch {
    return undefined;
  }
}

/* =========================== Bounded Worker Resolution =========================== */

interface WorkerSpawnSpec {
  readonly path: string;
  readonly execArgv: string[];
}

function extractWorkerLoaderExecArgv(argv: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--import" || arg === "--loader" || arg === "-r" || arg === "--require") {
      const next = argv[i + 1];
      if (next !== undefined) {
        out.push(arg, next);
        i += 1;
      }
      continue;
    }
    if (
      arg.startsWith("--import=") ||
      arg.startsWith("--loader=") ||
      arg.startsWith("--require=")
    ) {
      out.push(arg);
    }
  }
  return out;
}

function resolveWorkerSpawnSpec(explicitScript?: string): WorkerSpawnSpec {
  if (explicitScript) {
    return {
      path: explicitScript,
      execArgv: explicitScript.endsWith(".ts") ? extractWorkerLoaderExecArgv(process.execArgv) : [],
    };
  }
  const bundledMjs = join(import.meta.dirname, "image-thumbnail-worker.mjs");
  if (existsSync(bundledMjs)) {
    return { path: bundledMjs, execArgv: [] };
  }
  const compiledJs = join(import.meta.dirname, "image-thumbnail-worker.js");
  if (existsSync(compiledJs)) {
    return { path: compiledJs, execArgv: [] };
  }
  const sourceTs = join(import.meta.dirname, "image-thumbnail-worker.ts");
  return {
    path: sourceTs,
    execArgv: extractWorkerLoaderExecArgv(process.execArgv),
  };
}

/* =========================== Thumbnail Service & Cache =========================== */

type PreparedOutcome =
  | { readonly kind: "thumbnail"; readonly entry: CachedThumbnailEntry }
  | { readonly kind: "passthrough" };

interface QueueWaiter {
  readonly signal: AbortSignal | undefined;
  resolve: () => void;
  readonly reject: (error: unknown) => void;
  settled: boolean;
}

interface ActiveFlight {
  readonly controller: AbortController;
  subscribers: number;
  readonly promise: Promise<PreparedOutcome>;
}

interface IdleWorkerEntry {
  readonly worker: Worker;
  readonly timer: NodeJS.Timeout;
  readonly onIdleError: () => void;
}

function abortError(signal?: AbortSignal): Error {
  if (signal?.reason instanceof Error) return signal.reason;
  const error = new Error("Thumbnail generation aborted");
  error.name = "AbortError";
  return error;
}

export function isThumbnailAbortError(error: unknown): boolean {
  return (
    (error instanceof Error && error.name === "AbortError") ||
    (typeof error === "object" &&
      error !== null &&
      "name" in error &&
      (error as { name?: unknown }).name === "AbortError")
  );
}

export class ImagePreviewThumbnailService {
  private readonly maxMemoryEntries: number;
  private readonly maxMemoryBytes: number;
  private readonly maxConcurrent: number;
  private readonly maxDecodePixels: number;
  private readonly maxDiskEntries: number;
  private readonly maxDiskBytes: number;
  private readonly workerIdleTimeoutMs: number;
  private readonly explicitWorkerScript: string | undefined;
  private cacheDir: string | undefined;

  private readonly memoryCache = new Map<string, CachedThumbnailEntry>();
  private memoryBytes = 0;
  private readonly passthroughCache = new Set<string>();
  private readonly inFlight = new Map<string, ActiveFlight>();
  private activeWorkers = 0;
  private liveWorkers = 0;
  private terminatedOnAbortCount = 0;
  private nextJobId = 0;
  private disposed = false;
  private readonly waiters: QueueWaiter[] = [];
  private readonly idleWorkers: IdleWorkerEntry[] = [];
  private diskWritesSincePrune = 0;

  constructor(options: ImagePreviewThumbnailServiceOptions = {}) {
    this.maxMemoryEntries = Math.max(1, options.maxMemoryEntries ?? DEFAULT_MAX_MEMORY_ENTRIES);
    this.maxMemoryBytes = Math.max(64 * 1024, options.maxMemoryBytes ?? DEFAULT_MAX_MEMORY_BYTES);
    this.maxConcurrent = Math.max(1, options.maxConcurrent ?? DEFAULT_MAX_CONCURRENT);
    this.maxDecodePixels = Math.max(1, options.maxDecodePixels ?? MAX_SOURCE_DECODE_PIXELS);
    this.maxDiskEntries = Math.max(1, options.maxDiskEntries ?? DEFAULT_MAX_DISK_ENTRIES);
    this.maxDiskBytes = Math.max(256 * 1024, options.maxDiskBytes ?? DEFAULT_MAX_DISK_BYTES);
    this.workerIdleTimeoutMs = Math.max(
      1_000,
      options.workerIdleTimeoutMs ?? DEFAULT_WORKER_IDLE_TIMEOUT_MS,
    );
    this.explicitWorkerScript = options.workerScript;
    if (options.cacheDir) {
      this.configureDiskCache(options.cacheDir);
    }
  }

  configureDiskCache(directory: string): void {
    try {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      if (lstatSync(directory).isSymbolicLink()) return;
      this.cacheDir = realpathSync.native(directory);
    } catch {
      this.cacheDir = undefined;
    }
  }

  clear(): void {
    this.memoryCache.clear();
    this.memoryBytes = 0;
    this.passthroughCache.clear();
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    for (const flight of this.inFlight.values()) {
      flight.controller.abort(abortError());
    }
    this.inFlight.clear();
    const idle = this.idleWorkers.splice(0, this.idleWorkers.length);
    await Promise.all(
      idle.map((entry) => {
        clearTimeout(entry.timer);
        entry.worker.off("error", entry.onIdleError);
        return entry.worker.terminate().catch(() => undefined);
      }),
    );
  }

  stats(): {
    readonly memoryEntries: number;
    readonly memoryBytes: number;
    readonly passthroughEntries: number;
    readonly activeWorkers: number;
    readonly inFlight: number;
    readonly idleWorkers: number;
    readonly liveWorkers: number;
    readonly terminatedOnAbortCount: number;
  } {
    return {
      memoryEntries: this.memoryCache.size,
      memoryBytes: this.memoryBytes,
      passthroughEntries: this.passthroughCache.size,
      activeWorkers: this.activeWorkers,
      inFlight: this.inFlight.size,
      idleWorkers: this.idleWorkers.length,
      liveWorkers: this.liveWorkers,
      terminatedOnAbortCount: this.terminatedOnAbortCount,
    };
  }

  private cacheKey(leaf: string, previewWidth: number): string {
    return `${THUMBNAIL_VARIANT_VERSION}\0${previewWidth}\0${leaf}`;
  }

  private getFromMemory(key: string): CachedThumbnailEntry | undefined {
    const entry = this.memoryCache.get(key);
    if (!entry) return undefined;
    this.memoryCache.delete(key);
    this.memoryCache.set(key, entry);
    return entry;
  }

  private storeInMemory(key: string, entry: CachedThumbnailEntry): void {
    if (entry.bytes.length > this.maxMemoryBytes) return;
    const prev = this.memoryCache.get(key);
    if (prev) {
      this.memoryCache.delete(key);
      this.memoryBytes = Math.max(0, this.memoryBytes - prev.bytes.length);
    }
    this.memoryCache.set(key, entry);
    this.memoryBytes += entry.bytes.length;
    while (
      this.memoryCache.size > this.maxMemoryEntries ||
      this.memoryBytes > this.maxMemoryBytes
    ) {
      const oldestKey = this.memoryCache.keys().next().value;
      if (oldestKey === undefined || oldestKey === key) break;
      const oldest = this.memoryCache.get(oldestKey);
      this.memoryCache.delete(oldestKey);
      if (oldest) this.memoryBytes = Math.max(0, this.memoryBytes - oldest.bytes.length);
    }
  }

  private rememberPassthrough(key: string): void {
    this.passthroughCache.delete(key);
    this.passthroughCache.add(key);
    while (this.passthroughCache.size > DEFAULT_MAX_PASSTHROUGH_ENTRIES) {
      const oldest = this.passthroughCache.values().next().value;
      if (oldest === undefined) break;
      this.passthroughCache.delete(oldest);
    }
  }

  private async readFromDisk(
    key: string,
    expectedEtag: string,
  ): Promise<CachedThumbnailEntry | undefined> {
    if (!this.cacheDir) return undefined;
    try {
      const raw = await readFile(join(this.cacheDir, diskFileName(key)));
      return parseDiskEntry(raw, expectedEtag);
    } catch {
      return undefined;
    }
  }

  private async writeToDisk(key: string, entry: CachedThumbnailEntry): Promise<void> {
    if (!this.cacheDir) return;
    const dir = this.cacheDir;
    const target = join(dir, diskFileName(key));
    const tmp = join(dir, `.tmp-${process.pid}-${randomBytes(6).toString("hex")}`);
    try {
      await writeFile(tmp, serializeDiskEntry(entry), { mode: 0o600 });
      await rename(tmp, target);
      this.diskWritesSincePrune += 1;
      if (this.diskWritesSincePrune >= 16) {
        this.diskWritesSincePrune = 0;
        void this.pruneDiskCache(dir);
      }
    } catch {
      await unlink(tmp).catch(() => undefined);
    }
  }

  private async pruneDiskCache(dir: string): Promise<void> {
    try {
      const names = await readdir(dir);
      const entries: Array<{ path: string; size: number; mtimeMs: number }> = [];
      let totalBytes = 0;
      for (const name of names) {
        if (!name.endsWith(".chthumb")) continue;
        const fullPath = join(dir, name);
        const info = await stat(fullPath).catch(() => undefined);
        if (!info?.isFile()) continue;
        entries.push({ path: fullPath, size: info.size, mtimeMs: info.mtimeMs });
        totalBytes += info.size;
      }
      if (entries.length <= this.maxDiskEntries && totalBytes <= this.maxDiskBytes) return;
      entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
      let remainingCount = entries.length;
      for (const item of entries) {
        if (remainingCount <= this.maxDiskEntries && totalBytes <= this.maxDiskBytes) break;
        await unlink(item.path).catch(() => undefined);
        remainingCount -= 1;
        totalBytes = Math.max(0, totalBytes - item.size);
      }
    } catch {
      // Disk pruning is best-effort.
    }
  }

  private removeIdleEntry(worker: Worker): void {
    const idx = this.idleWorkers.findIndex((entry) => entry.worker === worker);
    if (idx < 0) return;
    const [removed] = this.idleWorkers.splice(idx, 1);
    if (removed) {
      clearTimeout(removed.timer);
      removed.worker.off("error", removed.onIdleError);
    }
  }

  private borrowWorker(): Worker {
    const pooled = this.idleWorkers.pop();
    if (pooled) {
      clearTimeout(pooled.timer);
      pooled.worker.off("error", pooled.onIdleError);
      pooled.worker.ref();
      return pooled.worker;
    }
    const spec = resolveWorkerSpawnSpec(this.explicitWorkerScript);
    const worker = new Worker(spec.path, { execArgv: spec.execArgv });
    this.liveWorkers += 1;
    worker.once("exit", () => {
      this.liveWorkers = Math.max(0, this.liveWorkers - 1);
      this.removeIdleEntry(worker);
    });
    return worker;
  }

  private parkOrTerminateWorker(worker: Worker): void {
    if (this.disposed || this.idleWorkers.length >= this.maxConcurrent) {
      void worker.terminate().catch(() => undefined);
      return;
    }
    worker.unref();
    const onIdleError = () => {
      this.removeIdleEntry(worker);
      void worker.terminate().catch(() => undefined);
    };
    worker.once("error", onIdleError);
    const timer = setTimeout(() => {
      this.removeIdleEntry(worker);
      void worker.terminate().catch(() => undefined);
    }, this.workerIdleTimeoutMs);
    timer.unref();
    this.idleWorkers.push({ worker, timer, onIdleError });
  }

  private acquireSlot(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) return Promise.reject(abortError(signal));
    if (this.activeWorkers < this.maxConcurrent) {
      this.activeWorkers += 1;
      return Promise.resolve(this.createSlotReleaser());
    }
    return new Promise<() => void>((resolve, reject) => {
      const waiter: QueueWaiter = {
        signal,
        resolve: () => resolve(this.createSlotReleaser()),
        reject,
        settled: false,
      };
      const onAbort = () => {
        if (waiter.settled) return;
        waiter.settled = true;
        const idx = this.waiters.indexOf(waiter);
        if (idx >= 0) this.waiters.splice(idx, 1);
        reject(abortError(signal));
      };
      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
        const origResolve = waiter.resolve;
        waiter.resolve = () => {
          signal.removeEventListener("abort", onAbort);
          origResolve();
        };
      }
      this.waiters.push(waiter);
    });
  }

  private createSlotReleaser(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      while (this.waiters.length > 0) {
        const next = this.waiters.shift()!;
        if (next.settled || next.signal?.aborted) continue;
        next.settled = true;
        next.resolve();
        return;
      }
      this.activeWorkers = Math.max(0, this.activeWorkers - 1);
    };
  }

  private async runTransformInWorker(
    input: ThumbnailTransformInput,
    signal?: AbortSignal,
  ): Promise<ThumbnailTransformOutput> {
    const releaseSlot = await this.acquireSlot(signal);
    if (signal?.aborted) {
      releaseSlot();
      throw abortError(signal);
    }

    let worker: Worker;
    try {
      worker = this.borrowWorker();
    } catch (error) {
      releaseSlot();
      throw error;
    }

    const jobId = ++this.nextJobId;
    return new Promise<ThumbnailTransformOutput>((resolve, reject) => {
      let settled = false;

      const cleanupListeners = () => {
        worker.off("message", onMessage);
        worker.off("error", onError);
        worker.off("exit", onExit);
        signal?.removeEventListener("abort", onAbort);
      };

      const terminateAndRelease = () => {
        void worker
          .terminate()
          .catch(() => undefined)
          .finally(() => {
            releaseSlot();
          });
      };

      const onMessage = (response: ThumbnailWorkerResponse) => {
        if (settled || response.id !== jobId) return;
        settled = true;
        cleanupListeners();
        if (signal?.aborted) {
          this.terminatedOnAbortCount += 1;
          terminateAndRelease();
          reject(abortError(signal));
          return;
        }
        this.parkOrTerminateWorker(worker);
        releaseSlot();
        if (response.ok) {
          resolve(response.result);
        } else {
          reject(new Error(response.message));
        }
      };

      const onError = (error: Error) => {
        if (settled) return;
        settled = true;
        cleanupListeners();
        terminateAndRelease();
        reject(error);
      };

      const onExit = (code: number) => {
        if (settled) return;
        settled = true;
        cleanupListeners();
        releaseSlot();
        reject(new Error(`Thumbnail worker exited unexpectedly with code ${code}`));
      };

      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanupListeners();
        this.terminatedOnAbortCount += 1;
        terminateAndRelease();
        reject(abortError(signal));
      };

      worker.on("message", onMessage);
      worker.once("error", onError);
      worker.once("exit", onExit);
      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }

      const message: ThumbnailWorkerRequest = {
        id: jobId,
        bytes: new Uint8Array(input.bytes.buffer, input.bytes.byteOffset, input.bytes.byteLength),
        mediaType: input.mediaType,
        previewWidth: input.previewWidth,
        maxDecodePixels: input.maxDecodePixels,
      };
      try {
        worker.postMessage(message);
      } catch (error) {
        if (!settled) {
          settled = true;
          cleanupListeners();
          terminateAndRelease();
          reject(error);
        }
      }
    });
  }

  private passthroughResult(source: ImagePreviewSource): ImagePreviewResolution {
    return {
      isThumbnail: false,
      bytes: source.bytes,
      mediaType: source.mediaType,
      width: source.width,
      height: source.height,
      originalWidth: source.width,
      originalHeight: source.height,
      etag: `"${source.leaf}"`,
    };
  }

  private thumbnailResult(entry: CachedThumbnailEntry): ImagePreviewResolution {
    return {
      isThumbnail: true,
      bytes: entry.bytes,
      mediaType: entry.mediaType,
      width: entry.width,
      height: entry.height,
      originalWidth: entry.originalWidth,
      originalHeight: entry.originalHeight,
      etag: entry.etag,
    };
  }

  /**
   * Generate or serve a cached thumbnail for `source` according to `preview`.
   * Always falls back smoothly to the original bytes (with `isThumbnail: false`)
   * for animated/vector sources, unsupported formats, small compact images, or errors.
   */
  async prepare(
    source: ImagePreviewSource,
    preview: ImagePreviewRequest,
    options?: { readonly signal?: AbortSignal },
  ): Promise<ImagePreviewResolution> {
    const signal = options?.signal;
    if (signal?.aborted) throw abortError(signal);

    const key = this.cacheKey(source.leaf, preview.previewWidth);
    const cached = this.getFromMemory(key);
    if (cached) return this.thumbnailResult(cached);
    if (this.passthroughCache.has(key)) return this.passthroughResult(source);

    const expectedEtag = thumbnailVariantETag(source.leaf, preview.previewWidth);
    const fromDisk = await this.readFromDisk(key, expectedEtag);
    if (signal?.aborted) throw abortError(signal);
    if (fromDisk) {
      this.storeInMemory(key, fromDisk);
      return this.thumbnailResult(fromDisk);
    }

    let flight = this.inFlight.get(key);
    if (flight && flight.controller.signal.aborted) {
      if (this.inFlight.get(key) === flight) this.inFlight.delete(key);
      flight = undefined;
    }
    if (!flight) {
      const controller = new AbortController();
      const promise = this.generateSingleFlight(
        source,
        preview,
        key,
        expectedEtag,
        controller.signal,
      ).finally(() => {
        if (this.inFlight.get(key)?.promise === promise) this.inFlight.delete(key);
      });
      // Prevent unhandled rejection when the last subscriber aborts an in-flight worker.
      promise.catch(() => undefined);
      flight = { controller, subscribers: 0, promise };
      this.inFlight.set(key, flight);
    }

    const activeFlight = flight;
    activeFlight.subscribers += 1;
    let detached = false;
    const detach = (abortIfEmpty: boolean): void => {
      if (detached) return;
      detached = true;
      activeFlight.subscribers = Math.max(0, activeFlight.subscribers - 1);
      if (abortIfEmpty && activeFlight.subscribers === 0) {
        if (this.inFlight.get(key) === activeFlight) this.inFlight.delete(key);
        activeFlight.controller.abort(abortError(signal));
      }
    };

    const outcome = await new Promise<PreparedOutcome>((resolve, reject) => {
      const onAbort = () => {
        detach(true);
        reject(abortError(signal));
      };
      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }
      activeFlight.promise.then(
        (result) => {
          signal?.removeEventListener("abort", onAbort);
          if (detached || signal?.aborted) {
            detach(true);
            reject(abortError(signal));
            return;
          }
          detach(false);
          resolve(result);
        },
        (error) => {
          signal?.removeEventListener("abort", onAbort);
          if (detached) return;
          detach(false);
          reject(error);
        },
      );
    });
    return outcome.kind === "thumbnail"
      ? this.thumbnailResult(outcome.entry)
      : this.passthroughResult(source);
  }

  private async generateSingleFlight(
    source: ImagePreviewSource,
    preview: ImagePreviewRequest,
    key: string,
    expectedEtag: string,
    signal?: AbortSignal,
  ): Promise<PreparedOutcome> {
    if (signal?.aborted) throw abortError(signal);

    const mediaType = source.mediaType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
    if (
      (mediaType !== "image/png" && mediaType !== "image/jpeg") ||
      isAnimatedOrVectorImage(source.bytes, mediaType) ||
      source.width * source.height > this.maxDecodePixels
    ) {
      this.rememberPassthrough(key);
      return { kind: "passthrough" };
    }

    // Account for EXIF rotation before checking whether resize is needed.
    let uprightW = source.width;
    let uprightH = source.height;
    if (mediaType === "image/jpeg") {
      const orientation = parseExifOrientation(source.bytes);
      if (orientation >= 5) {
        uprightW = source.height;
        uprightH = source.width;
      }
    }
    const target = computeThumbnailTargetSize(uprightW, uprightH, preview.previewWidth);
    if (!target.resized) {
      const skipThreshold =
        mediaType === "image/png" ? PNG_NO_RESIZE_SKIP_BYTES : JPEG_NO_RESIZE_SKIP_BYTES;
      if (source.bytes.length <= skipThreshold) {
        this.rememberPassthrough(key);
        return { kind: "passthrough" };
      }
    }

    try {
      const transformed = await this.runTransformInWorker(
        {
          bytes: source.bytes,
          mediaType,
          previewWidth: preview.previewWidth,
          maxDecodePixels: this.maxDecodePixels,
        },
        signal,
      );
      if (signal?.aborted) throw abortError(signal);
      if (transformed.kind === "passthrough") {
        this.rememberPassthrough(key);
        return { kind: "passthrough" };
      }

      const entry: CachedThumbnailEntry = {
        bytes: Buffer.from(
          transformed.bytes.buffer,
          transformed.bytes.byteOffset,
          transformed.bytes.byteLength,
        ),
        mediaType: transformed.mediaType,
        width: transformed.width,
        height: transformed.height,
        originalWidth: transformed.originalWidth,
        originalHeight: transformed.originalHeight,
        etag: expectedEtag,
      };
      if (signal?.aborted) throw abortError(signal);
      this.storeInMemory(key, entry);
      void this.writeToDisk(key, entry);
      return { kind: "thumbnail", entry };
    } catch (error) {
      if (isThumbnailAbortError(error) || signal?.aborted) {
        throw abortError(signal);
      }
      this.rememberPassthrough(key);
      return { kind: "passthrough" };
    }
  }
}

export const sharedImagePreviewThumbnails = new ImagePreviewThumbnailService();

/** Attach the Web server's DataDir so generated thumbnails survive Host restarts under a byte cap. */
export function configureSharedImageThumbnailCacheDir(data: DataDir): void {
  sharedImagePreviewThumbnails.configureDiskCache(data.path("cache", "image-thumbnails"));
}

export interface HttpImagePreviewResult extends ImagePreviewResolution {
  readonly notModified: boolean;
}

function matchesImageETagCondition(condition: string | undefined, etag: string): boolean {
  const tag = etag.replace(/^W\//u, "");
  return (
    condition?.trim() === "*" ||
    condition?.split(",").some((value) => value.trim().replace(/^W\//u, "") === tag) === true
  );
}

/**
 * Resolve an authorized owning-host image for HTTP GET/HEAD with optional thumbnailing
 * and ETag conditional revalidation.
 */
export async function resolveHttpImagePreview(
  source: ImagePreviewSource,
  preview: ImagePreviewRequest | undefined,
  ifNoneMatch: string | undefined,
  options?: {
    readonly signal?: AbortSignal;
    readonly service?: ImagePreviewThumbnailService;
  },
): Promise<HttpImagePreviewResult> {
  if (!preview) {
    const etag = `"${source.leaf}"`;
    return {
      notModified: matchesImageETagCondition(ifNoneMatch, etag),
      isThumbnail: false,
      bytes: source.bytes,
      mediaType: source.mediaType,
      width: source.width,
      height: source.height,
      originalWidth: source.width,
      originalHeight: source.height,
      etag,
    };
  }

  const variantEtag = thumbnailVariantETag(source.leaf, preview.previewWidth);
  const normalizedMediaType = source.mediaType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (
    (normalizedMediaType === "image/png" || normalizedMediaType === "image/jpeg") &&
    matchesExactNonWildcardETag(ifNoneMatch, variantEtag) &&
    !isAnimatedOrVectorImage(source.bytes, normalizedMediaType)
  ) {
    return {
      notModified: true,
      isThumbnail: true,
      bytes: Buffer.alloc(0),
      mediaType: source.mediaType,
      width: source.width,
      height: source.height,
      originalWidth: source.width,
      originalHeight: source.height,
      etag: variantEtag,
    };
  }

  const service = options?.service ?? sharedImagePreviewThumbnails;
  const resolved = await service.prepare(source, preview, {
    ...(options?.signal ? { signal: options.signal } : {}),
  });
  return {
    ...resolved,
    notModified: matchesImageETagCondition(ifNoneMatch, resolved.etag),
  };
}
