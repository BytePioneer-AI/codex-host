/** Authenticated, seekable media delivery for local workspace previews. */
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname, resolve } from "node:path";
import { pipeline } from "node:stream/promises";

const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/u;
const UNC_OR_DEVICE_PATH_PATTERN = /^[\\/]{2}/u;

const MEDIA_TYPES: Readonly<Record<string, string>> = {
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".ogv": "video/ogg",
  ".mp3": "audio/mpeg",
};

/** Undefined means ignore the Range header; null means a valid but unsatisfiable range. */
function byteRange(header: string, size: number): readonly [number, number] | null | undefined {
  const match = /^bytes=(\d*)-(\d*)$/iu.exec(header.trim());
  if (!match || (!match[1] && !match[2])) return undefined;
  if (!match[1]) {
    const length = Number(match[2]);
    return length === 0 || size === 0 ? null : [Math.max(0, size - length), size - 1];
  }
  const start = Number(match[1]);
  const end = match[2] ? Number(match[2]) : size - 1;
  if (match[2] && end < start) return undefined;
  if (start >= size) return null;
  return [start, Math.min(end, size - 1)];
}

/** Stream a supported media file without buffering it in full. */
export async function serveWorkspaceMedia(
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  workspace: (
    sessionId: string,
    signal?: AbortSignal,
  ) => Promise<string | undefined> | string | undefined,
): Promise<void> {
  response.setHeader("Cache-Control", "private, no-store");
  const sessionId = url.searchParams.get("sessionId") ?? "";
  const path = url.searchParams.get("path");
  if (!path || CONTROL_CHAR_PATTERN.test(path) || UNC_OR_DEVICE_PATH_PATTERN.test(path)) {
    response.writeHead(404).end();
    return;
  }
  const nativePath = process.platform === "win32" ? path.replace(/^\/(?=[a-z]:[/\\])/iu, "") : path;
  if (UNC_OR_DEVICE_PATH_PATTERN.test(nativePath)) {
    response.writeHead(404).end();
    return;
  }
  const lifetime = new AbortController();
  const abort = (): void => {
    if (!response.writableEnded) lifetime.abort(new Error("Web request closed"));
  };
  const abortRequestClose = (): void => {
    if (!request.complete) abort();
  };
  request.once("close", abortRequestClose);
  response.once("close", abort);
  let root: string | undefined;
  try {
    root = await workspace(sessionId, lifetime.signal);
  } catch {
    root = undefined;
  } finally {
    request.off("close", abortRequestClose);
    response.off("close", abort);
  }
  if (lifetime.signal.aborted || response.destroyed) return;
  if (!root) {
    response.writeHead(404).end();
    return;
  }
  const mediaType = MEDIA_TYPES[extname(path).toLowerCase()];
  let file;
  try {
    // Use the same Session scope and absolute-path semantics as file previews and downloads.
    // Codex Markdown can spell a Windows drive path as /D:/workspace/clip.mp4.
    file = await open(resolve(root, nativePath), constants.O_RDONLY | constants.O_NONBLOCK);
    const meta = await file.stat();
    if (!meta.isFile()) throw new Error("not a regular file");
    if (mediaType === undefined) {
      response.writeHead(415).end();
      return;
    }
    response.setHeader("Content-Type", mediaType);
    response.setHeader("Content-Disposition", "inline");
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Accept-Ranges", "bytes");
    // Without a validator, a conditional range must receive the full representation.
    const range =
      request.method === "GET" && request.headers.range && !request.headers["if-range"]
        ? byteRange(request.headers.range, meta.size)
        : undefined;
    if (range === null) {
      response
        .writeHead(416, { "Content-Range": `bytes */${meta.size}`, "Content-Length": "0" })
        .end();
      return;
    }
    const [start, end] = range ?? [0, meta.size - 1];
    if (range !== undefined)
      response.setHeader("Content-Range", `bytes ${start}-${end}/${meta.size}`);
    response.writeHead(range === undefined ? 200 : 206, {
      "Content-Length": String(end - start + 1),
    });
    if (request.method === "HEAD" || meta.size === 0) response.end();
    else await pipeline(file.createReadStream({ autoClose: false, start, end }), response);
  } catch {
    if (!response.headersSent) response.writeHead(404).end();
    else response.destroy();
  } finally {
    await file?.close();
  }
}
