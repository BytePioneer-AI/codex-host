// SPDX-License-Identifier: MIT
// WSS Noise_XX gateway client with serialized frame I/O, idle disconnect, heartbeat, and backoff.

import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";

import WebSocket from "ws";

import type { MuseControlPlane, MuseGatewayCredentials } from "./control-plane.js";
import { MuseProtocolError, sanitizeMuseDiagnostic } from "./errors.js";
import {
  RECONNECT_MAX_DELAY_MS,
  RECONNECT_MIN_DELAY_MS,
  computeReconnectDelayMs,
  createWebSocketProxyAgent,
  performMuseNoiseHandshake,
  rawDataToUint8Array,
  waitForWebSocketOpen,
} from "./gateway-handshake.js";
import { GatewayStreamManager, type MuseSubscriptionHandle } from "./gateway-streams.js";
import { MUSE_METHODS, buildGatewayRequest, type MuseMethodSpec } from "./methods.js";
import {
  NoisePayloadTooLargeError,
  type InboundNoiseFrame,
  type NoiseTransport,
  type ServiceName,
} from "./protobuf.js";

export {
  MUSE_METHODS,
  RECONNECT_MAX_DELAY_MS,
  RECONNECT_MIN_DELAY_MS,
  computeReconnectDelayMs,
  type MuseMethodSpec,
  type MuseSubscriptionHandle,
};

export const DEFAULT_NOISE_URL = "wss://hatch.metaaivm.com/v1/noise";
const APP_ID = "hatch-web";
export const DEFAULT_HANDSHAKE_TIMEOUT_MS = 10_000;
export const DEFAULT_HEARTBEAT_INTERVAL_MS = 20_000;
export const DEFAULT_HEARTBEAT_TIMEOUT_MS = 60_000;
export const DEFAULT_IDLE_TIMEOUT_MS = 10 * 60_000;

export type GatewayPhase =
  "idle" | "credentials" | "connecting" | "handshake" | "ready" | "reconnecting" | "error";

export interface MuseBinaryResponse {
  readonly status: number;
  readonly body: Uint8Array;
  readonly contentType?: string | undefined;
}

export interface MuseGatewayOptions {
  readonly controlPlane: MuseControlPlane;
  readonly noiseUrl?: string | undefined;
  readonly origin?: string | undefined;
  readonly userAgent?: string | undefined;
  readonly handshakeTimeoutMs?: number | undefined;
  readonly heartbeatIntervalMs?: number | undefined;
  readonly heartbeatTimeoutMs?: number | undefined;
  readonly idleTimeoutMs?: number | undefined;
  readonly autoReconnect?: boolean | undefined;
  readonly random?: (() => number) | undefined;
}

export class MuseNativeGateway extends EventEmitter {
  readonly #cp: MuseControlPlane;
  readonly #noiseUrl: string;
  readonly #origin: string;
  readonly #userAgent: string;
  readonly #handshakeTimeoutMs: number;
  readonly #heartbeatIntervalMs: number;
  readonly #heartbeatTimeoutMs: number;
  readonly #idleTimeoutMs: number;
  readonly #autoReconnect: boolean;
  readonly #random: () => number;
  readonly #streams: GatewayStreamManager;

  #ws: WebSocket | null = null;
  #transport: NoiseTransport | null = null;
  #connecting: Promise<void> | null = null;
  #connectionAbort = new AbortController();
  // Strict per-connection serial queues prevent concurrent cipher/frame races (`BAD_DECRYPT`).
  #writeQueue: Promise<void> = Promise.resolve();
  #readQueue: Promise<void> = Promise.resolve();

  #heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  #heartbeatInFlight: Promise<unknown> | null = null;
  #lastActivityAt = Date.now();
  #lastInboundAt = Date.now();
  #activeTurnCount = 0;
  #idleTimer: ReturnType<typeof setTimeout> | null = null;
  #reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  #reconnectAttempt = 0;
  #forceRefreshCreds = false;
  #closed = false;

  phase: GatewayPhase = "idle";

  constructor(options: MuseGatewayOptions) {
    super();
    this.#cp = options.controlPlane;
    this.#noiseUrl = options.noiseUrl ?? DEFAULT_NOISE_URL;
    this.#origin = options.origin ?? "https://muse.ai";
    this.#userAgent =
      options.userAgent ??
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36";
    this.#handshakeTimeoutMs = options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
    this.#heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
    this.#heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? DEFAULT_HEARTBEAT_TIMEOUT_MS;
    this.#idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    this.#autoReconnect = options.autoReconnect ?? true;
    this.#random = options.random ?? Math.random;
    this.#streams = new GatewayStreamManager({
      riskGuard: this.#cp.riskGuard,
      onForceRefresh: () => {
        this.#forceRefreshCreds = true;
      },
      sendReset: (service, streamId, reason) => this.#sendReset(service, streamId, reason),
    });
  }

  isReady(): boolean {
    return (
      this.phase === "ready" &&
      this.#transport !== null &&
      !this.#transport.isDead() &&
      this.#ws?.readyState === WebSocket.OPEN
    );
  }

  touchActivity(): void {
    this.#lastActivityAt = Date.now();
    this.#armIdleTimer();
  }

  /**
   * Marks an active Turn on this gateway so idle disconnect pauses until it finishes.
   * Returns an idempotent release callback.
   */
  beginActiveTurn(): () => void {
    this.#activeTurnCount += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#activeTurnCount = Math.max(0, this.#activeTurnCount - 1);
      if (this.#activeTurnCount === 0 && !this.#closed) {
        this.touchActivity();
      }
    };
  }

  #setPhase(next: GatewayPhase): void {
    if (this.phase === next) return;
    this.phase = next;
    this.emit("phase", next);
  }

  async connect(signal?: AbortSignal): Promise<void> {
    if (this.#closed) throw new MuseProtocolError("Muse gateway is closed", "closed");
    if (this.isReady()) return;
    if (this.#connecting) return this.#awaitWithSignal(this.#connecting, signal);
    this.#clearReconnectTimer();
    const generationSignal = this.#connectionAbort.signal;
    const task = this.#doConnect(generationSignal).finally(() => {
      if (this.#connecting === task) this.#connecting = null;
    });
    this.#connecting = task;
    return this.#awaitWithSignal(task, signal);
  }

  #awaitWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
    if (!signal) return promise;
    signal.throwIfAborted();
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => reject(signal.reason ?? new Error("Aborted"));
      signal.addEventListener("abort", onAbort, { once: true });
      promise.then(
        (v) => {
          signal.removeEventListener("abort", onAbort);
          resolve(v);
        },
        (e) => {
          signal.removeEventListener("abort", onAbort);
          reject(e);
        },
      );
    });
  }

  async #doConnect(signal: AbortSignal): Promise<void> {
    this.#setPhase("credentials");
    signal.throwIfAborted();
    let creds: MuseGatewayCredentials;
    try {
      creds = await this.#cp.fetchGatewayCredentials({
        forceRefresh: this.#forceRefreshCreds,
        signal,
      });
      this.#forceRefreshCreds = false;
    } catch (error) {
      this.#setPhase("error");
      throw error;
    }
    signal.throwIfAborted();

    this.#setPhase("connecting");
    const params = new URLSearchParams({
      vm_id: creds.vmId,
      auth_token: creds.authToken,
      app_id: APP_ID,
      request_id: randomUUID(),
    });
    if (creds.notaryToken) params.set("notary_token", creds.notaryToken);
    const separator = this.#noiseUrl.includes("?") ? "&" : "?";
    const fullUrl = `${this.#noiseUrl}${separator}${params.toString()}`;
    const proxyAgent = createWebSocketProxyAgent(fullUrl);
    const ws = new WebSocket(fullUrl, {
      ...(proxyAgent ? { agent: proxyAgent } : {}),
      headers: { Origin: this.#origin, "User-Agent": this.#userAgent },
      perMessageDeflate: false,
    });
    ws.binaryType = "nodebuffer";
    this.#ws = ws;
    ws.on("error", () => undefined);

    try {
      const markRefresh = () => {
        this.#forceRefreshCreds = true;
      };
      await waitForWebSocketOpen(
        ws,
        signal,
        this.#handshakeTimeoutMs,
        this.#cp.riskGuard,
        markRefresh,
      );
      signal.throwIfAborted();
      this.#setPhase("handshake");
      this.#transport = await performMuseNoiseHandshake(
        ws,
        signal,
        this.#handshakeTimeoutMs,
        markRefresh,
      );
      signal.throwIfAborted();
    } catch (error) {
      ws.terminate();
      if (this.#ws === ws) this.#ws = null;
      this.#setPhase("error");
      throw error;
    }

    this.#writeQueue = Promise.resolve();
    this.#readQueue = Promise.resolve();
    ws.on("message", (data: WebSocket.RawData, isBinary: boolean) => {
      const bytes = rawDataToUint8Array(data);
      this.#readQueue = this.#readQueue
        .then(() => this.#handleInbound(ws, bytes, isBinary))
        .catch(() => undefined);
    });
    ws.on("close", (code: number, reason: Buffer) => {
      this.#handleSocketClose(ws, code, reason.toString("utf8"));
    });

    this.#reconnectAttempt = 0;
    this.#lastInboundAt = Date.now();
    this.#lastActivityAt = Date.now();
    this.#startHeartbeat(signal);
    this.#armIdleTimer();
    this.#setPhase("ready");
  }

  #handleInbound(ws: WebSocket, bytes: Uint8Array, isBinary: boolean): void {
    if (ws !== this.#ws || !this.#transport) return;
    if (!isBinary) {
      this.#hardClose(4004, "plaintext frame");
      return;
    }
    let frame: InboundNoiseFrame | null;
    try {
      frame = this.#transport.decrypt(bytes);
    } catch {
      this.#hardClose(4004, "decrypt failed");
      return;
    }
    if (!frame) return;
    this.#lastInboundAt = Date.now();
    this.#streams.handleFrame(frame);
  }

  #enqueueSend(
    service: ServiceName,
    verb: string,
    requestPath: string,
    body: Uint8Array,
    registerStream: (streamId: bigint) => void,
  ): Promise<bigint> {
    const task = this.#writeQueue.then(() => {
      if (!this.#transport || !this.#ws || this.#ws.readyState !== WebSocket.OPEN) {
        throw new MuseProtocolError("Muse gateway is not connected", "closed");
      }
      const headers: Array<[string, string]> = [];
      if (verb !== "GET" && body.length > 0) headers.push(["Content-Type", "application/json"]);
      headers.push(
        ["x-request-id", randomUUID()],
        ["x-app-id", APP_ID],
        ["Accept-Language", "en-US"],
      );
      try {
        const encrypted = this.#transport.encryptRequest({
          service,
          verb,
          path: requestPath,
          headers,
          body,
        });
        registerStream(encrypted.streamId);
        for (const frame of encrypted.frames) this.#ws.send(frame);
        return encrypted.streamId;
      } catch (error) {
        if (error instanceof NoisePayloadTooLargeError) {
          throw new MuseProtocolError(error.message, "payload_too_large");
        }
        this.#hardClose(4005, "encrypt failed");
        throw new MuseProtocolError(
          `Encrypt failed: ${error instanceof Error ? error.message : String(error)}`,
          "closed",
        );
      }
    });
    this.#writeQueue = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }

  #sendReset(service: ServiceName, streamId: bigint, reason: string): void {
    this.#writeQueue = this.#writeQueue
      .then(() => {
        if (!this.#transport || !this.#ws || this.#ws.readyState !== WebSocket.OPEN) return;
        for (const frame of this.#transport.encryptReset(service, streamId, reason)) {
          this.#ws.send(frame);
        }
      })
      .catch(() => this.#hardClose(4005, "reset send failed"));
  }

  async #sendUnaryRequest(
    method: string,
    params: Record<string, unknown>,
    options:
      | {
          timeoutMs?: number | undefined;
          signal?: AbortSignal | undefined;
          service?: ServiceName | undefined;
        }
      | undefined,
    defaultTimeoutMs: number,
    rejectSubscription: boolean,
  ) {
    if (method !== "connection.ping") this.touchActivity();
    await this.connect(options?.signal);
    const built = buildGatewayRequest(method, params, options?.service);
    if (rejectSubscription && built.spec.subscription) {
      throw new MuseProtocolError(`${method} requires subscribe()`, "unknown_method");
    }
    return this.#streams.createUnaryStream(
      method,
      built,
      options?.timeoutMs ?? built.spec.requestTimeoutMs ?? defaultTimeoutMs,
      (s, v, p, b, r) => this.#enqueueSend(s, v, p, b, r),
      options?.signal,
    );
  }

  async request(
    method: string,
    params: Record<string, unknown> = {},
    options?: {
      timeoutMs?: number | undefined;
      signal?: AbortSignal | undefined;
      service?: ServiceName | undefined;
    },
  ): Promise<unknown> {
    const res = await this.#sendUnaryRequest(method, params, options, 30_000, true);
    if (res.status < 200 || res.status >= 300) {
      const detail = sanitizeMuseDiagnostic(new TextDecoder().decode(res.body)).slice(0, 200);
      throw new MuseProtocolError(`${method}: HTTP ${res.status} ${detail}`.trim(), "http", {
        status: res.status,
      });
    }
    const text = new TextDecoder().decode(res.body);
    if (!text.trim()) return null;
    try {
      return JSON.parse(text) as unknown;
    } catch {
      return text;
    }
  }

  async requestBinary(
    method: string,
    params: Record<string, unknown> = {},
    options?: {
      timeoutMs?: number | undefined;
      signal?: AbortSignal | undefined;
      service?: ServiceName | undefined;
    },
  ): Promise<MuseBinaryResponse> {
    const res = await this.#sendUnaryRequest(method, params, options, 60_000, false);
    if (res.status < 200 || res.status >= 300) {
      throw new MuseProtocolError(`${method}: HTTP ${res.status}`, "http", { status: res.status });
    }
    const contentType = res.headers.find(([k]) => k.toLowerCase() === "content-type")?.[1];
    return { status: res.status, body: res.body, ...(contentType ? { contentType } : {}) };
  }

  async subscribe(
    method: string,
    params: Record<string, unknown>,
    onEvent: (event: Record<string, unknown>) => void,
    options?: { signal?: AbortSignal | undefined; timeoutMs?: number | undefined },
  ): Promise<MuseSubscriptionHandle> {
    this.touchActivity();
    await this.connect(options?.signal);
    const built = buildGatewayRequest(method, params);
    return this.#streams.createSubscriptionStream(
      method,
      built,
      options?.timeoutMs ?? built.spec.requestTimeoutMs ?? 30_000,
      (event) => {
        this.#lastActivityAt = Date.now();
        onEvent(event);
      },
      (s, v, p, b, r) => this.#enqueueSend(s, v, p, b, r),
    );
  }

  #startHeartbeat(signal: AbortSignal): void {
    if (this.#heartbeatTimer) clearInterval(this.#heartbeatTimer);
    this.#heartbeatTimer = null;
    this.#heartbeatInFlight = null;
    if (this.#heartbeatIntervalMs <= 0) return;
    this.#heartbeatTimer = setInterval(() => {
      if (signal.aborted || !this.isReady()) return;
      const silentMs = Date.now() - this.#lastInboundAt;
      if (silentMs >= this.#heartbeatTimeoutMs) {
        this.#hardClose(4002, "heartbeat timeout");
        return;
      }
      if (this.#heartbeatInFlight) return;
      const timeoutMs = Math.max(
        50,
        Math.min(this.#heartbeatIntervalMs, this.#heartbeatTimeoutMs - silentMs),
      );
      const ping = this.request("connection.ping", { presence: "visible" }, { timeoutMs })
        .catch(() => {
          if (!signal.aborted && Date.now() - this.#lastInboundAt >= this.#heartbeatTimeoutMs) {
            this.#hardClose(4002, "heartbeat timeout");
          }
        })
        .finally(() => {
          if (this.#heartbeatInFlight === ping) this.#heartbeatInFlight = null;
        });
      this.#heartbeatInFlight = ping;
    }, this.#heartbeatIntervalMs);
    this.#heartbeatTimer.unref();
  }

  #armIdleTimer(): void {
    if (this.#idleTimer) clearTimeout(this.#idleTimer);
    this.#idleTimer = null;
    if (this.#idleTimeoutMs <= 0 || this.#closed) return;
    this.#idleTimer = setTimeout(() => {
      this.#idleTimer = null;
      if (this.#closed || !this.isReady()) return;
      if (this.#activeTurnCount > 0) {
        this.#armIdleTimer();
        return;
      }
      if (Date.now() - this.#lastActivityAt >= this.#idleTimeoutMs) this.goIdle();
      else this.#armIdleTimer();
    }, this.#idleTimeoutMs);
    this.#idleTimer.unref();
  }

  #clearReconnectTimer(): void {
    if (this.#reconnectTimer) clearTimeout(this.#reconnectTimer);
    this.#reconnectTimer = null;
  }

  #hardClose(code: number, reason: string): void {
    if (this.#ws) this.#handleSocketClose(this.#ws, code, reason);
  }

  #handleSocketClose(ws: WebSocket, code: number, reason: string): void {
    if (ws !== this.#ws) return;
    if (code === 4001 || code === 4003 || code === 1008) this.#forceRefreshCreds = true;
    const error = new MuseProtocolError(
      `Gateway closed (${code}${reason ? ` ${reason.slice(0, 80)}` : ""})`,
      "closed",
    );
    this.#disconnect(error, this.#autoReconnect ? "reconnecting" : "idle");
    if (this.#autoReconnect && !this.#closed) this.#scheduleReconnect();
  }

  #scheduleReconnect(): void {
    if (this.#reconnectTimer || this.#closed || this.#cp.riskGuard.riskState) return;
    const waitMs = computeReconnectDelayMs(this.#reconnectAttempt++, this.#random);
    const generation = this.#connectionAbort.signal;
    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = null;
      if (generation.aborted || this.#closed) return;
      this.connect().catch((error) => {
        if (generation.aborted || this.#closed) return;
        if (
          error instanceof MuseProtocolError &&
          (error.code === "cvm_required" ||
            error.code === "anomaly" ||
            error.code === "checkpoint" ||
            (error.code === "signed_out" && !error.retryable))
        ) {
          return;
        }
        this.#scheduleReconnect();
      });
    }, waitMs);
    this.#reconnectTimer.unref();
  }

  #disconnect(error: MuseProtocolError, nextPhase: "idle" | "reconnecting"): void {
    const ws = this.#ws;
    const transport = this.#transport;
    this.#ws = null;
    this.#transport = null;
    this.#connecting = null;
    const previousAbort = this.#connectionAbort;
    this.#connectionAbort = new AbortController();
    previousAbort.abort(error);
    if (this.#heartbeatTimer) clearInterval(this.#heartbeatTimer);
    if (this.#idleTimer) clearTimeout(this.#idleTimer);
    if (this.#reconnectTimer) clearTimeout(this.#reconnectTimer);
    this.#heartbeatTimer = null;
    this.#heartbeatInFlight = null;
    this.#idleTimer = null;
    this.#reconnectTimer = null;
    this.#streams.failAll(error);
    transport?.destroy();
    try {
      ws?.terminate();
    } catch {
      // Ignore already-closed sockets.
    }
    this.#setPhase(nextPhase);
  }

  goIdle(): void {
    if (this.#closed) return;
    if (!this.#ws && !this.#connecting && this.phase === "idle") return;
    this.#disconnect(new MuseProtocolError("Gateway entered idle state", "closed"), "idle");
    this.emit("idle");
  }

  simulateDrop(): void {
    this.#ws?.terminate();
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#disconnect(new MuseProtocolError("Gateway closed", "closed"), "idle");
    this.removeAllListeners();
  }
}
