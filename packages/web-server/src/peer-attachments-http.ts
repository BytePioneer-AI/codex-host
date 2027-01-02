/** Peer attachment HTTP endpoints (`/api/peer/v1/uploads|prompt|file`), called after auth and same-origin gates. */
import { constants } from "node:fs";
import { lstat, open, realpath, stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { isAbsolute, resolve } from "node:path";
import { z } from "zod";
import * as c from "@codexhost/shared-contracts";
import type { ChSessions } from "./ch-sessions.ts";
import { compressResponse } from "./compression.ts";
import {
  serveLocalGroupAttachmentDownload,
  serveLocalGroupAttachmentImage,
  storeLocalGroupAttachment,
} from "./group-attachments-http.ts";
import {
  IMAGE_PREVIEW_THUMBNAIL_VALUE,
  isThumbnailAbortError,
  parseImagePreviewRequest,
  resolveHttpImagePreview,
} from "./image-preview-thumbnail.ts";
import {
  PEER_IMAGE_ORIGINAL_DIMENSIONS_HEADER,
  PEER_IMAGE_SECURITY_HEADERS,
  peerImageCacheHeaders,
} from "./peer-image-http.ts";
import { RpcError, type RpcRegistry } from "./transport.ts";
import { PEER_PROMPT_INCLUDE_TURN_ID } from "./ch-sessions.ts";
import type { WebFiles } from "./web-files.ts";
import { inspectImage, WEB_IMAGE_LIMITS, type WebImages } from "./web-images.ts";

export type PeerAttachmentsRoute =
  | "uploads"
  | "prompt"
  | "file"
  | "group-attachments/upload"
  | "group-attachments/image"
  | "group-attachments/download";

export interface PeerAttachmentsDeps {
  sessions: Pick<ChSessions, "uploadFile" | "localWorkspaceRoot"> &
    Partial<Pick<ChSessions, "ensureLocalWorkspaceRoot">>;
  files: Pick<WebFiles, "upload" | "bind" | "reference"> &
    Partial<Pick<WebFiles, "resolve" | "consume" | "openByAttachmentId">>;
  images: Pick<WebImages, "idForPath"> & Partial<Pick<WebImages, "readBytes">>;
  rpc: Pick<RpcRegistry, "dispatch">;
}

const MAX_PROMPT_BODY_BYTES = 16 * 1024 * 1024;
const PEER_UPLOAD_SCOPE_PREFIX = "peer-upload:";
const LOCAL_GROUP_ROOM_ID_SCHEMA = z.uuidv4();

async function sendJson(
  request: IncomingMessage,
  response: ServerResponse,
  status: number,
  body: unknown,
): Promise<void> {
  const contentType = "application/json; charset=utf-8";
  const compressed = await compressResponse(
    Buffer.from(JSON.stringify(body)),
    contentType,
    request.headers["accept-encoding"],
  );
  if (response.destroyed || response.writableEnded || response.headersSent) return;
  response
    .writeHead(status, {
      "content-type": contentType,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      ...compressed.headers,
    })
    .end(compressed.body);
}

function sendPlain(
  response: ServerResponse,
  status: number,
  message: string,
  isHead = false,
): void {
  response
    .writeHead(status, {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "private, no-store",
      ...PEER_IMAGE_SECURITY_HEADERS,
    })
    .end(isHead ? undefined : message);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorEnvelope(error: unknown, fallbackMessage: string) {
  const details =
    error instanceof RpcError && isPlainObject(error.details) ? error.details : undefined;
  return {
    ok: false as const,
    error: {
      code: error instanceof RpcError ? error.code : "gateway/internal",
      message: error instanceof Error ? error.message : fallbackMessage,
      ...(details !== undefined ? { details } : {}),
    },
  };
}

const OPEN_READONLY_FLAGS =
  constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

export interface VerifiedFileFsOps {
  lstat: typeof lstat;
  stat: typeof stat;
  open: typeof open;
  realpath: typeof realpath;
  platform: NodeJS.Platform;
}

const DEFAULT_FS_OPS: VerifiedFileFsOps = {
  lstat,
  stat,
  open,
  realpath,
  platform: process.platform,
};

function sameFileIdentity(
  left: Pick<Awaited<ReturnType<typeof stat>>, "dev" | "ino">,
  right: Pick<Awaited<ReturnType<typeof stat>>, "dev" | "ino">,
): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

export async function readVerifiedAttachmentFile(
  candidate: string,
  _workspaceRoot: string,
  _deps: Pick<PeerAttachmentsDeps, "files" | "images">,
  fsOps: VerifiedFileFsOps = DEFAULT_FS_OPS,
): Promise<Buffer | "too-large" | "missing"> {
  let realTarget: string;
  try {
    realTarget = await fsOps.realpath(candidate);
  } catch {
    return "missing";
  }

  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    const preStat = await fsOps.lstat(realTarget);
    if (preStat.isSymbolicLink() || !preStat.isFile()) return "missing";

    handle = await fsOps.open(realTarget, OPEN_READONLY_FLAGS);
    const openedStat = await handle.stat();
    if (!openedStat.isFile()) return "missing";
    if (!sameFileIdentity(openedStat, preStat)) return "missing";

    if (openedStat.size > WEB_IMAGE_LIMITS.maxImageBytes) return "too-large";
    const buffer = Buffer.alloc(openedStat.size + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, null);
      if (bytesRead === 0) break;
      length += bytesRead;
      if (length > WEB_IMAGE_LIMITS.maxImageBytes) return "too-large";
    }
    const after = await handle.stat();
    if (
      length !== openedStat.size ||
      after.size !== openedStat.size ||
      after.mtimeMs !== openedStat.mtimeMs
    ) {
      return "missing";
    }
    return buffer.subarray(0, length);
  } catch {
    return "missing";
  } finally {
    await handle?.close();
  }
}

async function readPromptBody(
  request: IncomingMessage,
  response: ServerResponse,
): Promise<string | undefined> {
  const contentLength = Number(request.headers["content-length"]);
  if (Number.isFinite(contentLength) && contentLength > MAX_PROMPT_BODY_BYTES) {
    await sendJson(request, response, 413, { error: "Request body too large" });
    request.resume();
    return undefined;
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    total += buf.byteLength;
    if (total > MAX_PROMPT_BODY_BYTES) {
      await sendJson(request, response, 413, { error: "Request body too large" });
      request.resume();
      return undefined;
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

async function handleUploads(
  request: IncomingMessage,
  response: ServerResponse,
  deps: PeerAttachmentsDeps,
): Promise<void> {
  try {
    if (request.method !== "POST") {
      await sendJson(request, response, 405, { error: "Method not allowed" });
      return;
    }
    const contentType = request.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase();
    if (contentType !== "application/octet-stream") {
      await sendJson(request, response, 415, {
        error: "content type must be application/octet-stream",
      });
      return;
    }
    const url = new URL(request.url ?? "", "http://localhost");
    const threadId = url.searchParams.get("threadId");
    const scope = url.searchParams.get("scope");
    if ((threadId !== null && scope !== null) || (threadId === null && scope === null)) {
      await sendJson(request, response, 400, { error: "Specify exactly one of threadId or scope" });
      return;
    }
    if (threadId !== null && (threadId.length === 0 || threadId.length > 1024)) {
      await sendJson(request, response, 400, { error: "Invalid threadId" });
      return;
    }
    if (scope !== null && !c.REMOTE_PEER_UPLOAD_SCOPE_PATTERN.test(scope)) {
      await sendJson(request, response, 400, { error: "Invalid upload scope" });
      return;
    }
    const name = url.searchParams.get("name") ?? undefined;
    const imageMediaType = url.searchParams.get("imageMediaType") ?? undefined;
    const chunks = async function* (): AsyncGenerator<Uint8Array> {
      for await (const chunk of request.iterator({ destroyOnReturn: false })) {
        yield Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
      }
    };
    const value =
      threadId !== null
        ? await deps.sessions.uploadFile(threadId, chunks(), name, imageMediaType)
        : await deps.files.upload(
            `${PEER_UPLOAD_SCOPE_PREFIX}${scope ?? ""}`,
            chunks(),
            name,
            imageMediaType,
          );
    await sendJson(
      request,
      response,
      200,
      c.remotePeerUploadResultSchema.parse({ ok: true, value }),
    );
  } catch (error) {
    await sendJson(request, response, 200, errorEnvelope(error, "File upload failed"));
  } finally {
    request.resume();
  }
}

async function handlePrompt(
  request: IncomingMessage,
  response: ServerResponse,
  deps: PeerAttachmentsDeps,
): Promise<void> {
  if (request.method !== "POST") {
    await sendJson(request, response, 405, { error: "Method not allowed" });
    request.resume();
    return;
  }
  const rawBody = await readPromptBody(request, response);
  if (rawBody === undefined) return;
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawBody);
  } catch {
    await sendJson(request, response, 400, { error: "Invalid JSON request body" });
    return;
  }
  const parsed = c.remotePeerPromptParamsSchema.safeParse(parsedJson);
  if (!parsed.success) {
    await sendJson(request, response, 400, { error: "Invalid peer prompt parameters" });
    return;
  }
  const { threadId, scope, requestId, mode, expectedTurnId, content } = parsed.data;
  if (scope !== undefined) {
    deps.files.bind(`${PEER_UPLOAD_SCOPE_PREFIX}${scope}`, threadId);
  }
  const promptArgs: Record<string, unknown> = {
    request: {
      sessionId: threadId,
      ...(requestId !== undefined ? { requestId } : {}),
      ...(mode !== undefined ? { mode } : {}),
      ...(expectedTurnId !== undefined ? { expectedTurnId } : {}),
      content,
    },
  };
  Object.defineProperty(promptArgs, PEER_PROMPT_INCLUDE_TURN_ID, {
    value: true,
    enumerable: false,
  });
  const reply = await deps.rpc.dispatch("session/prompt", { args: promptArgs });
  if (reply.ok) {
    const envelope = c.remotePeerPromptResultSchema.safeParse(reply);
    if (envelope.success) {
      await sendJson(request, response, 200, envelope.data);
      return;
    }
    await sendJson(request, response, 200, {
      ok: false,
      error: { code: "gateway/internal", message: "Unexpected prompt response" },
    });
    return;
  }
  const details = isPlainObject(reply.error.details) ? reply.error.details : undefined;
  await sendJson(request, response, 200, {
    ok: false,
    error: {
      code: reply.error.code,
      message: reply.error.message,
      ...(details !== undefined ? { details } : {}),
    },
  });
}

async function handleFile(
  request: IncomingMessage,
  response: ServerResponse,
  deps: PeerAttachmentsDeps,
): Promise<void> {
  const isHead = request.method === "HEAD";
  if (request.method !== "GET" && !isHead) {
    sendPlain(response, 405, "method not allowed");
    request.resume();
    return;
  }
  const url = new URL(request.url ?? "", "http://localhost");
  const threadId = url.searchParams.get("threadId");
  const rawPath = url.searchParams.get("path");
  if (!threadId || !rawPath) {
    sendPlain(response, 400, "missing parameters", isHead);
    return;
  }
  const workspaceRoot = deps.sessions.ensureLocalWorkspaceRoot
    ? await deps.sessions.ensureLocalWorkspaceRoot(threadId)
    : deps.sessions.localWorkspaceRoot(threadId);
  if (workspaceRoot === undefined) {
    sendPlain(response, 404, "image unavailable", isHead);
    return;
  }
  const normalizedRaw =
    process.platform === "win32" ? rawPath.replace(/^\/(?=[A-Za-z]:[/\\])/u, "") : rawPath;
  if (
    normalizedRaw.startsWith("\\\\") ||
    normalizedRaw.startsWith("//") ||
    /[\u0000-\u001f\u007f]/u.test(normalizedRaw)
  ) {
    sendPlain(response, 404, "image unavailable", isHead);
    return;
  }
  let candidate: string;
  if (isAbsolute(normalizedRaw)) {
    candidate = resolve(normalizedRaw);
  } else {
    if (!workspaceRoot) {
      sendPlain(response, 404, "image unavailable", isHead);
      return;
    }
    candidate = resolve(workspaceRoot, normalizedRaw);
  }
  const bytes = await readVerifiedAttachmentFile(candidate, workspaceRoot, deps);
  if (bytes === "too-large") {
    sendPlain(response, 413, "image too large", isHead);
    return;
  }
  if (bytes === "missing") {
    sendPlain(response, 404, "image unavailable", isHead);
    return;
  }
  let image;
  try {
    image = inspectImage(bytes);
  } catch (error) {
    const reason =
      error instanceof RpcError && "reason" in error.details ? error.details.reason : undefined;
    if (reason === "IMAGE_TOO_LARGE" || reason === "IMAGE_TOO_MANY_PIXELS") {
      sendPlain(response, 413, "image too large", isHead);
      return;
    }
    sendPlain(response, 404, "image unavailable", isHead);
    return;
  }
  const preview = parseImagePreviewRequest(url.searchParams);
  let abort: AbortController | undefined;
  let onClose: (() => void) | undefined;
  try {
    if (preview) {
      if (response.destroyed || response.writableEnded) return;
      abort = new AbortController();
      onClose = () => {
        if (!response.writableEnded) abort?.abort();
      };
      response.once("close", onClose);
      if (response.destroyed) abort.abort();
    }
    const resolved = await resolveHttpImagePreview(
      {
        bytes: image.bytes,
        leaf: image.leaf,
        mediaType: image.ref.mediaType,
        width: image.ref.width,
        height: image.ref.height,
      },
      preview,
      request.headers["if-none-match"],
      abort ? { signal: abort.signal } : undefined,
    );
    if (response.destroyed || response.writableEnded || response.headersSent) return;
    const headers = peerImageCacheHeaders(
      resolved.etag,
      resolved.isThumbnail ? IMAGE_PREVIEW_THUMBNAIL_VALUE : undefined,
    );
    if (resolved.notModified) {
      response.writeHead(304, headers).end();
      return;
    }
    response.writeHead(200, {
      ...headers,
      "Content-Type": resolved.mediaType,
      "Content-Length": String(resolved.bytes.length),
      ...(resolved.isThumbnail
        ? {
            [PEER_IMAGE_ORIGINAL_DIMENSIONS_HEADER]:
              String(resolved.originalWidth) + "x" + String(resolved.originalHeight),
          }
        : {}),
    });
    response.end(isHead ? undefined : resolved.bytes);
  } catch (error) {
    if (isThumbnailAbortError(error) || response.destroyed || response.writableEnded) return;
    sendPlain(response, 404, "image unavailable", isHead);
  } finally {
    if (onClose) response.off("close", onClose);
  }
}

async function handleGroupUpload(
  request: IncomingMessage,
  response: ServerResponse,
  deps: PeerAttachmentsDeps,
): Promise<void> {
  try {
    if (request.method !== "POST") {
      await sendJson(request, response, 405, { error: "Method not allowed" });
      return;
    }
    const contentType = request.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase();
    if (contentType !== "application/octet-stream") {
      await sendJson(request, response, 415, {
        error: "content type must be application/octet-stream",
      });
      return;
    }
    if (!deps.files.resolve) {
      await sendJson(request, response, 404, { error: "Group attachments unavailable" });
      return;
    }
    const url = new URL(request.url ?? "", "http://localhost");
    const parsedRoomId = LOCAL_GROUP_ROOM_ID_SCHEMA.safeParse(url.searchParams.get("roomId"));
    if (!parsedRoomId.success) {
      await sendJson(request, response, 400, { error: "valid local roomId is required" });
      return;
    }
    const name = url.searchParams.get("name") ?? undefined;
    const rawMediaType = url.searchParams.get("imageMediaType")?.trim();
    const imageMediaType = rawMediaType && rawMediaType.length > 0 ? rawMediaType : undefined;
    const chunks = async function* (): AsyncGenerator<Uint8Array> {
      for await (const chunk of request.iterator({ destroyOnReturn: false })) {
        yield Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
      }
    };
    const value = await storeLocalGroupAttachment(
      {
        upload: deps.files.upload.bind(deps.files),
        resolve: deps.files.resolve.bind(deps.files),
        ...(deps.files.consume ? { consume: deps.files.consume.bind(deps.files) } : {}),
      },
      parsedRoomId.data,
      chunks(),
      name,
      imageMediaType,
    );
    await sendJson(
      request,
      response,
      200,
      c.remotePeerGroupUploadResultSchema.parse({ ok: true, value }),
    );
  } catch (error) {
    await sendJson(request, response, 200, errorEnvelope(error, "Group attachment upload failed"));
  } finally {
    request.resume();
  }
}

async function handleGroupImage(
  request: IncomingMessage,
  response: ServerResponse,
  deps: PeerAttachmentsDeps,
): Promise<void> {
  if (!deps.images.readBytes) {
    sendPlain(response, 404, "image unavailable", request.method === "HEAD");
    return;
  }
  const url = new URL(request.url ?? "", "http://localhost");
  const id = url.searchParams.get("id") ?? "";
  await serveLocalGroupAttachmentImage(
    { readBytes: deps.images.readBytes.bind(deps.images) },
    id,
    request,
    response,
  );
}

async function handleGroupDownload(
  request: IncomingMessage,
  response: ServerResponse,
  deps: PeerAttachmentsDeps,
): Promise<void> {
  if (!deps.files.openByAttachmentId || !deps.images.readBytes) {
    sendPlain(response, 404, "file unavailable", request.method === "HEAD");
    return;
  }
  const url = new URL(request.url ?? "", "http://localhost");
  const id = url.searchParams.get("id") ?? "";
  const rawName = url.searchParams.get("name")?.trim();
  const name = rawName && rawName.length > 0 ? rawName : undefined;
  await serveLocalGroupAttachmentDownload(
    { openByAttachmentId: deps.files.openByAttachmentId.bind(deps.files) },
    { readBytes: deps.images.readBytes.bind(deps.images) },
    id,
    name,
    request,
    response,
  );
}

export async function servePeerAttachments(
  request: IncomingMessage,
  response: ServerResponse,
  route: PeerAttachmentsRoute,
  deps: PeerAttachmentsDeps,
): Promise<void> {
  if (route === "uploads") return handleUploads(request, response, deps);
  if (route === "prompt") return handlePrompt(request, response, deps);
  if (route === "group-attachments/upload") return handleGroupUpload(request, response, deps);
  if (route === "group-attachments/image") return handleGroupImage(request, response, deps);
  if (route === "group-attachments/download") return handleGroupDownload(request, response, deps);
  return handleFile(request, response, deps);
}
