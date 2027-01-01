// SPDX-License-Identifier: LGPL-3.0-only
// Celsius real-time WebSocket client for Calpico room events, with 25s ping,
// exponential backoff, and immediate 401/403 circuit-breaking.

import type { ClientRequest, IncomingMessage } from "node:http";

import WebSocket from "ws";

import type { CodexReadOnlyAuthProvider } from "./auth.js";
import {
  normalizeCalpicoRoomMessage,
  type CalpicoClient,
  type CalpicoRoomMessage,
} from "./calpico-client.js";
import { OpenAiDotsError, isDotsAuthError, sanitizeDotsDiagnostic } from "./errors.js";
import {
  DEFAULT_CHATGPT_ORIGIN,
  buildDotsUserAgent,
  createWebSocketProxyAgent,
} from "./transport.js";

export const DEFAULT_CELSIUS_PING_INTERVAL_MS = 25_000;
export const DEFAULT_CELSIUS_RECONNECT_MIN_MS = 1_000;
export const DEFAULT_CELSIUS_RECONNECT_MAX_MS = 30_000;
const DEFAULT_CONNECT_TIMEOUT_MS = 15_000;

export interface CelsiusRoomEvent {
  readonly kind: "message" | "activity";
  readonly roomId?: string | undefined;
  readonly message?: CalpicoRoomMessage | undefined;
  readonly raw: Record<string, unknown>;
}

export interface CelsiusClientOptions {
  readonly auth: CodexReadOnlyAuthProvider;
  readonly calpico: CalpicoClient;
  readonly roomId: string;
  readonly origin?: string | undefined;
  readonly environment?: Readonly<Record<string, string | undefined>> | undefined;
  readonly pingIntervalMs?: number | undefined;
  readonly reconnectMinMs?: number | undefined;
  readonly reconnectMaxMs?: number | undefined;
  readonly connectTimeoutMs?: number | undefined;
  readonly now?: (() => Date) | undefined;
  readonly random?: (() => number) | undefined;
  readonly onEvent?: ((event: CelsiusRoomEvent) => void) | undefined;
  readonly onAuthFailure?: ((error: OpenAiDotsError) => void) | undefined;
  readonly onStatusChange?: ((connected: boolean) => void) | undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function rawDataToString(data: WebSocket.RawData): string {
  if (typeof data === "string") return data;
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8");
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
  return String(data);
}

export function extractCelsiusRoomEvents(rawPayload: unknown): CelsiusRoomEvent[] {
  const frames = Array.isArray(rawPayload) ? rawPayload : [rawPayload];
  const events: CelsiusRoomEvent[] = [];

  for (const frame of frames) {
    if (!isRecord(frame)) continue;
    const type = typeof frame.type === "string" ? frame.type.toLowerCase() : "";
    if (type === "pong" || type === "ack" || type === "error") continue;

    const payload = isRecord(frame.data)
      ? frame.data
      : isRecord(frame.payload)
        ? frame.payload
        : frame;

    const roomId =
      typeof payload.room_id === "string"
        ? payload.room_id
        : typeof frame.room_id === "string"
          ? frame.room_id
          : typeof frame.topic === "string" && frame.topic.startsWith("calpico-room-live:")
            ? frame.topic.slice("calpico-room-live:".length)
            : undefined;

    const candidateMessage = isRecord(payload.message)
      ? payload.message
      : isRecord(frame.message)
        ? frame.message
        : payload;
    const normalized = normalizeCalpicoRoomMessage(candidateMessage);
    if (normalized && !normalized.deletedAt) {
      events.push({
        kind: "message",
        ...(roomId ? { roomId } : {}),
        message: normalized,
        raw: frame,
      });
    } else if (
      roomId ||
      type.includes("calpico") ||
      type.includes("message") ||
      type.includes("room")
    ) {
      events.push({
        kind: "activity",
        ...(roomId ? { roomId } : {}),
        raw: frame,
      });
    }
  }

  return events;
}

export class CelsiusClient {
  readonly #auth: CodexReadOnlyAuthProvider;
  readonly #calpico: CalpicoClient;
  readonly #roomId: string;
  readonly #origin: string;
  readonly #environment: Readonly<Record<string, string | undefined>>;
  readonly #pingIntervalMs: number;
  readonly #reconnectMinMs: number;
  readonly #reconnectMaxMs: number;
  readonly #connectTimeoutMs: number;
  readonly #now: () => Date;
  readonly #random: () => number;
  readonly #onEvent?: ((event: CelsiusRoomEvent) => void) | undefined;
  readonly #onAuthFailure?: ((error: OpenAiDotsError) => void) | undefined;
  readonly #onStatusChange?: ((connected: boolean) => void) | undefined;

  #ws: WebSocket | null = null;
  #pingTimer: ReturnType<typeof setInterval> | null = null;
  #reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  #connectAbort: AbortController | null = null;
  #started = false;
  #closed = false;
  #circuitBroken = false;
  #connected = false;
  #reconnectAttempt = 0;
  #commandId = 1;
  #lastEventAtMs = 0;
  #lastToken: string | undefined;

  constructor(options: CelsiusClientOptions) {
    this.#auth = options.auth;
    this.#calpico = options.calpico;
    this.#roomId = options.roomId;
    this.#origin = options.origin ?? DEFAULT_CHATGPT_ORIGIN;
    this.#environment = options.environment ?? process.env;
    this.#pingIntervalMs = options.pingIntervalMs ?? DEFAULT_CELSIUS_PING_INTERVAL_MS;
    this.#reconnectMinMs = options.reconnectMinMs ?? DEFAULT_CELSIUS_RECONNECT_MIN_MS;
    this.#reconnectMaxMs = options.reconnectMaxMs ?? DEFAULT_CELSIUS_RECONNECT_MAX_MS;
    this.#connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    this.#now = options.now ?? (() => new Date());
    this.#random = options.random ?? Math.random;
    this.#onEvent = options.onEvent;
    this.#onAuthFailure = options.onAuthFailure;
    this.#onStatusChange = options.onStatusChange;
  }

  get isConnected(): boolean {
    return this.#connected && !this.#closed && !this.#circuitBroken;
  }

  get isCircuitBroken(): boolean {
    return this.#circuitBroken;
  }

  get lastEventAtMs(): number {
    return this.#lastEventAtMs;
  }

  start(): void {
    if (this.#started || this.#closed || this.#circuitBroken) return;
    this.#started = true;
    void this.#connectLoop();
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#stopTimers();
    this.#connectAbort?.abort();
    this.#connectAbort = null;
    this.#closeSocket();
    this.#setConnected(false);
  }

  async #connectLoop(): Promise<void> {
    if (this.#closed || this.#circuitBroken) return;
    this.#connectAbort?.abort();
    const abort = new AbortController();
    this.#connectAbort = abort;

    try {
      const { websocketUrl, credential } = await this.#calpico.fetchCelsiusWsUrl({
        signal: abort.signal,
      });
      if (this.#closed || this.#circuitBroken || abort.signal.aborted) return;

      this.#lastToken = credential.accessToken;
      await this.#openSocket(
        websocketUrl,
        credential.accessToken,
        credential.accountId,
        abort.signal,
      );
    } catch (error) {
      if (this.#closed || abort.signal.aborted) return;
      if (
        isDotsAuthError(error) ||
        (error instanceof OpenAiDotsError && (error.status === 401 || error.status === 403))
      ) {
        const authError =
          error instanceof OpenAiDotsError
            ? error
            : new OpenAiDotsError("Celsius WebSocket authentication failed", "auth_unauthorized", {
                status: 401,
                retryable: false,
                cause: error,
              });
        this.#tripCircuitBreaker(authError);
        return;
      }
      this.#scheduleReconnect();
    }
  }

  async #openSocket(
    websocketUrl: string,
    accessToken: string,
    accountId: string,
    signal: AbortSignal,
  ): Promise<void> {
    const agent = createWebSocketProxyAgent(websocketUrl, this.#environment);
    const ws = new WebSocket(websocketUrl, {
      ...(agent ? { agent } : {}),
      headers: {
        Origin: this.#origin,
        Authorization: `Bearer ${accessToken}`,
        "ChatGPT-Account-Id": accountId,
        "User-Agent": buildDotsUserAgent(),
      },
    });

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const done = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        ws.off("open", onOpen);
        ws.off("unexpected-response", onUnexpected);
        ws.off("error", onError);
        ws.off("close", onClose);
        signal.removeEventListener("abort", onAbort);
        if (err) {
          try {
            ws.terminate();
          } catch {
            // Ignore cleanup failure.
          }
          reject(err);
        } else {
          resolve();
        }
      };

      const timer = setTimeout(() => {
        done(new OpenAiDotsError("Celsius WebSocket connect timed out", "timeout"));
      }, this.#connectTimeoutMs);
      timer.unref?.();

      const onAbort = () =>
        done(new OpenAiDotsError("Celsius connect aborted", "closed", { retryable: false }));
      const onOpen = () => done();
      const onUnexpected = (_req: ClientRequest, res: IncomingMessage) => {
        const status = res.statusCode ?? 0;
        if (status === 401 || status === 403) {
          done(
            new OpenAiDotsError(
              `Celsius WebSocket rejected credentials (HTTP ${status})`,
              status === 401 ? "auth_unauthorized" : "dots_unavailable",
              { status, retryable: false },
            ),
          );
          return;
        }
        done(
          new OpenAiDotsError(`Celsius WebSocket rejected (HTTP ${status})`, "http", { status }),
        );
      };
      const onError = (error: Error) => {
        done(
          new OpenAiDotsError(
            sanitizeDotsDiagnostic(`Celsius WebSocket error: ${error.message}`, [accessToken]),
            "network",
            { cause: error },
          ),
        );
      };
      const onClose = (code: number) => {
        done(new OpenAiDotsError(`Celsius WebSocket closed before open (${code})`, "network"));
      };

      if (signal.aborted) {
        onAbort();
        return;
      }
      ws.once("open", onOpen);
      ws.once("unexpected-response", onUnexpected);
      ws.once("error", onError);
      ws.once("close", onClose);
      signal.addEventListener("abort", onAbort, { once: true });
    });

    if (this.#closed || this.#circuitBroken || signal.aborted) {
      try {
        ws.close();
      } catch {
        // Ignore cleanup failure.
      }
      return;
    }

    this.#ws = ws;
    this.#reconnectAttempt = 0;
    this.#lastEventAtMs = this.#now().getTime();
    this.#setConnected(true);
    this.#sendSubscriptions(ws);
    this.#startPingTimer(ws);

    ws.on("message", (raw) => this.#onMessage(raw));
    ws.on("pong", () => {
      this.#lastEventAtMs = this.#now().getTime();
    });
    ws.on("close", (code) => {
      if (this.#ws !== ws) return;
      this.#stopPingTimer();
      this.#ws = null;
      this.#setConnected(false);
      if (this.#closed || this.#circuitBroken) return;
      if (code === 4001 || code === 4003 || code === 1008) {
        void this.#handleCloseAuthFailure(accessToken, code);
        return;
      }
      this.#scheduleReconnect();
    });
    ws.on("error", () => {
      // Close event handles teardown and reconnect.
    });
  }

  async #handleCloseAuthFailure(rejectedToken: string, code: number): Promise<void> {
    const reloaded = await this.#auth.reloadAfterUnauthorized(rejectedToken);
    if (this.#closed || this.#circuitBroken) return;
    if (reloaded) {
      this.#scheduleReconnect();
      return;
    }
    this.#tripCircuitBreaker(
      new OpenAiDotsError(
        `Celsius WebSocket closed with auth error (${code}). Sign in to Codex to refresh your session.`,
        "auth_unauthorized",
        { status: 401, retryable: false },
      ),
    );
  }

  #sendSubscriptions(ws: WebSocket): void {
    if (ws.readyState !== WebSocket.OPEN) return;
    const topics = ["calpico-chatgpt-messaging", `calpico-room-live:${this.#roomId}`];
    try {
      ws.send(
        JSON.stringify(
          topics.map((topic) => ({
            id: this.#commandId++,
            type: "subscribe",
            topic,
          })),
        ),
      );
    } catch {
      // Ignore write failures; close handler triggers reconnect.
    }
  }

  #onMessage(raw: WebSocket.RawData): void {
    this.#lastEventAtMs = this.#now().getTime();
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawDataToString(raw));
    } catch {
      return;
    }
    const events = extractCelsiusRoomEvents(parsed);
    for (const event of events) {
      if (event.roomId && event.roomId !== this.#roomId) continue;
      try {
        this.#onEvent?.(event);
      } catch {
        // Isolate listener errors.
      }
    }
  }

  #startPingTimer(ws: WebSocket): void {
    this.#stopPingTimer();
    if (this.#pingIntervalMs <= 0) return;
    this.#pingTimer = setInterval(() => {
      if (this.#ws !== ws || ws.readyState !== WebSocket.OPEN) return;
      try {
        ws.ping();
      } catch {
        // Ignore ping errors; close handler will reconnect.
      }
    }, this.#pingIntervalMs);
    this.#pingTimer.unref?.();
  }

  #stopPingTimer(): void {
    if (this.#pingTimer) {
      clearInterval(this.#pingTimer);
      this.#pingTimer = null;
    }
  }

  #stopTimers(): void {
    this.#stopPingTimer();
    if (this.#reconnectTimer) {
      clearTimeout(this.#reconnectTimer);
      this.#reconnectTimer = null;
    }
  }

  #closeSocket(): void {
    const ws = this.#ws;
    this.#ws = null;
    if (!ws) return;
    ws.removeAllListeners();
    try {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.close();
      }
    } catch {
      // Ignore cleanup failure.
    }
  }

  #scheduleReconnect(): void {
    if (this.#closed || this.#circuitBroken || this.#reconnectTimer) return;
    const exponent = Math.min(this.#reconnectAttempt, 8);
    this.#reconnectAttempt += 1;
    const base = Math.min(this.#reconnectMinMs * 2 ** exponent, this.#reconnectMaxMs);
    const jitter = 0.8 + this.#random() * 0.4;
    const delayMs = Math.max(50, Math.round(base * jitter));
    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = null;
      void this.#connectLoop();
    }, delayMs);
    this.#reconnectTimer.unref?.();
  }

  #tripCircuitBreaker(error: OpenAiDotsError): void {
    if (this.#circuitBroken) return;
    this.#circuitBroken = true;
    this.#stopTimers();
    this.#closeSocket();
    this.#setConnected(false);
    try {
      this.#onAuthFailure?.(error);
    } catch {
      // Isolate listener errors.
    }
  }

  #setConnected(connected: boolean): void {
    if (this.#connected === connected) return;
    this.#connected = connected;
    try {
      this.#onStatusChange?.(connected);
    } catch {
      // Isolate listener errors.
    }
  }
}
