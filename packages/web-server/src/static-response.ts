import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { acceptedEncodings, compressResponse } from "./compression.ts";
import type { AssetResponse, PrecompressedAssets, PrecompressedFile } from "./web-assets.ts";

export const IMMUTABLE_CACHE = "public, max-age=31536000, immutable";

const MAX_PRECOMPRESSED_CACHE_ENTRIES = 64;
const MAX_PRECOMPRESSED_CACHE_BYTES = 16 * 1024 * 1024;
const MAX_PRECOMPRESSED_ENTRY_BYTES = 4 * 1024 * 1024;

interface CachedPrecompressedFile {
  size: number;
  mtimeNs: bigint;
  body: Buffer;
}

const precompressedFileCache = new Map<string, CachedPrecompressedFile>();
let precompressedCacheBytes = 0;

function evictPrecompressedFile(filePath: string): void {
  const existing = precompressedFileCache.get(filePath);
  if (existing !== undefined) {
    precompressedCacheBytes -= existing.body.byteLength;
    precompressedFileCache.delete(filePath);
  }
}

function storePrecompressedFile(filePath: string, entry: CachedPrecompressedFile): void {
  if (
    entry.body.byteLength > MAX_PRECOMPRESSED_ENTRY_BYTES ||
    entry.body.byteLength > MAX_PRECOMPRESSED_CACHE_BYTES
  ) {
    evictPrecompressedFile(filePath);
    return;
  }
  evictPrecompressedFile(filePath);
  precompressedFileCache.set(filePath, entry);
  precompressedCacheBytes += entry.body.byteLength;
  while (
    precompressedFileCache.size > MAX_PRECOMPRESSED_CACHE_ENTRIES ||
    precompressedCacheBytes > MAX_PRECOMPRESSED_CACHE_BYTES
  ) {
    const oldest = precompressedFileCache.entries().next().value;
    if (!oldest) break;
    precompressedFileCache.delete(oldest[0]);
    precompressedCacheBytes -= oldest[1].body.byteLength;
  }
}

function readPrecompressedFile(file: PrecompressedFile): Buffer {
  if (file.size <= MAX_PRECOMPRESSED_ENTRY_BYTES) {
    const cached = precompressedFileCache.get(file.path);
    if (cached !== undefined && cached.size === file.size && cached.mtimeNs === file.mtimeNs) {
      precompressedFileCache.delete(file.path);
      precompressedFileCache.set(file.path, cached);
      return cached.body;
    }
  }
  try {
    const body = readFileSync(file.path);
    if (body.byteLength === file.size && body.byteLength <= MAX_PRECOMPRESSED_ENTRY_BYTES) {
      storePrecompressedFile(file.path, { size: file.size, mtimeNs: file.mtimeNs, body });
    } else {
      evictPrecompressedFile(file.path);
    }
    return body;
  } catch (error) {
    evictPrecompressedFile(file.path);
    throw error;
  }
}

function selectPrecompressed(
  precompressed: PrecompressedAssets | undefined,
  acceptEncoding: string | undefined,
): { encoding: "br" | "gzip"; body: Buffer } | undefined {
  if (precompressed === undefined) return undefined;
  for (const encoding of acceptedEncodings(acceptEncoding)) {
    const candidate = precompressed[encoding];
    if (candidate === undefined) continue;
    if (Buffer.isBuffer(candidate)) {
      return { encoding, body: candidate };
    }
    try {
      const body =
        typeof candidate === "string" ? readFileSync(candidate) : readPrecompressedFile(candidate);
      return { encoding, body };
    } catch {
      // Fall through to next encoding or runtime compression if sibling disappeared.
    }
  }
  return undefined;
}

export async function sendAsset(
  request: IncomingMessage,
  response: ServerResponse,
  asset: AssetResponse | undefined,
  cacheControl = "no-cache",
  revalidate = false,
): Promise<void> {
  if (asset === undefined) {
    response.writeHead(404, { "content-type": "text/plain" }).end("not found");
    return;
  }
  const headers: Record<string, string> = { "cache-control": cacheControl };
  let cacheKey = cacheControl === IMMUTABLE_CACHE ? request.url : undefined;
  if (revalidate) {
    const validator = asset.etag ?? createHash("sha256").update(asset.body).digest("hex");
    const tag = `"${validator}"`;
    // The same validator covers different content encodings of these bytes.
    headers.etag = `W/${tag}`;
    headers.vary = "Accept-Encoding";
    const condition = request.headers["if-none-match"];
    if (
      (request.method === "GET" || request.method === "HEAD") &&
      (condition?.trim() === "*" ||
        condition?.split(",").some((value) => value.trim().replace(/^W\//u, "") === tag))
    ) {
      response.writeHead(304, headers).end();
      return;
    }
    cacheKey =
      asset.etag !== undefined
        ? `etag:${asset.filePath ?? request.url ?? ""}:${validator}`
        : `sha256:${validator}`;
  }
  const precompressed = selectPrecompressed(
    asset.precompressed,
    request.headers["accept-encoding"],
  );
  if (precompressed !== undefined) {
    response
      .writeHead(200, {
        "content-type": asset.contentType,
        ...headers,
        vary: "Accept-Encoding",
        "content-encoding": precompressed.encoding,
      })
      .end(precompressed.body);
    return;
  }
  const compressed = await compressResponse(
    asset.body,
    asset.contentType,
    request.headers["accept-encoding"],
    cacheKey,
  );
  response
    .writeHead(200, {
      "content-type": asset.contentType,
      ...headers,
      ...compressed.headers,
    })
    .end(compressed.body);
}

export interface ShellIndexSources {
  url: string;
  builtInOnly?: boolean;
  assets: { index(): AssetResponse };
  recoveryAssets: { index(): AssetResponse };
  renderIndex?: (html: string) => string;
  headScript?: string;
}

export async function sendShellIndex(
  request: IncomingMessage,
  response: ServerResponse,
  sources: ShellIndexSources,
): Promise<void> {
  const builtInOnly =
    sources.builtInOnly ||
    new URL(sources.url, "http://localhost").searchParams.get("extensions") === "off";
  const source = (builtInOnly ? sources.recoveryAssets : sources.assets).index();
  const rendered =
    !builtInOnly && sources.renderIndex !== undefined
      ? { ...source, body: Buffer.from(sources.renderIndex(source.body.toString())) }
      : source;
  const document =
    sources.headScript === undefined
      ? rendered
      : {
          ...rendered,
          body: Buffer.from(String(rendered.body).replace("<head>", `<head>${sources.headScript}`)),
        };
  await sendAsset(request, response, document, undefined, true);
}
