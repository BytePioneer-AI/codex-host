/** Custom Group Chat avatars: raw-byte upload and immutable reads under the codexhost data directory.
 * Upload runs only after the Web auth and same-origin gates. */
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { GROUP_AVATAR_FILENAME_PATTERN } from "@codexhost/shared-contracts";
import { IMMUTABLE_CACHE, sendAsset } from "./static-response.ts";
import { RpcError } from "./transport.ts";
import type { AssetResponse } from "./web-assets.ts";

export const CUSTOM_GROUP_AVATAR_FILE = GROUP_AVATAR_FILENAME_PATTERN;
export const GROUP_AVATAR_UPLOAD_PATH = "/api/codexhost/groups/avatar";
export const GROUP_AVATAR_CUSTOM_PREFIX = "/group-avatars/custom/";
export const GROUP_AVATAR_MAX_BYTES = 2 * 1024 * 1024;
const GROUP_AVATAR_DIRECTORY = "group-avatars";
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

function extensionMatchesDetected(filename: string, detected: "png" | "jpg" | "webp"): boolean {
  const lower = filename.toLowerCase();
  if (detected === "png") return lower.endsWith(".png");
  if (detected === "webp") return lower.endsWith(".webp");
  return lower.endsWith(".jpg") || lower.endsWith(".jpeg");
}

export function assertRemoteGroupAvatarSupported(
  peer: { readonly roomAvatar?: boolean | undefined } | undefined,
  avatar: unknown,
): void {
  if (peer === undefined || avatar === undefined) return;
  if (peer.roomAvatar !== true) {
    throw new RpcError(
      "groups/unsupported",
      "Remote peer does not support custom group avatars; update the remote host.",
    );
  }
  if (typeof avatar === "string" && avatar.startsWith("custom:")) {
    throw new RpcError(
      "groups/unsupported",
      "Uploaded custom group avatars are currently only supported for local groups.",
    );
  }
}

export async function serveGroupAvatar(
  request: IncomingMessage,
  response: ServerResponse,
  pathname: string,
  codexhostHome: string,
  assets: { dist(pathname: string): AssetResponse | undefined },
): Promise<void> {
  if (pathname.startsWith(GROUP_AVATAR_CUSTOM_PREFIX)) {
    let filename: string | undefined;
    try {
      filename = decodeURIComponent(pathname.slice(GROUP_AVATAR_CUSTOM_PREFIX.length));
    } catch {
      filename = undefined;
    }
    if (filename !== undefined) {
      await serveCustomGroupAvatar(request, response, codexhostHome, filename);
      return;
    }
  } else if (pathname.startsWith("/group-avatars/builtin/")) {
    await sendAsset(
      request,
      response,
      assets.dist(pathname),
      (request.url ?? "/").includes("v=") ? IMMUTABLE_CACHE : undefined,
    );
    return;
  }
  response.writeHead(404, { "cache-control": "no-store" }).end();
}

export async function serveCustomGroupAvatar(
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
  const match = CUSTOM_GROUP_AVATAR_FILE.exec(filename);
  if (!match?.[1]) {
    notFound();
    return;
  }
  let body: Buffer;
  try {
    body = await readFile(join(codexhostHome, GROUP_AVATAR_DIRECTORY, filename));
  } catch {
    notFound();
    return;
  }
  const detected = imageExtension(body);
  if (
    body.length === 0 ||
    body.length > GROUP_AVATAR_MAX_BYTES ||
    detected === undefined ||
    !extensionMatchesDetected(filename, detected)
  ) {
    notFound();
    return;
  }
  response
    .writeHead(200, {
      "Content-Type": CONTENT_TYPES[match[1]] ?? "application/octet-stream",
      "Content-Length": body.length,
      "Content-Security-Policy": "sandbox; default-src 'none'",
      "X-Content-Type-Options": "nosniff",
      // Filenames are random UUIDs and never rewritten.
      "Cache-Control": "private, max-age=31536000, immutable",
    })
    .end(request.method === "HEAD" ? undefined : body);
}

export async function serveGroupAvatarUpload(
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
    if (Number(request.headers["content-length"]) > GROUP_AVATAR_MAX_BYTES) {
      tooLarge();
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of request.iterator({ destroyOnReturn: false })) {
      size += (chunk as Buffer).length;
      if (size > GROUP_AVATAR_MAX_BYTES) {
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
    const directory = join(codexhostHome, GROUP_AVATAR_DIRECTORY);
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
      url: `${GROUP_AVATAR_CUSTOM_PREFIX}${filename}`,
    });
  } catch (error) {
    console.error("[group-avatars] upload failed", error);
    send(500, { error: "Avatar could not be saved." });
  } finally {
    request.resume();
  }
}
