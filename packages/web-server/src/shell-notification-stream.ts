/**
 * Strict loopback-authenticated SSE stream for local desktop shell notification takeover.
 *
 * Reuses deduplicated `PushMessage` deliveries from `ChPushNotifications` with stable per-event
 * identity (`eventId`), per-process monotonic cursors (`<streamEpoch>:<seq>`), bounded replay,
 * heartbeat keepalive, connection caps, and slow-consumer backpressure protection.
 */
import { randomBytes } from "node:crypto";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { Socket } from "node:net";

import { LOCAL_CREDENTIAL, type RequestAuth } from "./auth.ts";
import type { PushMessage } from "./push.ts";
import { isLocalConnection, type RequestTrust } from "./request-trust.ts";

export const SHELL_NOTIFICATION_STREAM_PATH = "/api/shell/notifications/stream";

const DEFAULT_REPLAY_LIMIT = 64;
const DEFAULT_MAX_CONNECTIONS = 8;
const DEFAULT_MAX_EVENT_BYTES = 16 * 1024;
const DEFAULT_MAX_PENDING_BYTES = 64 * 1024;
const DEFAULT_BACKPRESSURE_TIMEOUT_MS = 5_000;
const DEFAULT_BACKPRESSURE_RETRY_MS = 25;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 30_000;
const DEFAULT_DISCONNECT_RETENTION_MS = 90_000;
const DEFAULT_MAX_QUEUED_FRAMES = 128;
const MAX_LAST_EVENT_ID_LENGTH = 128;
const CURSOR_PATTERN = /^([0-9a-f]{1,64}):(0|[1-9][0-9]*)$/u;
const STREAM_EPOCH_PATTERN = /^[0-9a-f]{1,64}$/u;
const HEARTBEAT_FRAME = ": ping\n\n";

export interface ShellNotificationEvent {
  readonly eventId: string;
  readonly cursor: string;
  readonly message: PushMessage;
}

export interface ShellNotificationStreamOptions {
  readonly replayLimit?: number;
  readonly maxConnections?: number;
  readonly maxEventBytes?: number;
  readonly maxPendingBytes?: number;
  readonly backpressureTimeoutMs?: number;
  readonly heartbeatIntervalMs?: number;
  readonly disconnectRetentionMs?: number;
  readonly streamEpoch?: string;
}

interface BufferedEvent {
  readonly seq: number;
  readonly event: ShellNotificationEvent;
  readonly frame: string;
}

interface QueuedFrame {
  readonly frame: string;
  readonly bytes: number;
}

interface StreamClient {
  readonly request: IncomingMessage;
  readonly response: ServerResponse;
  readonly socket: Socket | null;
  readonly credential: string;
  readonly pendingFrames: QueuedFrame[];
  pendingBytes: number;
  retainOnDisconnect: boolean;
  backpressured: boolean;
  drainTimer: NodeJS.Timeout | undefined;
  retryTimer: NodeJS.Timeout | undefined;
  readonly onDrain: () => void;
  cleanup: () => void;
}

type HandshakePlan =
  | { readonly kind: "ready"; readonly cursor: string; readonly replay: readonly BufferedEvent[] }
  | { readonly kind: "reset"; readonly cursor: string };

function hasBearerAuthorizationHeader(header: string | string[] | undefined): boolean {
  return (
    typeof header === "string" &&
    header.startsWith("Bearer ") &&
    header.slice("Bearer ".length).trim().length > 0
  );
}

/**
 * Verifies that a shell notification stream request is directly from this computer with verified
 * local Bearer-token authentication. Rejects `--no-auth`, cookie-only requests, remote access
 * credentials, relay sockets, proxied/forwarded requests, non-loopback sockets, and cross-origin
 * browser requests.
 */
export function isLocalShellNotificationRequest(
  request: IncomingMessage,
  trust: Pick<RequestTrust, "isRelay" | "sameOrigin">,
  authEnabled: boolean,
  requestAuth: Pick<RequestAuth, "credential" | "local"> | undefined,
): boolean {
  if (!authEnabled || requestAuth === undefined) return false;
  if (!requestAuth.local || requestAuth.credential !== LOCAL_CREDENTIAL) return false;
  if (!hasBearerAuthorizationHeader(request.headers.authorization)) return false;
  if (trust.isRelay(request)) return false;
  if (!isLocalConnection(request)) return false;
  if (!trust.sameOrigin(request)) return false;
  return true;
}

function hasDisallowedQueryToken(rawUrl: string | undefined): boolean {
  if (rawUrl === undefined || !rawUrl.includes("?")) return false;
  try {
    const params = new URL(rawUrl, "http://localhost").searchParams;
    return params.has("token") || params.has("access_token");
  } catch {
    return false;
  }
}

function extractLastEventId(header: string | string[] | undefined): string | undefined {
  const raw = Array.isArray(header) ? header[0] : header;
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function formatControlFrame(kind: "ready" | "reset", cursor: string): string {
  return `id: ${cursor}\nevent: ${kind}\ndata: ${JSON.stringify({ cursor })}\n\n`;
}

function formatNotificationFrame(event: ShellNotificationEvent): string {
  return `id: ${event.cursor}\nevent: notification\ndata: ${JSON.stringify(event)}\n\n`;
}

function positiveInt(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : fallback;
}

function nonNegativeInt(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : fallback;
}

export class ShellNotificationStream {
  readonly streamEpoch: string;
  private readonly replayLimit: number;
  private readonly maxConnections: number;
  private readonly maxEventBytes: number;
  private readonly maxPendingBytes: number;
  private readonly maxQueuedFrames: number;
  private readonly maxQueuedBytes: number;
  private readonly backpressureTimeoutMs: number;
  private readonly heartbeatIntervalMs: number;
  private readonly disconnectRetentionMs: number;
  private readonly clients = new Set<StreamClient>();
  private readonly buffer: BufferedEvent[] = [];
  private readonly detachCallbacks = new Set<() => void>();
  private heartbeatTimer: NodeJS.Timeout | undefined;
  private retentionTimer: NodeJS.Timeout | undefined;
  private retentionActive = false;
  private retentionCredential: string | undefined;
  private seq = 0;
  private closed = false;

  constructor(options: ShellNotificationStreamOptions = {}) {
    if (options.streamEpoch !== undefined && !STREAM_EPOCH_PATTERN.test(options.streamEpoch)) {
      throw new Error("streamEpoch must be 1..64 lowercase hexadecimal characters");
    }
    this.streamEpoch = options.streamEpoch ?? randomBytes(8).toString("hex");
    this.replayLimit = positiveInt(options.replayLimit, DEFAULT_REPLAY_LIMIT);
    this.maxConnections = positiveInt(options.maxConnections, DEFAULT_MAX_CONNECTIONS);
    this.maxEventBytes = positiveInt(options.maxEventBytes, DEFAULT_MAX_EVENT_BYTES);
    this.maxPendingBytes = positiveInt(options.maxPendingBytes, DEFAULT_MAX_PENDING_BYTES);
    this.maxQueuedFrames = Math.max(this.replayLimit * 2 + 16, DEFAULT_MAX_QUEUED_FRAMES);
    this.maxQueuedBytes = Math.max(
      this.maxPendingBytes * 2,
      this.replayLimit * this.maxEventBytes + this.maxPendingBytes,
    );
    this.backpressureTimeoutMs = positiveInt(
      options.backpressureTimeoutMs,
      DEFAULT_BACKPRESSURE_TIMEOUT_MS,
    );
    this.heartbeatIntervalMs = positiveInt(
      options.heartbeatIntervalMs,
      DEFAULT_HEARTBEAT_INTERVAL_MS,
    );
    this.disconnectRetentionMs = nonNegativeInt(
      options.disconnectRetentionMs,
      DEFAULT_DISCONNECT_RETENTION_MS,
    );
  }

  get clientCount(): number {
    return this.clients.size;
  }

  /** True while at least one SSE client is connected or within the bounded post-disconnect retention lease. */
  get hasDemand(): boolean {
    return !this.closed && (this.clients.size > 0 || this.retentionActive);
  }

  get currentCursor(): string {
    return `${this.streamEpoch}:${String(this.seq)}`;
  }

  /** Publish one deduplicated notification into the bounded replay buffer and live SSE clients. */
  publish(eventId: string, message: PushMessage): ShellNotificationEvent | undefined {
    if (this.closed) return undefined;
    const nextSeq = this.seq + 1;
    const cursor = `${this.streamEpoch}:${String(nextSeq)}`;
    const event: ShellNotificationEvent = { eventId, cursor, message };
    const frame = formatNotificationFrame(event);
    const frameBytes = Buffer.byteLength(frame, "utf8");
    if (frameBytes > this.maxEventBytes) {
      console.warn(
        `[shell-notifications] dropped oversized event (${String(frameBytes)} > ${String(this.maxEventBytes)} bytes)`,
      );
      return undefined;
    }
    this.seq = nextSeq;
    this.buffer.push({ seq: nextSeq, event, frame });
    while (this.buffer.length > this.replayLimit) {
      this.buffer.shift();
    }
    for (const client of [...this.clients]) {
      this.writeFrame(client, frame);
    }
    return event;
  }

  /** Serve `GET` (SSE stream) and `DELETE` (explicit demand release) on `/api/shell/notifications/stream` after `auth.gate()`. */
  serve(
    request: IncomingMessage,
    response: ServerResponse,
    trust: Pick<RequestTrust, "isRelay" | "sameOrigin">,
    authEnabled: boolean,
    requestAuth: Pick<RequestAuth, "credential" | "local"> | undefined,
  ): boolean {
    if (!isLocalShellNotificationRequest(request, trust, authEnabled, requestAuth)) {
      this.reject(response, 403, "local authentication required");
      return false;
    }
    if (request.method === "DELETE") {
      request.resume();
      if (hasDisallowedQueryToken(request.url)) {
        this.reject(response, 400, "query token is not allowed");
        return false;
      }
      if (this.closed) {
        this.reject(response, 503, "notification stream closed");
        return false;
      }
      this.releaseDemand();
      if (!response.destroyed && !response.writableEnded && !response.headersSent) {
        response
          .writeHead(204, {
            "Cache-Control": "no-store",
          })
          .end();
      }
      return true;
    }
    if (request.method !== "GET") {
      response
        .writeHead(405, {
          Allow: "GET, DELETE",
          "Content-Type": "text/plain; charset=utf-8",
          "Cache-Control": "no-store",
        })
        .end("method not allowed");
      return false;
    }
    if (hasDisallowedQueryToken(request.url)) {
      this.reject(response, 400, "query token is not allowed");
      return false;
    }
    if (this.closed) {
      this.reject(response, 503, "notification stream closed");
      return false;
    }
    if (request.destroyed || response.destroyed || response.writableEnded || response.closed) {
      return false;
    }
    this.pruneDeadClients();
    if (this.clients.size >= this.maxConnections) {
      response
        .writeHead(429, {
          "Content-Type": "text/plain; charset=utf-8",
          "Cache-Control": "no-store",
          "Retry-After": "5",
        })
        .end("too many shell notification stream connections");
      return false;
    }

    const plan = this.planHandshake(extractLastEventId(request.headers["last-event-id"]));
    request.socket?.setNoDelay?.(true);
    try {
      response.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Accel-Buffering": "no",
        Connection: "keep-alive",
      });
      response.flushHeaders?.();
    } catch {
      if (!response.destroyed) response.destroy();
      return false;
    }

    const socket = request.socket ?? null;
    const client: StreamClient = {
      request,
      response,
      socket,
      credential: requestAuth!.credential,
      pendingFrames: [],
      pendingBytes: 0,
      retainOnDisconnect: true,
      backpressured: false,
      drainTimer: undefined,
      retryTimer: undefined,
      onDrain: () => {
        if (client.drainTimer !== undefined) {
          clearTimeout(client.drainTimer);
          client.drainTimer = undefined;
        }
        if (client.retryTimer !== undefined) {
          clearTimeout(client.retryTimer);
          client.retryTimer = undefined;
        }
        client.backpressured = false;
        this.flushPendingFrames(client);
      },
      cleanup: () => undefined,
    };
    const onDisconnect = (): void => {
      this.dropClient(client, false, true);
    };
    client.cleanup = () => {
      if (client.drainTimer !== undefined) {
        clearTimeout(client.drainTimer);
        client.drainTimer = undefined;
      }
      if (client.retryTimer !== undefined) {
        clearTimeout(client.retryTimer);
        client.retryTimer = undefined;
      }
      client.pendingFrames.length = 0;
      client.pendingBytes = 0;
      client.backpressured = false;
      request.off("close", onDisconnect);
      request.off("error", onDisconnect);
      response.off("close", onDisconnect);
      response.off("error", onDisconnect);
      response.off("finish", onDisconnect);
      response.off("drain", client.onDrain);
      socket?.off("close", onDisconnect);
      socket?.off("error", onDisconnect);
    };
    request.once("close", onDisconnect);
    request.once("error", onDisconnect);
    response.once("close", onDisconnect);
    response.once("error", onDisconnect);
    response.once("finish", onDisconnect);
    socket?.once("close", onDisconnect);
    socket?.once("error", onDisconnect);

    this.clients.add(client);
    this.clearRetention();
    this.ensureHeartbeat();

    if (plan.kind === "ready") {
      if (!this.enqueueFrame(client, formatControlFrame("ready", plan.cursor))) return false;
      for (const entry of plan.replay) {
        if (!this.enqueueFrame(client, entry.frame)) return false;
      }
      this.flushPendingFrames(client);
    } else {
      if (!this.writeFrame(client, formatControlFrame("reset", plan.cursor))) return false;
    }
    return this.clients.has(client);
  }

  /** Explicitly release any post-disconnect retention lease and suppress retention for current connections. */
  releaseDemand(): void {
    this.clearRetention();
    for (const client of this.clients) {
      client.retainOnDisconnect = false;
    }
  }

  /** Immediately disconnect every stream client authenticated under `credential` and clear its retention lease. */
  revokeCredential(credential: string): void {
    if (this.retentionCredential === credential) {
      this.clearRetention();
    }
    for (const client of [...this.clients]) {
      if (client.credential === credential) {
        this.dropClient(client, true, false);
      }
    }
  }

  /** Release all active SSE clients as soon as `server.close()` begins. */
  attachServer(server: Pick<Server, "close" | "once" | "off">): () => void {
    const originalClose = server.close;
    let detached = false;
    const onClose = (): void => {
      this.close();
    };
    const wrappedClose = ((callback?: (err?: Error) => void) => {
      this.close();
      return originalClose.call(server, callback);
    }) as Server["close"];
    server.once("close", onClose);
    server.close = wrappedClose;
    const detach = (): void => {
      if (detached) return;
      detached = true;
      server.off("close", onClose);
      if (server.close === wrappedClose) {
        server.close = originalClose;
      }
      this.detachCallbacks.delete(detach);
    };
    this.detachCallbacks.add(detach);
    return detach;
  }

  /** Close the stream, stop heartbeats, clear retention, and release all active connections. */
  close(): void {
    this.closed = true;
    this.clearRetention();
    for (const detach of [...this.detachCallbacks]) detach();
    if (this.heartbeatTimer !== undefined) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
    for (const client of [...this.clients]) {
      this.dropClient(client, true, false);
    }
  }

  private planHandshake(lastEventId: string | undefined): HandshakePlan {
    if (lastEventId === undefined) {
      return { kind: "ready", cursor: this.currentCursor, replay: [] };
    }
    if (lastEventId.length > MAX_LAST_EVENT_ID_LENGTH) {
      return { kind: "reset", cursor: this.currentCursor };
    }
    const match = CURSOR_PATTERN.exec(lastEventId);
    if (match === null) {
      return { kind: "reset", cursor: this.currentCursor };
    }
    const epoch = match[1];
    const seq = Number(match[2]);
    if (epoch !== this.streamEpoch || !Number.isSafeInteger(seq) || seq > this.seq) {
      return { kind: "reset", cursor: this.currentCursor };
    }
    if (seq === this.seq) {
      return { kind: "ready", cursor: this.currentCursor, replay: [] };
    }
    const firstBufferedSeq = this.buffer[0]?.seq;
    if (firstBufferedSeq === undefined || seq < firstBufferedSeq - 1) {
      return { kind: "reset", cursor: this.currentCursor };
    }
    return {
      kind: "ready",
      cursor: `${this.streamEpoch}:${String(seq)}`,
      replay: this.buffer.filter((entry) => entry.seq > seq),
    };
  }

  private ensureHeartbeat(): void {
    if (this.heartbeatTimer !== undefined || this.clients.size === 0) return;
    this.heartbeatTimer = setInterval(() => {
      for (const client of [...this.clients]) {
        if (client.pendingFrames.length > 0) continue;
        this.writeFrame(client, HEARTBEAT_FRAME);
      }
    }, this.heartbeatIntervalMs);
    this.heartbeatTimer.unref();
  }

  private pruneDeadClients(): void {
    for (const client of [...this.clients]) {
      const { response, socket } = client;
      if (response.destroyed || response.writableEnded || response.closed || socket?.destroyed) {
        this.dropClient(client, true, true);
      }
    }
  }

  private clearBackpressure(client: StreamClient): void {
    if (client.drainTimer !== undefined) {
      clearTimeout(client.drainTimer);
      client.drainTimer = undefined;
    }
    if (client.retryTimer !== undefined) {
      clearTimeout(client.retryTimer);
      client.retryTimer = undefined;
    }
    if (client.backpressured) {
      client.response.off("drain", client.onDrain);
      client.backpressured = false;
    }
  }

  private armBackpressure(client: StreamClient, scheduleRetry: boolean): void {
    if (!client.backpressured) {
      client.backpressured = true;
      client.response.once("drain", client.onDrain);
      client.drainTimer = setTimeout(() => {
        this.dropClient(client, true, true);
      }, this.backpressureTimeoutMs);
      client.drainTimer.unref();
    }
    if (scheduleRetry && client.retryTimer === undefined && !client.response.writableNeedDrain) {
      const retryDelayMs = Math.min(DEFAULT_BACKPRESSURE_RETRY_MS, this.backpressureTimeoutMs);
      client.retryTimer = setTimeout(() => {
        client.retryTimer = undefined;
        this.flushPendingFrames(client);
      }, retryDelayMs);
      client.retryTimer.unref();
    }
  }

  private enqueueFrame(client: StreamClient, frame: string): boolean {
    if (!this.clients.has(client)) return false;
    const bytes = Buffer.byteLength(frame, "utf8");
    if (
      client.pendingFrames.length >= this.maxQueuedFrames ||
      client.pendingBytes + bytes > this.maxQueuedBytes
    ) {
      this.dropClient(client, true, true);
      return false;
    }
    client.pendingFrames.push({ frame, bytes });
    client.pendingBytes += bytes;
    return true;
  }

  private flushPendingFrames(client: StreamClient): void {
    if (!this.clients.has(client)) return;
    const { response, socket } = client;
    if (response.destroyed || response.writableEnded || response.closed || socket?.destroyed) {
      this.dropClient(client, true, true);
      return;
    }
    while (client.pendingFrames.length > 0 && this.clients.has(client)) {
      const head = client.pendingFrames[0]!;
      if (response.writableLength + head.bytes > this.maxPendingBytes) {
        if (response.writableLength === 0) {
          this.dropClient(client, true, true);
          return;
        }
        this.armBackpressure(client, true);
        return;
      }
      client.pendingFrames.shift();
      client.pendingBytes = Math.max(0, client.pendingBytes - head.bytes);
      try {
        const ok = response.write(head.frame);
        if (!ok) {
          if (response.writableLength > this.maxPendingBytes && client.pendingFrames.length === 0) {
            this.dropClient(client, true, true);
            return;
          }
          this.armBackpressure(client, false);
          return;
        }
      } catch {
        this.dropClient(client, true, true);
        return;
      }
    }
    if (
      this.clients.has(client) &&
      client.pendingFrames.length === 0 &&
      client.backpressured &&
      !response.writableNeedDrain
    ) {
      this.clearBackpressure(client);
    }
  }

  private writeFrame(client: StreamClient, frame: string): boolean {
    if (!this.clients.has(client)) return false;
    const { response, socket } = client;
    if (response.destroyed || response.writableEnded || response.closed || socket?.destroyed) {
      this.dropClient(client, true, true);
      return false;
    }
    if (client.pendingFrames.length > 0) {
      if (!this.enqueueFrame(client, frame)) return false;
      this.flushPendingFrames(client);
      return this.clients.has(client);
    }
    const frameBytes = Buffer.byteLength(frame, "utf8");
    if (response.writableLength + frameBytes > this.maxPendingBytes) {
      this.dropClient(client, true, true);
      return false;
    }
    try {
      const ok = response.write(frame);
      if (!ok) {
        if (response.writableLength > this.maxPendingBytes) {
          this.dropClient(client, true, true);
          return false;
        }
        this.armBackpressure(client, false);
      }
      return true;
    } catch {
      this.dropClient(client, true, true);
      return false;
    }
  }

  private startRetention(credential: string): void {
    this.clearRetention();
    if (this.closed || this.clients.size > 0 || this.disconnectRetentionMs <= 0) return;
    this.retentionActive = true;
    this.retentionCredential = credential;
    this.retentionTimer = setTimeout(() => {
      this.clearRetention();
    }, this.disconnectRetentionMs);
    this.retentionTimer.unref();
  }

  private clearRetention(): void {
    this.retentionActive = false;
    this.retentionCredential = undefined;
    if (this.retentionTimer !== undefined) {
      clearTimeout(this.retentionTimer);
      this.retentionTimer = undefined;
    }
  }

  private dropClient(client: StreamClient, destroy: boolean, retain: boolean): void {
    if (!this.clients.delete(client)) return;
    client.cleanup();
    if (this.clients.size === 0) {
      if (this.heartbeatTimer !== undefined) {
        clearInterval(this.heartbeatTimer);
        this.heartbeatTimer = undefined;
      }
      if (retain && client.retainOnDisconnect && !this.closed) {
        this.startRetention(client.credential);
      }
    }
    if (destroy && !client.response.destroyed) {
      client.response.destroy();
    }
  }

  private reject(response: ServerResponse, status: number, message: string): void {
    if (response.destroyed || response.writableEnded || response.headersSent) return;
    response
      .writeHead(status, {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "no-store",
      })
      .end(message);
  }
}
