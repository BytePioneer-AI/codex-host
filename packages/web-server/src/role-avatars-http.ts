/** Custom Agent Role avatars: raw-byte upload and immutable reads under the codexhost data directory.
 * Upload runs only after the Web auth and same-origin gates. */
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import {
  ROLE_CATALOG_ASSET_BASE_URL,
  ROLE_CATALOG_ASSET_MIRROR_BASE_URL,
} from "@codexhost/shared-contracts";

export const CUSTOM_ROLE_AVATAR_FILE = /^[a-zA-Z0-9_-]{1,64}\.(png|jpg|jpeg|webp)$/u;
export const ROLE_AVATAR_MAX_BYTES = 2 * 1024 * 1024;
const ROLE_AVATAR_DIRECTORY = "role-avatars";
const CATALOG_AVATAR_CACHE_SUBPATH = ["roles", "catalog-avatars"] as const;
const CATALOG_AVATAR_FETCH_TIMEOUT_MS = 8_000;
const UPLOAD_CONTENT_TYPES = new Set([
  "application/octet-stream",
  "image/png",
  "image/jpeg",
  "image/webp",
]);
const CONTENT_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
};

function imageExtension(bytes: Buffer): "png" | "jpg" | "webp" | undefined {
  if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])))
    return "png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff)
    return "jpg";
  if (
    bytes.length >= 12 &&
    bytes.toString("latin1", 0, 4) === "RIFF" &&
    bytes.toString("latin1", 8, 12) === "WEBP"
  )
    return "webp";
  return undefined;
}

export async function serveCustomRoleAvatar(
  request: IncomingMessage,
  response: ServerResponse,
  codexhostHome: string,
  filename: string,
): Promise<void> {
  const notFound = (status = 404) =>
    response
      .writeHead(status, { "content-type": "text/plain", "cache-control": "no-store" })
      .end(request.method === "HEAD" ? undefined : "not found");
  if (request.method !== "GET" && request.method !== "HEAD") {
    response.writeHead(405, { allow: "GET, HEAD", "cache-control": "no-store" }).end();
    return;
  }
  const match = CUSTOM_ROLE_AVATAR_FILE.exec(filename);
  if (!match?.[1]) {
    notFound();
    return;
  }
  let body: Buffer;
  try {
    body = await readFile(join(codexhostHome, ROLE_AVATAR_DIRECTORY, filename));
  } catch {
    notFound();
    return;
  }
  response
    .writeHead(200, {
      "Content-Type": CONTENT_TYPES[match[1]] ?? "application/octet-stream",
      "Content-Length": body.length,
      "Content-Security-Policy": "sandbox; default-src 'none'",
      "X-Content-Type-Options": "nosniff",
      // Filenames are random and never rewritten.
      "Cache-Control": "private, max-age=31536000, immutable",
    })
    .end(request.method === "HEAD" ? undefined : body);
}

function extensionMatchesDetected(filename: string, detected: "png" | "jpg" | "webp"): boolean {
  const lower = filename.toLowerCase();
  if (detected === "png") return lower.endsWith(".png");
  if (detected === "webp") return lower.endsWith(".webp");
  return lower.endsWith(".jpg") || lower.endsWith(".jpeg");
}

export async function serveCatalogRoleAvatar(
  request: IncomingMessage,
  response: ServerResponse,
  codexhostHome: string,
  filename: string,
  options?: {
    readonly baseUrls?: readonly string[];
    readonly fetchImpl?: typeof fetch;
  },
): Promise<void> {
  const notFound = (status = 404) =>
    response
      .writeHead(status, { "content-type": "text/plain", "cache-control": "no-store" })
      .end(request.method === "HEAD" ? undefined : "not found");
  if (request.method !== "GET" && request.method !== "HEAD") {
    response.writeHead(405, { allow: "GET, HEAD", "cache-control": "no-store" }).end();
    return;
  }
  const match = CUSTOM_ROLE_AVATAR_FILE.exec(filename);
  if (!match?.[1]) {
    notFound();
    return;
  }

  const cacheDir = join(codexhostHome, ...CATALOG_AVATAR_CACHE_SUBPATH);
  const cachePath = join(cacheDir, filename);
  let body: Buffer | undefined;
  try {
    const cached = await readFile(cachePath);
    const detected = imageExtension(cached);
    if (
      cached.length > 0 &&
      cached.length <= ROLE_AVATAR_MAX_BYTES &&
      detected !== undefined &&
      extensionMatchesDetected(filename, detected)
    ) {
      body = cached;
    }
  } catch {
    /* cache miss */
  }

  if (body === undefined) {
    const fetchImpl = options?.fetchImpl ?? globalThis.fetch;
    const baseUrls = options?.baseUrls ?? [
      ROLE_CATALOG_ASSET_BASE_URL,
      ROLE_CATALOG_ASSET_MIRROR_BASE_URL,
    ];
    for (const base of baseUrls) {
      try {
        const upstream = await fetchImpl(
          `${base.replace(/\/+$/u, "")}/${encodeURIComponent(filename)}`,
          {
            method: "GET",
            headers: { "user-agent": "codexhost-role-catalog" },
            signal: AbortSignal.timeout(CATALOG_AVATAR_FETCH_TIMEOUT_MS),
          },
        );
        if (!upstream.ok) continue;
        const contentLength = Number(upstream.headers.get("content-length"));
        if (Number.isFinite(contentLength) && contentLength > ROLE_AVATAR_MAX_BYTES) continue;
        const candidate = Buffer.from(await upstream.arrayBuffer());
        if (candidate.length === 0 || candidate.length > ROLE_AVATAR_MAX_BYTES) continue;
        const detected = imageExtension(candidate);
        if (detected === undefined || !extensionMatchesDetected(filename, detected)) continue;
        body = candidate;
        await mkdir(cacheDir, { recursive: true });
        const temp = join(cacheDir, `.${filename}.${randomUUID()}.tmp`);
        try {
          await writeFile(temp, candidate, { flag: "wx" });
          await rename(temp, cachePath);
        } catch {
          await rm(temp, { force: true }).catch(() => undefined);
        }
        break;
      } catch {
        /* try mirror fallback */
      }
    }
  }

  if (body === undefined) {
    notFound();
    return;
  }

  response
    .writeHead(200, {
      "Content-Type": CONTENT_TYPES[match[1]] ?? "application/octet-stream",
      "Content-Length": body.length,
      "Content-Security-Policy": "sandbox; default-src 'none'",
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "private, max-age=86400",
    })
    .end(request.method === "HEAD" ? undefined : body);
}

export async function serveRoleAvatarUpload(
  request: IncomingMessage,
  response: ServerResponse,
  codexhostHome: string,
): Promise<void> {
  const send = (status: number, body: unknown) => {
    if (response.headersSent) return;
    response
      .writeHead(status, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
      })
      .end(JSON.stringify(body));
  };
  const tooLarge = () => send(413, { error: "Avatar images must be at most 2 MiB." });
  try {
    const contentType = request.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase();
    if (!contentType || !UPLOAD_CONTENT_TYPES.has(contentType)) {
      send(415, { error: "Avatar must be a PNG, JPEG, or WebP image." });
      return;
    }
    if (Number(request.headers["content-length"]) > ROLE_AVATAR_MAX_BYTES) {
      tooLarge();
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of request.iterator({ destroyOnReturn: false })) {
      size += (chunk as Buffer).length;
      if (size > ROLE_AVATAR_MAX_BYTES) {
        tooLarge();
        return;
      }
      chunks.push(chunk as Buffer);
    }
    const body = Buffer.concat(chunks);
    if (body.length === 0) {
      send(400, { error: "Avatar image is empty." });
      return;
    }
    const extension = imageExtension(body);
    if (!extension) {
      send(415, { error: "Avatar must be a PNG, JPEG, or WebP image." });
      return;
    }
    const directory = join(codexhostHome, ROLE_AVATAR_DIRECTORY);
    const filename = `${randomUUID()}.${extension}`;
    const temporary = join(directory, `.${filename}.${process.pid}.tmp`);
    await mkdir(directory, { recursive: true });
    try {
      await writeFile(temporary, body, { flag: "wx" });
      await rename(temporary, join(directory, filename));
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined);
      throw error;
    }
    send(200, {
      avatar: `custom:${filename}`,
      url: `/role-avatars/custom/${filename}`,
    });
  } catch (error) {
    console.error("[role-avatars] upload failed", error);
    send(500, { error: "Avatar could not be saved." });
  } finally {
    request.resume();
  }
}
