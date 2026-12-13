/** Custom Agent Role avatars: raw-byte upload and immutable reads under the codexhost data directory.
 * Upload runs only after the Web auth and same-origin gates. */
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import {
  ROLE_CATALOG_ASSET_BASE_URLS,
  REMOTE_PEER_ID_PATTERN,
  remotePeerHostId,
} from "@codexhost/shared-contracts";

export const CUSTOM_ROLE_AVATAR_FILE = /^[a-zA-Z0-9_-]{1,64}\.(png|jpg|jpeg|webp)$/u;
export const PEER_ROLE_AVATAR_PREFIX = "/role-avatars/peer/";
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

export async function servePeerRoleAvatar(
  request: IncomingMessage,
  response: ServerResponse,
  pathname: string,
  peers: {
    client(
      hostId: string,
    ): { fetchRoleAvatar(filename: string): Promise<Response> | undefined } | undefined;
  },
): Promise<void> {
  if (request.method !== "GET" && request.method !== "HEAD") {
    response.writeHead(405, { allow: "GET, HEAD", "cache-control": "no-store" }).end();
    return;
  }
  type PeerAvatarResult =
    { ok: true; type: string; body: Buffer } | { ok: false; status: 404 | 503 };
  const result: PeerAvatarResult = await (async (): Promise<PeerAvatarResult> => {
    const [encodedPeerId, kind, encodedFilename, extra] = pathname
      .slice(PEER_ROLE_AVATAR_PREFIX.length)
      .split("/");
    if (!encodedPeerId || kind !== "custom" || !encodedFilename || extra !== undefined)
      return { ok: false, status: 404 };
    let peerId: string;
    let filename: string;
    try {
      peerId = decodeURIComponent(encodedPeerId);
      filename = decodeURIComponent(encodedFilename);
    } catch {
      return { ok: false, status: 404 };
    }
    const match = CUSTOM_ROLE_AVATAR_FILE.exec(filename);
    if (!REMOTE_PEER_ID_PATTERN.test(peerId) || !match?.[1]) return { ok: false, status: 404 };
    const type = CONTENT_TYPES[match[1]];
    if (!type) return { ok: false, status: 404 };
    const client = peers.client(remotePeerHostId(peerId));
    if (!client) return { ok: false, status: 404 };
    const requestPromise = client.fetchRoleAvatar(filename);
    if (!requestPromise) return { ok: false, status: 503 };
    let upstream: Response;
    try {
      upstream = await requestPromise;
    } catch {
      return { ok: false, status: 503 };
    }
    if (!upstream.body) {
      return { ok: false, status: upstream.status >= 500 ? 503 : 404 };
    }
    const reader = upstream.body.getReader();
    try {
      if (upstream.status >= 500) return { ok: false, status: 503 };
      if (
        upstream.status !== 200 ||
        upstream.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !== type
      )
        return { ok: false, status: 404 };
      const chunks: Uint8Array[] = [];
      let length = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        length += value.byteLength;
        if (length > ROLE_AVATAR_MAX_BYTES) return { ok: false, status: 404 };
        chunks.push(value);
      }
      const body = Buffer.concat(chunks, length);
      const detected = imageExtension(body);
      if (detected && extensionMatchesDetected(filename, detected)) {
        return { ok: true, type, body };
      }
      return { ok: false, status: 404 };
    } catch {
      return { ok: false, status: 503 };
    } finally {
      void reader.cancel().catch(() => undefined);
    }
  })().catch((): PeerAvatarResult => ({ ok: false, status: 503 }));
  if (!result.ok) {
    response.writeHead(result.status, { "cache-control": "no-store" }).end();
    return;
  }
  response
    .writeHead(200, {
      "Content-Type": result.type,
      "Content-Length": result.body.length,
      "Content-Security-Policy": "sandbox; default-src 'none'",
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "private, max-age=86400",
    })
    .end(request.method === "HEAD" ? undefined : result.body);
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
    const baseUrls = options?.baseUrls ?? ROLE_CATALOG_ASSET_BASE_URLS;
    const controllers = baseUrls.map(() => new AbortController());
    const abortOthers = (winnerIndex?: number) => {
      for (let i = 0; i < controllers.length; i += 1) {
        if (i !== winnerIndex) {
          controllers[i]!.abort();
        }
      }
    };
    const attempts = baseUrls.map((base, index) => {
      const controller = controllers[index]!;
      const timer = setTimeout(() => {
        controller.abort(
          new DOMException(
            `Timed out after ${String(CATALOG_AVATAR_FETCH_TIMEOUT_MS)}ms`,
            "TimeoutError",
          ),
        );
      }, CATALOG_AVATAR_FETCH_TIMEOUT_MS);
      timer.unref?.();
      const promise = (async () => {
        try {
          const upstream = await fetchImpl(
            `${base.replace(/\/+$/u, "")}/${encodeURIComponent(filename)}`,
            {
              method: "GET",
              headers: { "user-agent": "codexhost-role-catalog" },
              signal: controller.signal,
            },
          );
          if (!upstream.ok) {
            void upstream.body?.cancel().catch(() => undefined);
            throw new Error(`HTTP ${String(upstream.status)}`);
          }
          const contentLength = Number(upstream.headers.get("content-length"));
          if (Number.isFinite(contentLength) && contentLength > ROLE_AVATAR_MAX_BYTES) {
            void upstream.body?.cancel().catch(() => undefined);
            throw new Error("Avatar exceeds max bytes");
          }
          const candidate = Buffer.from(await upstream.arrayBuffer());
          if (candidate.length === 0 || candidate.length > ROLE_AVATAR_MAX_BYTES) {
            throw new Error("Invalid avatar size");
          }
          const detected = imageExtension(candidate);
          if (detected === undefined || !extensionMatchesDetected(filename, detected)) {
            throw new Error("Invalid avatar image content");
          }
          return { index, candidate };
        } finally {
          clearTimeout(timer);
        }
      })();
      promise.catch(() => undefined);
      return promise;
    });

    if (attempts.length > 0) {
      try {
        const winner = await Promise.any(attempts);
        abortOthers(winner.index);
        body = winner.candidate;
        await mkdir(cacheDir, { recursive: true });
        const temp = join(cacheDir, `.${filename}.${randomUUID()}.tmp`);
        try {
          await writeFile(temp, winner.candidate, { flag: "wx" });
          await rename(temp, cachePath);
        } catch {
          await rm(temp, { force: true }).catch(() => undefined);
        }
      } catch {
        abortOthers();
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
