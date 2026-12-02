/** One-shot native display listing and capture; main.ts owns the existing authentication and same-origin gates. */
import { spawn } from "node:child_process";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  DESKTOP_SCREENSHOT_TIME_HEADER,
  isDesktopScreenshotDisplay,
  isDesktopScreenshotError,
  isValidDesktopDisplayId,
  type DesktopScreenshotDisplay,
  type DesktopScreenshotErrorCode,
} from "@codexhost/shared-contracts/desktop-screenshot";
import { inspectImage, WEB_IMAGE_LIMITS } from "./web-images.ts";

const STATUS: Record<DesktopScreenshotErrorCode, number> = {
  unsupported: 501,
  "permission-denied": 403,
  "display-unavailable": 409,
  "invalid-display": 400,
  "capture-failed": 502,
  "image-too-large": 413,
  busy: 429,
  timeout: 504,
  unavailable: 503,
};

const MAX_REQUEST_BODY_BYTES = 4096;
const MAX_DISPLAY_LIST_BYTES = 64 * 1024;

async function readCaptureDisplayId(
  request: IncomingMessage,
): Promise<{ ok: true; displayId: number | undefined } | { ok: false }> {
  const contentLength = Number(request.headers["content-length"]);
  if (Number.isFinite(contentLength) && contentLength > MAX_REQUEST_BODY_BYTES) {
    request.resume();
    return { ok: false };
  }
  const chunks: Buffer[] = [];
  let bytes = 0;
  try {
    for await (const chunk of request.iterator({ destroyOnReturn: false })) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
      bytes += buffer.length;
      if (bytes > MAX_REQUEST_BODY_BYTES) {
        request.resume();
        return { ok: false };
      }
      chunks.push(buffer);
    }
  } catch {
    return { ok: false };
  }
  const raw = Buffer.concat(chunks, bytes).toString("utf8").trim();
  if (raw === "") return { ok: true, displayId: undefined };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false };
  }
  const body = parsed as Record<string, unknown>;
  const keys = Object.keys(body);
  if (keys.some((key) => key !== "displayId")) {
    return { ok: false };
  }
  if (body.displayId === undefined) {
    return { ok: true, displayId: undefined };
  }
  if (!isValidDesktopDisplayId(body.displayId)) {
    return { ok: false };
  }
  return { ok: true, displayId: Number(body.displayId) };
}

/** The trusted command is installation-owned, never read from the browser request. */
export class DesktopScreenshots {
  private active: AbortController | undefined;
  private closed = false;

  constructor(
    private readonly command: readonly [string, ...string[]],
    private readonly timeoutMs = 15_000,
  ) {}

  close(): void {
    this.closed = true;
    this.active?.abort();
  }

  async serveDisplays(request: IncomingMessage, response: ServerResponse): Promise<void> {
    response.setHeader("Cache-Control", "private, no-store");
    response.setHeader("X-Content-Type-Options", "nosniff");
    const fail = (error: DesktopScreenshotErrorCode) => {
      if (!response.destroyed)
        response
          .writeHead(STATUS[error], { "content-type": "application/json" })
          .end(JSON.stringify({ error }));
    };
    if (this.closed || this.active !== undefined) {
      request.resume();
      fail(this.closed ? "unavailable" : "busy");
      return;
    }
    const controller = new AbortController();
    this.active = controller;
    const disconnected = () => {
      if (!response.writableEnded) controller.abort();
    };
    response.once("close", disconnected);
    if (response.destroyed) controller.abort();
    request.resume();
    try {
      const displays = await this.listDisplays(controller.signal);
      if (!response.destroyed)
        response
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify({ displays }));
    } catch (error) {
      fail(isDesktopScreenshotError(error) ? error : "capture-failed");
    } finally {
      this.active = undefined;
      response.off("close", disconnected);
    }
  }

  async serve(request: IncomingMessage, response: ServerResponse): Promise<void> {
    response.setHeader("Cache-Control", "private, no-store");
    response.setHeader("X-Content-Type-Options", "nosniff");
    const fail = (error: DesktopScreenshotErrorCode) => {
      if (!response.destroyed)
        response
          .writeHead(STATUS[error], { "content-type": "application/json" })
          .end(JSON.stringify({ error }));
    };
    if (this.closed || this.active !== undefined) {
      request.resume();
      fail(this.closed ? "unavailable" : "busy");
      return;
    }
    const controller = new AbortController();
    this.active = controller;
    const disconnected = () => {
      if (!response.writableEnded) controller.abort();
    };
    response.once("close", disconnected);
    if (response.destroyed) controller.abort();
    try {
      const parsed = await readCaptureDisplayId(request);
      if (!parsed.ok) {
        fail("invalid-display");
        return;
      }
      const image = await this.capture(controller.signal, parsed.displayId);
      if (!response.destroyed)
        response
          .writeHead(200, {
            "content-type": "image/png",
            "content-length": image.length,
            [DESKTOP_SCREENSHOT_TIME_HEADER]: new Date().toISOString(),
          })
          .end(image);
    } catch (error) {
      fail(isDesktopScreenshotError(error) ? error : "capture-failed");
    } finally {
      this.active = undefined;
      response.off("close", disconnected);
    }
  }

  private runNative(
    args: readonly string[],
    maxBytes: number,
    signal: AbortSignal,
    oversizeError: DesktopScreenshotErrorCode,
  ): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      if (signal.aborted) {
        reject("capture-failed");
        return;
      }
      const [executable, ...prefix] = this.command;
      const child = spawn(executable, [...prefix, "desktop-screenshot", ...args], {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      const chunks: Buffer[] = [];
      let bytes = 0;
      let stderr = "";
      let failure: DesktopScreenshotErrorCode | undefined;
      const stop = (error: DesktopScreenshotErrorCode) => {
        failure ??= error;
        chunks.length = 0;
        child.kill("SIGKILL");
      };
      const abort = () => stop("capture-failed");
      signal.addEventListener("abort", abort, { once: true });
      const timeout = setTimeout(() => stop("timeout"), this.timeoutMs);
      child.stdout.on("data", (chunk: Buffer) => {
        if (failure !== undefined) return;
        bytes += chunk.length;
        if (bytes > maxBytes) stop(oversizeError);
        else chunks.push(chunk);
      });
      child.stderr.on("data", (chunk: Buffer) => {
        if (stderr.length < 2048) stderr += chunk.toString("utf8").slice(0, 2048 - stderr.length);
      });
      child.once("error", () => {
        failure ??= "unavailable";
      });
      // Keep the concurrency lease until the native process and its pipes have actually closed.
      child.once("close", (code) => {
        clearTimeout(timeout);
        signal.removeEventListener("abort", abort);
        if (failure !== undefined) {
          reject(failure);
          return;
        }
        if (code !== 0) {
          const native = /desktop-screenshot\/([a-z-]+)/u.exec(stderr)?.[1];
          reject(isDesktopScreenshotError(native) ? native : "capture-failed");
          return;
        }
        resolve(Buffer.concat(chunks, bytes));
      });
    });
  }

  private async listDisplays(signal: AbortSignal): Promise<readonly DesktopScreenshotDisplay[]> {
    const raw = await this.runNative(
      ["--list-displays"],
      MAX_DISPLAY_LIST_BYTES,
      signal,
      "capture-failed",
    );
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw.toString("utf8"));
    } catch {
      throw "capture-failed";
    }
    if (!Array.isArray(parsed) || !parsed.every(isDesktopScreenshotDisplay)) {
      throw "capture-failed";
    }
    if (parsed.length === 0) {
      throw "display-unavailable";
    }
    return parsed;
  }

  private async capture(signal: AbortSignal, displayId: number | undefined): Promise<Buffer> {
    const args = displayId === undefined ? [] : ["--display", String(displayId)];
    const image = await this.runNative(
      args,
      WEB_IMAGE_LIMITS.maxImageBytes,
      signal,
      "image-too-large",
    );
    try {
      const inspected = inspectImage(image);
      if (inspected.ref.mediaType !== "image/png") throw new Error("Unexpected image type");
      return image;
    } catch {
      throw "capture-failed";
    }
  }
}
