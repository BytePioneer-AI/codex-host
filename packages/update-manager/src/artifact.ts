import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { link, lstat, open, readFile, rm, writeFile } from "node:fs/promises";

import { fetchWithAllowedRedirects } from "./safe-fetch.js";

const MAX_ARTIFACT_BYTES = 2 * 1024 * 1024 * 1024;
const SHA256_PATTERN = /^[0-9a-f]{64}$/u;
const CONTENT_RANGE_PATTERN = /^bytes\s+(\d+)-(\d+)\/(\d+)$/iu;
const DEFAULT_PROBE_TIMEOUT_MS = 1_800;
const DEFAULT_STALL_TIMEOUT_MS = 20_000;
const DEFAULT_LOW_SPEED_WINDOW_MS = 15_000;
const DEFAULT_MIN_SPEED_BYTES_PER_SECOND = 16 * 1024;
const EXCLUSIVE_COPY_BUFFER_BYTES = 64 * 1024;

export interface ArtifactSource {
  url: string;
  alternateUrls?: readonly string[];
  sha256: string;
  size?: number;
}

export interface ArtifactDownloadProgress {
  downloadedBytes: number;
  totalBytes: number | undefined;
}

export interface ArtifactDownloadResult {
  bytes: number;
  finalUrl: string;
}

export interface DownloadArtifactOptions {
  fetch?: typeof fetch;
  signal?: AbortSignal;
  probeTimeoutMs?: number;
  stallTimeoutMs?: number;
  /** Sustained window (ms) for average throughput monitoring when another mirror remains (default 15s). */
  lowSpeedWindowMs?: number;
  /** Minimum acceptable average throughput in bytes/sec during `lowSpeedWindowMs` (default 16 KiB/s). */
  minSpeedBytesPerSecond?: number;
  /** Optional release version stored in `<destination>.part.meta` for resumable downloads. */
  version?: string;
}

export type ArtifactDownloader = (
  source: ArtifactSource,
  destination: string,
  onProgress?: (progress: ArtifactDownloadProgress) => void | Promise<void>,
) => Promise<ArtifactDownloadResult>;

interface PartMetadata {
  version?: string;
  sha256: string;
  size: number | null;
}

class RetryFromStartError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RetryFromStartError";
  }
}

function systemErrorCode(error: unknown): string | null {
  return typeof error === "object" && error !== null && "code" in error
    ? String((error as { code: unknown }).code)
    : null;
}

function partFilePath(destination: string): string {
  return `${destination}.part`;
}

function partMetaFilePath(destination: string): string {
  return `${destination}.part.meta`;
}

async function cleanupPartFiles(partPath: string, metaPath: string): Promise<void> {
  await Promise.all([
    rm(partPath, { force: true }).catch(() => undefined),
    rm(metaPath, { force: true }).catch(() => undefined),
  ]);
}

async function assertDestinationAbsent(destination: string): Promise<void> {
  try {
    await lstat(destination);
  } catch (error) {
    if (systemErrorCode(error) === "ENOENT") return;
    throw error;
  }
  const error = new Error(
    `EEXIST: file already exists, open '${destination}'`,
  ) as NodeJS.ErrnoException;
  error.code = "EEXIST";
  throw error;
}

async function copyFileExclusive(sourcePath: string, destinationPath: string): Promise<void> {
  // O_CREAT | O_EXCL ensures an already-created destination is never overwritten.
  const destFile = await open(destinationPath, "wx", 0o600);
  let srcFile: Awaited<ReturnType<typeof open>> | null = null;
  try {
    srcFile = await open(sourcePath, "r");
    const buffer = Buffer.allocUnsafe(EXCLUSIVE_COPY_BUFFER_BYTES);
    let position = 0;
    for (;;) {
      const { bytesRead } = await srcFile.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      await writeChunkAt(destFile, buffer.subarray(0, bytesRead), position);
      position += bytesRead;
    }
    await destFile.sync();
  } catch (error) {
    await srcFile?.close().catch(() => undefined);
    await destFile.close().catch(() => undefined);
    await rm(destinationPath, { force: true }).catch(() => undefined);
    throw error;
  }
  await srcFile.close();
  await destFile.close();
}

async function commitPartToDestination(
  partPath: string,
  metaPath: string,
  destination: string,
): Promise<void> {
  try {
    await link(partPath, destination);
    await rm(partPath, { force: true }).catch(() => undefined);
  } catch (error) {
    const code = systemErrorCode(error);
    if (code === "EEXIST") {
      throw error;
    }
    if (code === "EXDEV" || code === "ENOTSUP" || code === "ENOSYS" || code === "EPERM") {
      await copyFileExclusive(partPath, destination);
      await rm(partPath, { force: true }).catch(() => undefined);
    } else {
      throw error;
    }
  }
  await rm(metaPath, { force: true }).catch(() => undefined);
}

async function writePartMetadata(metaPath: string, metadata: PartMetadata): Promise<void> {
  await rm(metaPath, { force: true }).catch(() => undefined);
  const payload: Record<string, unknown> = {
    ...(metadata.version !== undefined ? { version: metadata.version } : {}),
    sha256: metadata.sha256,
    size: metadata.size,
  };
  await writeFile(metaPath, `${JSON.stringify(payload)}\n`, {
    encoding: "utf8",
    mode: 0o600,
    flag: "wx",
  });
}

async function inspectResumablePart(
  partPath: string,
  metaPath: string,
  source: ArtifactSource,
  version: string | undefined,
): Promise<number> {
  let partStat;
  let metaStat;
  try {
    [partStat, metaStat] = await Promise.all([lstat(partPath), lstat(metaPath)]);
  } catch (error) {
    if (systemErrorCode(error) === "ENOENT") {
      await cleanupPartFiles(partPath, metaPath);
      return 0;
    }
    throw error;
  }

  if (
    !partStat.isFile() ||
    partStat.isSymbolicLink() ||
    !metaStat.isFile() ||
    metaStat.isSymbolicLink()
  ) {
    await cleanupPartFiles(partPath, metaPath);
    return 0;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(metaPath, "utf8")) as unknown;
  } catch {
    await cleanupPartFiles(partPath, metaPath);
    return 0;
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    await cleanupPartFiles(partPath, metaPath);
    return 0;
  }

  const record = parsed as Record<string, unknown>;
  const metaVersion = record.version;
  if (
    record.sha256 !== source.sha256 ||
    source.size === undefined ||
    record.size !== source.size ||
    (version !== undefined && metaVersion !== undefined && metaVersion !== version)
  ) {
    await cleanupPartFiles(partPath, metaPath);
    return 0;
  }

  const existingBytes = partStat.size;
  if (existingBytes <= 0 || existingBytes >= source.size) {
    await cleanupPartFiles(partPath, metaPath);
    return 0;
  }

  return existingBytes;
}

function parseContentRange(header: string | null): {
  start: number;
  end: number;
  total: number;
} | null {
  if (header === null) return null;
  const match = CONTENT_RANGE_PATTERN.exec(header.trim());
  if (!match) return null;
  const start = Number(match[1]);
  const end = Number(match[2]);
  const total = Number(match[3]);
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    !Number.isSafeInteger(total) ||
    start < 0 ||
    end < start ||
    end >= total
  ) {
    return null;
  }
  return { start, end, total };
}

function validateHttpsArtifactUrl(rawUrl: string): void {
  const url = new URL(rawUrl);
  if (url.protocol !== "https:" || url.username || url.password) {
    throw new Error("update artifact URL must use HTTPS without credentials");
  }
}

export function validateArtifact(source: ArtifactSource): ArtifactSource {
  validateHttpsArtifactUrl(source.url);
  for (const alternateUrl of source.alternateUrls ?? []) {
    validateHttpsArtifactUrl(alternateUrl);
  }
  if (!SHA256_PATTERN.test(source.sha256)) {
    throw new Error("update artifact SHA-256 must be lowercase hexadecimal");
  }
  if (
    source.size !== undefined &&
    (!Number.isSafeInteger(source.size) || source.size <= 0 || source.size > MAX_ARTIFACT_BYTES)
  ) {
    throw new Error(`update artifact size must be between 1 and ${MAX_ARTIFACT_BYTES} bytes`);
  }
  return source;
}

export function artifactCandidateUrls(source: ArtifactSource): string[] {
  const urls: string[] = [source.url];
  for (const alternateUrl of source.alternateUrls ?? []) {
    if (!urls.includes(alternateUrl)) urls.push(alternateUrl);
  }
  return urls;
}

async function writeChunkAt(
  file: Awaited<ReturnType<typeof open>>,
  chunk: Uint8Array,
  position: number,
): Promise<void> {
  let offset = 0;
  while (offset < chunk.byteLength) {
    const result = await file.write(chunk, offset, chunk.byteLength - offset, position + offset);
    if (result.bytesWritten === 0) throw new Error("update artifact write made no progress");
    offset += result.bytesWritten;
  }
}

function linkAbortSignal(parent: AbortSignal | undefined, child: AbortController): () => void {
  if (!parent) return () => undefined;
  if (parent.aborted) {
    child.abort(parent.reason);
    return () => undefined;
  }
  const onAbort = (): void => {
    child.abort(parent.reason);
  };
  parent.addEventListener("abort", onAbort, { once: true });
  return () => {
    parent.removeEventListener("abort", onAbort);
  };
}

async function selectFastestCandidateOrder(
  candidates: readonly string[],
  options: {
    fetch?: typeof fetch;
    signal?: AbortSignal;
    probeTimeoutMs: number;
  },
): Promise<string[]> {
  if (candidates.length <= 1) return [...candidates];

  options.signal?.throwIfAborted();
  const controllers = candidates.map(() => new AbortController());
  const unlinks = controllers.map((controller) => linkAbortSignal(options.signal, controller));

  let settled = false;
  let remainingFailures = candidates.length;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const winnerIndex = await new Promise<number | null>((resolve) => {
    const abortOnParent = (): void => {
      finish(null);
    };
    const finish = (index: number | null): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      options.signal?.removeEventListener("abort", abortOnParent);
      for (let i = 0; i < controllers.length; i += 1) {
        if (i !== index) controllers[i]?.abort();
      }
      resolve(index);
    };

    timer = setTimeout(
      () => {
        finish(null);
      },
      Math.max(1, options.probeTimeoutMs),
    );
    timer.unref?.();

    options.signal?.addEventListener("abort", abortOnParent, { once: true });

    candidates.forEach((candidateUrl, index) => {
      const controller = controllers[index]!;
      void (async () => {
        try {
          const { response } = await fetchWithAllowedRedirects(candidateUrl, {
            ...(options.fetch ? { fetch: options.fetch } : {}),
            headers: {
              range: "bytes=0-0",
              "accept-encoding": "identity",
              "user-agent": "codexhost-updater",
            },
            signal: controller.signal,
          });
          const ok = response.status === 200 || response.status === 206;
          await response.body?.cancel().catch(() => undefined);
          if (ok && !settled) {
            finish(index);
            return;
          }
        } catch {
          // Handled below via remainingFailures.
        }
        remainingFailures -= 1;
        if (remainingFailures <= 0) {
          finish(null);
        }
      })();
    });
  }).finally(() => {
    for (const controller of controllers) controller.abort();
    for (const unlink of unlinks) unlink();
  });

  options.signal?.throwIfAborted();
  if (winnerIndex === null) return [...candidates];
  return [candidates[winnerIndex]!, ...candidates.filter((_, index) => index !== winnerIndex)];
}

function readChunkWithStallTimeout(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  stallTimeoutMs: number,
  signal: AbortSignal,
  onTimeout: () => void,
): ReturnType<ReadableStreamDefaultReader<Uint8Array>["read"]> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    };
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(signal.reason ?? new Error("update artifact download aborted"));
    };
    const timer = setTimeout(
      () => {
        if (settled) return;
        settled = true;
        cleanup();
        onTimeout();
        reject(new Error(`update artifact download stalled after ${stallTimeoutMs}ms`));
      },
      Math.max(1, stallTimeoutMs),
    );
    timer.unref?.();

    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });

    reader.read().then(
      (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      },
    );
  });
}

function fetchWithResponseTimeout(
  candidateUrl: string,
  options: {
    fetch?: typeof fetch;
    signal: AbortSignal;
    timeoutMs: number;
    rangeStart?: number;
    onTimeout: () => void;
  },
): Promise<{ response: Response; finalUrl: string }> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(
      () => {
        if (settled) return;
        settled = true;
        options.onTimeout();
        reject(new Error(`update artifact response timed out after ${options.timeoutMs}ms`));
      },
      Math.max(1, options.timeoutMs),
    );
    timer.unref?.();

    const headers: Record<string, string> = {
      "accept-encoding": "identity",
      "user-agent": "codexhost-updater",
    };
    if (options.rangeStart !== undefined && options.rangeStart > 0) {
      headers.range = `bytes=${options.rangeStart}-`;
    }

    fetchWithAllowedRedirects(candidateUrl, {
      ...(options.fetch ? { fetch: options.fetch } : {}),
      headers,
      signal: options.signal,
    }).then(
      (result) => {
        if (settled) {
          void result.response.body?.cancel().catch(() => undefined);
          return;
        }
        settled = true;
        clearTimeout(timer);
        resolve(result);
      },
      (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

interface SingleAttemptOptions {
  fetch?: typeof fetch;
  signal?: AbortSignal;
  stallTimeoutMs: number;
  lowSpeedWindowMs: number;
  minSpeedBytesPerSecond: number;
  enableLowSpeedWatchdog: boolean;
  version?: string;
  forceFresh: boolean;
  emitZeroOnFresh: boolean;
}

async function downloadSingleAttempt(
  candidateUrl: string,
  source: ArtifactSource,
  destination: string,
  onProgress: ((progress: ArtifactDownloadProgress) => void | Promise<void>) | undefined,
  options: SingleAttemptOptions,
): Promise<ArtifactDownloadResult> {
  const partPath = partFilePath(destination);
  const metaPath = partMetaFilePath(destination);
  const attemptController = new AbortController();
  const unlink = linkAbortSignal(options.signal, attemptController);
  let file: Awaited<ReturnType<typeof open>> | null = null;
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let lowSpeedInterval: ReturnType<typeof setInterval> | undefined;
  let bytes = 0;
  let touchedPart = false;
  let discardPartOnError = false;

  try {
    const resumeOffset = options.forceFresh
      ? 0
      : await inspectResumablePart(partPath, metaPath, source, options.version);
    if (options.forceFresh) {
      await cleanupPartFiles(partPath, metaPath);
    }

    const { response, finalUrl } = await fetchWithResponseTimeout(candidateUrl, {
      ...(options.fetch ? { fetch: options.fetch } : {}),
      signal: attemptController.signal,
      timeoutMs: options.stallTimeoutMs,
      ...(resumeOffset > 0 ? { rangeStart: resumeOffset } : {}),
      onTimeout: () => {
        attemptController.abort(new Error("update artifact response timed out"));
      },
    });

    let appending = false;
    if (resumeOffset > 0 && response.status === 416) {
      await response.body?.cancel().catch(() => undefined);
      await cleanupPartFiles(partPath, metaPath);
      throw new RetryFromStartError("update artifact server returned HTTP 416 for Range request");
    }

    if (resumeOffset > 0 && response.status === 206) {
      const contentRange = parseContentRange(response.headers.get("content-range"));
      const contentLengthHeader = response.headers.get("content-length");
      const expectedRemaining = source.size !== undefined ? source.size - resumeOffset : Number.NaN;
      const contentLengthValid =
        contentLengthHeader === null ||
        (/^\d+$/u.test(contentLengthHeader.trim()) &&
          Number(contentLengthHeader.trim()) === expectedRemaining);
      if (
        response.body === null ||
        contentRange === null ||
        source.size === undefined ||
        contentRange.start !== resumeOffset ||
        contentRange.total !== source.size ||
        contentRange.end !== source.size - 1 ||
        !contentLengthValid
      ) {
        await response.body?.cancel().catch(() => undefined);
        await cleanupPartFiles(partPath, metaPath);
        throw new RetryFromStartError(
          "update artifact server returned an invalid or mismatched Content-Range",
        );
      }
      appending = true;
    } else if (response.status === 200 && response.body !== null) {
      const contentLengthHeader = response.headers.get("content-length");
      if (
        source.size !== undefined &&
        contentLengthHeader !== null &&
        /^\d+$/u.test(contentLengthHeader.trim()) &&
        Number(contentLengthHeader.trim()) !== source.size
      ) {
        await response.body.cancel().catch(() => undefined);
        throw new Error(
          `update artifact size mismatch: expected ${source.size}, got ${contentLengthHeader.trim()}`,
        );
      }
      appending = false;
    } else {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`update artifact download failed with HTTP ${response.status}`);
    }

    try {
      await assertDestinationAbsent(destination);
    } catch (existsError) {
      await response.body.cancel().catch(() => undefined);
      throw existsError;
    }

    if (appending) {
      try {
        const partStat = await lstat(partPath);
        if (!partStat.isFile() || partStat.isSymbolicLink() || partStat.size !== resumeOffset) {
          await cleanupPartFiles(partPath, metaPath);
          throw new RetryFromStartError("resumable partial file changed before opening");
        }
        file = await open(partPath, "r+", 0o600);
        const openStat = await file.stat();
        if (openStat.size !== resumeOffset) {
          await file.close().catch(() => undefined);
          file = null;
          await cleanupPartFiles(partPath, metaPath);
          throw new RetryFromStartError("resumable partial file size drifted");
        }
      } catch (openError) {
        await response.body.cancel().catch(() => undefined);
        throw openError;
      }
      bytes = resumeOffset;
      touchedPart = true;
      await onProgress?.({ downloadedBytes: bytes, totalBytes: source.size });
    } else {
      try {
        await cleanupPartFiles(partPath, metaPath);
        file = await open(partPath, "wx", 0o600);
        touchedPart = true;
        await writePartMetadata(metaPath, {
          ...(options.version !== undefined ? { version: options.version } : {}),
          sha256: source.sha256,
          size: source.size ?? null,
        });
      } catch (openError) {
        await response.body.cancel().catch(() => undefined);
        throw openError;
      }
      bytes = 0;
      if (resumeOffset > 0 || options.emitZeroOnFresh) {
        await onProgress?.({ downloadedBytes: 0, totalBytes: source.size });
      }
    }

    reader = response.body.getReader();

    const lowSpeedActive =
      options.enableLowSpeedWatchdog &&
      options.lowSpeedWindowMs > 0 &&
      options.minSpeedBytesPerSecond > 0;
    const streamStartedAt = Date.now();
    const speedSamples: Array<{ at: number; bytes: number }> = [];
    let speedSampleHead = 0;
    let speedWindowBytes = 0;

    const checkLowSpeed = (now: number): Error | null => {
      if (!lowSpeedActive) return null;
      if (now - streamStartedAt < options.lowSpeedWindowMs) return null;
      const cutoff = now - options.lowSpeedWindowMs;
      while (speedSampleHead < speedSamples.length && speedSamples[speedSampleHead]!.at < cutoff) {
        speedWindowBytes -= speedSamples[speedSampleHead]!.bytes;
        speedSampleHead += 1;
      }
      if (speedSampleHead > 64 && speedSampleHead * 2 >= speedSamples.length) {
        speedSamples.splice(0, speedSampleHead);
        speedSampleHead = 0;
      }
      const averageBytesPerSecond = (speedWindowBytes * 1_000) / options.lowSpeedWindowMs;
      if (averageBytesPerSecond < options.minSpeedBytesPerSecond) {
        return new Error(
          `update artifact download speed fell below ${options.minSpeedBytesPerSecond} B/s over ${options.lowSpeedWindowMs}ms`,
        );
      }
      return null;
    };

    if (lowSpeedActive) {
      const tickMs = Math.min(1_000, Math.max(15, Math.floor(options.lowSpeedWindowMs / 4)));
      lowSpeedInterval = setInterval(() => {
        if (source.size !== undefined && bytes >= source.size) return;
        const lowSpeedError = checkLowSpeed(Date.now());
        if (lowSpeedError) {
          attemptController.abort(lowSpeedError);
          void reader?.cancel().catch(() => undefined);
        }
      }, tickMs);
      lowSpeedInterval.unref?.();
    }

    while (true) {
      const item = await readChunkWithStallTimeout(
        reader,
        options.stallTimeoutMs,
        attemptController.signal,
        () => {
          attemptController.abort(new Error("update artifact download stalled"));
          void reader?.cancel().catch(() => undefined);
        },
      );
      if (item.done) break;
      const chunk = item.value;
      const writePosition = bytes;
      bytes += chunk.byteLength;
      if (bytes > MAX_ARTIFACT_BYTES) {
        discardPartOnError = true;
        await reader.cancel().catch(() => undefined);
        throw new Error(`update artifact exceeds ${MAX_ARTIFACT_BYTES} bytes`);
      }
      if (source.size !== undefined && bytes > source.size) {
        discardPartOnError = true;
        await reader.cancel().catch(() => undefined);
        throw new Error(
          `update artifact size mismatch: expected ${source.size}, got >${source.size}`,
        );
      }
      await writeChunkAt(file, chunk, writePosition);
      await onProgress?.({ downloadedBytes: bytes, totalBytes: source.size });

      if (lowSpeedActive) {
        const now = Date.now();
        speedSamples.push({ at: now, bytes: chunk.byteLength });
        speedWindowBytes += chunk.byteLength;
        const lowSpeedError = checkLowSpeed(now);
        if (lowSpeedError && (source.size === undefined || bytes < source.size)) {
          attemptController.abort(lowSpeedError);
          await reader.cancel().catch(() => undefined);
          throw lowSpeedError;
        }
      }
    }

    if (lowSpeedInterval !== undefined) {
      clearInterval(lowSpeedInterval);
      lowSpeedInterval = undefined;
    }

    if (bytes === 0) {
      discardPartOnError = true;
      throw new Error("downloaded update artifact is empty");
    }
    if (source.size !== undefined && bytes !== source.size) {
      if (bytes > source.size) {
        discardPartOnError = true;
      }
      throw new Error(`update artifact size mismatch: expected ${source.size}, got ${bytes}`);
    }

    await file.sync();
    await file.close();
    file = null;

    const finalPartStat = await lstat(partPath);
    if (!finalPartStat.isFile() || finalPartStat.isSymbolicLink() || finalPartStat.size !== bytes) {
      discardPartOnError = true;
      throw new Error("downloaded update artifact size changed on disk before verification");
    }

    const actualSha256 = await sha256File(partPath);
    if (actualSha256 !== source.sha256) {
      await cleanupPartFiles(partPath, metaPath);
      discardPartOnError = true;
      if (appending) {
        throw new RetryFromStartError(
          `update artifact SHA-256 mismatch after resume: expected ${source.sha256}, got ${actualSha256}`,
        );
      }
      throw new Error(
        `update artifact SHA-256 mismatch: expected ${source.sha256}, got ${actualSha256}`,
      );
    }

    await commitPartToDestination(partPath, metaPath, destination);
    return { bytes, finalUrl };
  } catch (error) {
    attemptController.abort();
    if (lowSpeedInterval !== undefined) {
      clearInterval(lowSpeedInterval);
      lowSpeedInterval = undefined;
    }
    if (reader !== null) {
      await reader.cancel().catch(() => undefined);
    }
    if (file !== null) {
      await file.sync().catch(() => undefined);
      await file.close().catch(() => undefined);
      file = null;
    }
    if (touchedPart) {
      const canPreserveForResume =
        !discardPartOnError && bytes > 0 && source.size !== undefined && bytes < source.size;
      if (!canPreserveForResume) {
        await cleanupPartFiles(partPath, metaPath);
      }
    }
    throw error;
  } finally {
    if (lowSpeedInterval !== undefined) {
      clearInterval(lowSpeedInterval);
      lowSpeedInterval = undefined;
    }
    unlink();
  }
}

async function downloadSingleCandidate(
  candidateUrl: string,
  source: ArtifactSource,
  destination: string,
  onProgress: ((progress: ArtifactDownloadProgress) => void | Promise<void>) | undefined,
  options: Omit<SingleAttemptOptions, "forceFresh">,
): Promise<ArtifactDownloadResult> {
  try {
    return await downloadSingleAttempt(candidateUrl, source, destination, onProgress, {
      ...options,
      forceFresh: false,
    });
  } catch (error) {
    if (error instanceof RetryFromStartError && !options.signal?.aborted) {
      return await downloadSingleAttempt(candidateUrl, source, destination, onProgress, {
        ...options,
        forceFresh: true,
        emitZeroOnFresh: true,
      });
    }
    throw error;
  }
}

export async function downloadArtifact(
  source: ArtifactSource,
  destination: string,
  onProgress?: (progress: ArtifactDownloadProgress) => void | Promise<void>,
  options: DownloadArtifactOptions = {},
): Promise<ArtifactDownloadResult> {
  validateArtifact(source);
  const candidates = artifactCandidateUrls(source);
  const probeTimeoutMs = options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const stallTimeoutMs = options.stallTimeoutMs ?? DEFAULT_STALL_TIMEOUT_MS;
  const lowSpeedWindowMs = options.lowSpeedWindowMs ?? DEFAULT_LOW_SPEED_WINDOW_MS;
  const minSpeedBytesPerSecond =
    options.minSpeedBytesPerSecond ?? DEFAULT_MIN_SPEED_BYTES_PER_SECOND;

  const orderedUrls = await selectFastestCandidateOrder(candidates, {
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    probeTimeoutMs,
  });

  let lastError: unknown;
  for (let index = 0; index < orderedUrls.length; index += 1) {
    const candidateUrl = orderedUrls[index]!;
    if (index > 0) {
      options.signal?.throwIfAborted();
    }
    try {
      return await downloadSingleCandidate(candidateUrl, source, destination, onProgress, {
        ...(options.fetch ? { fetch: options.fetch } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
        ...(options.version !== undefined ? { version: options.version } : {}),
        stallTimeoutMs,
        lowSpeedWindowMs,
        minSpeedBytesPerSecond,
        enableLowSpeedWatchdog: index < orderedUrls.length - 1,
        emitZeroOnFresh: index > 0,
      });
    } catch (error) {
      lastError = error;
      if (options.signal?.aborted || systemErrorCode(error) === "EEXIST") {
        throw error;
      }
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new Error("update artifact download failed across all candidates");
}

async function sha256File(filePath: string): Promise<string> {
  const hash = createHash("sha256");
  await new Promise<void>((resolve, reject) => {
    const stream = createReadStream(filePath);
    stream.on("data", (chunk: string | Buffer) => hash.update(chunk));
    stream.once("error", reject);
    stream.once("end", resolve);
  });
  return hash.digest("hex");
}

export async function verifyArtifactFile(
  source: ArtifactSource,
  filePath: string,
): Promise<number> {
  const metadata = await lstat(filePath);
  if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size === 0) {
    throw new Error("downloaded update artifact is not a non-empty regular file");
  }
  if (source.size !== undefined && metadata.size !== source.size) {
    throw new Error(`update artifact size mismatch: expected ${source.size}, got ${metadata.size}`);
  }
  const actual = await sha256File(filePath);
  if (actual !== source.sha256) {
    throw new Error(`update artifact SHA-256 mismatch: expected ${source.sha256}, got ${actual}`);
  }
  return metadata.size;
}

export async function verifyDownloadedArtifact(
  source: ArtifactSource,
  filePath: string,
  result: ArtifactDownloadResult,
): Promise<void> {
  const actualSize = await verifyArtifactFile(source, filePath);
  if (actualSize !== result.bytes) {
    throw new Error("downloaded update artifact size changed after download");
  }
}
