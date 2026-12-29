/**
 * Main-process loopback SSE notification bridge used while the hidden main
 * BrowserWindow is hibernated in `banner`-only notification mode.
 *
 * Authenticates via `Authorization: Bearer <token>` extracted from the validated
 * loopback `homeLogin` URL (never placing tokens in URLs or logs), handshakes on
 * `event: ready` / `event: reset`, replays bounded missed events with `Last-Event-ID`
 * on reconnect, and stops cleanly on revocation (401/403) or explicit `stop()`.
 */

import http, { type ClientRequest, type IncomingMessage } from "node:http";

import { validateLoginUrl } from "./readiness.js";

export const SHELL_NOTIFICATION_STREAM_PATH = "/api/shell/notifications/stream";
export const DEFAULT_HANDSHAKE_TIMEOUT_MS = 5_000;
export const DEFAULT_INITIAL_RECONNECT_DELAY_MS = 1_000;
export const DEFAULT_MAX_RECONNECT_DELAY_MS = 15_000;
const BEST_EFFORT_RELEASE_TIMEOUT_MS = 2_000;
const MAX_SSE_BUFFER_BYTES = 64 * 1024;
const MAX_IDENTIFIER_CHARS = 128;
const VALID_EVENT_ID_PATTERN = /^[\x21-\x7e]{1,128}$/u;
const VALID_NOTIFICATION_KINDS = new Set(["turn", "approval", "question", "error", "test"]);

/**
 * Normalize SSE chunk line endings across TCP chunk boundaries so CRLF pairs split
 * between chunks collapse to a single LF and lone CRs convert to LF.
 */
export function normalizeSseChunk(
  chunk: string,
  pendingCr: boolean,
): { text: string; pendingCr: boolean } {
  if (chunk.length === 0) {
    return { text: "", pendingCr };
  }
  let input = chunk;
  let prefix = "";
  if (pendingCr) {
    prefix = "\n";
    if (input.startsWith("\n")) {
      input = input.slice(1);
    }
  }
  let nextPendingCr = false;
  if (input.endsWith("\r")) {
    nextPendingCr = true;
    input = input.slice(0, -1);
  }
  const normalized = input.includes("\r") ? input.replace(/\r\n?/gu, "\n") : input;
  return { text: prefix + normalized, pendingCr: nextPendingCr };
}

export type HibernateNotificationKind = "turn" | "approval" | "question" | "error" | "test";

export interface HibernateNotificationMessage {
  readonly title: string;
  readonly body: string;
  readonly kind: HibernateNotificationKind;
  readonly tag?: string;
  readonly sessionId?: string;
  readonly roomId?: string;
  readonly url?: string;
}

export interface HibernateNotificationEvent {
  readonly eventId: string;
  readonly cursor: string;
  readonly message: HibernateNotificationMessage;
}

export type HibernateNotificationStartResult =
  | { readonly ok: true; readonly cursor: string; readonly event: "ready" | "reset" }
  | { readonly ok: false; readonly reason: string };

export interface HibernateNotificationStartOptions {
  /** Optional opaque `epoch:seq` cursor preserved across an auth-refresh reconnect on the same Home server. */
  readonly resumeCursor?: string | null;
  /** Keep wake-handoff state armed from the start so same-chunk `ready` + replay events enter the wake queue. */
  readonly awaitingWakeHandoff?: boolean;
}

export interface HibernateNotificationBridgeOptions {
  readonly onNotification: (event: HibernateNotificationEvent) => void;
  readonly handshakeTimeoutMs?: number;
  readonly initialReconnectDelayMs?: number;
  readonly maxReconnectDelayMs?: number;
  readonly requestImpl?: typeof http.request;
  readonly onAuthRejected?: (statusCode: number, lastCursor?: string | null) => void;
}

interface ParsedSseFrame {
  readonly id?: string;
  readonly event?: string;
  readonly data?: string;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseSseFieldValue(line: string, prefixLength: number): string {
  const raw = line.slice(prefixLength);
  return raw.startsWith(" ") ? raw.slice(1) : raw;
}

function parseSseBlock(block: string): ParsedSseFrame | null {
  let id: string | undefined;
  let event: string | undefined;
  const dataLines: string[] = [];

  for (const line of block.split("\n")) {
    if (line.length === 0 || line.startsWith(":")) {
      continue;
    }
    if (line.startsWith("id:")) {
      id = parseSseFieldValue(line, 3).trim();
    } else if (line.startsWith("event:")) {
      event = parseSseFieldValue(line, 6).trim();
    } else if (line.startsWith("data:")) {
      dataLines.push(parseSseFieldValue(line, 5));
    }
  }

  if (id === undefined && event === undefined && dataLines.length === 0) {
    return null;
  }
  return {
    ...(id === undefined ? {} : { id }),
    ...(event === undefined ? {} : { event }),
    ...(dataLines.length === 0 ? {} : { data: dataLines.join("\n") }),
  };
}

function parseControlCursor(frame: ParsedSseFrame): string | null {
  if (typeof frame.data === "string" && frame.data.length > 0) {
    try {
      const parsed: unknown = JSON.parse(frame.data);
      if (
        isPlainRecord(parsed) &&
        typeof parsed.cursor === "string" &&
        parsed.cursor.trim().length > 0 &&
        parsed.cursor.trim().length <= MAX_IDENTIFIER_CHARS
      ) {
        return parsed.cursor.trim();
      }
    } catch {
      return null;
    }
  }
  if (
    typeof frame.id === "string" &&
    frame.id.length > 0 &&
    frame.id.length <= MAX_IDENTIFIER_CHARS
  ) {
    return frame.id;
  }
  return null;
}

function parseNotificationEvent(rawData: string | undefined): HibernateNotificationEvent | null {
  if (typeof rawData !== "string" || rawData.length === 0) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawData);
  } catch {
    return null;
  }
  if (!isPlainRecord(parsed)) {
    return null;
  }
  const eventId = typeof parsed.eventId === "string" ? parsed.eventId.trim() : "";
  const cursor = typeof parsed.cursor === "string" ? parsed.cursor.trim() : "";
  if (
    !VALID_EVENT_ID_PATTERN.test(eventId) ||
    cursor.length === 0 ||
    cursor.length > MAX_IDENTIFIER_CHARS
  ) {
    return null;
  }
  const msg = parsed.message;
  if (!isPlainRecord(msg)) {
    return null;
  }
  if (
    typeof msg.title !== "string" ||
    typeof msg.body !== "string" ||
    typeof msg.kind !== "string" ||
    !VALID_NOTIFICATION_KINDS.has(msg.kind)
  ) {
    return null;
  }
  const tag = typeof msg.tag === "string" && msg.tag.length > 0 ? msg.tag : undefined;
  const sessionId =
    typeof msg.sessionId === "string" && msg.sessionId.length > 0 ? msg.sessionId : undefined;
  const roomId = typeof msg.roomId === "string" && msg.roomId.length > 0 ? msg.roomId : undefined;
  const url = typeof msg.url === "string" && msg.url.length > 0 ? msg.url : undefined;

  return {
    eventId,
    cursor,
    message: {
      title: msg.title,
      body: msg.body,
      kind: msg.kind as HibernateNotificationKind,
      ...(tag !== undefined ? { tag } : {}),
      ...(sessionId !== undefined ? { sessionId } : {}),
      ...(roomId !== undefined ? { roomId } : {}),
      ...(url !== undefined ? { url } : {}),
    },
  };
}

function isEventStreamContentType(header: string | string[] | undefined): boolean {
  const raw = Array.isArray(header) ? header[0] : header;
  return typeof raw === "string" && raw.toLowerCase().includes("text/event-stream");
}

function positiveMs(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

export class HibernateNotificationBridge {
  private readonly onNotification: (event: HibernateNotificationEvent) => void;
  private readonly handshakeTimeoutMs: number;
  private readonly initialReconnectDelayMs: number;
  private readonly maxReconnectDelayMs: number;
  private readonly requestImpl: typeof http.request;
  private readonly onAuthRejected?: (statusCode: number, lastCursor?: string | null) => void;

  private sessionGeneration = 0;
  private active = false;
  private streamUrl: URL | null = null;
  private bearerToken: string | null = null;
  private lastCursor: string | null = null;
  private reconnectAttempt = 0;
  private currentRequest: ClientRequest | null = null;
  private currentResponse: IncomingMessage | null = null;
  private handshakeTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private awaitingWakeHandoff = false;
  private wakeHandoffGeneration = 0;
  private pendingHandshakeResolve: ((result: HibernateNotificationStartResult) => void) | null =
    null;

  constructor(options: HibernateNotificationBridgeOptions) {
    this.onNotification = options.onNotification;
    this.handshakeTimeoutMs = positiveMs(options.handshakeTimeoutMs, DEFAULT_HANDSHAKE_TIMEOUT_MS);
    this.initialReconnectDelayMs = positiveMs(
      options.initialReconnectDelayMs,
      DEFAULT_INITIAL_RECONNECT_DELAY_MS,
    );
    this.maxReconnectDelayMs = Math.max(
      this.initialReconnectDelayMs,
      positiveMs(options.maxReconnectDelayMs, DEFAULT_MAX_RECONNECT_DELAY_MS),
    );
    this.requestImpl = options.requestImpl ?? http.request;
    this.onAuthRejected = options.onAuthRejected;
  }

  isActive(): boolean {
    return this.active;
  }

  getLastCursor(): string | null {
    return this.lastCursor;
  }

  isAwaitingWakeHandoff(): boolean {
    return this.awaitingWakeHandoff;
  }

  getWakeHandoffGeneration(): number {
    return this.wakeHandoffGeneration;
  }

  /** Marks an active bridge as awaiting live Web UI handoff after waking from hibernation. */
  beginWakeHandoff(): number | null {
    if (!this.active) {
      this.awaitingWakeHandoff = false;
      return null;
    }
    this.wakeHandoffGeneration += 1;
    this.awaitingWakeHandoff = true;
    return this.wakeHandoffGeneration;
  }

  /**
   * Completes wake handoff once the live Web UI confirms notification delivery is connected.
   * No-op unless the bridge is actively awaiting handoff (and matches `expectedGeneration` if given).
   */
  completeWakeHandoff(expectedGeneration?: number): boolean {
    if (!this.awaitingWakeHandoff) {
      return false;
    }
    if (expectedGeneration !== undefined && expectedGeneration !== this.wakeHandoffGeneration) {
      return false;
    }
    this.stopAndRelease();
    return true;
  }

  /**
   * Stops any active or in-flight stream connection and sends a best-effort `DELETE`
   * to release the server's post-disconnect retention lease.
   */
  stopAndRelease(fallbackHomeLogin?: string | null): void {
    let releaseUrl = this.streamUrl;
    let releaseToken = this.bearerToken;
    this.stop();
    if ((!releaseUrl || !releaseToken) && fallbackHomeLogin) {
      const validated = validateLoginUrl(fallbackHomeLogin);
      const token = validated.ok ? validated.url.searchParams.get("token") : null;
      if (validated.ok && token) {
        releaseUrl = new URL(SHELL_NOTIFICATION_STREAM_PATH, validated.url.origin);
        releaseToken = token;
      }
    }
    if (releaseUrl && releaseToken) {
      this.sendBestEffortStreamRelease(releaseUrl, releaseToken);
    }
  }

  start(
    homeLogin: string,
    options?: HibernateNotificationStartOptions,
  ): Promise<HibernateNotificationStartResult> {
    this.stop();

    const validated = validateLoginUrl(homeLogin);
    if (!validated.ok) {
      return Promise.resolve({ ok: false, reason: "invalid_login_url" });
    }
    const token = validated.url.searchParams.get("token");
    if (!token) {
      return Promise.resolve({ ok: false, reason: "missing_token" });
    }

    const rawResumeCursor =
      typeof options?.resumeCursor === "string" ? options.resumeCursor.trim() : "";
    const resumeCursor =
      rawResumeCursor.length > 0 && VALID_EVENT_ID_PATTERN.test(rawResumeCursor)
        ? rawResumeCursor
        : null;

    const generation = ++this.sessionGeneration;
    this.active = true;
    this.streamUrl = new URL(SHELL_NOTIFICATION_STREAM_PATH, validated.url.origin);
    this.bearerToken = token;
    this.lastCursor = resumeCursor;
    this.reconnectAttempt = 0;
    if (options?.awaitingWakeHandoff === true) {
      this.wakeHandoffGeneration += 1;
      this.awaitingWakeHandoff = true;
    }

    return new Promise<HibernateNotificationStartResult>((resolve) => {
      this.pendingHandshakeResolve = resolve;
      this.openConnection(generation, true);
    });
  }

  stop(): void {
    this.sessionGeneration += 1;
    this.active = false;
    this.awaitingWakeHandoff = false;
    this.clearHandshakeTimer();
    this.clearReconnectTimer();
    this.teardownCurrentConnection();
    this.streamUrl = null;
    this.bearerToken = null;
    this.lastCursor = null;
    this.reconnectAttempt = 0;

    const pending = this.pendingHandshakeResolve;
    this.pendingHandshakeResolve = null;
    if (pending) {
      pending({ ok: false, reason: "stopped" });
    }
  }

  private isCurrent(generation: number): boolean {
    return this.active && this.sessionGeneration === generation;
  }

  private settleInitialHandshake(result: HibernateNotificationStartResult): void {
    this.clearHandshakeTimer();
    const resolve = this.pendingHandshakeResolve;
    this.pendingHandshakeResolve = null;
    if (resolve) {
      resolve(result);
    }
  }

  private failInitialHandshake(generation: number, reason: string): void {
    if (!this.isCurrent(generation)) {
      return;
    }
    const resolve = this.pendingHandshakeResolve;
    this.pendingHandshakeResolve = null;
    this.stop();
    if (resolve) {
      resolve({ ok: false, reason });
    }
  }

  private clearHandshakeTimer(): void {
    if (this.handshakeTimer !== null) {
      clearTimeout(this.handshakeTimer);
      this.handshakeTimer = null;
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private sendBestEffortStreamRelease(streamUrl: URL, bearerToken: string): void {
    try {
      const req = this.requestImpl(
        streamUrl,
        {
          method: "DELETE",
          headers: {
            Authorization: `Bearer ${bearerToken}`,
          },
          agent: false,
        },
        (res) => {
          res.resume();
        },
      );
      req.on("error", () => {});
      req.setTimeout?.(BEST_EFFORT_RELEASE_TIMEOUT_MS, () => {
        req.destroy();
      });
      req.end();
    } catch {
      // Best-effort release; ignore failures on older servers.
    }
  }

  private teardownCurrentConnection(): void {
    const res = this.currentResponse;
    const req = this.currentRequest;
    this.currentResponse = null;
    this.currentRequest = null;

    if (res) {
      res.removeAllListeners();
      try {
        res.destroy();
      } catch {
        // Ignore teardown errors on already-closed streams.
      }
    }
    if (req) {
      req.removeAllListeners();
      // Keep a no-op error listener so late socket abort errors cannot become uncaught exceptions.
      req.on("error", () => {});
      try {
        req.socket?.destroy();
        req.destroy();
      } catch {
        // Ignore teardown errors on already-closed requests.
      }
    }
  }

  private openConnection(generation: number, isInitialHandshake: boolean): void {
    if (!this.isCurrent(generation) || !this.streamUrl || !this.bearerToken) {
      return;
    }
    this.teardownCurrentConnection();
    this.clearHandshakeTimer();

    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.bearerToken}`,
      Accept: "text/event-stream",
      "Cache-Control": "no-cache",
    };
    if (this.lastCursor !== null) {
      headers["Last-Event-ID"] = this.lastCursor;
    }

    let handshakeCompleted = false;
    let settledThisAttempt = false;

    const handleDisconnect = (reason: string): void => {
      if (settledThisAttempt || !this.isCurrent(generation)) {
        return;
      }
      settledThisAttempt = true;
      this.clearHandshakeTimer();
      this.teardownCurrentConnection();
      if (isInitialHandshake && !handshakeCompleted) {
        this.failInitialHandshake(generation, reason);
        return;
      }
      this.scheduleReconnect(generation);
    };

    this.handshakeTimer = setTimeout(() => {
      this.handshakeTimer = null;
      handleDisconnect("handshake_timeout");
    }, this.handshakeTimeoutMs);
    this.handshakeTimer.unref?.();

    let req: ClientRequest;
    try {
      req = this.requestImpl(
        this.streamUrl,
        {
          method: "GET",
          headers,
          agent: false,
        },
        (res) => {
          if (!this.isCurrent(generation) || settledThisAttempt) {
            res.destroy();
            return;
          }
          this.currentResponse = res;
          const status = res.statusCode ?? 0;
          if (status !== 200) {
            res.resume();
            if (!isInitialHandshake && (status === 401 || status === 403)) {
              const preservedCursor = this.lastCursor;
              settledThisAttempt = true;
              this.stop();
              try {
                this.onAuthRejected?.(status, preservedCursor);
              } catch {
                // Ignore listener errors.
              }
              return;
            }
            handleDisconnect(`http_${String(status)}`);
            return;
          }

          if (!isEventStreamContentType(res.headers["content-type"])) {
            res.resume();
            handleDisconnect("invalid_content_type");
            return;
          }

          let buffer = "";
          let pendingCr = false;
          res.setEncoding("utf8");

          res.on("data", (chunk: string) => {
            if (!this.isCurrent(generation) || settledThisAttempt) {
              return;
            }
            const normalized = normalizeSseChunk(chunk, pendingCr);
            pendingCr = normalized.pendingCr;
            buffer += normalized.text;
            if (Buffer.byteLength(buffer, "utf8") > MAX_SSE_BUFFER_BYTES) {
              handleDisconnect("frame_too_large");
              return;
            }
            while (true) {
              const delimiterIndex = buffer.indexOf("\n\n");
              if (delimiterIndex < 0) {
                break;
              }
              const block = buffer.slice(0, delimiterIndex);
              buffer = buffer.slice(delimiterIndex + 2);
              const frame = parseSseBlock(block);
              if (!frame) {
                continue;
              }
              if (frame.event === "ready" || frame.event === "reset") {
                const cursor = parseControlCursor(frame);
                if (cursor === null) {
                  handleDisconnect("invalid_handshake_frame");
                  return;
                }
                this.lastCursor = cursor;
                this.reconnectAttempt = 0;
                if (!handshakeCompleted) {
                  handshakeCompleted = true;
                  this.clearHandshakeTimer();
                  if (isInitialHandshake) {
                    this.settleInitialHandshake({ ok: true, cursor, event: frame.event });
                  }
                }
                continue;
              }
              if (frame.event === "notification") {
                const event = parseNotificationEvent(frame.data);
                if (!event) {
                  continue;
                }
                this.lastCursor = event.cursor;
                try {
                  this.onNotification(event);
                } catch {
                  // Isolate delivery handler errors so the SSE stream stays alive.
                }
              }
            }
          });

          res.once("end", () => handleDisconnect("stream_ended"));
          res.once("close", () => handleDisconnect("stream_closed"));
          res.once("error", () => handleDisconnect("stream_error"));
        },
      );
    } catch {
      handleDisconnect("request_failed");
      return;
    }

    this.currentRequest = req;
    req.once("error", () => handleDisconnect("connection_error"));
    req.end();
  }

  private scheduleReconnect(generation: number): void {
    if (!this.isCurrent(generation)) {
      return;
    }
    this.clearReconnectTimer();
    const delayMs = Math.min(
      this.initialReconnectDelayMs * 2 ** this.reconnectAttempt,
      this.maxReconnectDelayMs,
    );
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.openConnection(generation, false);
    }, delayMs);
    this.reconnectTimer.unref?.();
  }
}
