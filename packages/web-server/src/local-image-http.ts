/** Serve a local raster image from a conversation. */
import type { IncomingMessage, ServerResponse } from "node:http";
import type { ChSessions } from "./ch-sessions.ts";
import { matchesImageETag } from "./peer-image-http.ts";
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
  try {
    const image = inspectImage(readImageFile(path));
    const etag = `"${image.leaf}"`;
    const cacheHeaders = {
      "Cache-Control": "private, no-cache",
      ETag: etag,
      Vary: "Authorization, Cookie",
    };
    if (matchesImageETag(request.headers["if-none-match"], etag)) {
      response.writeHead(304, cacheHeaders).end();
      return;
    }
    response.writeHead(200, {
      ...cacheHeaders,
      "Content-Type": image.ref.mediaType,
      "Content-Length": image.bytes.length,
    });
    response.end(request.method === "HEAD" ? undefined : image.bytes);
  } catch {
    response
      .writeHead(404, { "Cache-Control": "private, no-store" })
      .end(request.method === "HEAD" ? undefined : "image unavailable");
  }
}
