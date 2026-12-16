import { promisify } from "node:util";
import { brotliCompress, constants, gzip } from "node:zlib";

export const COMPRESSION_THRESHOLD = 1024;

const brotliAsync = promisify(brotliCompress);
const gzipAsync = promisify(gzip);
const MAX_COMPRESSED_CACHE_ENTRIES = 64;
const MAX_COMPRESSED_CACHE_BYTES = 16 * 1024 * 1024;
/** Cache compressed variants for assets up to 4 MiB so large chunks avoid repeated compression. */
const MAX_CACHED_UNCOMPRESSED_BYTES = 4 * 1024 * 1024;
const compressedAssets = new Map<string, Buffer>();
const inFlightCompressed = new Map<string, Promise<Buffer>>();
let compressedAssetBytes = 0;

function cacheCompressedAsset(key: string, buffer: Buffer): void {
  if (buffer.byteLength > MAX_COMPRESSED_CACHE_BYTES) return;
  const existing = compressedAssets.get(key);
  if (existing !== undefined) {
    compressedAssetBytes -= existing.byteLength;
    compressedAssets.delete(key);
  }
  compressedAssets.set(key, buffer);
  compressedAssetBytes += buffer.byteLength;
  while (
    compressedAssets.size > MAX_COMPRESSED_CACHE_ENTRIES ||
    compressedAssetBytes > MAX_COMPRESSED_CACHE_BYTES
  ) {
    const oldest = compressedAssets.entries().next().value;
    if (!oldest) break;
    compressedAssets.delete(oldest[0]);
    compressedAssetBytes -= oldest[1].byteLength;
  }
}

function isCompressible(contentType: string): boolean {
  const type = contentType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return (
    type.startsWith("text/") ||
    [
      "application/json",
      "application/javascript",
      "image/svg+xml",
      "application/manifest+json",
    ].includes(type)
  );
}

export function acceptedEncodings(acceptEncoding: string | undefined): readonly ("br" | "gzip")[] {
  const encodings = (acceptEncoding ?? "").split(",").flatMap((entry) => {
    const [encoding, ...parameters] = entry.toLowerCase().split(";");
    return parameters.some((parameter) => /^q\s*=\s*0(?:\.0*)?$/u.test(parameter.trim()))
      ? []
      : [encoding?.trim()];
  });
  const supported: ("br" | "gzip")[] = [];
  if (encodings.includes("br")) supported.push("br");
  if (encodings.includes("gzip")) supported.push("gzip");
  return supported;
}

function negotiate(acceptEncoding: string | undefined): "br" | "gzip" | undefined {
  return acceptedEncodings(acceptEncoding)[0];
}

/** Reuse compressed bytes when the cache key identifies immutable content. */
export async function compressResponse(
  body: Buffer,
  contentType: string,
  acceptEncoding: string | undefined,
  cacheKey?: string,
): Promise<{ body: Buffer; headers: Record<string, string> }> {
  const headers: Record<string, string> = {};
  if (!isCompressible(contentType)) return { body, headers };
  headers.vary = "Accept-Encoding";
  const encoding = negotiate(acceptEncoding);
  if (encoding === undefined || body.length < COMPRESSION_THRESHOLD) return { body, headers };

  const key = cacheKey === undefined ? undefined : `${encoding}:${cacheKey}`;
  if (key !== undefined) {
    const cached = compressedAssets.get(key);
    if (cached !== undefined) {
      compressedAssets.delete(key);
      compressedAssets.set(key, cached);
      headers["content-encoding"] = encoding;
      return { body: cached, headers };
    }
  }
  let compressed = key === undefined ? undefined : inFlightCompressed.get(key);
  if (compressed === undefined) {
    const shouldCache = key !== undefined && body.byteLength <= MAX_CACHED_UNCOMPRESSED_BYTES;
    compressed = (
      encoding === "br"
        ? brotliAsync(body, { params: { [constants.BROTLI_PARAM_QUALITY]: 5 } })
        : gzipAsync(body, { level: 6 })
    ).then((result) => {
      if (shouldCache && key !== undefined) cacheCompressedAsset(key, result);
      return result;
    });
    if (key !== undefined) {
      const pending = compressed;
      const cleanup = () => {
        if (inFlightCompressed.get(key) === pending) inFlightCompressed.delete(key);
      };
      inFlightCompressed.set(key, pending);
      void pending.then(cleanup, cleanup);
    }
  }
  headers["content-encoding"] = encoding;
  return { body: await compressed, headers };
}
