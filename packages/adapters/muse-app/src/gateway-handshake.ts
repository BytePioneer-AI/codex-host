// SPDX-License-Identifier: MIT
// WebSocket connection, Noise_XX handshake, and reconnect backoff helpers.

import http, { type ClientRequest, type IncomingMessage } from "node:http";
import https from "node:https";
import type { Duplex } from "node:stream";
import tls from "node:tls";

import type WebSocket from "ws";

import { MuseProtocolError, type MuseRiskGuard, sanitizeMuseDiagnostic } from "./errors.js";
import { NoiseXXInitiator, buildMuseHandshakeMsg1Payload, isOwnerRvChallenge } from "./noise.js";
import { NoiseTransport } from "./protobuf.js";

export const RECONNECT_MIN_DELAY_MS = 12_000;
export const RECONNECT_MAX_DELAY_MS = 5 * 60_000;

/** Exponential backoff between 12s and 5min with +/-20% jitter. */
export function computeReconnectDelayMs(
  attempt: number,
  random: () => number = Math.random,
): number {
  const cappedExponent = Math.min(Math.max(0, attempt), 10);
  const base = Math.min(RECONNECT_MIN_DELAY_MS * 2 ** cappedExponent, RECONNECT_MAX_DELAY_MS);
  const jitterFactor = 0.8 + random() * 0.4;
  return Math.round(base * jitterFactor);
}

function isProxyBypassed(hostname: string, noProxyRaw: string | undefined): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/gu, "");
  if (host === "localhost" || host === "127.0.0.1" || host === "::1") return true;
  if (!noProxyRaw?.trim()) return false;
  for (const rawEntry of noProxyRaw.split(",")) {
    const entry = rawEntry.trim().toLowerCase();
    if (!entry) continue;
    if (entry === "*") return true;
    const entryHost = entry.replace(/:\d+$/u, "").replace(/^\./u, "");
    if (!entryHost) continue;
    if (host === entryHost || host.endsWith(`.${entryHost}`)) return true;
  }
  return false;
}

class HttpConnectTunnelAgent extends https.Agent {
  readonly #proxy: URL;

  constructor(proxy: URL) {
    super();
    this.#proxy = proxy;
  }

  override createConnection(
    options: https.RequestOptions,
    callback?: (err: Error | null, stream: Duplex) => void,
  ): Duplex | null | undefined {
    const targetHost = String(options.host ?? options.hostname ?? "");
    const targetPort = Number(options.port) || 443;
    const authority = `${targetHost}:${targetPort}`;
    const headers: Record<string, string> = { Host: authority };
    if (this.#proxy.username || this.#proxy.password) {
      const credentials = `${decodeURIComponent(this.#proxy.username)}:${decodeURIComponent(this.#proxy.password)}`;
      headers["Proxy-Authorization"] = `Basic ${Buffer.from(credentials).toString("base64")}`;
    }
    const requester = this.#proxy.protocol === "https:" ? https.request : http.request;
    const defaultProxyPort = this.#proxy.protocol === "https:" ? 443 : 80;
    const req = requester({
      host: this.#proxy.hostname,
      port: Number(this.#proxy.port) || defaultProxyPort,
      method: "CONNECT",
      path: authority,
      headers,
    });
    req.once("connect", (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        callback?.(new Error(`Proxy CONNECT failed: HTTP ${res.statusCode ?? 0}`), socket);
        return;
      }
      const servername =
        typeof options.servername === "string" && options.servername
          ? options.servername
          : targetHost;
      const tlsSocket = tls.connect({ socket, servername });
      callback?.(null, tlsSocket);
    });
    req.once("error", (error) => {
      callback?.(error, undefined as unknown as Duplex);
    });
    req.end();
    return undefined;
  }
}

/**
 * Returns an HTTP CONNECT tunnel agent for `wss:` URLs when `HTTPS_PROXY` / `HTTP_PROXY`
 * is configured and the target host is not excluded by `NO_PROXY` (or loopback).
 */
export function createWebSocketProxyAgent(
  targetUrl: string,
  env: NodeJS.ProcessEnv = process.env,
): https.Agent | undefined {
  let parsedTarget: URL;
  try {
    parsedTarget = new URL(targetUrl);
  } catch {
    return undefined;
  }
  if (parsedTarget.protocol !== "wss:") return undefined;
  if (isProxyBypassed(parsedTarget.hostname, env.NO_PROXY ?? env.no_proxy)) return undefined;
  const proxyRaw = (
    env.HTTPS_PROXY ??
    env.https_proxy ??
    env.HTTP_PROXY ??
    env.http_proxy ??
    ""
  ).trim();
  if (!proxyRaw) return undefined;
  try {
    const parsedProxy = new URL(proxyRaw);
    if (parsedProxy.protocol !== "http:" && parsedProxy.protocol !== "https:") return undefined;
    return new HttpConnectTunnelAgent(parsedProxy);
  } catch {
    return undefined;
  }
}

export function rawDataToUint8Array(data: WebSocket.RawData): Uint8Array {
  if (Buffer.isBuffer(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (Array.isArray(data)) {
    const merged = Buffer.concat(data);
    return new Uint8Array(merged.buffer, merged.byteOffset, merged.byteLength);
  }
  return new Uint8Array(0);
}

export function waitForWebSocketOpen(
  ws: WebSocket,
  signal: AbortSignal,
  timeoutMs: number,
  riskGuard: MuseRiskGuard,
  onForceRefresh: () => void,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(
      () => finish(new MuseProtocolError("WebSocket open timeout", "timeout")),
      timeoutMs,
    );
    timer.unref();
    const finish = (error?: Error): void => {
      clearTimeout(timer);
      ws.off("open", onOpen);
      ws.off("unexpected-response", onUnexpected);
      ws.off("close", onClose);
      ws.off("error", onError);
      signal.removeEventListener("abort", onAbort);
      if (error) reject(error);
      else resolve();
    };
    const onOpen = () => finish();
    const onClose = () =>
      finish(new MuseProtocolError("WebSocket closed before opening", "handshake_failed"));
    const onError = (error: Error) =>
      finish(
        new MuseProtocolError(
          sanitizeMuseDiagnostic(`WebSocket error: ${error.message}`),
          "handshake_failed",
        ),
      );
    const onAbort = () => finish(new MuseProtocolError("Connection aborted", "closed"));
    const onUnexpected = (_req: ClientRequest, res: IncomingMessage) => {
      const status = res.statusCode ?? 0;
      if (status === 401 || status === 403) {
        onForceRefresh();
        const invalidated = riskGuard.recordAuthFailure(`wss: HTTP ${status}`);
        finish(
          new MuseProtocolError(`WebSocket rejected: HTTP ${status}`, "signed_out", {
            status,
            ...(invalidated ? { riskLevel: "needs_login" as const } : {}),
            retryable: !invalidated,
          }),
        );
        return;
      }
      finish(
        new MuseProtocolError(`WebSocket rejected: HTTP ${status}`, "handshake_failed", {
          status,
        }),
      );
    };
    ws.once("open", onOpen);
    ws.once("unexpected-response", onUnexpected);
    ws.once("close", onClose);
    ws.once("error", onError);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export function performMuseNoiseHandshake(
  ws: WebSocket,
  signal: AbortSignal,
  timeoutMs: number,
  onForceRefresh: () => void,
): Promise<NoiseTransport> {
  return new Promise<NoiseTransport>((resolve, reject) => {
    const initiator = new NoiseXXInitiator();
    const timer = setTimeout(
      () => fail(new MuseProtocolError("Noise_XX handshake timeout", "timeout")),
      timeoutMs,
    );
    timer.unref();
    const cleanup = (): void => {
      clearTimeout(timer);
      ws.off("message", onMessage);
      ws.off("close", onClose);
      ws.off("error", onError);
      signal.removeEventListener("abort", onAbort);
    };
    const fail = (error: Error): void => {
      cleanup();
      initiator.destroy();
      reject(error);
    };
    const onAbort = () => fail(new MuseProtocolError("Noise handshake aborted", "closed"));
    const onError = (error: Error) =>
      fail(new MuseProtocolError(`Noise socket error: ${error.message}`, "handshake_failed"));
    const onClose = (code: number, reason: Buffer) => {
      if (code === 4001 || code === 4003 || code === 1008) onForceRefresh();
      fail(
        new MuseProtocolError(
          `Noise socket closed during handshake (${code} ${reason.toString("utf8").slice(0, 80)})`,
          "handshake_failed",
        ),
      );
    };
    const onMessage = (raw: WebSocket.RawData, isBinary: boolean) => {
      if (!isBinary) {
        fail(new MuseProtocolError("Unexpected text frame during handshake", "handshake_failed"));
        return;
      }
      try {
        const msg2 = rawDataToUint8Array(raw);
        if (msg2.length > 65_535) throw new Error("Handshake message 2 too large");
        const payload2 = initiator.readMessage2(msg2);
        if (isOwnerRvChallenge(payload2)) {
          throw new MuseProtocolError(
            "This Meta Muse workspace uses a Confidential VM (CVM OwnerRvChallenge), which is not supported over pure protocol. Please use https://muse.ai in your browser.",
            "cvm_required",
            { retryable: false },
          );
        }
        const msg3 = initiator.writeMessage3(new Uint8Array(0));
        ws.send(msg3);
        const [sendCipher, recvCipher] = initiator.split();
        cleanup();
        initiator.destroy();
        resolve(new NoiseTransport(sendCipher, recvCipher));
      } catch (error) {
        fail(
          error instanceof MuseProtocolError
            ? error
            : new MuseProtocolError(
                error instanceof Error ? error.message : String(error),
                "handshake_failed",
              ),
        );
      }
    };

    ws.once("message", onMessage);
    ws.once("close", onClose);
    ws.once("error", onError);
    signal.addEventListener("abort", onAbort, { once: true });

    try {
      ws.send(initiator.writeMessage1(buildMuseHandshakeMsg1Payload()));
    } catch (error) {
      fail(
        new MuseProtocolError(
          error instanceof Error ? error.message : String(error),
          "handshake_failed",
        ),
      );
    }
  });
}
