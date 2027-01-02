/** Serve a local raster image from a conversation. */
import type { IncomingMessage, ServerResponse } from "node:http";
import type { ChSessions } from "./ch-sessions.ts";
import {
  IMAGE_PREVIEW_HEADER,
  IMAGE_PREVIEW_THUMBNAIL_VALUE,
  isThumbnailAbortError,
  parseImagePreviewRequest,
  resolveHttpImagePreview,
} from "./image-preview-thumbnail.ts";
import type { ProjectAccess } from "./project-access.ts";
import {
  inspectImage,
  isReadableLocalImagePath,
  normalizeLocalImagePath,
  readImageFile,
} from "./web-images.ts";

export async function serveLocalImage(
  request: IncomingMessage,
  response: ServerResponse,
  sessions: Pick<ChSessions, "markdownImageCwd">,
  project?: ProjectAccess,
): Promise<void> {
  const params = new URL(request.url ?? "/", "http://localhost").searchParams;
  let path = params.get("path");
  if (!path) {
    response
      .writeHead(400, { "Cache-Control": "private, no-store" })
      .end(request.method === "HEAD" ? undefined : "missing path");
    return;
  }
  if (project) {
    const sessionId = params.get("sessionId") ?? "";
    path = normalizeLocalImagePath(path);
    const cwd = isReadableLocalImagePath(path) && sessions.markdownImageCwd(sessionId, path);
    const target = cwd && (await project.resolveFile(sessionId, cwd, path));
    if (!target) {
      response.writeHead(403, { "Cache-Control": "private, no-store" }).end();
      return;
    }
    path = target;
  }
  const preview = parseImagePreviewRequest(params);
  let abort: AbortController | undefined;
  let onClose: (() => void) | undefined;
  try {
    const image = inspectImage(readImageFile(path));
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
      "Cache-Control": "private, no-cache",
      ETag: resolved.etag,
      Vary: "Authorization, Cookie",
      ...(resolved.isThumbnail ? { [IMAGE_PREVIEW_HEADER]: IMAGE_PREVIEW_THUMBNAIL_VALUE } : {}),
    };
    if (resolved.notModified) {
      response.writeHead(304, cacheHeaders).end();
      return;
    }
    response.writeHead(200, {
      ...cacheHeaders,
      "Content-Type": resolved.mediaType,
      "Content-Length": resolved.bytes.length,
    });
    response.end(request.method === "HEAD" ? undefined : resolved.bytes);
  } catch (error) {
    if (isThumbnailAbortError(error) || response.destroyed || response.writableEnded) return;
    response
      .writeHead(404, { "Cache-Control": "private, no-store" })
      .end(request.method === "HEAD" ? undefined : "image unavailable");
  } finally {
    if (onClose) response.off("close", onClose);
  }
}
