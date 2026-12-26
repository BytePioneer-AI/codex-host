/**
 * Desktop unified account signaling client for Cloudflare UserSignalDO (Phase 2).
 *
 * Connects all Desktop network modes (official relay, self-hosted relay, Tailscale, LAN,
 * and local-only) through one Hibernation-compatible WebSocket channel (`/v1/signal/ws`)
 * using isolated `signalToken` credentials, low-frequency D1 directory renewal (24h),
 * in-place `auth_refresh`, and end-to-end encrypted PeerShare pairing.
 *
 * Self-hosted business traffic is NEVER redirected to the official relay: PeerShare
 * payloads carry the host's own declared transport (`trustDomain: "self-hosted"` etc.)
 * strictly inside AES-256-GCM ciphertexts.
 */

import { randomUUID, type webcrypto } from "node:crypto";
import type { RemotePeerRelayV2Config } from "@codexhost/shared-contracts";
import WebSocket from "ws";
import { z } from "zod";
import type { AccountClient, MintedSignalToken } from "./account-client.ts";
import {
  classifyShareReachability,
  computeShareFingerprint,
  encryptSelfShare,
  type LocalShareInfo,
  type ShareEndpoint,
} from "./account-device-pairing-helpers.ts";
import {
  decryptPeerShareEnvelope,
  derivePairSessionKeys,
  generateEphemeralPairKeyPair,
} from "./device-pair-crypto.ts";

export type SignalReachability = "global" | "tailscale" | "lan" | "none";
export type SignalTransportKind =
  "official_relay" | "self_hosted_relay" | "tailscale" | "lan" | "direct";

export interface DesktopSignalProfile {
  readonly name: string;
  readonly platform: string;
  readonly appVersion?: string | undefined;
  readonly clientRole: "host";
  readonly remoteAccessEnabled: boolean;
  readonly reachability: SignalReachability;
  readonly transportKinds: readonly SignalTransportKind[];
  readonly relayHostId?: string | null | undefined;
  readonly shareFingerprint?: string | null | undefined;
  readonly supportsSignalPair: boolean;
}

export interface SignalDeviceView {
  readonly deviceId: string;
  readonly name: string;
  readonly platform: string;
  readonly appVersion: string | null;
  readonly clientRole: "host" | "client";
  readonly signalOnline: boolean;
  readonly signalManaged?: boolean | undefined;
  readonly remoteAccessEnabled: boolean;
  readonly reachability: SignalReachability;
  readonly transportKinds: readonly string[];
  readonly relayHostId: string | null;
  readonly shareFingerprint: string | null;
  readonly supportsSignalPair: boolean;
  readonly connEpoch: number;
  readonly lastSeenAt: number;
  readonly source?: "signal_live" | "directory_cache" | undefined;
}

export interface SignalWebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  on(event: "open", listener: () => void): void;
  on(event: "message", listener: (data: WebSocket.RawData | string) => void): void;
  on(event: "close", listener: (code: number, reason: Buffer | string) => void): void;
  on(event: "error", listener: (err: Error) => void): void;
}

export interface SignalAccountClientOptions {
  readonly accountClient: Pick<AccountClient, "status" | "mintSignalToken">;
  readonly localDeviceId: string;
  readonly getProfile: () => Promise<DesktopSignalProfile> | DesktopSignalProfile;
  readonly resolveSelfShare: () => Promise<LocalShareInfo | undefined>;
  readonly introducePeer: (
    input: {
      origin: string;
      token: string;
      name: string;
      relayV2?: RemotePeerRelayV2Config | undefined;
      expectedNodeId?: string | undefined;
    },
    options?: { allowSameAccountUpdate?: boolean },
  ) => Promise<unknown>;
  readonly isSuppressed?: ((deviceId: string) => boolean) | undefined;
  readonly autoPair?: boolean | undefined;
  readonly onDevicesChanged?: ((devices: SignalDeviceView[]) => void) | undefined;
  readonly onDeviceEvent?: ((event: Record<string, unknown>) => void) | undefined;
  readonly createWebSocket?:
    ((url: string, headers: Record<string, string>) => SignalWebSocketLike) | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly now?: (() => number) | undefined;
  readonly pairTimeoutMs?: number | undefined;
  readonly reconnectBaseMs?: number | undefined;
  readonly reconnectMaxMs?: number | undefined;
  readonly authRefreshLeadMs?: number | undefined;
  readonly authRefreshRetryBaseMs?: number | undefined;
  readonly authRefreshRetryMaxMs?: number | undefined;
  readonly authRefreshAckTimeoutMs?: number | undefined;
  readonly minAuthRefreshDelayMs?: number | undefined;
}

const DEFAULT_KEEPALIVE_MS = 60_000;
const DEFAULT_ONLINE_TIMEOUT_MS = 150_000;
const DEFAULT_DIRECTORY_RENEW_MS = 24 * 60 * 60 * 1000;
const DEFAULT_AUTH_REFRESH_LEAD_MS = 5 * 60_000;
const MIN_AUTH_REFRESH_DELAY_MS = 30_000;
const DEFAULT_AUTH_REFRESH_RETRY_BASE_MS = 30_000;
const DEFAULT_AUTH_REFRESH_RETRY_MAX_MS = 15 * 60_000;
const DEFAULT_AUTH_REFRESH_ACK_TIMEOUT_MS = 15_000;
const DEFAULT_PAIR_TIMEOUT_MS = 25_000;
const DEFAULT_RECONNECT_BASE_MS = 1_000;
const DEFAULT_RECONNECT_MAX_MS = 15 * 60_000;
const MAX_RETRY_AFTER_MS = 30 * 60_000;
const DIRECTORY_RETRY_BASE_MS = 30_000;
const DIRECTORY_RETRY_MAX_MS = 30 * 60_000;
const MAX_INCOMING_PAIR_KEYS = 32;

export class SignalPairError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly fallbackable: boolean,
  ) {
    super(message);
    this.name = "SignalPairError";
  }
}

export interface SignalPairResult {
  readonly requestId: string;
  readonly toDeviceId: string;
  readonly sasCode: string;
  readonly bidirectional: boolean;
  readonly shareFingerprint?: string | null | undefined;
}

const signalDeviceViewSchema = z.object({
  deviceId: z.string().min(1),
  name: z.string().default(""),
  platform: z.string().default("unknown"),
  appVersion: z.string().nullable().optional().default(null),
  clientRole: z.enum(["host", "client"]).optional().default("host"),
  signalOnline: z.boolean().optional().default(false),
  signalManaged: z.boolean().optional(),
  remoteAccessEnabled: z.boolean().optional().default(false),
  reachability: z.enum(["global", "tailscale", "lan", "none"]).optional().default("none"),
  transportKinds: z.array(z.string()).optional().default([]),
  relayHostId: z.string().nullable().optional().default(null),
  shareFingerprint: z.string().nullable().optional().default(null),
  supportsSignalPair: z.boolean().optional().default(false),
  connEpoch: z.number().optional().default(0),
  lastSeenAt: z.number().optional().default(0),
  source: z.enum(["signal_live", "directory_cache"]).optional(),
});

const signalDevicesResponseSchema = z.object({
  serverTime: z.number().optional(),
  devices: z.array(signalDeviceViewSchema),
});

function isTailscaleOrigin(origin: string): boolean {
  try {
    const host = new URL(origin).hostname.toLowerCase();
    if (host.endsWith(".ts.net")) return true;
    const m = /^100\.(\d+)\.(\d+)\.(\d+)$/.exec(host);
    if (m) {
      const second = Number.parseInt(m[1]!, 10);
      if (second >= 64 && second <= 127) return true;
    }
  } catch {
    return false;
  }
  return false;
}

function isOfficialRelayUrl(relayUrl: string): boolean {
  try {
    const host = new URL(relayUrl).hostname.toLowerCase();
    return host === "ws.chost.dev" || host.endsWith(".n.chost.dev");
  } catch {
    return false;
  }
}

function asShareEndpoint(share: LocalShareInfo | undefined): ShareEndpoint | undefined {
  if (!share || "error" in share) return undefined;
  return share;
}

/** Build the non-sensitive 3-axis signaling profile from local host state and share info. */
export function buildDesktopSignalProfile(params: {
  name: string;
  platform: string;
  appVersion?: string | undefined;
  share?: LocalShareInfo | undefined;
  relayHostId?: string | undefined;
}): DesktopSignalProfile {
  const { name, platform, appVersion, relayHostId } = params;
  const share = asShareEndpoint(params.share);
  if (!share) {
    return {
      name,
      platform,
      ...(appVersion ? { appVersion } : {}),
      clientRole: "host",
      remoteAccessEnabled: false,
      reachability: "none",
      transportKinds: [],
      relayHostId: null,
      shareFingerprint: null,
      supportsSignalPair: false,
    };
  }

  const transportKinds: SignalTransportKind[] = [];
  let reachability: SignalReachability = "none";

  if (share.relayV2) {
    const isOfficial =
      share.relayV2.trustDomain === "official" ||
      (share.relayV2.trustDomain === undefined && isOfficialRelayUrl(share.relayV2.relayUrl));
    transportKinds.push(isOfficial ? "official_relay" : "self_hosted_relay");
    reachability = "global";
  }

  if (isTailscaleOrigin(share.origin)) {
    if (!transportKinds.includes("tailscale")) transportKinds.push("tailscale");
    if (reachability === "none") reachability = "tailscale";
  } else {
    const baseReach = classifyShareReachability(share);
    if (baseReach === "lan") {
      if (!transportKinds.includes("lan")) transportKinds.push("lan");
      if (reachability === "none") reachability = "lan";
    } else if (baseReach === "global" && !share.relayV2) {
      transportKinds.push("direct");
      reachability = "global";
    }
  }

  return {
    name,
    platform,
    ...(appVersion ? { appVersion } : {}),
    clientRole: "host",
    remoteAccessEnabled: true,
    reachability,
    transportKinds,
    relayHostId: share.relayV2?.hostId ?? relayHostId ?? null,
    shareFingerprint: computeShareFingerprint(share),
    supportsSignalPair: true,
  };
}

interface PendingOutgoingPair {
  readonly requestId: string;
  readonly toDeviceId: string;
  readonly privateKey: webcrypto.CryptoKey;
  readonly timer: NodeJS.Timeout;
  stage: "awaiting_response" | "awaiting_finalized";
  resolve: (result: SignalPairResult) => void;
  reject: (err: Error) => void;
  sasCode?: string | undefined;
  bidirectional?: boolean | undefined;
  shareFingerprint?: string | null | undefined;
}

interface PendingIncomingPair {
  readonly fromDeviceId: string;
  readonly keyAtoB: webcrypto.CryptoKey;
  readonly expiresAt: number;
}

function defaultCreateWebSocket(url: string, headers: Record<string, string>): SignalWebSocketLike {
  return new WebSocket(url, { headers });
}

export class SignalAccountClient {
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly createWebSocket: (
    url: string,
    headers: Record<string, string>,
  ) => SignalWebSocketLike;
  private readonly pairTimeoutMs: number;
  private readonly reconnectBaseMs: number;
  private readonly reconnectMaxMs: number;
  private readonly authRefreshLeadMs: number;
  private readonly authRefreshRetryBaseMs: number;
  private readonly authRefreshRetryMaxMs: number;
  private readonly authRefreshAckTimeoutMs: number;
  private readonly minAuthRefreshDelayMs: number;
  private readonly autoPair: boolean;

  private started = false;
  private closed = false;
  private fatalAuthStopped = false;
  private ws: SignalWebSocketLike | undefined;
  private currentToken: MintedSignalToken | undefined;
  private pendingAuthRefreshToken: MintedSignalToken | undefined;
  private connEpoch = 0;
  private lastPongAtMs = 0;
  private reconnectAttempts = 0;
  private authRefreshRetryAttempts = 0;
  private authRefreshInFlight = false;
  private lastDirectoryProfileKey = "";
  private lastDirectorySyncedAtMs = 0;
  private directoryRetryAttempts = 0;
  private directoryInFlight = false;
  private directoryTimerTargetAtMs = 0;
  private retryAfterUntilMs = 0;

  private keepaliveTimer: NodeJS.Timeout | undefined;
  private authRefreshTimer: NodeJS.Timeout | undefined;
  private authRefreshAckTimer: NodeJS.Timeout | undefined;
  private reconnectTimer: NodeJS.Timeout | undefined;
  private directoryTimer: NodeJS.Timeout | undefined;

  private readonly outgoingPairs = new Map<string, PendingOutgoingPair>();
  private readonly incomingPairs = new Map<string, PendingIncomingPair>();

  constructor(private readonly options: SignalAccountClientOptions) {
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.now = options.now ?? (() => Date.now());
    this.createWebSocket = options.createWebSocket ?? defaultCreateWebSocket;
    this.pairTimeoutMs = Math.max(1_000, options.pairTimeoutMs ?? DEFAULT_PAIR_TIMEOUT_MS);
    this.reconnectBaseMs = Math.max(20, options.reconnectBaseMs ?? DEFAULT_RECONNECT_BASE_MS);
    this.reconnectMaxMs = Math.max(
      this.reconnectBaseMs,
      options.reconnectMaxMs ?? DEFAULT_RECONNECT_MAX_MS,
    );
    this.authRefreshLeadMs = Math.max(0, options.authRefreshLeadMs ?? DEFAULT_AUTH_REFRESH_LEAD_MS);
    this.authRefreshRetryBaseMs = Math.max(
      20,
      options.authRefreshRetryBaseMs ?? DEFAULT_AUTH_REFRESH_RETRY_BASE_MS,
    );
    this.authRefreshRetryMaxMs = Math.max(
      this.authRefreshRetryBaseMs,
      options.authRefreshRetryMaxMs ?? DEFAULT_AUTH_REFRESH_RETRY_MAX_MS,
    );
    this.authRefreshAckTimeoutMs = Math.max(
      50,
      options.authRefreshAckTimeoutMs ?? DEFAULT_AUTH_REFRESH_ACK_TIMEOUT_MS,
    );
    this.minAuthRefreshDelayMs = Math.max(
      10,
      options.minAuthRefreshDelayMs ?? MIN_AUTH_REFRESH_DELAY_MS,
    );
    this.autoPair = options.autoPair === true;
  }

  get isConnected(): boolean {
    return Boolean(this.ws && this.ws.readyState === 1);
  }

  get currentConnEpoch(): number {
    return this.connEpoch;
  }

  get activeTokenExpiresAtMs(): number | undefined {
    return this.currentToken?.expiresAtMs;
  }

  hasActiveCryptoMaterial(): boolean {
    return this.outgoingPairs.size > 0 || this.incomingPairs.size > 0;
  }

  start(): void {
    if (this.closed || this.started) return;
    this.started = true;
    void this.connectOnce(false);
    void this.syncDirectoryIfNeeded("startup");
  }

  stop(): void {
    this.closed = true;
    this.started = false;
    this.clearTimers();
    this.rejectAllPendingPairs(new Error("Signal client stopped"));
    this.incomingPairs.clear();
    if (this.ws) {
      const sock = this.ws;
      this.ws = undefined;
      try {
        sock.close(1000, "client_stopped");
      } catch {
        // ignore close error
      }
    }
    this.currentToken = undefined;
    this.retryAfterUntilMs = 0;
  }

  /** Push local profile change (name / relay / reachability) to live DO WS and low-freq D1 directory. */
  notifyProfileChanged(): void {
    if (this.closed || !this.started) return;
    void this.sendProfileUpdate();
    void this.syncDirectoryIfNeeded("change");
  }

  private clearTimers(): void {
    this.clearSocketTimers();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    if (this.directoryTimer) {
      clearTimeout(this.directoryTimer);
      this.directoryTimer = undefined;
      this.directoryTimerTargetAtMs = 0;
    }
  }

  private clearSocketTimers(): void {
    if (this.keepaliveTimer) {
      clearInterval(this.keepaliveTimer);
      this.keepaliveTimer = undefined;
    }
    if (this.authRefreshTimer) {
      clearTimeout(this.authRefreshTimer);
      this.authRefreshTimer = undefined;
    }
    if (this.authRefreshAckTimer) {
      clearTimeout(this.authRefreshAckTimer);
      this.authRefreshAckTimer = undefined;
    }
    this.pendingAuthRefreshToken = undefined;
    this.authRefreshInFlight = false;
  }

  private rejectAllPendingPairs(err: Error): void {
    for (const pending of this.outgoingPairs.values()) {
      clearTimeout(pending.timer);
      pending.reject(err);
    }
    this.outgoingPairs.clear();
  }

  private resolveHttpOrigin(): string | null {
    const raw = this.currentToken?.signalUrl;
    if (!raw) return null;
    try {
      const u = new URL(raw);
      const protocol =
        u.protocol === "wss:" ? "https:" : u.protocol === "ws:" ? "http:" : u.protocol;
      return `${protocol}//${u.host}`;
    } catch {
      return null;
    }
  }

  private async connectOnce(forceTokenRefresh: boolean): Promise<void> {
    if (this.closed || !this.started) return;
    if (this.options.accountClient.status().state !== "signed-in") return;

    let minted: MintedSignalToken;
    try {
      minted = await this.options.accountClient.mintSignalToken(this.options.localDeviceId, {
        clientRole: "host",
        forceRefresh: forceTokenRefresh,
      });
    } catch (err) {
      if (this.isFatalAuthError(err)) {
        return;
      }
      const details = (err as { details?: { error?: unknown; retryAfterMs?: unknown } })?.details;
      const code = typeof details?.error === "string" ? details.error : undefined;
      const retryAfterMs =
        typeof details?.retryAfterMs === "number" && Number.isFinite(details.retryAfterMs)
          ? Math.min(MAX_RETRY_AFTER_MS, Math.max(0, details.retryAfterMs))
          : 0;
      const minDelayMs =
        code === "signal_disabled" ? Math.max(this.reconnectMaxMs, retryAfterMs) : retryAfterMs;
      if (minDelayMs > 0) {
        this.retryAfterUntilMs = Math.max(this.retryAfterUntilMs, this.now() + minDelayMs);
      }
      this.scheduleReconnect(false, minDelayMs);
      return;
    }

    if (this.closed || !this.started) return;
    this.currentToken = minted;

    const sock = this.createWebSocket(minted.signalUrl, {
      authorization: `Bearer ${minted.signalToken}`,
    });
    this.ws = sock;
    this.lastPongAtMs = this.now();

    sock.on("open", () => {
      if (this.ws !== sock || this.closed) return;
      this.reconnectAttempts = 0;
      this.authRefreshRetryAttempts = 0;
      this.retryAfterUntilMs = 0;
      this.fatalAuthStopped = false;
      this.lastPongAtMs = this.now();
      this.armKeepalive(minted);
      this.armAuthRefresh(minted);
      void this.sendRegister(sock);
    });

    sock.on("message", (raw) => {
      if (this.ws !== sock || this.closed) return;
      const text =
        typeof raw === "string" ? raw : Buffer.isBuffer(raw) ? raw.toString("utf8") : String(raw);
      void this.handleMessage(sock, text);
    });

    sock.on("close", (code, rawReason) => {
      if (this.ws !== sock) return;
      this.ws = undefined;
      this.clearSocketTimers();
      this.rejectAllPendingPairs(
        new SignalPairError("not_connected", `Signal connection closed (${String(code)})`, true),
      );
      const reason = typeof rawReason === "string" ? rawReason : rawReason.toString("utf8");
      if (this.closed || !this.started || this.fatalAuthStopped) return;
      if (code === 1000 || code === 4403) return;
      if (code === 4409 && reason === "device_session_superseded") return;
      if (code === 4410) {
        // Pure server-side rollback / grayscale disable: back off cleanly without hot-looping.
        this.retryAfterUntilMs = Math.max(this.retryAfterUntilMs, this.now() + this.reconnectMaxMs);
        this.scheduleReconnect(false, this.reconnectMaxMs);
        return;
      }
      if (code === 4401 || code === 4001) {
        // Attempt a fresh token mint after any active Retry-After window; revoked sessions stop cleanly.
        const remainingGateMs = Math.max(0, this.retryAfterUntilMs - this.now());
        this.scheduleReconnect(true, remainingGateMs);
        return;
      }
      this.scheduleReconnect(false, Math.max(0, this.retryAfterUntilMs - this.now()));
    });

    sock.on("error", () => {
      // Close event handles cleanup & reconnect backoff.
    });
  }

  private armKeepalive(token: MintedSignalToken): void {
    if (this.keepaliveTimer) clearInterval(this.keepaliveTimer);
    const intervalMs = Math.max(5_000, token.keepaliveIntervalMs || DEFAULT_KEEPALIVE_MS);
    const timeoutMs = Math.max(intervalMs * 2, token.onlineTimeoutMs || DEFAULT_ONLINE_TIMEOUT_MS);
    this.keepaliveTimer = setInterval(() => {
      if (this.closed || !this.ws || this.ws.readyState !== 1) return;
      if (this.now() - this.lastPongAtMs > timeoutMs) {
        try {
          this.ws.close(4000, "pong_timeout");
        } catch {
          // ignore
        }
        return;
      }
      try {
        this.ws.send("ping");
      } catch {
        // close listener handles reconnect
      }
    }, intervalMs);
    this.keepaliveTimer.unref();
  }

  private tokenRemainingMs(token: MintedSignalToken): number {
    if (token.issuedAtMs !== undefined && token.expiresAtMs > token.issuedAtMs) {
      return token.receivedAtMs + (token.expiresAtMs - token.issuedAtMs) - this.now();
    }
    return token.expiresAtMs - this.now();
  }

  private armAuthRefresh(token: MintedSignalToken): void {
    if (this.authRefreshTimer) {
      clearTimeout(this.authRefreshTimer);
      this.authRefreshTimer = undefined;
    }
    if (this.authRefreshAckTimer) {
      clearTimeout(this.authRefreshAckTimer);
      this.authRefreshAckTimer = undefined;
    }
    const remainingMs = this.tokenRemainingMs(token);
    if (remainingMs <= 0) {
      this.authRefreshTimer = setTimeout(() => {
        this.authRefreshTimer = undefined;
        void this.refreshAuthInPlace();
      }, this.minAuthRefreshDelayMs);
      this.authRefreshTimer.unref();
      return;
    }
    const leadMs = Math.min(this.authRefreshLeadMs, Math.max(0, Math.floor(remainingMs * 0.25)));
    const delayMs = Math.max(this.minAuthRefreshDelayMs, remainingMs - leadMs);
    this.authRefreshTimer = setTimeout(() => {
      this.authRefreshTimer = undefined;
      void this.refreshAuthInPlace();
    }, delayMs);
    this.authRefreshTimer.unref();
  }

  private isFatalAuthError(err: unknown): boolean {
    const rpcCode = (err as { code?: unknown })?.code;
    const details = (
      err as { details?: { error?: unknown; status?: unknown; transient?: unknown } }
    )?.details;
    if (rpcCode === "account/refresh-transient-failed" || details?.transient === true) {
      return false;
    }
    const status = typeof details?.status === "number" ? details.status : undefined;
    if (status !== undefined && (status >= 500 || status === 429)) {
      return false;
    }
    const detailError = details?.error;
    if (
      rpcCode === "account/signed-out" ||
      detailError === "account_disabled" ||
      detailError === "device_session_superseded" ||
      detailError === "session_revoked" ||
      status === 401 ||
      status === 403
    ) {
      return true;
    }
    // Only treat `account/auth-expired` as fatal when AccountClient has actually signed out;
    // if still signed-in, the refresh failure was transient and must remain retryable.
    if (rpcCode === "account/auth-expired") {
      return this.options.accountClient.status().state !== "signed-in";
    }
    return false;
  }

  private handleAuthRefreshFailure(sock: SignalWebSocketLike, retryAfterMs = 0): void {
    if (this.closed || !this.started || this.ws !== sock || sock.readyState !== 1) return;
    if (retryAfterMs > 0) {
      this.retryAfterUntilMs = Math.max(
        this.retryAfterUntilMs,
        this.now() + Math.min(MAX_RETRY_AFTER_MS, retryAfterMs),
      );
    }
    const gateRemainingMs = Math.max(0, this.retryAfterUntilMs - this.now());
    const remainingMs = this.currentToken ? this.tokenRemainingMs(this.currentToken) : 0;
    if (remainingMs <= 0) {
      // Never leave a live WebSocket running past signalToken expiry; reconnect forces a fresh token
      // while honoring any active Retry-After window.
      this.clearSocketTimers();
      try {
        sock.close(4001, "signal_token_expired");
      } catch {
        // ignore close error
      }
      if (gateRemainingMs > 0 && !this.reconnectTimer) {
        this.scheduleReconnect(true, gateRemainingMs);
      }
      return;
    }
    if (gateRemainingMs >= remainingMs) {
      // Server asked us to wait past the current token's remaining lifetime: do NOT retry before
      // Retry-After elapses; only schedule closing the expired socket right at token expiry.
      if (this.authRefreshTimer) clearTimeout(this.authRefreshTimer);
      this.authRefreshTimer = setTimeout(() => {
        this.authRefreshTimer = undefined;
        if (this.closed || !this.started || this.ws !== sock || sock.readyState !== 1) return;
        this.clearSocketTimers();
        try {
          sock.close(4001, "signal_token_expired");
        } catch {
          // ignore close error
        }
      }, remainingMs);
      this.authRefreshTimer.unref();
      return;
    }
    const exp = Math.min(
      this.authRefreshRetryBaseMs * 2 ** Math.min(this.authRefreshRetryAttempts, 8),
      this.authRefreshRetryMaxMs,
    );
    this.authRefreshRetryAttempts += 1;
    const requestedDelay = Math.max(exp, gateRemainingMs);
    const delayMs = Math.min(requestedDelay, Math.max(this.minAuthRefreshDelayMs, remainingMs));
    if (this.authRefreshTimer) clearTimeout(this.authRefreshTimer);
    this.authRefreshTimer = setTimeout(() => {
      this.authRefreshTimer = undefined;
      void this.refreshAuthInPlace();
    }, delayMs);
    this.authRefreshTimer.unref();
  }

  private async refreshAuthInPlace(): Promise<void> {
    if (
      this.closed ||
      !this.started ||
      !this.ws ||
      this.ws.readyState !== 1 ||
      this.authRefreshInFlight
    ) {
      return;
    }
    const sock = this.ws;
    this.authRefreshInFlight = true;
    try {
      const fresh = await this.options.accountClient.mintSignalToken(this.options.localDeviceId, {
        clientRole: "host",
        forceRefresh: true,
      });
      if (this.closed || !this.started || this.ws !== sock || sock.readyState !== 1) return;
      this.pendingAuthRefreshToken = fresh;
      sock.send(JSON.stringify({ type: "auth_refresh", signalToken: fresh.signalToken }));
      if (this.authRefreshAckTimer) clearTimeout(this.authRefreshAckTimer);
      this.authRefreshAckTimer = setTimeout(() => {
        this.authRefreshAckTimer = undefined;
        if (this.ws !== sock || !this.pendingAuthRefreshToken) return;
        this.pendingAuthRefreshToken = undefined;
        this.handleAuthRefreshFailure(sock);
      }, this.authRefreshAckTimeoutMs);
      this.authRefreshAckTimer.unref();
    } catch (err) {
      if (this.closed || !this.started || this.ws !== sock || sock.readyState !== 1) return;
      if (this.isFatalAuthError(err)) {
        this.fatalAuthStopped = true;
        this.clearSocketTimers();
        try {
          sock.close(4401, "auth_revoked");
        } catch {
          // ignore
        }
        return;
      }
      const details = (err as { details?: { error?: unknown; retryAfterMs?: unknown } })?.details;
      const retryAfterMs =
        typeof details?.retryAfterMs === "number" && Number.isFinite(details.retryAfterMs)
          ? Math.min(MAX_RETRY_AFTER_MS, Math.max(0, details.retryAfterMs))
          : 0;
      if (details?.error === "signal_disabled") {
        this.clearSocketTimers();
        try {
          sock.close(4410, "signal_disabled");
        } catch {
          // ignore
        }
        return;
      }
      this.handleAuthRefreshFailure(sock, retryAfterMs);
    } finally {
      this.authRefreshInFlight = false;
    }
  }

  private scheduleReconnect(forceTokenRefresh = false, minDelayMs = 0): void {
    if (this.closed || !this.started || this.reconnectTimer) return;
    const exp = Math.min(
      this.reconnectBaseMs * 2 ** Math.min(this.reconnectAttempts, 10),
      this.reconnectMaxMs,
    );
    this.reconnectAttempts += 1;
    const jitter = Math.floor(exp * 0.2 * Math.random());
    const gateRemainingMs = Math.max(0, this.retryAfterUntilMs - this.now());
    const clampedMin = Math.min(MAX_RETRY_AFTER_MS, Math.max(0, minDelayMs, gateRemainingMs));
    const delayMs = Math.max(exp + jitter, clampedMin);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      void this.connectOnce(forceTokenRefresh);
    }, delayMs);
    this.reconnectTimer.unref();
  }

  private async sendRegister(sock: SignalWebSocketLike): Promise<void> {
    if (this.ws !== sock || sock.readyState !== 1 || this.closed) return;
    const profile = await this.options.getProfile();
    if (this.ws !== sock || sock.readyState !== 1 || this.closed) return;
    sock.send(JSON.stringify({ type: "register", profile }));
  }

  private async sendProfileUpdate(): Promise<void> {
    if (!this.ws || this.ws.readyState !== 1 || this.closed) return;
    const profile = await this.options.getProfile();
    if (!this.ws || this.ws.readyState !== 1 || this.closed) return;
    this.ws.send(JSON.stringify({ type: "update_profile", profile }));
  }

  /** Low-frequency D1 directory renewal (startup, profile change, or every 24h) with failure backoff. */
  async syncDirectoryIfNeeded(trigger: "startup" | "change" | "renew"): Promise<boolean> {
    if (this.closed || !this.started || this.directoryInFlight) return false;
    if (this.options.accountClient.status().state !== "signed-in") return false;
    const gateRemainingMs = this.retryAfterUntilMs - this.now();
    if (gateRemainingMs > 0) {
      const targetAtMs = this.now() + gateRemainingMs;
      if (!this.directoryTimer || this.directoryTimerTargetAtMs > targetAtMs + 1_000) {
        this.armDirectoryRenewal(gateRemainingMs);
      }
      return false;
    }

    const profile = await this.options.getProfile();
    const profileKey = JSON.stringify([
      profile.name,
      profile.platform,
      profile.appVersion ?? "",
      profile.remoteAccessEnabled,
      profile.reachability,
      profile.relayHostId ?? "",
      profile.shareFingerprint ?? "",
    ]);
    const renewMs = this.currentToken?.directoryRenewIntervalMs ?? DEFAULT_DIRECTORY_RENEW_MS;
    const elapsed = this.now() - this.lastDirectorySyncedAtMs;
    if (
      trigger !== "startup" &&
      profileKey === this.lastDirectoryProfileKey &&
      this.lastDirectorySyncedAtMs > 0 &&
      elapsed < renewMs
    ) {
      if (!this.directoryTimer) {
        this.armDirectoryRenewal(Math.max(60_000, renewMs - elapsed));
      }
      return false;
    }

    this.directoryInFlight = true;
    try {
      const minted = await this.options.accountClient.mintSignalToken(this.options.localDeviceId, {
        clientRole: "host",
      });
      this.currentToken = minted;
      const origin = this.resolveHttpOrigin();
      if (!origin) return false;

      const res = await this.fetchImpl(`${origin}/v1/signal/directory`, {
        method: "PUT",
        headers: {
          authorization: `Bearer ${minted.signalToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          deviceId: this.options.localDeviceId,
          ...profile,
        }),
      });
      if (!res.ok) {
        if (res.status === 401 || res.status === 403 || res.status === 409) {
          return false;
        }
        const backoffMs =
          res.status === 429 || res.status === 503 ? await this.recordHttpBackoff(res) : 0;
        this.scheduleDirectoryRetry(backoffMs);
        return false;
      }

      const data = (await res.json().catch(() => ({}))) as { nextRenewAfterMs?: unknown };
      this.lastDirectoryProfileKey = profileKey;
      this.lastDirectorySyncedAtMs = this.now();
      this.directoryRetryAttempts = 0;
      const nextDelay =
        typeof data.nextRenewAfterMs === "number" && data.nextRenewAfterMs >= 60_000
          ? data.nextRenewAfterMs
          : renewMs;
      this.armDirectoryRenewal(nextDelay);
      return true;
    } catch (err) {
      if (this.isFatalAuthError(err)) {
        return false;
      }
      const details = (err as { details?: { error?: unknown; retryAfterMs?: unknown } })?.details;
      const retryAfterMs =
        typeof details?.retryAfterMs === "number" && Number.isFinite(details.retryAfterMs)
          ? Math.min(MAX_RETRY_AFTER_MS, Math.max(0, details.retryAfterMs))
          : 0;
      const minDelayMs =
        details?.error === "signal_disabled"
          ? Math.max(this.reconnectMaxMs, retryAfterMs)
          : retryAfterMs;
      if (minDelayMs > 0) {
        this.retryAfterUntilMs = Math.max(this.retryAfterUntilMs, this.now() + minDelayMs);
      }
      this.scheduleDirectoryRetry(minDelayMs);
      return false;
    } finally {
      this.directoryInFlight = false;
    }
  }

  private armDirectoryRenewal(delayMs: number): void {
    if (this.directoryTimer) clearTimeout(this.directoryTimer);
    if (this.closed || !this.started) {
      this.directoryTimerTargetAtMs = 0;
      return;
    }
    this.directoryTimerTargetAtMs = this.now() + delayMs;
    this.directoryTimer = setTimeout(() => {
      this.directoryTimer = undefined;
      this.directoryTimerTargetAtMs = 0;
      void this.syncDirectoryIfNeeded("renew");
    }, delayMs);
    this.directoryTimer.unref();
  }

  private scheduleDirectoryRetry(minDelayMs = 0): void {
    const expDelay = Math.min(
      DIRECTORY_RETRY_BASE_MS * 2 ** Math.min(this.directoryRetryAttempts, 8),
      DIRECTORY_RETRY_MAX_MS,
    );
    this.directoryRetryAttempts += 1;
    const gateRemainingMs = Math.max(0, this.retryAfterUntilMs - this.now());
    const delayMs = Math.max(
      expDelay,
      Math.min(MAX_RETRY_AFTER_MS, Math.max(0, minDelayMs, gateRemainingMs)),
    );
    this.armDirectoryRenewal(delayMs);
  }

  private async recordHttpBackoff(res: Response): Promise<number> {
    let retryMs = 0;
    const retryHeader = res.headers.get("retry-after")?.trim();
    if (retryHeader) {
      const secs = Number(retryHeader);
      if (Number.isFinite(secs) && secs > 0) {
        retryMs = Math.min(MAX_RETRY_AFTER_MS, Math.round(secs * 1000));
      } else {
        const parsedDate = Date.parse(retryHeader);
        if (Number.isFinite(parsedDate) && parsedDate > this.now()) {
          retryMs = Math.min(MAX_RETRY_AFTER_MS, parsedDate - this.now());
        }
      }
    }
    try {
      const errBody = (await res.clone().json()) as { error?: unknown; retryAfterSec?: unknown };
      if (
        retryMs === 0 &&
        typeof errBody?.retryAfterSec === "number" &&
        Number.isFinite(errBody.retryAfterSec) &&
        errBody.retryAfterSec > 0
      ) {
        retryMs = Math.min(MAX_RETRY_AFTER_MS, Math.round(errBody.retryAfterSec * 1000));
      }
      if (errBody?.error === "signal_disabled") {
        retryMs = Math.max(retryMs, this.reconnectMaxMs);
      }
    } catch {
      // ignore non-json error body
    }
    if (retryMs > 0) {
      this.retryAfterUntilMs = Math.max(this.retryAfterUntilMs, this.now() + retryMs);
    }
    return retryMs;
  }

  /** Fetch live DO presence merged with offline D1 directory cache via `GET /v1/signal/devices`. */
  async listDevices(): Promise<SignalDeviceView[]> {
    const gateRemainingMs = this.retryAfterUntilMs - this.now();
    if (gateRemainingMs > 0) {
      throw new Error(
        `Signal devices list backed off by Retry-After (${String(Math.ceil(gateRemainingMs / 1000))}s remaining)`,
      );
    }

    let minted: MintedSignalToken;
    try {
      minted = await this.options.accountClient.mintSignalToken(this.options.localDeviceId, {
        clientRole: "host",
      });
    } catch (err) {
      const details = (err as { details?: { error?: unknown; retryAfterMs?: unknown } })?.details;
      const retryMs =
        typeof details?.retryAfterMs === "number" && Number.isFinite(details.retryAfterMs)
          ? Math.min(MAX_RETRY_AFTER_MS, Math.max(0, details.retryAfterMs))
          : 0;
      const minDelay =
        details?.error === "signal_disabled" ? Math.max(this.reconnectMaxMs, retryMs) : retryMs;
      if (minDelay > 0) {
        this.retryAfterUntilMs = Math.max(this.retryAfterUntilMs, this.now() + minDelay);
      }
      throw err;
    }

    this.currentToken = minted;
    const origin = this.resolveHttpOrigin();
    if (!origin) return [];

    const doFetch = (token: string) =>
      this.fetchImpl(`${origin}/v1/signal/devices`, {
        method: "GET",
        headers: { authorization: `Bearer ${token}` },
      });

    let res = await doFetch(minted.signalToken);
    if (res.status === 401) {
      const fresh = await this.options.accountClient.mintSignalToken(this.options.localDeviceId, {
        clientRole: "host",
        forceRefresh: true,
      });
      this.currentToken = fresh;
      res = await doFetch(fresh.signalToken);
    }
    if (!res.ok) {
      if (res.status === 429 || res.status === 503) {
        await this.recordHttpBackoff(res);
      }
      throw new Error(`Failed to list signal devices (HTTP ${String(res.status)})`);
    }
    const parsed = signalDevicesResponseSchema.parse(await res.json());
    this.options.onDevicesChanged?.(parsed.devices);
    return parsed.devices;
  }

  /** Run a full 1-RTT E2EE pairing handshake over the active DO WebSocket. */
  async pairDevice(toDeviceId: string): Promise<SignalPairResult> {
    if (!this.ws || this.ws.readyState !== 1) {
      throw new SignalPairError("not_connected", "Signal WebSocket is not connected", true);
    }
    const requestId = `sigpair_${randomUUID()}`;
    const { privateKey, publicKeyBase64Url } = await generateEphemeralPairKeyPair();
    const profile = await this.options.getProfile();

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const pending = this.outgoingPairs.get(requestId);
        if (!pending) return;
        this.outgoingPairs.delete(requestId);
        try {
          this.ws?.send(JSON.stringify({ type: "pair_cancel", requestId, reason: "timeout" }));
        } catch {
          // ignore
        }
        reject(new SignalPairError("timeout", "Signal pairing timed out", false));
      }, this.pairTimeoutMs);
      timer.unref();

      this.outgoingPairs.set(requestId, {
        requestId,
        toDeviceId,
        privateKey,
        timer,
        stage: "awaiting_response",
        resolve,
        reject,
      });

      try {
        this.ws!.send(
          JSON.stringify({
            type: "pair_request",
            requestId,
            toDeviceId,
            fromPublicKey: publicKeyBase64Url,
            fromName: profile.name,
            fromPlatform: profile.platform,
          }),
        );
      } catch (err) {
        clearTimeout(timer);
        this.outgoingPairs.delete(requestId);
        reject(
          new SignalPairError(
            "not_connected",
            err instanceof Error ? err.message : String(err),
            true,
          ),
        );
      }
    });
  }

  private async handleMessage(sock: SignalWebSocketLike, text: string): Promise<void> {
    if (text === "pong") {
      this.lastPongAtMs = this.now();
      return;
    }

    let msg: Record<string, unknown>;
    try {
      const parsed = JSON.parse(text) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
      msg = parsed as Record<string, unknown>;
    } catch {
      return;
    }

    this.lastPongAtMs = this.now();
    const type = typeof msg.type === "string" ? msg.type : "";

    if (type === "welcome") {
      if (typeof msg.connEpoch === "number") this.connEpoch = msg.connEpoch;
      return;
    }
    if (type === "auth_refreshed") {
      if (this.authRefreshAckTimer) {
        clearTimeout(this.authRefreshAckTimer);
        this.authRefreshAckTimer = undefined;
      }
      this.authRefreshRetryAttempts = 0;
      const promoted = this.pendingAuthRefreshToken ?? this.currentToken;
      this.pendingAuthRefreshToken = undefined;
      if (promoted) {
        this.currentToken = promoted;
        this.armAuthRefresh(promoted);
      }
      return;
    }
    if (type === "error") {
      const code = typeof msg.code === "string" ? msg.code : "unknown_error";
      if (this.pendingAuthRefreshToken) {
        if (this.authRefreshAckTimer) {
          clearTimeout(this.authRefreshAckTimer);
          this.authRefreshAckTimer = undefined;
        }
        this.pendingAuthRefreshToken = undefined;
        if (
          code === "session_revoked" ||
          code === "account_disabled" ||
          code === "device_session_superseded"
        ) {
          this.fatalAuthStopped = true;
          this.clearSocketTimers();
          try {
            sock.close(4401, code);
          } catch {
            // ignore
          }
          return;
        }
        this.handleAuthRefreshFailure(sock);
      }
      return;
    }
    if (type === "device_online" || type === "device_updated" || type === "device_offline") {
      this.options.onDeviceEvent?.(msg);
      return;
    }
    if (type === "pair_request") {
      await this.handleIncomingPairRequest(sock, msg);
      return;
    }
    if (type === "pair_response") {
      await this.handleIncomingPairResponse(sock, msg);
      return;
    }
    if (type === "pair_finalize") {
      await this.handleIncomingPairFinalize(msg);
      return;
    }
    if (type === "pair_finalized") {
      const requestId = typeof msg.requestId === "string" ? msg.requestId : "";
      const pending = this.outgoingPairs.get(requestId);
      if (pending && pending.stage === "awaiting_finalized") {
        clearTimeout(pending.timer);
        this.outgoingPairs.delete(requestId);
        pending.resolve({
          requestId,
          toDeviceId: pending.toDeviceId,
          sasCode: pending.sasCode ?? "",
          bidirectional: pending.bidirectional === true,
          shareFingerprint: pending.shareFingerprint,
        });
      }
      return;
    }
    if (type === "pair_error" || type === "pair_aborted") {
      const requestId = typeof msg.requestId === "string" ? msg.requestId : "";
      this.incomingPairs.delete(requestId);
      const pending = this.outgoingPairs.get(requestId);
      if (pending) {
        clearTimeout(pending.timer);
        this.outgoingPairs.delete(requestId);
        const code =
          typeof msg.code === "string"
            ? msg.code
            : typeof msg.reason === "string"
              ? msg.reason
              : type;
        const fallbackable = code === "target_offline" || code === "target_unreachable";
        pending.reject(new SignalPairError(code, `Signal pairing failed: ${code}`, fallbackable));
      }
    }
  }

  private async handleIncomingPairRequest(
    sock: SignalWebSocketLike,
    msg: Record<string, unknown>,
  ): Promise<void> {
    const requestId = typeof msg.requestId === "string" ? msg.requestId : "";
    const fromDeviceId = typeof msg.fromDeviceId === "string" ? msg.fromDeviceId : "";
    const fromPublicKey = typeof msg.fromPublicKey === "string" ? msg.fromPublicKey : "";
    if (!requestId || !fromDeviceId || !fromPublicKey) return;

    if (!this.autoPair) {
      sock.send(
        JSON.stringify({
          type: "pair_response",
          requestId,
          ok: false,
          code: "rejected",
          error: "Auto-pairing is disabled on this device",
        }),
      );
      return;
    }

    if (this.options.isSuppressed?.(fromDeviceId)) {
      sock.send(
        JSON.stringify({
          type: "pair_response",
          requestId,
          ok: false,
          code: "suppressed",
          error: "Pairing suppressed by user",
        }),
      );
      return;
    }

    const share = asShareEndpoint(await this.options.resolveSelfShare());
    if (!share) {
      sock.send(
        JSON.stringify({
          type: "pair_response",
          requestId,
          ok: false,
          code: "share_unavailable",
          error: "Local remote share unavailable",
        }),
      );
      return;
    }

    try {
      const { privateKey, publicKeyBase64Url } = await generateEphemeralPairKeyPair();
      const keys = await derivePairSessionKeys({
        ownPrivateKey: privateKey,
        peerPublicKeyBase64Url: fromPublicKey,
        requestId,
        fromDeviceId,
        toDeviceId: this.options.localDeviceId,
      });
      const bToACiphertext = await encryptSelfShare(
        keys.keyBtoA,
        share,
        requestId,
        fromDeviceId,
        this.options.localDeviceId,
        "b2a",
      );

      this.purgeExpiredIncomingPairs();
      if (this.incomingPairs.size >= MAX_INCOMING_PAIR_KEYS) {
        const oldestKey = this.incomingPairs.keys().next().value;
        if (oldestKey) this.incomingPairs.delete(oldestKey);
      }
      this.incomingPairs.set(requestId, {
        fromDeviceId,
        keyAtoB: keys.keyAtoB,
        expiresAt: typeof msg.expiresAt === "number" ? msg.expiresAt : this.now() + 60_000,
      });

      sock.send(
        JSON.stringify({
          type: "pair_response",
          requestId,
          ok: true,
          toPublicKey: publicKeyBase64Url,
          bToACiphertext,
        }),
      );
    } catch {
      sock.send(
        JSON.stringify({
          type: "pair_response",
          requestId,
          ok: false,
          code: "crypto_error",
          error: "Failed to build encrypted pairing response",
        }),
      );
    }
  }

  private async handleIncomingPairResponse(
    sock: SignalWebSocketLike,
    msg: Record<string, unknown>,
  ): Promise<void> {
    const requestId = typeof msg.requestId === "string" ? msg.requestId : "";
    const pending = this.outgoingPairs.get(requestId);
    if (!pending || pending.stage !== "awaiting_response") return;

    if (msg.ok !== true) {
      clearTimeout(pending.timer);
      this.outgoingPairs.delete(requestId);
      const code = typeof msg.code === "string" ? msg.code : "rejected";
      const errMsg =
        typeof msg.error === "string" && msg.error.trim()
          ? msg.error.trim()
          : `Signal pairing rejected: ${code}`;
      pending.reject(new SignalPairError(code, errMsg, false));
      return;
    }

    const toPublicKey = typeof msg.toPublicKey === "string" ? msg.toPublicKey : "";
    const bToACiphertext = typeof msg.bToACiphertext === "string" ? msg.bToACiphertext : "";
    if (!toPublicKey || !bToACiphertext) {
      clearTimeout(pending.timer);
      this.outgoingPairs.delete(requestId);
      pending.reject(new Error("Incomplete signal pair_response"));
      return;
    }

    try {
      const keys = await derivePairSessionKeys({
        ownPrivateKey: pending.privateKey,
        peerPublicKeyBase64Url: toPublicKey,
        requestId,
        fromDeviceId: this.options.localDeviceId,
        toDeviceId: pending.toDeviceId,
      });
      const peerShare = await decryptPeerShareEnvelope(keys.keyBtoA, bToACiphertext, {
        requestId,
        fromDeviceId: this.options.localDeviceId,
        toDeviceId: pending.toDeviceId,
        direction: "b2a",
      });
      await this.options.introducePeer(
        {
          origin: peerShare.origin,
          token: peerShare.token,
          name: peerShare.name,
          ...(peerShare.relayV2 ? { relayV2: peerShare.relayV2 } : {}),
          expectedNodeId: pending.toDeviceId,
        },
        { allowSameAccountUpdate: true },
      );

      const selfShare = asShareEndpoint(await this.options.resolveSelfShare());
      let aToBCiphertext: string | undefined;
      if (selfShare) {
        aToBCiphertext = await encryptSelfShare(
          keys.keyAtoB,
          selfShare,
          requestId,
          this.options.localDeviceId,
          pending.toDeviceId,
          "a2b",
        );
      }

      pending.stage = "awaiting_finalized";
      pending.sasCode = keys.sasCode;
      pending.bidirectional = Boolean(aToBCiphertext);
      pending.shareFingerprint = computeShareFingerprint(peerShare);
      sock.send(
        JSON.stringify({
          type: "pair_finalize",
          requestId,
          ...(aToBCiphertext ? { aToBCiphertext } : { initiatorShareUnavailable: true }),
        }),
      );
    } catch (err) {
      clearTimeout(pending.timer);
      this.outgoingPairs.delete(requestId);
      pending.reject(err instanceof Error ? err : new Error(String(err)));
    }
  }

  private async handleIncomingPairFinalize(msg: Record<string, unknown>): Promise<void> {
    const requestId = typeof msg.requestId === "string" ? msg.requestId : "";
    const entry = this.incomingPairs.get(requestId);
    if (!entry) return;
    this.incomingPairs.delete(requestId);

    const aToBCiphertext = typeof msg.aToBCiphertext === "string" ? msg.aToBCiphertext : "";
    if (!aToBCiphertext || msg.initiatorShareUnavailable === true) return;

    try {
      const peerShare = await decryptPeerShareEnvelope(entry.keyAtoB, aToBCiphertext, {
        requestId,
        fromDeviceId: entry.fromDeviceId,
        toDeviceId: this.options.localDeviceId,
        direction: "a2b",
      });
      await this.options.introducePeer(
        {
          origin: peerShare.origin,
          token: peerShare.token,
          name: peerShare.name,
          ...(peerShare.relayV2 ? { relayV2: peerShare.relayV2 } : {}),
          expectedNodeId: entry.fromDeviceId,
        },
        { allowSameAccountUpdate: true },
      );
    } catch {
      // Decryption / peer introduction errors do not crash the signaling loop.
    }
  }

  private purgeExpiredIncomingPairs(): void {
    const nowMs = this.now();
    for (const [id, item] of this.incomingPairs.entries()) {
      if (item.expiresAt <= nowMs) this.incomingPairs.delete(id);
    }
  }
}
