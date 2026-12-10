import { sign } from "node:crypto";
import { WebSocket, type RawData } from "ws";
import type { relayIdentity } from "../remote-relay/identity.ts";
import { attachRelayV2Bridge, type RelayV2BridgeHandle } from "./bridge.ts";
import { completeServerHandshake, RELAY_V2_MAX_FRAME_BYTES } from "./crypto.ts";
import { buildRelayV2WsUrl, createRelayV2WsOptions } from "./links.ts";

const CHALLENGE_TIMEOUT_MS = 10_000;
const REGISTER_TIMEOUT_MS = 10_000;
const CLIENT_HELLO_TIMEOUT_MS = 15_000;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 25_000;
const INITIAL_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 10_000;
const DEFAULT_MAX_ACTIVE_PAIRS = 32;

const CLOSE_UNAUTHORIZED = 4401;
const CLOSE_REPLACED = 4409;

export type RelayV2ConnectingReason = "unreachable" | "draining";
export type RelayV2StopReason = "unauthorized" | "replaced" | "unsupported-version";

export interface RelayV2RegisteredInfo {
  hostId: string;
  heartbeatIntervalMs: number;
}

export interface ConnectRelayV2Options {
  relayUrl: string;
  identity: ReturnType<typeof relayIdentity>;
  accessKey?: string | undefined;
  pin?: string | undefined;
  appVersion: string;
  region?: string | undefined;
  peerId?: string | undefined;
  localPort: () => number | undefined;
  getPskCandidates: () => readonly string[];
  connecting(reason?: RelayV2ConnectingReason): void;
  registered(info: RelayV2RegisteredInfo): void;
  stopped(reason: RelayV2StopReason): void;
  heartbeatTimeoutMs?: number | undefined;
  maxActivePairs?: number | undefined;
}

export interface RelayV2ClientHandle {
  close(): void;
  revokeInvalidSessions(): void;
}

function rawDataToBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

export function buildRelayV2RegisterSignBytes(hostId: string, nonce: string): Buffer {
  return Buffer.from(`codexhost-relay-v2\nregister\n${hostId}\n${nonce}`, "utf8");
}

/**
 * Connects this computer to a Relay v2 server (`/v2/host`), authenticates with its Ed25519
 * identity, accepts paired `/v2/accept/{hostId}/{pairToken}` sockets, performs 1-RTT E2EE
 * handshakes, and bridges each authenticated session to the local HTTP/WS server.
 */
export function connectRelayV2(options: ConnectRelayV2Options): RelayV2ClientHandle {
  const hostWsUrl = buildRelayV2WsUrl(options.relayUrl, "/v2/host");
  const maxActivePairs = options.maxActivePairs ?? DEFAULT_MAX_ACTIVE_PAIRS;
  const activeBridges = new Set<RelayV2BridgeHandle>();
  const pendingAccepts = new Set<WebSocket>();

  let closed = false;
  let backoff = INITIAL_BACKOFF_MS;
  let retryTimer: NodeJS.Timeout | undefined;
  let disposeAttempt: (() => void) | undefined;

  const openAcceptSocket = (pairToken: string): void => {
    if (closed) return;
    if (activeBridges.size + pendingAccepts.size >= maxActivePairs) return;

    const acceptUrl = buildRelayV2WsUrl(
      options.relayUrl,
      `/v2/accept/${encodeURIComponent(options.identity.id)}/${encodeURIComponent(pairToken)}`,
    );
    const acceptWs = new WebSocket(
      acceptUrl,
      createRelayV2WsOptions(acceptUrl, {
        pin: options.pin,
        maxPayload: RELAY_V2_MAX_FRAME_BYTES,
      }),
    );
    pendingAccepts.add(acceptWs);

    let handshakeDone = false;
    const handshakeTimer = setTimeout(() => {
      if (handshakeDone) return;
      handshakeDone = true;
      pendingAccepts.delete(acceptWs);
      acceptWs.terminate();
    }, CLIENT_HELLO_TIMEOUT_MS);
    handshakeTimer.unref();

    const finishHandshakeCleanup = (): void => {
      clearTimeout(handshakeTimer);
      pendingAccepts.delete(acceptWs);
    };

    acceptWs.once("close", () => {
      if (!handshakeDone) {
        handshakeDone = true;
        finishHandshakeCleanup();
      }
    });
    acceptWs.on("error", () => {
      if (!handshakeDone) {
        handshakeDone = true;
        finishHandshakeCleanup();
      }
    });

    const onHandshakeMessage = (data: RawData, isBinary: boolean): void => {
      if (handshakeDone || closed) return;
      if (!isBinary) {
        try {
          const parsed = JSON.parse(rawDataToBuffer(data).toString("utf8")) as { type?: unknown };
          if (parsed?.type === "drain") return;
        } catch {
          // Unexpected text before ClientHello.
        }
        handshakeDone = true;
        finishHandshakeCleanup();
        acceptWs.off("message", onHandshakeMessage);
        acceptWs.close(4400, "expected binary ClientHello");
        return;
      }

      handshakeDone = true;
      finishHandshakeCleanup();
      acceptWs.off("message", onHandshakeMessage);

      const candidates = options.getPskCandidates().filter((value) => value.length > 0);
      let serverHelloFrame: Buffer;
      let matchedPsk: string;
      let cipher: ReturnType<typeof completeServerHandshake>["cipher"];
      try {
        const result = completeServerHandshake({
          clientHelloFrame: rawDataToBuffer(data),
          hostId: options.identity.id,
          pskCandidates: candidates,
          appVersion: options.appVersion,
          peerId: options.peerId,
        });
        serverHelloFrame = result.serverHelloFrame;
        matchedPsk = result.matchedPsk;
        cipher = result.cipher;
      } catch {
        acceptWs.close(CLOSE_UNAUTHORIZED, "unauthorized");
        return;
      }

      if (acceptWs.readyState !== WebSocket.OPEN) return;
      acceptWs.send(serverHelloFrame, { binary: true }, (err) => {
        if (err) {
          acceptWs.terminate();
          return;
        }
      });

      const bridge = attachRelayV2Bridge({
        ws: acceptWs,
        cipher,
        localPort: options.localPort,
        authToken: matchedPsk,
        onClose: () => {
          activeBridges.delete(bridge);
        },
      });
      activeBridges.add(bridge);
    };

    acceptWs.on("message", onHandshakeMessage);
  };

  const attempt = (connectingReason?: RelayV2ConnectingReason): void => {
    if (closed) return;
    options.connecting(connectingReason);

    let finished = false;
    let registered = false;
    let challenged = false;
    let draining = false;
    let drainDelayMs = INITIAL_BACKOFF_MS;
    let heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS * 3;
    let handshakeTimer: NodeJS.Timeout | undefined;
    let heartbeatTimer: NodeJS.Timeout | undefined;

    const ws = new WebSocket(
      hostWsUrl,
      createRelayV2WsOptions(hostWsUrl, {
        pin: options.pin,
        maxPayload: RELAY_V2_MAX_FRAME_BYTES,
      }),
    );

    const clearTimers = (): void => {
      if (handshakeTimer !== undefined) {
        clearTimeout(handshakeTimer);
        handshakeTimer = undefined;
      }
      if (heartbeatTimer !== undefined) {
        clearTimeout(heartbeatTimer);
        heartbeatTimer = undefined;
      }
    };

    const resetHeartbeat = (): void => {
      if (heartbeatTimer !== undefined) clearTimeout(heartbeatTimer);
      heartbeatTimer = setTimeout(() => {
        ws.terminate();
      }, heartbeatTimeoutMs);
      heartbeatTimer.unref();
    };

    const scheduleReconnect = (reason: RelayV2ConnectingReason, explicitDelayMs?: number): void => {
      if (closed) return;
      options.connecting(reason);
      const delayMs =
        explicitDelayMs !== undefined
          ? Math.max(50, Math.min(explicitDelayMs, MAX_BACKOFF_MS))
          : Math.round(backoff * (0.5 + Math.random() * 0.5));
      if (explicitDelayMs === undefined) {
        backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
      }
      retryTimer = setTimeout(() => {
        retryTimer = undefined;
        attempt(reason);
      }, delayMs);
      retryTimer.unref();
    };

    const finish = (stopReason?: RelayV2StopReason): void => {
      if (finished) return;
      finished = true;
      clearTimers();
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.terminate();
      }
      if (closed) return;
      if (stopReason !== undefined) {
        options.stopped(stopReason);
        return;
      }
      if (draining) {
        scheduleReconnect("draining", drainDelayMs);
        return;
      }
      scheduleReconnect("unreachable");
    };

    disposeAttempt = () => {
      finished = true;
      clearTimers();
      ws.terminate();
    };

    handshakeTimer = setTimeout(() => finish(), CHALLENGE_TIMEOUT_MS);
    handshakeTimer.unref();

    ws.once("open", () => {
      if (finished || closed) {
        ws.terminate();
        return;
      }
      resetHeartbeat();
    });

    ws.on("ping", () => {
      if (!finished) resetHeartbeat();
    });
    ws.on("pong", () => {
      if (!finished) resetHeartbeat();
    });

    ws.once("unexpected-response", (_request, response) => {
      response.destroy();
      finish(response.statusCode === 404 ? "unsupported-version" : undefined);
    });

    ws.on("message", (data: RawData, isBinary: boolean) => {
      if (finished || closed) return;
      resetHeartbeat();
      if (isBinary) return;

      let message: Record<string, unknown>;
      try {
        const parsed = JSON.parse(rawDataToBuffer(data).toString("utf8"));
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
        message = parsed as Record<string, unknown>;
      } catch {
        return;
      }

      const type = message.type;
      if (type === "challenge" && !challenged) {
        const nonce = message.nonce;
        if (typeof nonce !== "string" || nonce.length === 0 || nonce.length > 256) {
          finish();
          return;
        }
        challenged = true;
        if (handshakeTimer !== undefined) clearTimeout(handshakeTimer);
        handshakeTimer = setTimeout(() => finish(), REGISTER_TIMEOUT_MS);
        handshakeTimer.unref();

        const hostId = options.identity.id;
        const signature = sign(
          null,
          buildRelayV2RegisterSignBytes(hostId, nonce),
          options.identity.privateKey,
        ).toString("base64url");

        const payload: Record<string, unknown> = {
          type: "register",
          hostId,
          publicKey: options.identity.publicKey.toString("base64url"),
          signature,
          appVersion: options.appVersion,
        };
        if (options.accessKey) payload.accessKey = options.accessKey;
        if (options.region) payload.region = options.region;
        ws.send(JSON.stringify(payload));
        return;
      }

      if (type === "registered" && challenged && !registered) {
        registered = true;
        backoff = INITIAL_BACKOFF_MS;
        if (handshakeTimer !== undefined) {
          clearTimeout(handshakeTimer);
          handshakeTimer = undefined;
        }
        const rawInterval = message.heartbeatIntervalMs;
        const heartbeatIntervalMs =
          typeof rawInterval === "number" && Number.isFinite(rawInterval) && rawInterval > 0
            ? rawInterval
            : DEFAULT_HEARTBEAT_INTERVAL_MS;
        heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? heartbeatIntervalMs * 3;
        resetHeartbeat();
        const registeredHostId =
          typeof message.hostId === "string" && message.hostId.length > 0
            ? message.hostId
            : options.identity.id;
        options.registered({ hostId: registeredHostId, heartbeatIntervalMs });
        return;
      }

      if (type === "incoming" && registered) {
        const pairToken = message.pairToken;
        if (typeof pairToken === "string" && pairToken.length > 0 && pairToken.length <= 256) {
          openAcceptSocket(pairToken);
        }
        return;
      }

      if (type === "drain") {
        const rawRetry = message.retryAfterMs;
        drainDelayMs =
          typeof rawRetry === "number" && Number.isFinite(rawRetry) && rawRetry >= 0
            ? rawRetry
            : INITIAL_BACKOFF_MS;
        draining = true;
        backoff = INITIAL_BACKOFF_MS;
        options.connecting("draining");
        if (ws.readyState === WebSocket.OPEN) {
          ws.close(1000, "draining");
        }
      }
    });

    ws.once("close", (code) => {
      if (code === CLOSE_UNAUTHORIZED) {
        finish("unauthorized");
        return;
      }
      if (code === CLOSE_REPLACED) {
        finish("replaced");
        return;
      }
      finish();
    });

    ws.on("error", () => {
      finish();
    });
  };

  attempt();

  return {
    close(): void {
      if (closed) return;
      closed = true;
      if (retryTimer !== undefined) {
        clearTimeout(retryTimer);
        retryTimer = undefined;
      }
      disposeAttempt?.();
      disposeAttempt = undefined;
      for (const acceptWs of [...pendingAccepts]) acceptWs.terminate();
      pendingAccepts.clear();
      for (const bridge of [...activeBridges]) bridge.close(1001, "host closing");
      activeBridges.clear();
    },
    revokeInvalidSessions(): void {
      const valid = new Set(options.getPskCandidates().filter((v) => v.length > 0));
      for (const bridge of [...activeBridges]) {
        if (!valid.has(bridge.authToken)) {
          bridge.close(CLOSE_UNAUTHORIZED, "token revoked");
          activeBridges.delete(bridge);
        }
      }
    },
  };
}
