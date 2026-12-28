import { sign } from "node:crypto";
import { isIP } from "node:net";
import { hostname as osHostname } from "node:os";
import type { WebRelayConnectionErrorCode } from "@codexhost/shared-contracts";
import { WebSocket, type RawData } from "ws";
import type { relayIdentity } from "../remote-relay/identity.ts";
import type {
  RelayV2AccountPresenceHooks,
  RelayV2AccountProfile,
} from "../relay-account-pairing.ts";
import type { AccountConnectPairHandler } from "../account-connect-pair.ts";
import {
  attachRelayV2Bridge,
  handleRelayV2AccountPairHandshake,
  type RelayV2BridgeHandle,
} from "./bridge.ts";
import {
  completeServerHandshake,
  createResumeReject,
  PACKET_ACCOUNT_PAIR_HELLO,
  PACKET_RESUME_HELLO,
  parseResumeHello,
  RELAY_V2_MAX_FRAME_BYTES,
  sanitizeRelayHostName,
  sanitizeRelayPlatform,
} from "./crypto.ts";
import {
  buildRelayV2WsUrl,
  createRelayV2WsOptions,
  fetchRelayV2Info,
  RELAY_V2_NO_CERT_CODE,
  RELAY_V2_PIN_MISMATCH_CODE,
  type RelayV2TransportMode,
} from "./links.ts";

const CHALLENGE_TIMEOUT_MS = 10_000;
const REGISTER_TIMEOUT_MS = 10_000;
const CLIENT_HELLO_TIMEOUT_MS = 15_000;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 25_000;
const INITIAL_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 10_000;
const STANDBY_INITIAL_BACKOFF_MS = 250;
const STANDBY_MAX_BACKOFF_MS = 10_000;
const DEFAULT_STANDBY_POOL_SIZE = 2;
const DEFAULT_MAX_ACTIVE_PAIRS = 32;
const FAILURE_LOG_THROTTLE_MS = 60_000;

const CLOSE_UNAUTHORIZED = 4401;
const CLOSE_FORBIDDEN = 4403;
const CLOSE_NOT_FOUND = 4404;
const CLOSE_REPLACED = 4409;

const TIMEOUT_ERROR_CODES = new Set([
  "ETIMEDOUT",
  "ESOCKETTIMEDOUT",
  "ERR_SOCKET_CONNECTION_TIMEOUT",
]);
const DNS_ERROR_CODES = new Set([
  "ENOTFOUND",
  "EAI_AGAIN",
  "EAI_NONAME",
  "EAI_FAIL",
  "EAI_NODATA",
  "EAI_ADDRFAMILY",
]);
const TLS_PIN_ERROR_CODES = new Set([RELAY_V2_PIN_MISMATCH_CODE, RELAY_V2_NO_CERT_CODE]);
const TLS_CERT_ERROR_CODES = new Set([
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "CERT_HAS_EXPIRED",
  "CERT_NOT_YET_VALID",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "UNABLE_TO_GET_ISSUER_CERT",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "CERT_UNTRUSTED",
  "CERT_REVOKED",
  "CERT_SIGNATURE_FAILURE",
  "HOSTNAME_MISMATCH",
  "EPROTO",
]);
const SAFE_RAW_CODE_PATTERN = /^[A-Za-z0-9_.:-]{1,64}$/;

export type RelayV2ConnectingReason = "unreachable" | "draining";
export type RelayV2StopReason = "unauthorized" | "banned" | "replaced" | "unsupported-version";

export interface RelayV2ConnectingDetail {
  errorCode?: WebRelayConnectionErrorCode | undefined;
  httpStatus?: number | undefined;
}

export interface RelayV2RegisteredInfo {
  hostId: string;
  heartbeatIntervalMs: number;
  quotaDraining?: boolean | undefined;
  quotaExceeded?: boolean | undefined;
}

export interface ConnectRelayV2Options {
  relayUrl: string;
  /** Optional transport-only override (e.g. `http://127.0.0.1:3085`) for co-located self-hosted relays. */
  dialUrl?: string | undefined;
  identity: ReturnType<typeof relayIdentity>;
  accessKey?: string | undefined;
  pin?: string | undefined;
  appVersion: string;
  hostName?: string | undefined;
  platform?: string | undefined;
  region?: string | undefined;
  peerId?: string | undefined;
  transport?: RelayV2TransportMode | undefined;
  localPort: () => number | undefined;
  getPskCandidates: () => readonly string[];
  /** Called once per authenticated tunnel or successful resume, before loopback requests. */
  onAuthenticated?: ((secret: string, lookup: () => Promise<string | null>) => void) | undefined;
  getRelayToken?: (() => string | undefined) | undefined;
  accountPresence?: RelayV2AccountPresenceHooks | undefined;
  handleAccountPairHello?: AccountConnectPairHandler | undefined;
  connecting(reason?: RelayV2ConnectingReason, detail?: RelayV2ConnectingDetail): void;
  registered(info: RelayV2RegisteredInfo): void;
  stopped(reason: RelayV2StopReason): void;
  featuresUpdated?: ((features: readonly string[]) => void) | undefined;
  serverVersionUpdated?: ((version: string) => void) | undefined;
  serverInfoUpdated?:
    | ((info: {
        version?: string | undefined;
        remoteSelfUpdateSupported?: boolean | undefined;
      }) => void)
    | undefined;
  quotaWarning?:
    ((info: { retryAfterMs: number; reason?: string | undefined }) => void) | undefined;
  attemptFailed?:
    ((info: { consecutiveFailures: number; reason: RelayV2ConnectingReason }) => void) | undefined;
  onDrained?: (() => void) | undefined;
  handshakeTimeoutMs?: number | undefined;
  heartbeatTimeoutMs?: number | undefined;
  maxActivePairs?: number | undefined;
  standbyPoolSize?: number | undefined;
  enableStandby?: boolean | undefined;
  resumeGraceMs?: number | undefined;
  replayRingMaxBytes?: number | undefined;
}

export interface RelayV2ClientHandle {
  close(): void;
  /**
   * Stops accepting new client sessions on this node (closes control, standby, and pending
   * accepts and stops reconnecting) while keeping existing active data bridges alive until they
   * finish naturally or `close()` is called. `revokeInvalidSessions()` continues to cover them.
   */
  drainForCutover?(): void;
  activeBridgeCount?(): number;
  hasActiveTunnels?(): boolean;
  refreshAuth?(relayToken: string): void;
  updateProfile?(profile: RelayV2AccountProfile): void;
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

export function buildRelayV2StandbySignBytes(hostId: string, nonce: string): Buffer {
  return Buffer.from(`codexhost-relay-v2\nstandby\n${hostId}\n${nonce}`, "utf8");
}

function resolveRelayHostName(override?: string): string | undefined {
  const fromOverride = sanitizeRelayHostName(override);
  if (fromOverride !== undefined) return fromOverride;
  try {
    return sanitizeRelayHostName(osHostname());
  } catch {
    return undefined;
  }
}

function extractRawErrorCode(error: unknown, seen = new Set<unknown>()): string | undefined {
  if (!error || typeof error !== "object" || seen.has(error)) return undefined;
  seen.add(error);
  const record = error as { code?: unknown; errors?: unknown; cause?: unknown };
  if (typeof record.code === "string" && SAFE_RAW_CODE_PATTERN.test(record.code)) {
    return record.code;
  }
  if (Array.isArray(record.errors)) {
    for (const inner of record.errors) {
      const nested = extractRawErrorCode(inner, seen);
      if (nested !== undefined) return nested;
    }
  }
  if (record.cause !== undefined) {
    return extractRawErrorCode(record.cause, seen);
  }
  return undefined;
}

export function classifyRelayV2Error(error: unknown): WebRelayConnectionErrorCode {
  const code = extractRawErrorCode(error);
  if (code !== undefined) {
    if (TIMEOUT_ERROR_CODES.has(code)) return "timeout";
    if (code === "ECONNREFUSED") return "refused";
    if (DNS_ERROR_CODES.has(code)) return "dns";
    if (TLS_PIN_ERROR_CODES.has(code)) return "tls-pin";
    if (
      TLS_CERT_ERROR_CODES.has(code) ||
      code.startsWith("ERR_TLS_") ||
      code.startsWith("ERR_SSL_") ||
      code.startsWith("SSL_")
    ) {
      return "tls-cert";
    }
  }
  return "network";
}

function formatSanitizedRelayOrigin(rawUrl: string): string {
  try {
    return new URL(rawUrl).origin;
  } catch {
    return "<invalid-relay-url>";
  }
}

/**
 * Connects this computer to a Relay v2 server (`/v2/host`), authenticates with its Ed25519
 * identity, maintains pre-warmed `/v2/standby/{hostId}` sockets when supported, accepts paired
 * `/v2/accept/{hostId}/{pairToken}` sockets, performs 1-RTT E2EE handshakes or 60s session
 * resumptions (`0x04 ResumeHello`), and bridges each authenticated session locally.
 */
export function connectRelayV2(options: ConnectRelayV2Options): RelayV2ClientHandle {
  const transportUrl = options.dialUrl ?? options.relayUrl;
  const hostWsUrl = buildRelayV2WsUrl(transportUrl, "/v2/host");
  const relayOrigin = formatSanitizedRelayOrigin(transportUrl);
  const challengeTimeoutMs = options.handshakeTimeoutMs ?? CHALLENGE_TIMEOUT_MS;
  const registerTimeoutMs = options.handshakeTimeoutMs ?? REGISTER_TIMEOUT_MS;
  const resolvedHostName = resolveRelayHostName(options.hostName);
  const resolvedPlatform = sanitizeRelayPlatform(options.platform ?? process.platform);
  const maxActivePairs = options.maxActivePairs ?? DEFAULT_MAX_ACTIVE_PAIRS;
  const activeBridges = new Set<RelayV2BridgeHandle>();
  const bridgesBySessionId = new Map<string, RelayV2BridgeHandle>();
  const pendingAccepts = new Set<WebSocket>();
  const standbySockets = new Set<WebSocket>();

  let closed = false;
  let drainingForCutover = false;
  let backoff = INITIAL_BACKOFF_MS;
  let consecutiveFailures = 0;
  let retryTimer: NodeJS.Timeout | undefined;
  let disposeAttempt: (() => void) | undefined;
  let controlGeneration = 0;
  let sendRefreshAuth: ((relayToken: string) => void) | undefined;
  let sendUpdateProfile: ((profile: RelayV2AccountProfile) => void) | undefined;
  let pendingRefreshAuth: string | undefined;
  let pendingProfile: RelayV2AccountProfile | undefined;
  let standbyEnabled = false;
  let standbyTarget = 0;
  let standbyBackoffMs = STANDBY_INITIAL_BACKOFF_MS;
  let standbyRetryTimer: NodeJS.Timeout | undefined;
  let lastLoggedFailure: { signature: string; at: number } | undefined;

  const logConnectionFailure = (detail: RelayV2ConnectingDetail, rawCode?: string): void => {
    const errorCode = detail.errorCode ?? "network";
    const codeTag =
      detail.httpStatus !== undefined
        ? `http=${String(detail.httpStatus)}`
        : rawCode !== undefined
          ? `code=${rawCode}`
          : undefined;
    const signature = `${errorCode}|${codeTag ?? ""}`;
    const now = Date.now();
    if (
      lastLoggedFailure !== undefined &&
      lastLoggedFailure.signature === signature &&
      now - lastLoggedFailure.at < FAILURE_LOG_THROTTLE_MS
    ) {
      return;
    }
    lastLoggedFailure = { signature, at: now };
    console.warn(
      `[relay-v2] connection to ${relayOrigin} failed (${errorCode}${codeTag ? `, ${codeTag}` : ""}); retrying`,
    );
  };

  const attachedBridgeCount = (): number => {
    let count = 0;
    for (const bridge of activeBridges) {
      if (!bridge.isDetached) count += 1;
    }
    return count;
  };

  const evictOldestDetachedBridge = (): boolean => {
    let oldest: RelayV2BridgeHandle | undefined;
    for (const bridge of activeBridges) {
      if (!bridge.isDetached) continue;
      if (!oldest || bridge.detachedAt < oldest.detachedAt) {
        oldest = bridge;
      }
    }
    if (!oldest) return false;
    oldest.close(1000, "evicted");
    return true;
  };

  const clearStandbyPool = (): void => {
    standbyEnabled = false;
    standbyTarget = 0;
    standbyBackoffMs = STANDBY_INITIAL_BACKOFF_MS;
    if (standbyRetryTimer !== undefined) {
      clearTimeout(standbyRetryTimer);
      standbyRetryTimer = undefined;
    }
    for (const ws of [...standbySockets]) {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    }
    standbySockets.clear();
  };

  const supportsIpLookup = Boolean(options.accessKey && options.onAuthenticated);
  let ipControl: WebSocket | undefined;
  const lookups = new Map<string, (ip: unknown) => void>();
  const clearLookups = () => {
    ipControl = undefined;
    for (const finish of lookups.values()) finish(null);
  };
  const attachHandshakeHandler = (acceptWs: WebSocket, ref: unknown): void => {
    // Only the project credential owner requests display metadata, after authentication.
    // A missing reply must never block or fail the tunnel.
    const control = ipControl;
    const lookup = async (): Promise<string | null> => {
      if (
        !control ||
        control !== ipControl ||
        control.readyState !== WebSocket.OPEN ||
        typeof ref !== "string" ||
        !/^[\w-]{22}$/u.test(ref) ||
        lookups.has(ref) ||
        lookups.size >= maxActivePairs
      )
        return null;
      return new Promise((resolve) => {
        const finish = (ip: unknown) => {
          clearTimeout(timer);
          lookups.delete(ref);
          resolve(
            typeof ip === "string" && ip.length <= 45 && !ip.includes("%") && isIP(ip) ? ip : null,
          );
        };
        const timer = setTimeout(() => finish(null), 3000);
        timer.unref();
        lookups.set(ref, finish);
        try {
          control.send(JSON.stringify({ type: "get_client_ip", ref }));
        } catch {
          finish(null);
        }
      });
    };
    pendingAccepts.add(acceptWs);

    let handshakeDone = false;
    let resumeAttempted = false;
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
          // Unexpected text before ClientHello / ResumeHello.
        }
        handshakeDone = true;
        finishHandshakeCleanup();
        acceptWs.off("message", onHandshakeMessage);
        acceptWs.close(4400, "expected binary ClientHello");
        return;
      }

      const rawBuf = rawDataToBuffer(data);

      // 0x07 AccountPairHello one-shot knock: verify ticket, return 0x08/0x09, and close cleanly.
      if (rawBuf.length > 0 && rawBuf[0] === PACKET_ACCOUNT_PAIR_HELLO) {
        handshakeDone = true;
        finishHandshakeCleanup();
        acceptWs.off("message", onHandshakeMessage);
        void handleRelayV2AccountPairHandshake({
          ws: acceptWs,
          frame: rawBuf,
          handleAccountPairHello: options.handleAccountPairHello,
        });
        return;
      }

      // 0x04 ResumeHello fast path: bind new WebSocket to existing TunnelBridge within 60s grace.
      if (rawBuf.length > 0 && rawBuf[0] === PACKET_RESUME_HELLO) {
        if (resumeAttempted) {
          handshakeDone = true;
          finishHandshakeCleanup();
          acceptWs.off("message", onHandshakeMessage);
          acceptWs.close(CLOSE_UNAUTHORIZED, "duplicate resume attempt");
          return;
        }
        resumeAttempted = true;

        let parsedResume: ReturnType<typeof parseResumeHello>;
        try {
          parsedResume = parseResumeHello(rawBuf);
        } catch {
          if (acceptWs.readyState === WebSocket.OPEN) {
            acceptWs.send(createResumeReject("format"), { binary: true });
          }
          return;
        }

        const existingBridge = bridgesBySessionId.get(parsedResume.tunnelSessionId);
        if (!existingBridge) {
          if (acceptWs.readyState === WebSocket.OPEN) {
            acceptWs.send(createResumeReject("unknown"), { binary: true });
          }
          return;
        }

        const validPsks = new Set(options.getPskCandidates().filter((v) => v.length > 0));
        if (!validPsks.has(existingBridge.authToken)) {
          existingBridge.close(CLOSE_UNAUTHORIZED, "token revoked");
          if (acceptWs.readyState === WebSocket.OPEN) {
            acceptWs.send(createResumeReject("auth"), { binary: true });
          }
          return;
        }

        const resumeResult = existingBridge.tryResume({
          ws: acceptWs,
          lastRecvSeq: parsedResume.lastRecvSeq,
          clientNonce: parsedResume.clientNonce,
          proof: parsedResume.proof,
        });
        if (resumeResult.ok) {
          handshakeDone = true;
          finishHandshakeCleanup();
          acceptWs.off("message", onHandshakeMessage);
          options.onAuthenticated?.(existingBridge.authToken, lookup);
          return;
        }

        // Rejected (invalid HMAC / expired / ring overflow): send 0x06 ResumeReject and allow
        // transparent fallback to a fresh 0x01 ClientHello on this same WebSocket.
        if (acceptWs.readyState === WebSocket.OPEN) {
          acceptWs.send(resumeResult.resumeRejectFrame, { binary: true });
        }
        return;
      }

      handshakeDone = true;
      finishHandshakeCleanup();
      acceptWs.off("message", onHandshakeMessage);

      const candidates = options.getPskCandidates().filter((value) => value.length > 0);
      let serverHelloFrame: Buffer;
      let matchedPsk: string;
      let cipher: ReturnType<typeof completeServerHandshake>["cipher"];
      let resumeKey: Buffer;
      let tunnelSessionId: string;
      try {
        const result = completeServerHandshake({
          clientHelloFrame: rawBuf,
          hostId: options.identity.id,
          pskCandidates: candidates,
          appVersion: options.appVersion,
          hostName: resolvedHostName,
          platform: resolvedPlatform,
          peerId: options.peerId,
        });
        serverHelloFrame = result.serverHelloFrame;
        matchedPsk = result.matchedPsk;
        cipher = result.cipher;
        resumeKey = result.resumeKey;
        tunnelSessionId = result.tunnelSessionId;
      } catch {
        acceptWs.close(CLOSE_UNAUTHORIZED, "unauthorized");
        return;
      }

      if (acceptWs.readyState !== WebSocket.OPEN) return;
      if (activeBridges.size >= maxActivePairs) {
        evictOldestDetachedBridge();
      }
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
        tunnelSessionId,
        resumeKey,
        resumeGraceMs: options.resumeGraceMs,
        replayRingMaxBytes: options.replayRingMaxBytes,
        onClose: () => {
          activeBridges.delete(bridge);
          if (bridgesBySessionId.get(tunnelSessionId) === bridge) {
            bridgesBySessionId.delete(tunnelSessionId);
          }
          if (drainingForCutover && activeBridges.size === 0) {
            options.onDrained?.();
          }
        },
      });
      activeBridges.add(bridge);
      bridgesBySessionId.set(tunnelSessionId, bridge);
      options.onAuthenticated?.(matchedPsk, lookup);
    };

    acceptWs.on("message", onHandshakeMessage);
  };

  const scheduleStandbyReplenish = (gen: number, immediate = false): void => {
    if (closed || !standbyEnabled || gen !== controlGeneration) return;
    if (standbyRetryTimer !== undefined) {
      if (!immediate) return;
      clearTimeout(standbyRetryTimer);
      standbyRetryTimer = undefined;
    }
    const delayMs = immediate ? 0 : Math.round(standbyBackoffMs * (0.5 + Math.random() * 0.5));
    if (!immediate) {
      standbyBackoffMs = Math.min(standbyBackoffMs * 2, STANDBY_MAX_BACKOFF_MS);
    }
    standbyRetryTimer = setTimeout(() => {
      standbyRetryTimer = undefined;
      ensureStandbyPool(gen);
    }, delayMs);
    standbyRetryTimer.unref();
  };

  const openStandbySocket = (gen: number): void => {
    if (closed || !standbyEnabled || gen !== controlGeneration) return;
    if (standbySockets.size >= standbyTarget) return;
    if (attachedBridgeCount() + pendingAccepts.size + standbySockets.size >= maxActivePairs) return;

    const standbyUrl = buildRelayV2WsUrl(
      transportUrl,
      `/v2/standby/${encodeURIComponent(options.identity.id)}`,
    );
    const ws = new WebSocket(
      standbyUrl,
      createRelayV2WsOptions(standbyUrl, {
        pin: options.pin,
        maxPayload: RELAY_V2_MAX_FRAME_BYTES,
        transport: options.transport,
      }),
    );
    standbySockets.add(ws);

    let settled = false;
    let ready = false;
    let draining = false;
    const authTimer = setTimeout(() => {
      if (!ready && !settled) {
        ws.terminate();
      }
    }, REGISTER_TIMEOUT_MS);
    authTimer.unref();

    const detachStandbyListeners = (): void => {
      clearTimeout(authTimer);
      ws.off("message", onStandbyMessage);
      ws.off("close", onStandbyClose);
      ws.off("error", onStandbyError);
    };

    const onStandbyClose = (code: number): void => {
      if (settled) return;
      settled = true;
      detachStandbyListeners();
      standbySockets.delete(ws);
      if (
        closed ||
        draining ||
        gen !== controlGeneration ||
        code === CLOSE_UNAUTHORIZED ||
        code === CLOSE_NOT_FOUND ||
        code === CLOSE_REPLACED
      ) {
        return;
      }
      scheduleStandbyReplenish(gen, false);
    };

    const onStandbyError = (): void => {
      if (settled) return;
      ws.terminate();
    };

    const onStandbyMessage = (data: RawData, isBinary: boolean): void => {
      if (settled || closed || gen !== controlGeneration) {
        ws.terminate();
        return;
      }
      if (isBinary) {
        ws.close(4400, "unexpected binary on idle standby");
        return;
      }
      let msg: Record<string, unknown>;
      try {
        const parsed = JSON.parse(rawDataToBuffer(data).toString("utf8"));
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
        msg = parsed as Record<string, unknown>;
      } catch {
        return;
      }

      if (msg.type === "challenge" && !ready) {
        const nonce = msg.nonce;
        if (typeof nonce !== "string" || nonce.length === 0 || nonce.length > 256) {
          ws.terminate();
          return;
        }
        const hostId = options.identity.id;
        const signature = sign(
          null,
          buildRelayV2StandbySignBytes(hostId, nonce),
          options.identity.privateKey,
        ).toString("base64url");
        ws.send(JSON.stringify({ type: "standby", hostId, signature }));
        return;
      }

      if (msg.type === "standby_ready" && !ready) {
        ready = true;
        clearTimeout(authTimer);
        standbyBackoffMs = STANDBY_INITIAL_BACKOFF_MS;
        return;
      }

      if (msg.type === "paired" && ready) {
        settled = true;
        detachStandbyListeners();
        standbySockets.delete(ws);
        attachHandshakeHandler(ws, msg.clientIpRef);
        ensureStandbyPool(gen);
        return;
      }

      if (msg.type === "drain") {
        draining = true;
        if (ws.readyState === WebSocket.OPEN) {
          ws.close(1000, "draining");
        }
      }
    };

    ws.on("message", onStandbyMessage);
    ws.once("close", onStandbyClose);
    ws.on("error", onStandbyError);
  };

  const ensureStandbyPool = (gen: number): void => {
    if (closed || !standbyEnabled || gen !== controlGeneration) return;
    while (
      standbySockets.size < standbyTarget &&
      attachedBridgeCount() + pendingAccepts.size + standbySockets.size < maxActivePairs
    ) {
      openStandbySocket(gen);
    }
  };

  const openAcceptSocket = (pairToken: string, clientIpRef: unknown): void => {
    if (closed) return;
    if (attachedBridgeCount() + pendingAccepts.size >= maxActivePairs) return;

    const acceptUrl = buildRelayV2WsUrl(
      transportUrl,
      `/v2/accept/${encodeURIComponent(options.identity.id)}/${encodeURIComponent(pairToken)}`,
    );
    const acceptWs = new WebSocket(
      acceptUrl,
      createRelayV2WsOptions(acceptUrl, {
        pin: options.pin,
        maxPayload: RELAY_V2_MAX_FRAME_BYTES,
        transport: options.transport,
      }),
    );
    attachHandshakeHandler(acceptWs, clientIpRef);
  };

  const attempt = (
    connectingReason?: RelayV2ConnectingReason,
    connectingDetail?: RelayV2ConnectingDetail,
  ): void => {
    if (closed) return;
    options.connecting(connectingReason, connectingDetail);

    let finished = false;
    let registered = false;
    let challenged = false;
    let sentRegisterRelayToken: string | undefined;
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
        transport: options.transport,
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
        finish(undefined, { errorCode: "timeout" }, "heartbeat-timeout");
      }, heartbeatTimeoutMs);
      heartbeatTimer.unref();
    };

    const scheduleReconnect = (
      reason: RelayV2ConnectingReason,
      explicitDelayMs?: number,
      detail?: RelayV2ConnectingDetail,
    ): void => {
      if (closed) return;
      options.connecting(reason, detail);
      const delayMs =
        explicitDelayMs !== undefined
          ? Math.max(50, Math.min(explicitDelayMs, MAX_BACKOFF_MS))
          : Math.round(backoff * (0.5 + Math.random() * 0.5));
      if (explicitDelayMs === undefined) {
        backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
      }
      retryTimer = setTimeout(() => {
        retryTimer = undefined;
        attempt(reason, detail);
      }, delayMs);
      retryTimer.unref();
    };

    const attemptGeneration = ++controlGeneration;
    clearStandbyPool();

    const finish = (
      stopReason?: RelayV2StopReason,
      failureDetail?: RelayV2ConnectingDetail,
      rawCode?: string,
    ): void => {
      if (finished) return;
      finished = true;
      if (attemptGeneration === controlGeneration) {
        clearLookups();
        sendRefreshAuth = undefined;
        sendUpdateProfile = undefined;
      }
      clearTimers();
      if (attemptGeneration === controlGeneration) {
        clearStandbyPool();
      }
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.terminate();
      }
      if (closed) return;
      if (stopReason !== undefined) {
        options.stopped(stopReason);
        return;
      }
      consecutiveFailures += 1;
      const failReason: RelayV2ConnectingReason = draining ? "draining" : "unreachable";
      options.attemptFailed?.({ consecutiveFailures, reason: failReason });
      if (closed) return;
      if (draining) {
        scheduleReconnect("draining", drainDelayMs);
        return;
      }
      const detail: RelayV2ConnectingDetail = failureDetail ?? { errorCode: "network" };
      logConnectionFailure(detail, rawCode);
      scheduleReconnect("unreachable", undefined, detail);
    };

    disposeAttempt = () => {
      finished = true;
      clearLookups();
      sendRefreshAuth = undefined;
      sendUpdateProfile = undefined;
      clearTimers();
      clearStandbyPool();
      ws.terminate();
    };

    handshakeTimer = setTimeout(
      () => finish(undefined, { errorCode: "timeout" }, "challenge-timeout"),
      challengeTimeoutMs,
    );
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
      const statusCode = response.statusCode;
      response.destroy();
      if (statusCode === 404) {
        finish("unsupported-version");
        return;
      }
      const httpStatus =
        typeof statusCode === "number" &&
        Number.isInteger(statusCode) &&
        statusCode >= 100 &&
        statusCode <= 599
          ? statusCode
          : undefined;
      finish(
        undefined,
        {
          errorCode: "http-status",
          ...(httpStatus !== undefined ? { httpStatus } : {}),
        },
        httpStatus !== undefined ? `HTTP_${String(httpStatus)}` : "unexpected-response",
      );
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
        handshakeTimer = setTimeout(
          () => finish(undefined, { errorCode: "timeout" }, "register-timeout"),
          registerTimeoutMs,
        );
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
        if (supportsIpLookup) payload.supportsIpLookup = true;
        if (options.region) payload.region = options.region;
        const relayToken =
          pendingRefreshAuth !== undefined
            ? pendingRefreshAuth || undefined
            : options.getRelayToken?.();
        pendingRefreshAuth = undefined;
        sentRegisterRelayToken = relayToken;
        if (relayToken) payload.relayToken = relayToken;
        const profile = options.accountPresence?.getProfile();
        if (profile) {
          payload.deviceId = profile.deviceId;
          payload.name = profile.name;
          payload.platform = profile.platform;
          if (profile.primaryRelayUrl) payload.primaryRelayUrl = profile.primaryRelayUrl;
          if (profile.shareFingerprint) payload.shareFingerprint = profile.shareFingerprint;
          payload.shareable = profile.shareable;
          payload.supportsAccountPair = profile.supportsAccountPair;
        }
        ws.send(JSON.stringify(payload));
        return;
      }

      if (type === "registered" && challenged && !registered) {
        registered = true;
        if (supportsIpLookup) ipControl = ws;
        sendRefreshAuth = (nextRelayToken: string) => {
          if (!finished && !closed && ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: "refresh_auth", relayToken: nextRelayToken }));
          }
        };
        sendUpdateProfile = (nextProfile: RelayV2AccountProfile) => {
          if (!finished && !closed && ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: "update_profile", ...nextProfile }));
          }
        };
        if (pendingRefreshAuth !== undefined) {
          const queuedToken = pendingRefreshAuth;
          pendingRefreshAuth = undefined;
          if (queuedToken !== (sentRegisterRelayToken ?? "")) {
            sendRefreshAuth(queuedToken);
          }
        }
        if (pendingProfile !== undefined) {
          const queued = pendingProfile;
          pendingProfile = undefined;
          sendUpdateProfile(queued);
        }
        backoff = INITIAL_BACKOFF_MS;
        consecutiveFailures = 0;
        lastLoggedFailure = undefined;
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
        const rawStandbyCap = message.standbyPoolSize;
        const serverStandbyCap =
          typeof rawStandbyCap === "number" && Number.isInteger(rawStandbyCap) && rawStandbyCap > 0
            ? Math.min(2, rawStandbyCap)
            : undefined;
        const quotaDraining = message.quotaDraining === true;
        const quotaExceeded = message.quotaExceeded === true;
        options.registered({
          hostId: registeredHostId,
          heartbeatIntervalMs,
          ...(quotaDraining ? { quotaDraining: true } : {}),
          ...(quotaExceeded ? { quotaExceeded: true } : {}),
        });

        // Query /v2/info asynchronously to detect server features (e.g. "standby-pool", "compact-link")
        // and the self-hosted server version without adding extra HTTP requests.
        const standbyDisabled = options.enableStandby === false || options.standbyPoolSize === 0;
        if (
          options.featuresUpdated === undefined &&
          options.serverVersionUpdated === undefined &&
          options.serverInfoUpdated === undefined &&
          standbyDisabled
        ) {
          return;
        }
        void fetchRelayV2Info(transportUrl, {
          pin: options.pin,
          transport: options.transport,
        }).then((info) => {
          if (closed || finished || attemptGeneration !== controlGeneration) return;
          if (info?.features) {
            options.featuresUpdated?.(info.features);
          }
          if (info?.version) {
            options.serverVersionUpdated?.(info.version);
          }
          if (info !== undefined) {
            options.serverInfoUpdated?.({
              version: info.version,
              remoteSelfUpdateSupported: info.remoteSelfUpdateSupported,
            });
          }
          if (quotaDraining || quotaExceeded || standbyDisabled) return;
          if (!info?.features.includes("standby-pool")) return;
          const desired = options.standbyPoolSize ?? serverStandbyCap ?? DEFAULT_STANDBY_POOL_SIZE;
          if (desired <= 0) return;
          standbyEnabled = true;
          standbyTarget = Math.max(1, Math.min(2, Math.floor(desired)));
          ensureStandbyPool(attemptGeneration);
        });
        return;
      }

      if (type === "replenish_standby" && registered) {
        if (standbyEnabled && attemptGeneration === controlGeneration) {
          ensureStandbyPool(attemptGeneration);
        }
        return;
      }

      if (type === "client_ip" && ws === ipControl && typeof message.ref === "string") {
        lookups.get(message.ref)?.(message.clientIp);
        return;
      }
      if (type === "incoming" && registered) {
        const pairToken = message.pairToken;
        if (typeof pairToken === "string" && pairToken.length > 0 && pairToken.length <= 256) {
          openAcceptSocket(pairToken, message.clientIpRef);
        }
        return;
      }

      if (type === "account_hosts_changed" && registered) {
        options.accountPresence?.onHostsChanged?.();
        return;
      }

      if (type === "account_pair_request" && registered) {
        const requestId = typeof message.requestId === "string" ? message.requestId : "";
        const fromDeviceId = typeof message.fromDeviceId === "string" ? message.fromDeviceId : "";
        const fromName = typeof message.fromName === "string" ? message.fromName : "";
        const fromPlatform = typeof message.fromPlatform === "string" ? message.fromPlatform : "";
        const fromPublicKey =
          typeof message.fromPublicKey === "string" ? message.fromPublicKey : "";
        if (!requestId || !fromDeviceId || !fromPublicKey) return;
        const handler = options.accountPresence?.onPairRequest;
        if (!handler) {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(
              JSON.stringify({
                type: "account_pair_response",
                requestId,
                ok: false,
                code: "unsupported",
                error: "Account pairing handler is not active",
              }),
            );
          }
          return;
        }
        void handler({ requestId, fromDeviceId, fromName, fromPlatform, fromPublicKey })
          .catch((error: unknown) => ({
            ok: false,
            code: "failed",
            error: error instanceof Error ? error.message : "Account pairing failed",
          }))
          .then((resp) => {
            if (!finished && !closed && ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify({ type: "account_pair_response", requestId, ...resp }));
            }
          });
        return;
      }

      if (type === "account_pair_finalize" && registered) {
        const requestId = typeof message.requestId === "string" ? message.requestId : "";
        const fromDeviceId = typeof message.fromDeviceId === "string" ? message.fromDeviceId : "";
        const aToBCiphertext =
          typeof message.aToBCiphertext === "string" ? message.aToBCiphertext : "";
        if (!requestId || !fromDeviceId || !aToBCiphertext) return;
        const handler = options.accountPresence?.onPairFinalize;
        if (!handler) {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(
              JSON.stringify({
                type: "account_pair_finalize_ack",
                requestId,
                ok: false,
                code: "unsupported",
                error: "Account pairing finalize handler is not active",
              }),
            );
          }
          return;
        }
        void handler({ requestId, fromDeviceId, aToBCiphertext })
          .catch((error: unknown) => ({
            ok: false,
            code: "failed",
            error: error instanceof Error ? error.message : "Finalize failed",
          }))
          .then((ack) => {
            if (!finished && !closed && ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify({ type: "account_pair_finalize_ack", requestId, ...ack }));
            }
          });
        return;
      }

      if (type === "quota_warning") {
        const rawRetry = message.retryAfterMs;
        const retryAfterMs =
          typeof rawRetry === "number" && Number.isFinite(rawRetry) && rawRetry >= 0
            ? rawRetry
            : 60_000;
        const reason = typeof message.reason === "string" ? message.reason : undefined;
        options.quotaWarning?.({ retryAfterMs, ...(reason ? { reason } : {}) });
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
        clearStandbyPool();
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
      if (code === CLOSE_FORBIDDEN) {
        finish("banned");
        return;
      }
      if (code === CLOSE_REPLACED) {
        finish("replaced");
        return;
      }
      finish(undefined, { errorCode: "network" }, `close:${String(code)}`);
    });

    ws.on("error", (error) => {
      finish(undefined, { errorCode: classifyRelayV2Error(error) }, extractRawErrorCode(error));
    });
  };

  attempt();

  const stopControlAndNewSessions = (): void => {
    controlGeneration += 1;
    if (retryTimer !== undefined) {
      clearTimeout(retryTimer);
      retryTimer = undefined;
    }
    clearStandbyPool();
    disposeAttempt?.();
    disposeAttempt = undefined;
    for (const acceptWs of [...pendingAccepts]) acceptWs.terminate();
    pendingAccepts.clear();
  };

  return {
    close(): void {
      closed = true;
      drainingForCutover = false;
      stopControlAndNewSessions();
      for (const bridge of [...activeBridges]) bridge.close(1001, "host closing");
      activeBridges.clear();
      bridgesBySessionId.clear();
    },
    drainForCutover(): void {
      if (closed) return;
      closed = true;
      drainingForCutover = true;
      stopControlAndNewSessions();
      if (activeBridges.size === 0) {
        options.onDrained?.();
      }
    },
    activeBridgeCount(): number {
      return activeBridges.size;
    },
    hasActiveTunnels(): boolean {
      return activeBridges.size > 0 || pendingAccepts.size > 0;
    },
    refreshAuth(relayToken: string): void {
      if (closed || drainingForCutover) return;
      if (sendRefreshAuth) {
        pendingRefreshAuth = undefined;
        sendRefreshAuth(relayToken);
      } else {
        pendingRefreshAuth = relayToken;
      }
    },
    updateProfile(profile: RelayV2AccountProfile): void {
      if (closed || drainingForCutover) return;
      if (sendUpdateProfile) {
        pendingProfile = undefined;
        sendUpdateProfile(profile);
      } else {
        pendingProfile = profile;
      }
    },
    revokeInvalidSessions(): void {
      const valid = new Set(options.getPskCandidates().filter((v) => v.length > 0));
      for (const bridge of [...activeBridges]) {
        if (!valid.has(bridge.authToken)) {
          bridge.close(CLOSE_UNAUTHORIZED, "token revoked");
          activeBridges.delete(bridge);
          if (bridge.tunnelSessionId) {
            bridgesBySessionId.delete(bridge.tunnelSessionId);
          }
        }
      }
      if (drainingForCutover && activeBridges.size === 0) {
        options.onDrained?.();
      }
    },
  };
}
