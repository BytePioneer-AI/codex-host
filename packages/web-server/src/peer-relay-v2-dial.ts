import { stripPeerRequestHeader } from "./remote-relay-v2/bridge.ts";
import { randomBytes } from "node:crypto";
import type { ServerResponse } from "node:http";
import type { ClientOptions, WebSocket, RawData } from "ws";
import {
  encodePingAckPayload,
  isValidHttpToken,
  MUX_ACK,
  MUX_PING,
  MUX_PONG,
  RelayV2CryptoError,
  sanitizeHttpHeaderValue,
  type MuxFrame,
  type MuxHeaders,
} from "./remote-relay-v2/crypto.ts";
import { isEnvProxyActiveForUrl, type RelayV2TransportMode } from "./remote-relay-v2/links.ts";
import { type PeerDnsLookup, PeerHostPolicyError } from "./peer-host-store.ts";
import { RpcError } from "./transport.ts";

export interface PeerRelayV2TunnelOptions {
  readonly relayUrl: string;
  readonly hostId: string;
  readonly token: string;
  readonly pin?: string | undefined;
  readonly allowLoopback?: boolean | undefined;
  readonly dnsLookup?: PeerDnsLookup | undefined;
  readonly handshakeTimeoutMs?: number | undefined;
  readonly failoverBudgetMs?: number | undefined;
  readonly resolveFallbackRelayUrls?:
    ((failedRelayUrl: string) => Promise<readonly string[]>) | undefined;
  readonly onRelayUrlChanged?: ((nextRelayUrl: string) => void) | undefined;
  readonly onConnectionStateChanged?: ((connected: boolean) => void) | undefined;
  readonly resumeGraceMs?: number | undefined;
  readonly replayRingMaxBytes?: number | undefined;
  readonly keepaliveIntervalMs?: number | undefined;
  readonly keepaliveTimeoutMs?: number | undefined;
  readonly transport?: RelayV2TransportMode | undefined;
  readonly localHttpConnectTimeoutMs?: number | undefined;
  readonly primaryRetryDelayMs?: number | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly wsFactory?: ((url: string, options: ClientOptions) => WebSocket) | undefined;
}

export const DEFAULT_LOCAL_HTTP_CONNECT_TIMEOUT_MS = 5_000;
export const DEFAULT_PRIMARY_TRANSIENT_RETRY_DELAY_MS = 300;
export const DEFAULT_FAILOVER_PRIMARY_PREFETCH_DELAY_MS = 1_500;
export const SUBSTANTIVE_INBOUND_FRAME_BYTES = 1024;

export function resolveDialAttemptTimeoutMs(
  totalTimeoutMs: number,
  startedAt: number,
  remainingAttempts: number,
): number {
  const remainingMs = totalTimeoutMs - (Date.now() - startedAt);
  return Math.max(100, Math.floor(remainingMs / Math.max(1, remainingAttempts)));
}

/**
 * Cap the primary dial timeout when sibling failover is configured so a blackholed primary node
 * leaves at least half of the failover budget for sibling node attempts.
 */
export function resolvePrimaryDialTimeoutMs(
  handshakeTimeoutMs: number,
  failoverBudgetMs: number,
  hasFallbackResolver: boolean,
): number {
  if (!hasFallbackResolver) return handshakeTimeoutMs;
  return Math.max(100, Math.min(handshakeTimeoutMs, Math.floor(failoverBudgetMs / 2)));
}

export function createDelayedFallbackPrefetch(
  resolveFallbackRelayUrls: ((failedRelayUrl: string) => Promise<readonly string[]>) | undefined,
  failedRelayUrl: string,
  primaryTimeoutMs: number,
): {
  cancel: () => void;
  resolveWithin: (maxWaitMs: number) => Promise<readonly string[]>;
} {
  let prefetchPromise: Promise<readonly string[]> | undefined;
  const startFetch = (): Promise<readonly string[]> => {
    if (!resolveFallbackRelayUrls) return Promise.resolve([]);
    if (!prefetchPromise) {
      prefetchPromise = Promise.resolve()
        .then(() => resolveFallbackRelayUrls(failedRelayUrl))
        .catch(() => []);
    }
    return prefetchPromise;
  };
  let delayTimer: NodeJS.Timeout | undefined;
  if (resolveFallbackRelayUrls) {
    const prefetchDelayMs = Math.min(
      DEFAULT_FAILOVER_PRIMARY_PREFETCH_DELAY_MS,
      Math.max(50, Math.floor(primaryTimeoutMs / 2)),
    );
    delayTimer = setTimeout(() => {
      delayTimer = undefined;
      void startFetch();
    }, prefetchDelayMs);
    delayTimer.unref();
  }
  return {
    cancel: () => {
      if (delayTimer !== undefined) {
        clearTimeout(delayTimer);
        delayTimer = undefined;
      }
    },
    resolveWithin: async (maxWaitMs: number) => {
      if (delayTimer !== undefined) {
        clearTimeout(delayTimer);
        delayTimer = undefined;
      }
      let timer: NodeJS.Timeout | undefined;
      try {
        return await Promise.race([
          startFetch(),
          new Promise<readonly string[]>((resolve) => {
            timer = setTimeout(() => resolve([]), Math.max(50, Math.min(3_000, maxWaitMs)));
            timer.unref();
          }),
        ]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    },
  };
}

export const CLOSE_UNAUTHORIZED = 4401;
export const CLOSE_FORBIDDEN = 4403;
export const CLOSE_OFFLINE = 4404;
export const CLOSE_TOO_MANY = 4429;

const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

const TRANSIENT_DIAL_ERROR_CODES = new Set([
  "ECONNRESET",
  "EPIPE",
  "ECONNABORTED",
  "ETIMEDOUT",
  "ESOCKETTIMEDOUT",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "EAI_AGAIN",
  "ERR_SOCKET_CLOSED",
  "ERR_SOCKET_CONNECTION_TIMEOUT",
  "ECONNREFUSED",
]);

export function rawDataToBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

export function isSendableWsCloseCode(code: number): boolean {
  if (!Number.isInteger(code)) return false;
  if (code === 1000 || code === 1001 || code === 1002 || code === 1003) return true;
  if (code >= 1007 && code <= 1011) return true;
  return code >= 3000 && code <= 4999;
}

export function sanitizeLocalHeaders(
  incoming: Record<string, string | string[] | undefined>,
  stripHost: boolean,
  lanPeer = false,
): MuxHeaders {
  const out: MuxHeaders = {};
  for (const [rawKey, value] of Object.entries(incoming)) {
    if (value === undefined) continue;
    const key = rawKey.toLowerCase();
    if (!isValidHttpToken(key)) continue;
    if (HOP_BY_HOP_HEADERS.has(key)) continue;
    if (stripHost && key === "host") continue;
    if (lanPeer && stripPeerRequestHeader(key)) continue;
    const sanitized = sanitizeHttpHeaderValue(value);
    if (sanitized === undefined) continue;
    out[key] = sanitized;
  }
  return out;
}

export function writeLocalResponseHead(
  res: ServerResponse,
  status: number,
  headers: Record<string, string | string[] | undefined>,
): boolean {
  if (res.destroyed || res.writableEnded) return false;
  try {
    res.writeHead(status, sanitizeLocalHeaders(headers, false));
    res.flushHeaders();
    return true;
  } catch {
    if (!res.headersSent && !res.destroyed && !res.writableEnded) {
      res.writeHead(502, { "content-type": "text/plain" }).end("Invalid remote HTTP response");
    } else if (!res.destroyed) {
      res.destroy();
    }
    return false;
  }
}

export function toHttpPolicyUrl(relayUrl: string): URL {
  const parsed = new URL(relayUrl);
  if (parsed.protocol === "wss:") parsed.protocol = "https:";
  else if (parsed.protocol === "ws:") parsed.protocol = "http:";
  return parsed;
}

/**
 * Resolve the ordered WebSocket transport list for dialing a Relay v2 endpoint.
 *
 * - Pinned `wss://` relays always use the direct SPKI-pinned TLS socket (`[undefined]`).
 * - Explicit `transport` forces that single transport.
 * - When Node env proxy is active (`NODE_USE_ENV_PROXY=1` + proxy URL and not matched by
 *   `NO_PROXY`), tries both `"proxy"` and `"direct"` (starting with `preferredTransport` when
 *   one previously succeeded, otherwise `"proxy"` first).
 * - Otherwise uses default direct dialing (`[undefined]`).
 */
export function resolvePeerRelayV2DialTransports(
  connectUrl: string,
  options: {
    readonly pin?: string | undefined;
    readonly transport?: RelayV2TransportMode | undefined;
    readonly preferredTransport?: RelayV2TransportMode | undefined;
    readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  } = {},
): readonly (RelayV2TransportMode | undefined)[] {
  if (options.pin && connectUrl.toLowerCase().startsWith("wss:")) {
    return [undefined];
  }
  if (options.transport !== undefined) {
    return [options.transport];
  }
  if (!isEnvProxyActiveForUrl(connectUrl, options.env)) {
    return [undefined];
  }
  return options.preferredTransport === "direct" ? ["direct", "proxy"] : ["proxy", "direct"];
}

function collectErrorCodes(error: unknown, seen = new Set<unknown>()): string[] {
  if (!error || typeof error !== "object" || seen.has(error)) return [];
  seen.add(error);
  const codes: string[] = [];
  const rec = error as { code?: unknown; cause?: unknown; errors?: unknown };
  if (typeof rec.code === "string" && rec.code.length > 0) {
    codes.push(rec.code);
  }
  if (Array.isArray(rec.errors)) {
    for (const inner of rec.errors) {
      codes.push(...collectErrorCodes(inner, seen));
    }
  }
  if (rec.cause !== undefined) {
    codes.push(...collectErrorCodes(rec.cause, seen));
  }
  return codes;
}

/**
 * Returns true for transient TCP/TLS socket errors during Relay v2 dial (such as `ECONNRESET` or
 * pre-TLS disconnect) where a single fast retry on the same relay or falling over between proxy
 * and direct paths is preferable to immediately running sibling-node failover.
 */
export function isTransientRelayDialError(error: unknown): boolean {
  if (error instanceof PeerHostPolicyError || error instanceof RelayV2CryptoError) {
    return false;
  }
  for (const code of collectErrorCodes(error)) {
    if (TRANSIENT_DIAL_ERROR_CODES.has(code)) return true;
  }
  if (error instanceof Error) {
    const msg = error.message;
    if (
      /\bECONNRESET\b|\bEPIPE\b|\bECONNABORTED\b|\bETIMEDOUT\b|\bECONNREFUSED\b/u.test(msg) ||
      /before secure TLS connection was established/iu.test(msg) ||
      /socket hang up/iu.test(msg)
    ) {
      return true;
    }
  }
  return false;
}

export interface ClassifiedRelayDialFailure {
  readonly error: RpcError;
  readonly authRejected: boolean;
  readonly offline: boolean;
  readonly failoverEligible: boolean;
  readonly dropResumable: boolean;
  readonly transportError: boolean;
}

export function classifyUnexpectedRelayHttpResponse(
  statusCode: number,
  rawBody: string,
): ClassifiedRelayDialFailure {
  const body = rawBody.trim().toLowerCase();
  if (statusCode === 401) {
    return {
      error: new RpcError("remote/auth-error", "Remote peer rejected the access token"),
      authRejected: true,
      offline: false,
      failoverEligible: false,
      dropResumable: true,
      transportError: false,
    };
  }
  if (statusCode === 403) {
    return {
      error: new RpcError("remote/offline", "Remote peer is disabled on Relay v2"),
      authRejected: false,
      offline: false,
      failoverEligible: false,
      dropResumable: true,
      transportError: false,
    };
  }
  if (statusCode === 429) {
    const nonNodeLimit = body.includes("daily_quota_exceeded") || body.includes("too_many");
    return {
      error: new RpcError(
        "remote/offline",
        nonNodeLimit
          ? "Remote peer reached Relay v2 quota or client limit"
          : "Relay v2 node monthly quota reached",
      ),
      authRejected: false,
      offline: false,
      failoverEligible: !nonNodeLimit,
      dropResumable: false,
      transportError: false,
    };
  }
  if (statusCode === 503 || statusCode >= 500) {
    return {
      error: new RpcError(
        "remote/offline",
        `Relay v2 node unavailable (HTTP ${String(statusCode)})`,
      ),
      authRejected: false,
      offline: false,
      failoverEligible: true,
      dropResumable: false,
      transportError: true,
    };
  }
  return {
    error: new RpcError("remote/offline", `Relay v2 handshake failed (HTTP ${String(statusCode)})`),
    authRejected: false,
    offline: false,
    failoverEligible: false,
    dropResumable: false,
    transportError: false,
  };
}

export function classifyRelayCloseFrame(
  code: number,
  rawReason: Buffer | undefined,
  deferDropOnOffline: boolean,
): ClassifiedRelayDialFailure {
  const closeReason = rawReason ? rawReason.toString("utf8").trim().toLowerCase() : "";
  if (code === CLOSE_UNAUTHORIZED) {
    return {
      error: new RpcError("remote/auth-error", "Remote peer rejected the access token"),
      authRejected: true,
      offline: false,
      failoverEligible: false,
      dropResumable: true,
      transportError: false,
    };
  }
  if (code === CLOSE_FORBIDDEN) {
    return {
      error: new RpcError("remote/offline", "Remote peer is disabled on Relay v2"),
      authRejected: false,
      offline: false,
      failoverEligible: false,
      dropResumable: true,
      transportError: false,
    };
  }
  if (code === CLOSE_OFFLINE) {
    return {
      error: new RpcError("remote/offline", "Remote peer is offline on Relay v2"),
      authRejected: false,
      offline: true,
      failoverEligible: true,
      dropResumable: !deferDropOnOffline,
      transportError: false,
    };
  }
  if (code === CLOSE_TOO_MANY) {
    const isNodeMonthlyQuota =
      closeReason === "monthly_quota_draining" || closeReason === "monthly_quota_exceeded";
    return {
      error: new RpcError(
        "remote/offline",
        isNodeMonthlyQuota
          ? `Relay v2 node monthly quota (${closeReason})`
          : closeReason === "daily_quota_exceeded"
            ? "Remote peer reached daily Relay v2 traffic quota"
            : "Remote peer reached Relay v2 client limit",
      ),
      authRejected: false,
      offline: false,
      failoverEligible: isNodeMonthlyQuota,
      dropResumable: false,
      transportError: false,
    };
  }
  return {
    error: new RpcError("remote/offline", `Relay v2 tunnel closed (${String(code)})`),
    authRejected: false,
    offline: false,
    failoverEligible: true,
    dropResumable: false,
    transportError: false,
  };
}

/** Returns true for non-control inbound mux frames (HTTP/WS business traffic). */
export function isBusinessInboundMuxFrame(frame: MuxFrame): boolean {
  return frame.type !== MUX_ACK && frame.type !== MUX_PING && frame.type !== MUX_PONG;
}

/**
 * Returns true when an inbound business mux frame carries a substantive payload chunk (excluding
 * tiny stream heartbeats such as 1-byte newline keepalives) that justifies deferring the next
 * scheduled `MUX_PING` probe during bulk transfers.
 */
export function isSubstantiveInboundMuxFrame(frame: MuxFrame, rawFrameBytes: number): boolean {
  return isBusinessInboundMuxFrame(frame) && rawFrameBytes >= SUBSTANTIVE_INBOUND_FRAME_BYTES;
}

export interface RelayV2KeepaliveHooks {
  readonly intervalMs: number;
  readonly timeoutMs: number;
  readonly isActiveWs: (ws: WebSocket) => boolean;
  readonly preparePingAckSeq: () => bigint;
  readonly sendPingFrame: (payload: Buffer) => boolean;
}

/**
 * Coordinates periodic `MUX_PING` keepalive probes while avoiding false timeouts during slow bulk
 * downloads: substantive inbound payload frames defer the next scheduled ping (bounded to 2x
 * interval), and active inbound business frames extend an in-flight pong wait (bounded to 3x
 * timeout) while still terminating genuinely blackholed sockets on schedule.
 */
export class RelayV2KeepaliveController {
  private keepaliveTimer: NodeJS.Timeout | undefined;
  private pongTimer: NodeJS.Timeout | undefined;
  private pendingPingTokenHex: string | undefined;
  private lastCycleAt = 0;
  private pingSentAt = 0;

  constructor(private readonly hooks: RelayV2KeepaliveHooks) {}

  clear(): void {
    if (this.keepaliveTimer !== undefined) {
      clearTimeout(this.keepaliveTimer);
      this.keepaliveTimer = undefined;
    }
    if (this.pongTimer !== undefined) {
      clearTimeout(this.pongTimer);
      this.pongTimer = undefined;
    }
    this.pendingPingTokenHex = undefined;
    this.pingSentAt = 0;
    this.lastCycleAt = 0;
  }

  schedule(ws: WebSocket, resetCycle = true): void {
    if (this.hooks.intervalMs <= 0 || !this.hooks.isActiveWs(ws)) return;
    if (this.pendingPingTokenHex !== undefined) return;
    const now = Date.now();
    if (resetCycle || this.lastCycleAt === 0) {
      this.lastCycleAt = now;
    }
    const maxDeadline = this.lastCycleAt + this.hooks.intervalMs * 2;
    const delayMs = Math.max(0, Math.min(this.hooks.intervalMs, maxDeadline - now));
    if (this.keepaliveTimer !== undefined) {
      clearTimeout(this.keepaliveTimer);
      this.keepaliveTimer = undefined;
    }
    this.keepaliveTimer = setTimeout(() => {
      this.keepaliveTimer = undefined;
      this.sendPing(ws);
    }, delayMs);
    this.keepaliveTimer.unref();
  }

  noteInboundTraffic(ws: WebSocket, frame: MuxFrame, rawFrameBytes: number): void {
    if (this.hooks.intervalMs <= 0 || !this.hooks.isActiveWs(ws)) return;
    if (this.pendingPingTokenHex !== undefined) {
      if (isBusinessInboundMuxFrame(frame)) {
        this.armPongTimer(ws, this.pendingPingTokenHex);
      }
      return;
    }
    if (isSubstantiveInboundMuxFrame(frame, rawFrameBytes)) {
      this.schedule(ws, false);
    }
  }

  handlePong(ws: WebSocket, tokenHex: string | undefined): void {
    if (!tokenHex || this.pendingPingTokenHex !== tokenHex) return;
    this.pendingPingTokenHex = undefined;
    this.pingSentAt = 0;
    if (this.pongTimer !== undefined) {
      clearTimeout(this.pongTimer);
      this.pongTimer = undefined;
    }
    if (this.hooks.isActiveWs(ws)) {
      this.schedule(ws, true);
    }
  }

  private armPongTimer(ws: WebSocket, tokenHex: string): void {
    if (this.pongTimer !== undefined) {
      clearTimeout(this.pongTimer);
      this.pongTimer = undefined;
    }
    const hardDeadline = this.pingSentAt + this.hooks.timeoutMs * 3;
    const remainingMs = Math.max(0, Math.min(this.hooks.timeoutMs, hardDeadline - Date.now()));
    this.pongTimer = setTimeout(() => {
      this.pongTimer = undefined;
      if (this.pendingPingTokenHex !== tokenHex) return;
      this.pendingPingTokenHex = undefined;
      this.pingSentAt = 0;
      if (this.hooks.isActiveWs(ws)) {
        ws.terminate();
      }
    }, remainingMs);
    this.pongTimer.unref();
  }

  private sendPing(ws: WebSocket): void {
    if (!this.hooks.isActiveWs(ws) || this.pendingPingTokenHex !== undefined) return;
    const token = randomBytes(8);
    const tokenHex = token.toString("hex");
    this.pendingPingTokenHex = tokenHex;
    this.pingSentAt = Date.now();
    const recvSeq = this.hooks.preparePingAckSeq();
    this.armPongTimer(ws, tokenHex);
    const sent = this.hooks.sendPingFrame(encodePingAckPayload(recvSeq, token));
    if (!sent && this.pendingPingTokenHex === tokenHex) {
      this.clear();
    }
  }
}
