import { acpRegistryHttpsUrlSchema } from "@codexhost/shared-contracts";

const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_REDIRECTS = 4;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export class AcpRegistryDownloadError extends Error {}

export class AcpRegistryHttpError extends AcpRegistryDownloadError {
  constructor(readonly status: number) {
    super(`ACP Registry download returned HTTP ${status}`);
  }
}

export interface AcpRegistryDownloadOptions {
  readonly maxBytes: number;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly timeoutMs?: number | undefined;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly allowNotModified?: boolean | undefined;
}

export type AcpRegistryDownloadResult =
  | {
      readonly notModified: true;
      readonly finalUrl: string;
      readonly etag?: string | undefined;
    }
  | {
      readonly notModified: false;
      readonly finalUrl: string;
      readonly etag?: string | undefined;
      readonly bytes: Buffer;
    };

function assertSafeHttpsUrl(rawUrl: string, context: string): URL {
  const parsed = acpRegistryHttpsUrlSchema.safeParse(rawUrl);
  if (!parsed.success) {
    throw new AcpRegistryDownloadError(`${context}: expected a credential-free HTTPS URL`);
  }
  const url = new URL(parsed.data);
  if (url.protocol !== "https:" || url.username || url.password) {
    throw new AcpRegistryDownloadError(`${context}: expected a credential-free HTTPS URL`);
  }
  return url;
}

export async function downloadAcpRegistryBytes(
  url: string,
  {
    maxBytes,
    fetchImpl = fetch,
    signal: callerSignal,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    headers,
    allowNotModified = false,
  }: AcpRegistryDownloadOptions,
): Promise<AcpRegistryDownloadResult> {
  if (!Number.isInteger(maxBytes) || maxBytes <= 0) {
    throw new AcpRegistryDownloadError("Download maxBytes must be a positive integer");
  }
  let target = assertSafeHttpsUrl(url, "Unsafe download URL");
  const totalTimeout = AbortSignal.timeout(timeoutMs);
  const signal = callerSignal ? AbortSignal.any([totalTimeout, callerSignal]) : totalTimeout;

  try {
    let response: Response;
    for (let redirects = 0; ; redirects += 1) {
      if (callerSignal?.aborted) {
        throw new AcpRegistryDownloadError("Download aborted", { cause: callerSignal.reason });
      }
      if (totalTimeout.aborted) {
        throw new AcpRegistryDownloadError("Download timed out", { cause: totalTimeout.reason });
      }
      target = assertSafeHttpsUrl(target.href, "Unsafe download URL");
      response = await fetchImpl(target.href, {
        signal,
        redirect: "manual",
        ...(headers ? { headers } : {}),
      });
      const location = response.headers.get("location");
      if (!location || !REDIRECT_STATUSES.has(response.status)) break;
      await response.body?.cancel().catch(() => undefined);
      if (redirects >= MAX_REDIRECTS) {
        throw new AcpRegistryDownloadError("Too many download redirects");
      }
      let nextUrl: URL;
      try {
        nextUrl = new URL(location, target);
      } catch {
        throw new AcpRegistryDownloadError("Invalid download redirect URL");
      }
      target = assertSafeHttpsUrl(nextUrl.href, "Unsafe download redirect URL");
    }

    const etag = response.headers.get("etag") ?? undefined;
    if (allowNotModified && response.status === 304) {
      await response.body?.cancel().catch(() => undefined);
      return { notModified: true, finalUrl: target.href, ...(etag ? { etag } : {}) };
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new AcpRegistryHttpError(response.status);
    }

    const contentLengthHeader = response.headers.get("content-length");
    if (contentLengthHeader !== null && contentLengthHeader.trim() !== "") {
      const contentLength = Number(contentLengthHeader);
      if (Number.isFinite(contentLength) && contentLength > maxBytes) {
        await response.body?.cancel().catch(() => undefined);
        throw new AcpRegistryDownloadError("Download exceeds the size limit");
      }
    }

    const body = response.body;
    if (body) {
      const reader = body.getReader();
      const chunks: Uint8Array[] = [];
      let totalSize = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          totalSize += value.byteLength;
          if (totalSize > maxBytes) {
            throw new AcpRegistryDownloadError("Download exceeds the size limit");
          }
          chunks.push(value);
        }
      } finally {
        await reader.cancel().catch(() => undefined);
      }
      return {
        notModified: false,
        finalUrl: target.href,
        ...(etag ? { etag } : {}),
        bytes: Buffer.concat(chunks, totalSize),
      };
    }

    const arrayBuffer = await response.arrayBuffer();
    if (arrayBuffer.byteLength > maxBytes) {
      throw new AcpRegistryDownloadError("Download exceeds the size limit");
    }
    return {
      notModified: false,
      finalUrl: target.href,
      ...(etag ? { etag } : {}),
      bytes: Buffer.from(arrayBuffer),
    };
  } catch (error) {
    if (callerSignal?.aborted) {
      throw new AcpRegistryDownloadError("Download aborted", { cause: callerSignal.reason });
    }
    if (totalTimeout.aborted) {
      throw new AcpRegistryDownloadError("Download timed out", { cause: totalTimeout.reason });
    }
    if (error instanceof AcpRegistryDownloadError) throw error;
    throw new AcpRegistryDownloadError("Download failed", { cause: error });
  }
}
