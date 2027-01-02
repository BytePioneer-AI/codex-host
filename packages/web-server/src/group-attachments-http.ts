/** Group Chat attachment upload, image preview, and download HTTP endpoints (local & remote Peer proxy). */
import type { IncomingMessage, ServerResponse } from "node:http";
import { pipeline } from "node:stream/promises";
import {
  GROUP_ATTACHMENT_FILE_ID_MAX_ENCODED_NAME_LENGTH,
  groupRoomIdSchema,
  sanitizeGroupAttachmentFilename,
  type GroupAttachment,
} from "@codexhost/shared-contracts";
import { remoteGroupRoomIdentity } from "./groups.ts";
import { parseContentLength } from "./http-content-length.ts";
import {
  IMAGE_PREVIEW_HEADER,
  IMAGE_PREVIEW_THUMBNAIL_VALUE,
  isThumbnailAbortError,
  parseImagePreviewRequest,
  resolveHttpImagePreview,
} from "./image-preview-thumbnail.ts";
import { PEER_IMAGE_SECURITY_HEADERS } from "./peer-image-http.ts";
import type { PeerAttachmentEndpoint } from "./remote-peer-attachments.ts";
import { RpcError } from "./transport.ts";
import { WEB_FILE_ATTACHMENT_PREFIX, type WebFiles } from "./web-files.ts";
import type { WebImages } from "./web-images.ts";
import { formatAttachmentContentDisposition } from "./workspace-file-actions.ts";

export const GROUP_ATTACHMENT_UPLOAD_PATH = "/api/codexhost/groups/upload";
export const GROUP_ATTACHMENT_IMAGE_PATH = "/api/codexhost/groups/image";
export const GROUP_ATTACHMENT_DOWNLOAD_PATH = "/api/codexhost/groups/download";

export interface RemoteGroupAttachmentsProxy {
  peerClient(hostId: string): PeerAttachmentEndpoint | undefined;
  uploadGroupAttachment(
    peer: PeerAttachmentEndpoint | undefined,
    roomId: string,
    chunks: AsyncIterable<Uint8Array>,
    name?: string,
    imageMediaType?: string,
    contentLength?: number,
  ): Promise<GroupAttachment>;
  serveGroupImage(
    peer: PeerAttachmentEndpoint | undefined,
    attachmentId: string,
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void>;
  serveGroupDownload(
    peer: PeerAttachmentEndpoint | undefined,
    attachmentId: string,
    name: string | undefined,
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void>;
}

const GROUP_ATTACHMENT_SECURITY_HEADERS = {
  ...PEER_IMAGE_SECURITY_HEADERS,
} as const;

export async function storeLocalGroupAttachment(
  files: Pick<WebFiles, "upload" | "resolve"> & Partial<Pick<WebFiles, "consume">>,
  roomId: string,
  chunks: AsyncIterable<Uint8Array>,
  name?: string,
  imageMediaType?: string,
): Promise<GroupAttachment> {
  const scopeId = `group:${roomId}`;
  const safeUploadName =
    imageMediaType === undefined
      ? sanitizeGroupAttachmentFilename(name, {
          maxEncodedLength: GROUP_ATTACHMENT_FILE_ID_MAX_ENCODED_NAME_LENGTH,
        })
      : name;
  const { receiptId } = await files.upload(scopeId, chunks, safeUploadName, imageMediaType);
  const [saved] = await files.resolve(scopeId, [receiptId]);
  files.consume?.(scopeId, [receiptId]);
  if (!saved) {
    throw new RpcError("gateway/internal", "Stored attachment unavailable");
  }
  return saved.image
    ? {
        kind: "image",
        attachmentId: saved.image.attachmentId,
        name: saved.file.name,
        path: saved.path,
        bytes: saved.image.bytes,
        mediaType: saved.image.mediaType,
        width: saved.image.width,
        height: saved.image.height,
      }
    : {
        kind: "file",
        attachmentId: saved.file.attachmentId,
        name: saved.file.name,
        path: saved.path,
        bytes: saved.file.bytes,
      };
}

export async function serveLocalGroupAttachmentImage(
  images: Pick<WebImages, "readBytes">,
  attachmentId: string,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const isHead = request.method === "HEAD";
  if (request.method !== "GET" && !isHead) {
    response
      .writeHead(405, { "cache-control": "no-store", ...GROUP_ATTACHMENT_SECURITY_HEADERS })
      .end();
    return;
  }
  if (!attachmentId.startsWith("web-image:")) {
    response
      .writeHead(400, { "cache-control": "no-store", ...GROUP_ATTACHMENT_SECURITY_HEADERS })
      .end();
    return;
  }
  const preview = parseImagePreviewRequest(
    new URL(request.url ?? "/", "http://localhost").searchParams,
  );
  let abort: AbortController | undefined;
  let onClose: (() => void) | undefined;
  try {
    const image = images.readBytes(attachmentId);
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
    const cacheHeaders = {
      "cache-control": "private, max-age=31536000, immutable",
      etag: resolved.etag,
      vary: "Authorization, Cookie",
      ...(resolved.isThumbnail ? { [IMAGE_PREVIEW_HEADER]: IMAGE_PREVIEW_THUMBNAIL_VALUE } : {}),
      ...GROUP_ATTACHMENT_SECURITY_HEADERS,
    };
    if (resolved.notModified) {
      response.writeHead(304, cacheHeaders).end();
      return;
    }
    response
      .writeHead(200, {
        ...cacheHeaders,
        "content-type": resolved.mediaType,
        "content-length": String(resolved.bytes.byteLength),
      })
      .end(isHead ? undefined : resolved.bytes);
  } catch (error) {
    if (isThumbnailAbortError(error) || response.destroyed || response.writableEnded) return;
    response
      .writeHead(404, { "cache-control": "no-store", ...GROUP_ATTACHMENT_SECURITY_HEADERS })
      .end();
  } finally {
    if (onClose) response.off("close", onClose);
  }
}

export async function serveLocalGroupAttachmentDownload(
  files: Pick<WebFiles, "openByAttachmentId">,
  images: Pick<WebImages, "readBytes">,
  attachmentId: string,
  requestedName: string | undefined,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const isHead = request.method === "HEAD";
  if (request.method !== "GET" && !isHead) {
    response
      .writeHead(405, { "cache-control": "no-store", ...GROUP_ATTACHMENT_SECURITY_HEADERS })
      .end();
    return;
  }
  if (attachmentId.startsWith("web-image:")) {
    try {
      const image = images.readBytes(attachmentId);
      const displayName = requestedName?.trim() || image.leaf;
      response
        .writeHead(200, {
          "content-type": "application/octet-stream",
          "content-disposition": formatAttachmentContentDisposition(displayName),
          "content-length": String(image.bytes.byteLength),
          "cache-control": "private, no-store",
          ...GROUP_ATTACHMENT_SECURITY_HEADERS,
        })
        .end(isHead ? undefined : image.bytes);
    } catch {
      response
        .writeHead(404, { "cache-control": "no-store", ...GROUP_ATTACHMENT_SECURITY_HEADERS })
        .end();
    }
    return;
  }
  if (!attachmentId.startsWith(WEB_FILE_ATTACHMENT_PREFIX)) {
    response
      .writeHead(400, { "cache-control": "no-store", ...GROUP_ATTACHMENT_SECURITY_HEADERS })
      .end();
    return;
  }
  const opened = await files.openByAttachmentId(attachmentId);
  if (!opened) {
    response
      .writeHead(404, { "cache-control": "no-store", ...GROUP_ATTACHMENT_SECURITY_HEADERS })
      .end();
    return;
  }
  try {
    const displayName = requestedName?.trim() || opened.name;
    response.writeHead(200, {
      "content-type": "application/octet-stream",
      "content-disposition": formatAttachmentContentDisposition(displayName),
      "content-length": String(opened.bytes),
      "cache-control": "private, no-store",
      ...GROUP_ATTACHMENT_SECURITY_HEADERS,
    });
    if (isHead || opened.bytes === 0) {
      response.end();
      return;
    }
    await pipeline(
      opened.handle.createReadStream({
        autoClose: false,
        end: Math.max(0, opened.bytes - 1),
      }),
      response,
    );
  } catch {
    if (!response.headersSent && !response.destroyed && !response.writableEnded) {
      response
        .writeHead(404, { "cache-control": "no-store", ...GROUP_ATTACHMENT_SECURITY_HEADERS })
        .end();
    } else if (!response.destroyed) {
      response.destroy();
    }
  } finally {
    await opened.handle.close();
  }
}

export async function serveGroupAttachmentUpload(
  files: Pick<WebFiles, "upload" | "resolve"> & Partial<Pick<WebFiles, "consume">>,
  request: IncomingMessage,
  response: ServerResponse,
  remote?: RemoteGroupAttachmentsProxy,
): Promise<void> {
  const send = (status: number, body: unknown) =>
    response
      .writeHead(status, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
      })
      .end(JSON.stringify(body));

  try {
    if (
      request.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase() !==
      "application/octet-stream"
    ) {
      send(415, { ok: false, error: { message: "content type must be application/octet-stream" } });
      return;
    }
    const url = new URL(request.url ?? "", "http://localhost");
    const parsedRoomId = groupRoomIdSchema.safeParse(url.searchParams.get("roomId"));
    if (!parsedRoomId.success) {
      send(400, { ok: false, error: { message: "valid roomId is required" } });
      return;
    }
    const name = url.searchParams.get("name") ?? undefined;
    const rawMediaType = url.searchParams.get("imageMediaType")?.trim();
    const imageMediaType = rawMediaType && rawMediaType.length > 0 ? rawMediaType : undefined;
    const chunks = async function* () {
      for await (const chunk of request.iterator({ destroyOnReturn: false })) {
        yield chunk as Buffer;
      }
    };
    const remoteIdentity = remoteGroupRoomIdentity(parsedRoomId.data);
    let value: GroupAttachment;
    if (remoteIdentity !== undefined) {
      if (!remote) {
        throw new RpcError(
          "remote/group-attachments-unsupported",
          "Remote peer does not support group attachments; update the remote host.",
        );
      }
      value = await remote.uploadGroupAttachment(
        remote.peerClient(remoteIdentity.hostId),
        remoteIdentity.roomId,
        chunks(),
        name,
        imageMediaType,
        parseContentLength(request.headers["content-length"]),
      );
    } else {
      value = await storeLocalGroupAttachment(
        files,
        parsedRoomId.data,
        chunks(),
        name,
        imageMediaType,
      );
    }
    send(200, { ok: true, value });
  } catch (error) {
    send(200, {
      ok: false,
      error: {
        code: error instanceof RpcError ? error.code : "gateway/internal",
        message: error instanceof Error ? error.message : "Attachment upload failed",
      },
    });
  } finally {
    request.resume();
  }
}

export async function serveGroupAttachmentImage(
  images: Pick<WebImages, "readBytes">,
  request: IncomingMessage,
  response: ServerResponse,
  remote?: RemoteGroupAttachmentsProxy,
): Promise<void> {
  const url = new URL(request.url ?? "", "http://localhost");
  const id = url.searchParams.get("id") ?? "";
  if (!id.startsWith("web-image:")) {
    response
      .writeHead(400, { "cache-control": "no-store", ...GROUP_ATTACHMENT_SECURITY_HEADERS })
      .end();
    return;
  }
  const rawRoomId = url.searchParams.get("roomId");
  if (rawRoomId !== null) {
    const parsedRoomId = groupRoomIdSchema.safeParse(rawRoomId);
    if (!parsedRoomId.success) {
      response
        .writeHead(400, { "cache-control": "no-store", ...GROUP_ATTACHMENT_SECURITY_HEADERS })
        .end();
      return;
    }
    let remoteIdentity: { readonly hostId: string; readonly roomId: string } | undefined;
    try {
      remoteIdentity = remoteGroupRoomIdentity(parsedRoomId.data);
    } catch {
      response
        .writeHead(400, { "cache-control": "no-store", ...GROUP_ATTACHMENT_SECURITY_HEADERS })
        .end();
      return;
    }
    if (remoteIdentity !== undefined) {
      if (!remote) {
        response
          .writeHead(404, { "cache-control": "no-store", ...GROUP_ATTACHMENT_SECURITY_HEADERS })
          .end();
        return;
      }
      await remote.serveGroupImage(remote.peerClient(remoteIdentity.hostId), id, request, response);
      return;
    }
  }
  await serveLocalGroupAttachmentImage(images, id, request, response);
}

export async function serveGroupAttachmentDownload(
  files: Pick<WebFiles, "openByAttachmentId">,
  images: Pick<WebImages, "readBytes">,
  request: IncomingMessage,
  response: ServerResponse,
  remote?: RemoteGroupAttachmentsProxy,
): Promise<void> {
  const url = new URL(request.url ?? "", "http://localhost");
  const id = url.searchParams.get("id") ?? "";
  if (!id.startsWith(WEB_FILE_ATTACHMENT_PREFIX) && !id.startsWith("web-image:")) {
    response
      .writeHead(400, { "cache-control": "no-store", ...GROUP_ATTACHMENT_SECURITY_HEADERS })
      .end();
    return;
  }
  const rawName = url.searchParams.get("name")?.trim();
  const name = rawName && rawName.length > 0 ? rawName : undefined;
  const rawRoomId = url.searchParams.get("roomId");
  if (rawRoomId !== null) {
    const parsedRoomId = groupRoomIdSchema.safeParse(rawRoomId);
    if (!parsedRoomId.success) {
      response
        .writeHead(400, { "cache-control": "no-store", ...GROUP_ATTACHMENT_SECURITY_HEADERS })
        .end();
      return;
    }
    let remoteIdentity: { readonly hostId: string; readonly roomId: string } | undefined;
    try {
      remoteIdentity = remoteGroupRoomIdentity(parsedRoomId.data);
    } catch {
      response
        .writeHead(400, { "cache-control": "no-store", ...GROUP_ATTACHMENT_SECURITY_HEADERS })
        .end();
      return;
    }
    if (remoteIdentity !== undefined) {
      if (!remote) {
        response
          .writeHead(501, { "cache-control": "no-store", ...GROUP_ATTACHMENT_SECURITY_HEADERS })
          .end();
        return;
      }
      await remote.serveGroupDownload(
        remote.peerClient(remoteIdentity.hostId),
        id,
        name,
        request,
        response,
      );
      return;
    }
  }
  await serveLocalGroupAttachmentDownload(files, images, id, name, request, response);
}
