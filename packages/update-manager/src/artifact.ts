import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, open, rm } from "node:fs/promises";

import { fetchWithAllowedRedirects } from "./safe-fetch.js";

const MAX_ARTIFACT_BYTES = 2 * 1024 * 1024 * 1024;
const SHA256_PATTERN = /^[0-9a-f]{64}$/u;
const DEFAULT_PROBE_TIMEOUT_MS = 1_800;
const DEFAULT_STALL_TIMEOUT_MS = 20_000;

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
}

export type ArtifactDownloader = (
  source: ArtifactSource,
  destination: string,
  onProgress?: (progress: ArtifactDownloadProgress) => void | Promise<void>,
) => Promise<ArtifactDownloadResult>;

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

async function writeChunk(
  file: Awaited<ReturnType<typeof open>>,
  chunk: Uint8Array,
): Promise<void> {
  let offset = 0;
  while (offset < chunk.byteLength) {
    const result = await file.write(chunk, offset, chunk.byteLength - offset, null);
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

    fetchWithAllowedRedirects(candidateUrl, {
      ...(options.fetch ? { fetch: options.fetch } : {}),
      headers: {
        "accept-encoding": "identity",
        "user-agent": "codexhost-updater",
      },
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

async function downloadSingleCandidate(
  candidateUrl: string,
  source: ArtifactSource,
  destination: string,
  onProgress: ((progress: ArtifactDownloadProgress) => void | Promise<void>) | undefined,
  options: {
    fetch?: typeof fetch;
    signal?: AbortSignal;
    stallTimeoutMs: number;
  },
): Promise<ArtifactDownloadResult> {
  const attemptController = new AbortController();
  const unlink = linkAbortSignal(options.signal, attemptController);
  let file: Awaited<ReturnType<typeof open>> | null = null;
  let createdDestination = false;
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;

  try {
    const { response, finalUrl } = await fetchWithResponseTimeout(candidateUrl, {
      ...(options.fetch ? { fetch: options.fetch } : {}),
      signal: attemptController.signal,
      timeoutMs: options.stallTimeoutMs,
      onTimeout: () => {
        attemptController.abort(new Error("update artifact response timed out"));
      },
    });
    if (response.status !== 200 || response.body === null) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`update artifact download failed with HTTP ${response.status}`);
    }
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

    try {
      file = await open(destination, "wx", 0o600);
      createdDestination = true;
    } catch (openError) {
      await response.body.cancel().catch(() => undefined);
      throw openError;
    }
    reader = response.body.getReader();
    const hash = createHash("sha256");
    let bytes = 0;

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
      bytes += item.value.byteLength;
      if (bytes > MAX_ARTIFACT_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw new Error(`update artifact exceeds ${MAX_ARTIFACT_BYTES} bytes`);
      }
      if (source.size !== undefined && bytes > source.size) {
        await reader.cancel().catch(() => undefined);
        throw new Error(
          `update artifact size mismatch: expected ${source.size}, got >${source.size}`,
        );
      }
      hash.update(item.value);
      await writeChunk(file, item.value);
      await onProgress?.({ downloadedBytes: bytes, totalBytes: source.size });
    }

    if (bytes === 0) {
      throw new Error("downloaded update artifact is empty");
    }
    if (source.size !== undefined && bytes !== source.size) {
      throw new Error(`update artifact size mismatch: expected ${source.size}, got ${bytes}`);
    }
    const actualSha256 = hash.digest("hex");
    if (actualSha256 !== source.sha256) {
      throw new Error(
        `update artifact SHA-256 mismatch: expected ${source.sha256}, got ${actualSha256}`,
      );
    }

    await file.sync();
    await file.close();
    file = null;
    return { bytes, finalUrl };
  } catch (error) {
    attemptController.abort();
    if (reader !== null) {
      await reader.cancel().catch(() => undefined);
    }
    if (file !== null) {
      await file.close().catch(() => undefined);
      file = null;
    }
    if (createdDestination) {
      await rm(destination, { force: true }).catch(() => undefined);
    }
    throw error;
  } finally {
    unlink();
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
      await onProgress?.({ downloadedBytes: 0, totalBytes: source.size });
    }
    try {
      return await downloadSingleCandidate(candidateUrl, source, destination, onProgress, {
        ...(options.fetch ? { fetch: options.fetch } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
        stallTimeoutMs,
      });
    } catch (error) {
      lastError = error;
      if (
        options.signal?.aborted ||
        (typeof error === "object" &&
          error !== null &&
          "code" in error &&
          (error as { code?: unknown }).code === "EEXIST")
      ) {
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
