import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { acceptedEncodings, compressResponse } from "./compression.ts";
import type { AssetResponse, PrecompressedAssets } from "./web-assets.ts";

export const IMMUTABLE_CACHE = "public, max-age=31536000, immutable";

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
      return { encoding, body: readFileSync(candidate) };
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
    const hash = createHash("sha256").update(asset.body).digest("hex");
    const tag = `"${hash}"`;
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
    cacheKey = `sha256:${hash}`;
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
