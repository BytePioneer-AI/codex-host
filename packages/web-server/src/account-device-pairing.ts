import { webcrypto } from "node:crypto";
import {
  ACCOUNT_DEVICE_PAIR_CHANGED_EVENT,
  outgoingDevicePairStatusSchema,
  type AccountDeviceView,
  type AccountDevicesListResult,
  type DevicePairApproveResult,
  type DevicePairStatusResult,
  type IncomingDevicePairStatus,
  type IncomingDevicePairView,
  type OutgoingDevicePairStatus,
  type OutgoingDevicePairView,
  type RemotePeerRelayV2Config,
} from "@codexhost/shared-contracts";
import { z } from "zod";
import type { AccountClient } from "./account-client.ts";
import {
  decryptPeerShareEnvelope,
  derivePairSessionKeys,
  encryptPeerShareEnvelope,
  generateEphemeralPairKeyPair,
} from "./device-pair-crypto.ts";
import { RpcError, type EventHub } from "./transport.ts";

const DEFAULT_HEARTBEAT_INTERVAL_MS = 60_000;
const DEFAULT_INCOMING_POLL_INTERVAL_MS = 2_500;
const DEFAULT_OUTGOING_POLL_INTERVAL_MS = 1_500;
const DEFAULT_APPROVE_FINALIZE_TIMEOUT_MS = 30_000;
const DEFAULT_TERMINAL_INCOMING_GRACE_MS = 10_000;
const DEFAULT_PAIR_TTL_MS = 180_000;
const LOGOUT_DEVICE_DELETE_TIMEOUT_MS = 2_000;
const AUTO_PAIR_BACKOFF_MS = [15_000, 60_000, 300_000] as const;

const workerDeviceSchema = z.object({
  deviceId: z.string().min(1),
  name: z.string().min(1),
  platform: z.string().min(1),
  appVersion: z.string().nullable().optional(),
  relayHostId: z.string().nullable().optional(),
  shareable: z.boolean().optional().default(false),
  online: z.boolean().optional().default(false),
  lastSeenAt: z.number().int().nonnegative(),
});

const workerDevicesListResponseSchema = z.object({
  devices: z.array(workerDeviceSchema),
});

const rawWorkerPairRequestSchema = z.object({
  id: z.string().min(1).optional(),
  requestId: z.string().min(1).optional(),
  fromDeviceId: z.string().min(1),
  fromName: z.string().min(1).optional(),
  fromPlatform: z.string().min(1).optional(),
  toDeviceId: z.string().min(1),
  targetName: z.string().min(1).nullable().optional(),
  toName: z.string().min(1).nullable().optional(),
  targetPlatform: z.string().min(1).nullable().optional(),
  toPlatform: z.string().min(1).nullable().optional(),
  status: outgoingDevicePairStatusSchema,
  initiatorPubKey: z.string().nullable().optional(),
  responderPubKey: z.string().nullable().optional(),
  responderCiphertext: z.string().nullable().optional(),
  initiatorCiphertext: z.string().nullable().optional(),
  initiatorShareUnavailable: z.boolean().nullable().optional(),
  expiresAt: z.number().int().nonnegative().optional(),
});

type WorkerPairRequest = Omit<
  z.infer<typeof rawWorkerPairRequestSchema>,
  "id" | "requestId" | "expiresAt"
> & {
  requestId: string;
  expiresAt: number;
};

const workerIncomingEnvelopeSchema = z.object({
  requests: z.array(rawWorkerPairRequestSchema).optional(),
  incomingRequests: z.array(rawWorkerPairRequestSchema).optional(),
});

const workerHeartbeatResponseSchema = z.object({
  ok: z.boolean().optional(),
  incomingRequests: z.array(rawWorkerPairRequestSchema).optional(),
});

export interface PairedPeerEntry {
  readonly peerId: string;
  readonly nodeId?: string | undefined;
}

export type LocalShareInfo =
  | {
      readonly origin: string;
      readonly token: string;
      readonly name: string;
      readonly relayV2?: RemotePeerRelayV2Config | undefined;
    }
  | {
      readonly error: string;
      readonly status?: "failed" | "skipped" | undefined;
    };

export interface AccountDevicePairingAccountClient extends Pick<
  AccountClient,
  "serviceUrl" | "status" | "currentAccessToken" | "fetchAuthorized"
> {
  onSignedIn?: ((listener: () => void) => () => void) | undefined;
  onSignedOut?: ((listener: () => void) => () => void) | undefined;
  onBeforeLogout?: ((hook: () => Promise<void>) => () => void) | undefined;
}

export interface AccountDevicePairingOptions {
  readonly accountClient: AccountDevicePairingAccountClient;
  readonly localDeviceId: string;
  readonly getLocalName: () => string;
  readonly platform?: string | undefined;
  readonly appVersion?: string | undefined;
  readonly getRelayHostId?: (() => string | undefined) | undefined;
  readonly resolveSelfShare: () => Promise<LocalShareInfo>;
  readonly introducePeer: (input: {
    origin: string;
    token: string;
    name: string;
    relayV2?: RemotePeerRelayV2Config | undefined;
    expectedNodeId?: string | undefined;
  }) => Promise<unknown>;
  readonly listPairedPeers: () => readonly PairedPeerEntry[];
  readonly events?: Pick<EventHub, "emit" | "clientCount" | "onClientCountChange"> | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly now?: (() => number) | undefined;
  readonly heartbeatIntervalMs?: number | undefined;
  readonly incomingPollIntervalMs?: number | undefined;
  readonly outgoingPollIntervalMs?: number | undefined;
  readonly approveFinalizeTimeoutMs?: number | undefined;
  readonly terminalIncomingGraceMs?: number | undefined;
  /** Automatically answer incoming pairing requests and pair online same-account devices (default `true`). */
  readonly autoPair?: boolean | undefined;
  /** Invoked on initiator after a bidirectional finalize completes so callers can refresh peer state. */
  readonly onAfterBidirectionalFinalize?: ((targetDeviceId: string) => void) | undefined;
}

export type AccountDevicePairingServiceOptions = AccountDevicePairingOptions;

interface OutgoingPairSession {
  requestId: string;
  targetDeviceId: string;
  targetName: string;
  targetPlatform: string;
  status: OutgoingDevicePairStatus;
  sasCode: string | null;
  bidirectional?: boolean | undefined;
  error?: string | null | undefined;
  expiresAt: number;
  automatic?: boolean | undefined;
  privateKey?: webcrypto.CryptoKey | undefined;
  keyBtoA?: webcrypto.CryptoKey | undefined;
  keyAtoB?: webcrypto.CryptoKey | undefined;
  pollTimer?: NodeJS.Timeout | undefined;
  finalizing?: boolean | undefined;
  cancelled?: boolean | undefined;
}

interface IncomingPairSession {
  requestId: string;
  fromDeviceId: string;
  fromName: string;
  fromPlatform: string;
  status: IncomingDevicePairStatus;
  sasCode: string;
  bidirectional?: boolean | undefined;
  error?: string | null | undefined;
  expiresAt: number;
  keyBtoA?: webcrypto.CryptoKey | undefined;
  keyAtoB?: webcrypto.CryptoKey | undefined;
  finalizeTimer?: NodeJS.Timeout | undefined;
  finalizeDeadlineMs?: number | undefined;
  pruneTimer?: NodeJS.Timeout | undefined;
}

function clearTimer(timer: NodeJS.Timeout | undefined): undefined {
  if (timer !== undefined) clearTimeout(timer);
  return undefined;
}

function normalizePairRequest(
  raw: z.infer<typeof rawWorkerPairRequestSchema>,
  fallbackNowMs: number,
): WorkerPairRequest {
  const requestId = raw.requestId ?? raw.id;
  if (!requestId) {
    throw new Error("Worker pair request missing id/requestId");
  }
  return {
    ...raw,
    requestId,
    expiresAt: raw.expiresAt ?? fallbackNowMs + DEFAULT_PAIR_TTL_MS,
  };
}

function unwrapSinglePairRequest(
  payload: unknown,
  fallbackNowMs: number,
): WorkerPairRequest | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  const candidate =
    "request" in payload && payload.request !== null && typeof payload.request === "object"
      ? payload.request
      : payload;
  const parsed = rawWorkerPairRequestSchema.safeParse(candidate);
  if (!parsed.success) return undefined;
  return normalizePairRequest(parsed.data, fallbackNowMs);
}

async function readErrorMessage(response: Response, fallback: string): Promise<string> {
  try {
    const json = (await response.json()) as { error?: unknown; message?: unknown };
    if (typeof json.error === "string" && json.error.trim()) return json.error.trim();
    if (typeof json.message === "string" && json.message.trim()) return json.message.trim();
  } catch {
    // ignore non-JSON error bodies
  }
  return `${fallback} (HTTP ${String(response.status)})`;
}

export class AccountDevicePairingService {
  private readonly platform: string;
  private readonly appVersion: string | undefined;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly heartbeatIntervalMs: number;
  private readonly incomingPollIntervalMs: number;
  private readonly outgoingPollIntervalMs: number;
  private readonly approveFinalizeTimeoutMs: number;
  private readonly terminalIncomingGraceMs: number;
  private readonly autoPair: boolean;

  private readonly deviceMetaCache = new Map<string, { name: string; platform: string }>();
  private readonly incoming = new Map<string, IncomingPairSession>();
  private readonly processingHelloIds = new Set<string>();
  private readonly processingApproveIds = new Set<string>();
  private readonly ignoredIncomingIds = new Set<string>();
  private readonly knownPairedDeviceIds = new Set<string>();
  private readonly suppressedAutoPairDeviceIds = new Set<string>();
  private readonly autoPairBackoff = new Map<string, { failures: number; nextRetryAt: number }>();

  private outgoing: OutgoingPairSession | undefined;
  private heartbeatTimer: NodeJS.Timeout | undefined;
  private incomingPollTimer: NodeJS.Timeout | undefined;
  private incomingPollInFlight = false;
  private heartbeatInFlight = false;
  private autoDiscoverInFlight = false;
  private started = false;
  private closed = false;
  private previousClientCount = 0;

  private readonly cleanups: Array<() => void> = [];

  constructor(private readonly options: AccountDevicePairingOptions) {
    this.platform = options.platform ?? process.platform;
    this.appVersion = options.appVersion;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.now = options.now ?? (() => Date.now());
    this.autoPair = options.autoPair ?? true;
    const clampMs = (v: number | undefined, fallback: number, min: number) =>
      Math.max(min, v ?? fallback);
    this.heartbeatIntervalMs = clampMs(
      options.heartbeatIntervalMs,
      DEFAULT_HEARTBEAT_INTERVAL_MS,
      50,
    );
    this.incomingPollIntervalMs = clampMs(
      options.incomingPollIntervalMs,
      DEFAULT_INCOMING_POLL_INTERVAL_MS,
      20,
    );
    this.outgoingPollIntervalMs = clampMs(
      options.outgoingPollIntervalMs,
      DEFAULT_OUTGOING_POLL_INTERVAL_MS,
      20,
    );
    this.approveFinalizeTimeoutMs = clampMs(
      options.approveFinalizeTimeoutMs,
      DEFAULT_APPROVE_FINALIZE_TIMEOUT_MS,
      100,
    );
    this.terminalIncomingGraceMs = clampMs(
      options.terminalIncomingGraceMs,
      DEFAULT_TERMINAL_INCOMING_GRACE_MS,
      0,
    );
  }

  private beginOnlineSync(): void {
    this.syncPairedPeersState();
    this.scheduleNextHeartbeat();
    void this.sendHeartbeat().catch(() => undefined);
    this.reconcileIncomingPollSchedule();
  }

  start(): void {
    if (this.closed || this.started) return;
    this.started = true;
    this.previousClientCount = this.options.events?.clientCount ?? 0;

    if (this.options.accountClient.onSignedIn) {
      this.cleanups.push(
        this.options.accountClient.onSignedIn(() => {
          if (this.closed || !this.started) return;
          this.beginOnlineSync();
        }),
      );
    }
    if (this.options.accountClient.onBeforeLogout) {
      this.cleanups.push(
        this.options.accountClient.onBeforeLogout(() => this.deleteDeviceOnLogout()),
      );
    }
    if (this.options.accountClient.onSignedOut) {
      this.cleanups.push(
        this.options.accountClient.onSignedOut(() => {
          this.stopAllTimers();
          this.clearPairingState(true);
        }),
      );
    }
    if (this.options.events) {
      this.cleanups.push(
        this.options.events.onClientCountChange((count) => {
          const becameActive = this.previousClientCount === 0 && count > 0;
          this.previousClientCount = count;
          if (becameActive && !this.closed && this.started && this.isSignedIn()) {
            void this.pollIncomingOnce().catch(() => undefined);
          }
          this.reconcileIncomingPollSchedule();
        }),
      );
    }

    if (this.isSignedIn()) {
      this.beginOnlineSync();
    }
  }

  stop(): void {
    this.closed = true;
    this.started = false;
    for (const cleanup of this.cleanups.splice(0)) {
      cleanup();
    }
    this.stopAllTimers();
    this.clearPairingState(false);
  }

  /** Exposed for unit tests to confirm zero ephemeral keys remain in memory after completion/rejection. */
  hasActiveCryptoMaterial(): boolean {
    if (
      this.outgoing &&
      (this.outgoing.privateKey || this.outgoing.keyBtoA || this.outgoing.keyAtoB)
    ) {
      return true;
    }
    return [...this.incoming.values()].some((item) => Boolean(item.keyBtoA || item.keyAtoB));
  }

  private isSignedIn(): boolean {
    return this.options.accountClient.status().state === "signed-in";
  }

  private isActive(): boolean {
    return !this.closed && this.isSignedIn();
  }

  private localDeviceName(): string {
    return this.options.getLocalName().trim() || this.options.localDeviceId.slice(0, 12);
  }

  private rpcError(code: string, message: string, details: Record<string, unknown> = {}): RpcError {
    return new RpcError(code, message, details);
  }

  private async requestAuthorized(path: string, init: RequestInit = {}): Promise<Response> {
    if (typeof this.options.accountClient.fetchAuthorized === "function") {
      return this.options.accountClient.fetchAuthorized(path, init);
    }
    const token = this.options.accountClient.currentAccessToken();
    if (!token) throw this.rpcError("account/signed-out", "Not signed in to a CodexHost account.");
    const headers = new Headers(init.headers);
    headers.set("authorization", `Bearer ${token}`);
    const url = `${this.options.accountClient.serviceUrl}${path.startsWith("/") ? path : `/${path}`}`;
    return this.fetchImpl(url, { ...init, headers });
  }

  private stopIncomingTimers(session: IncomingPairSession): void {
    session.finalizeTimer = clearTimer(session.finalizeTimer);
    session.pruneTimer = clearTimer(session.pruneTimer);
  }

  private stopAllTimers(): void {
    this.heartbeatTimer = clearTimer(this.heartbeatTimer);
    this.incomingPollTimer = clearTimer(this.incomingPollTimer);
    if (this.outgoing) {
      this.outgoing.pollTimer = clearTimer(this.outgoing.pollTimer);
    }
    for (const item of this.incoming.values()) {
      this.stopIncomingTimers(item);
    }
  }

  private destroyOutgoingKeys(session: OutgoingPairSession): void {
    session.privateKey = undefined;
    session.keyBtoA = undefined;
    session.keyAtoB = undefined;
  }

  private destroyIncomingKeys(session: IncomingPairSession): void {
    session.keyBtoA = undefined;
    session.keyAtoB = undefined;
  }

  private clearPairingState(emitEvent: boolean): void {
    const hadState = this.outgoing !== undefined || this.incoming.size > 0;
    if (this.outgoing) {
      this.outgoing.pollTimer = clearTimer(this.outgoing.pollTimer);
      this.outgoing.cancelled = true;
      this.destroyOutgoingKeys(this.outgoing);
      this.outgoing = undefined;
    }
    for (const item of this.incoming.values()) {
      this.stopIncomingTimers(item);
      this.destroyIncomingKeys(item);
    }
    this.incoming.clear();
    this.processingHelloIds.clear();
    this.processingApproveIds.clear();
    this.ignoredIncomingIds.clear();
    this.deviceMetaCache.clear();
    this.knownPairedDeviceIds.clear();
    this.suppressedAutoPairDeviceIds.clear();
    this.autoPairBackoff.clear();
    if (emitEvent && hadState) {
      this.emitChanged();
    }
  }

  /** Reconcile paired peers against previously observed pairings to suppress auto-reconnect after manual removal. */
  syncPairedPeersState(): Set<string> {
    const current = new Set<string>();
    for (const peer of this.options.listPairedPeers()) {
      if (peer.nodeId) current.add(peer.nodeId);
    }
    for (const prevId of [...this.knownPairedDeviceIds]) {
      if (!current.has(prevId)) {
        this.knownPairedDeviceIds.delete(prevId);
        this.suppressedAutoPairDeviceIds.add(prevId);
      }
    }
    for (const id of current) {
      this.knownPairedDeviceIds.add(id);
      this.suppressedAutoPairDeviceIds.delete(id);
      this.autoPairBackoff.delete(id);
    }
    return current;
  }

  private hasActiveOutgoing(): boolean {
    return (
      this.outgoing !== undefined &&
      (this.outgoing.status === "pending" ||
        this.outgoing.status === "verifying" ||
        this.outgoing.status === "approved")
    );
  }

  private hasActiveIncomingFrom(deviceId: string): boolean {
    return [...this.incoming.values()].some(
      (i) => i.fromDeviceId === deviceId && (i.status === "verifying" || i.status === "approved"),
    );
  }

  private recordAutoPairFailure(deviceId: string): void {
    const prev = this.autoPairBackoff.get(deviceId);
    const failures = (prev?.failures ?? 0) + 1;
    const delayMs = AUTO_PAIR_BACKOFF_MS[Math.min(failures - 1, AUTO_PAIR_BACKOFF_MS.length - 1)]!;
    this.autoPairBackoff.set(deviceId, { failures, nextRetryAt: this.now() + delayMs });
  }

  private isAutoPairBackedOff(deviceId: string, nowMs: number): boolean {
    const entry = this.autoPairBackoff.get(deviceId);
    return entry !== undefined && nowMs < entry.nextRetryAt;
  }

  private markDevicePaired(deviceId: string): void {
    this.knownPairedDeviceIds.add(deviceId);
    this.suppressedAutoPairDeviceIds.delete(deviceId);
    this.autoPairBackoff.delete(deviceId);
  }

  private terminateOutgoing(
    session: OutgoingPairSession,
    status: "expired" | "rejected" | "failed",
    error: string,
    emit = true,
  ): void {
    session.pollTimer = clearTimer(session.pollTimer);
    this.destroyOutgoingKeys(session);
    session.status = status;
    session.error = error;
    this.recordAutoPairFailure(session.targetDeviceId);
    if (emit) {
      this.emitChanged();
      this.reconcileIncomingPollSchedule();
    }
  }

  private terminateIncoming(
    requestId: string,
    entry: IncomingPairSession,
    status: "expired" | "rejected" | "failed",
    error?: string | null,
    emit = true,
  ): void {
    entry.finalizeTimer = clearTimer(entry.finalizeTimer);
    this.destroyIncomingKeys(entry);
    entry.status = status;
    if (error !== undefined) entry.error = error;
    this.ignoredIncomingIds.add(requestId);
    this.scheduleIncomingPrune(requestId);
    if (emit) {
      this.emitChanged();
      this.reconcileIncomingPollSchedule();
    }
  }

  private async resolveSelfShareSafe(): Promise<LocalShareInfo> {
    try {
      return await this.options.resolveSelfShare();
    } catch (error) {
      return { error: error instanceof Error ? error.message : "Share unavailable" };
    }
  }

  private async sendPairJson(
    path: string,
    body: Record<string, unknown>,
    method: "POST" | "PUT" = "POST",
  ): Promise<Response> {
    return this.requestAuthorized(path, {
      method,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  private pairRequestPath(
    requestId: string,
    action?: "hello" | "approve" | "finalize" | "reject",
  ): string {
    const base = `/v1/devices/pair-requests/${encodeURIComponent(requestId)}`;
    return action ? `${base}/${action}` : base;
  }

  private async introduceRemoteShare(
    share: {
      origin: string;
      token: string;
      name: string;
      relayV2?: RemotePeerRelayV2Config | undefined;
    },
    expectedNodeId: string,
  ): Promise<void> {
    await this.options.introducePeer({
      origin: share.origin,
      token: share.token,
      name: share.name,
      ...(share.relayV2 !== undefined ? { relayV2: share.relayV2 } : {}),
      expectedNodeId,
    });
    this.markDevicePaired(expectedNodeId);
  }

  private completeOutgoing(session: OutgoingPairSession, bidirectional: boolean): void {
    this.destroyOutgoingKeys(session);
    session.status = "completed";
    session.bidirectional = bidirectional;
    session.error = null;
    this.emitChanged();
    this.reconcileIncomingPollSchedule();
  }

  private async rejectPairRequestBestEffort(requestId: string): Promise<void> {
    await this.sendPairJson(this.pairRequestPath(requestId, "reject"), {
      deviceId: this.options.localDeviceId,
    }).catch(() => undefined);
  }

  private encryptSelfShare(
    key: webcrypto.CryptoKey,
    share: Exclude<LocalShareInfo, { error: string }>,
    requestId: string,
    fromDeviceId: string,
    toDeviceId: string,
    direction: "a2b" | "b2a",
  ): Promise<string> {
    return encryptPeerShareEnvelope(
      key,
      {
        v: 1,
        origin: share.origin,
        token: share.token,
        name: share.name,
        ...(share.relayV2 !== undefined ? { relayV2: share.relayV2 } : {}),
      },
      { requestId, fromDeviceId, toDeviceId, direction },
    );
  }

  private async deleteDeviceOnLogout(): Promise<void> {
    if (this.closed) return;
    await this.requestAuthorized(`/v1/devices/${encodeURIComponent(this.options.localDeviceId)}`, {
      method: "DELETE",
      signal: AbortSignal.timeout(LOGOUT_DEVICE_DELETE_TIMEOUT_MS),
    }).catch(() => undefined);
  }

  private toPairViewCommon(session: {
    requestId: string;
    bidirectional?: boolean | undefined;
    error?: string | null | undefined;
    expiresAt: number;
  }) {
    return {
      requestId: session.requestId,
      ...(session.bidirectional !== undefined ? { bidirectional: session.bidirectional } : {}),
      ...(session.error !== undefined ? { error: session.error } : {}),
      expiresAt: session.expiresAt,
    };
  }

  private toOutgoingView(session: OutgoingPairSession): OutgoingDevicePairView {
    return {
      ...this.toPairViewCommon(session),
      targetDeviceId: session.targetDeviceId,
      targetName: session.targetName,
      targetPlatform: session.targetPlatform,
      status: session.status,
      sasCode: session.sasCode,
    };
  }

  private toIncomingView(session: IncomingPairSession): IncomingDevicePairView {
    return {
      ...this.toPairViewCommon(session),
      fromDeviceId: session.fromDeviceId,
      fromName: session.fromName,
      fromPlatform: session.fromPlatform,
      status: session.status,
      sasCode: session.sasCode,
    };
  }

  pairStatus(): DevicePairStatusResult {
    this.expireStaleLocalSessions();
    return {
      outgoing: this.outgoing ? this.toOutgoingView(this.outgoing) : null,
      incoming: [...this.incoming.values()].map((item) => this.toIncomingView(item)),
    };
  }

  private emitChanged(): void {
    if (this.closed) return;
    this.options.events?.emit(ACCOUNT_DEVICE_PAIR_CHANGED_EVENT, this.pairStatus());
  }

  private expireStaleLocalSessions(): void {
    const nowMs = this.now();
    let changed = false;
    if (this.outgoing && this.hasActiveOutgoing() && nowMs >= this.outgoing.expiresAt) {
      this.terminateOutgoing(this.outgoing, "expired", "Device pairing request expired", false);
      changed = true;
    }
    for (const [id, item] of this.incoming.entries()) {
      if ((item.status === "verifying" || item.status === "approved") && nowMs >= item.expiresAt) {
        this.terminateIncoming(id, item, "expired", "Device pairing request expired", false);
        changed = true;
      }
    }
    if (changed) {
      this.reconcileIncomingPollSchedule();
    }
  }

  private scheduleTimer(
    current: NodeJS.Timeout | undefined,
    delayMs: number,
    onTick: () => void,
  ): NodeJS.Timeout {
    clearTimer(current);
    const timer = setTimeout(onTick, delayMs);
    timer.unref();
    return timer;
  }

  private scheduleNextHeartbeat(): void {
    this.heartbeatTimer = clearTimer(this.heartbeatTimer);
    if (this.closed || !this.started || !this.isSignedIn()) return;
    this.heartbeatTimer = this.scheduleTimer(this.heartbeatTimer, this.heartbeatIntervalMs, () => {
      this.heartbeatTimer = undefined;
      void this.sendHeartbeat().finally(() => {
        if (!this.closed && this.started && this.isSignedIn()) this.scheduleNextHeartbeat();
      });
    });
  }

  async sendHeartbeat(): Promise<void> {
    if (!this.isActive() || this.heartbeatInFlight) return;
    this.heartbeatInFlight = true;
    try {
      const share = await this.resolveSelfShareSafe();
      const shareable = !("error" in share);
      if (!this.isActive()) return;

      const relayHostId = this.options.getRelayHostId?.();
      const response = await this.sendPairJson(
        "/v1/devices/heartbeat",
        {
          deviceId: this.options.localDeviceId,
          name: this.localDeviceName(),
          platform: this.platform,
          ...(this.appVersion ? { appVersion: this.appVersion } : {}),
          ...(relayHostId ? { relayHostId } : {}),
          shareable,
        },
        "PUT",
      );
      if (!response.ok || !this.isActive()) return;
      const parsed = workerHeartbeatResponseSchema.safeParse(await response.json());
      if (parsed.success && parsed.data.incomingRequests) {
        await this.reconcileIncomingRequests(
          parsed.data.incomingRequests.map((req) => normalizePairRequest(req, this.now())),
        );
      }
      this.syncPairedPeersState();
      if (this.autoPair && this.isActive()) {
        await this.autoDiscoverAndPair();
      }
    } catch {
      // Heartbeat failures are transient and retried on the next 60s tick.
    } finally {
      this.heartbeatInFlight = false;
    }
  }

  private shouldRunFastIncomingPoll(): boolean {
    if (this.closed || !this.started || !this.isSignedIn()) return false;
    const clientCount = this.options.events?.clientCount ?? 0;
    const hasActiveIncoming = [...this.incoming.values()].some(
      (item) => item.status === "verifying" || item.status === "approved",
    );
    return clientCount > 0 || this.hasActiveOutgoing() || hasActiveIncoming;
  }

  private reconcileIncomingPollSchedule(): void {
    if (!this.shouldRunFastIncomingPoll()) {
      this.incomingPollTimer = clearTimer(this.incomingPollTimer);
      return;
    }
    if (this.incomingPollTimer !== undefined) return;
    this.incomingPollTimer = this.scheduleTimer(
      this.incomingPollTimer,
      this.incomingPollIntervalMs,
      () => {
        this.incomingPollTimer = undefined;
        void this.pollIncomingOnce().finally(() => this.reconcileIncomingPollSchedule());
      },
    );
  }

  async pollIncomingOnce(): Promise<void> {
    if (this.closed || !this.isSignedIn() || this.incomingPollInFlight) return;
    this.incomingPollInFlight = true;
    try {
      const response = await this.requestAuthorized(
        `/v1/devices/pair-requests/incoming?deviceId=${encodeURIComponent(this.options.localDeviceId)}`,
        { method: "GET" },
      );
      if (!response.ok || this.closed || !this.isSignedIn()) return;
      const parsed = workerIncomingEnvelopeSchema.safeParse(await response.json());
      if (!parsed.success) return;
      const rawList = parsed.data.requests ?? parsed.data.incomingRequests ?? [];
      await this.reconcileIncomingRequests(
        rawList.map((req) => normalizePairRequest(req, this.now())),
      );
    } catch {
      // Transient poll errors retry on the next tick.
    } finally {
      this.incomingPollInFlight = false;
    }
  }

  private async reconcileIncomingRequests(requests: readonly WorkerPairRequest[]): Promise<void> {
    if (this.closed || !this.isSignedIn()) return;
    const nowMs = this.now();
    const activeIds = new Set<string>();
    let changed = false;

    for (const req of requests) {
      if (
        req.toDeviceId !== this.options.localDeviceId ||
        req.fromDeviceId === this.options.localDeviceId
      ) {
        continue;
      }
      activeIds.add(req.requestId);
      if (this.ignoredIncomingIds.has(req.requestId)) continue;

      if (req.status === "pending") {
        if (nowMs >= req.expiresAt || this.incoming.has(req.requestId)) continue;
        await this.handlePendingIncomingRequest(req);
        continue;
      }

      if (req.status === "rejected" || req.status === "expired" || req.status === "failed") {
        const existing = this.incoming.get(req.requestId);
        if (existing) {
          this.terminateIncoming(req.requestId, existing, req.status, undefined, false);
          changed = true;
        }
        continue;
      }

      if (req.status === "verifying") {
        const existing = this.incoming.get(req.requestId);
        if (existing && existing.status === "verifying" && this.autoPair) {
          await this.autoApproveIncomingRequest(req.requestId);
          continue;
        }
      }

      if (
        (req.status === "verifying" || req.status === "approved") &&
        !this.incoming.has(req.requestId) &&
        !this.processingHelloIds.has(req.requestId)
      ) {
        // Stale server request from before a local restart where ephemeral private key no longer exists.
        this.ignoredIncomingIds.add(req.requestId);
        void this.rejectPairRequestBestEffort(req.requestId);
      }
    }

    for (const [id, existing] of this.incoming.entries()) {
      if (existing.status === "verifying" && !activeIds.has(id)) {
        this.destroyIncomingKeys(existing);
        this.incoming.delete(id);
        this.ignoredIncomingIds.add(id);
        changed = true;
      }
    }

    if (changed) {
      this.emitChanged();
      this.reconcileIncomingPollSchedule();
    }
  }

  private async handlePendingIncomingRequest(req: WorkerPairRequest): Promise<void> {
    if (this.processingHelloIds.has(req.requestId) || this.incoming.has(req.requestId)) return;
    if (!req.initiatorPubKey) return;
    this.processingHelloIds.add(req.requestId);
    let createdEntry = false;
    try {
      const { privateKey, publicKeyBase64Url } = await generateEphemeralPairKeyPair();
      const derived = await derivePairSessionKeys({
        ownPrivateKey: privateKey,
        peerPublicKeyBase64Url: req.initiatorPubKey,
        requestId: req.requestId,
        fromDeviceId: req.fromDeviceId,
        toDeviceId: this.options.localDeviceId,
      });
      if (this.closed || !this.isSignedIn() || this.ignoredIncomingIds.has(req.requestId)) {
        return;
      }
      const response = await this.sendPairJson(this.pairRequestPath(req.requestId, "hello"), {
        deviceId: this.options.localDeviceId,
        responderPubKey: publicKeyBase64Url,
      });
      if (!response.ok) {
        this.ignoredIncomingIds.add(req.requestId);
        return;
      }
      const updated = unwrapSinglePairRequest(
        await response.json().catch(() => undefined),
        this.now(),
      );
      if (this.closed || !this.isSignedIn() || this.ignoredIncomingIds.has(req.requestId)) {
        return;
      }
      this.incoming.set(req.requestId, {
        requestId: req.requestId,
        fromDeviceId: req.fromDeviceId,
        fromName: req.fromName ?? req.fromDeviceId,
        fromPlatform: req.fromPlatform ?? "unknown",
        status: "verifying",
        sasCode: derived.sasCode,
        expiresAt: updated?.expiresAt ?? req.expiresAt,
        keyBtoA: derived.keyBtoA,
        keyAtoB: derived.keyAtoB,
      });
      createdEntry = true;
      this.emitChanged();
      this.reconcileIncomingPollSchedule();
    } catch {
      // Do not poison requestId on transient network failures; allow retry if still pending.
    } finally {
      this.processingHelloIds.delete(req.requestId);
    }

    if (createdEntry && this.autoPair && this.isActive()) {
      await this.autoApproveIncomingRequest(req.requestId);
    }
  }

  private async autoApproveIncomingRequest(requestId: string): Promise<void> {
    if (!this.autoPair || !this.isActive() || this.processingApproveIds.has(requestId)) return;
    const entry = this.incoming.get(requestId);
    if (!entry || entry.status !== "verifying") return;

    this.processingApproveIds.add(requestId);
    try {
      await this.pairApprove(requestId);
    } catch (error) {
      const current = this.incoming.get(requestId);
      if (!current || current !== entry || !this.isActive()) return;
      if (error instanceof RpcError && error.code === "account/pair-share-unavailable") {
        this.terminateIncoming(requestId, current, "rejected", error.message);
        await this.rejectPairRequestBestEffort(requestId);
      }
    } finally {
      this.processingApproveIds.delete(requestId);
    }
  }

  private isAutoDiscoverEligible(
    d: z.infer<typeof workerDeviceSchema>,
    pairedDeviceIds: ReadonlySet<string>,
    nowMs: number,
  ): boolean {
    return (
      d.deviceId !== this.options.localDeviceId &&
      d.online &&
      d.shareable &&
      !pairedDeviceIds.has(d.deviceId) &&
      !this.suppressedAutoPairDeviceIds.has(d.deviceId) &&
      !this.isAutoPairBackedOff(d.deviceId, nowMs) &&
      this.options.localDeviceId < d.deviceId &&
      !this.hasActiveIncomingFrom(d.deviceId)
    );
  }

  private async autoDiscoverAndPair(
    preloadedDevices?: readonly z.infer<typeof workerDeviceSchema>[],
  ): Promise<void> {
    if (!this.autoPair || !this.isActive() || this.autoDiscoverInFlight || this.hasActiveOutgoing())
      return;
    this.autoDiscoverInFlight = true;
    try {
      const pairedDeviceIds = this.syncPairedPeersState();
      const workerDevices = preloadedDevices ?? (await this.fetchDevicesFromWorker());
      if (!this.autoPair || !this.isActive() || this.hasActiveOutgoing()) return;
      const nowMs = this.now();
      const target = workerDevices
        .filter((d) => this.isAutoDiscoverEligible(d, pairedDeviceIds, nowMs))
        .sort((a, b) => (a.deviceId < b.deviceId ? -1 : 1))[0];
      if (target) await this.startPairingInternal(target.deviceId, { automatic: true });
    } catch {
      // Transient discovery errors or backoff-recorded pairStart failures retry on subsequent ticks.
    } finally {
      this.autoDiscoverInFlight = false;
    }
  }

  private async fetchDevicesFromWorker(): Promise<z.infer<typeof workerDeviceSchema>[]> {
    const response = await this.requestAuthorized("/v1/devices", { method: "GET" });
    if (!response.ok) {
      throw this.rpcError(
        "account/devices-list-failed",
        await readErrorMessage(response, "Failed to list account devices"),
        { status: response.status },
      );
    }
    const parsed = workerDevicesListResponseSchema.safeParse(await response.json());
    if (!parsed.success) {
      throw this.rpcError(
        "account/invalid-response",
        "Invalid devices list response from account service",
      );
    }
    for (const device of parsed.data.devices) {
      this.deviceMetaCache.set(device.deviceId, { name: device.name, platform: device.platform });
    }
    return parsed.data.devices;
  }

  async listDevices(): Promise<AccountDevicesListResult> {
    if (!this.isSignedIn()) {
      throw this.rpcError("account/signed-out", "Not signed in to a CodexHost account.");
    }
    this.syncPairedPeersState();
    const workerDevices = await this.fetchDevicesFromWorker();
    const pairedByNodeId = new Map(
      this.options
        .listPairedPeers()
        .flatMap((p) => (p.nodeId ? [[p.nodeId, p.peerId] as const] : [])),
    );
    const devices: AccountDeviceView[] = workerDevices.map((device) => {
      const pairedPeerId = pairedByNodeId.get(device.deviceId);
      return {
        deviceId: device.deviceId,
        name: device.name,
        platform: device.platform,
        ...(device.appVersion ? { appVersion: device.appVersion } : {}),
        online: device.online,
        shareable: device.shareable,
        lastSeenAt: device.lastSeenAt,
        paired: pairedPeerId !== undefined,
        ...(pairedPeerId !== undefined ? { pairedPeerId } : {}),
        isSelf: device.deviceId === this.options.localDeviceId,
      };
    });
    if (this.autoPair && !this.closed && !this.hasActiveOutgoing()) {
      void this.autoDiscoverAndPair(workerDevices).catch(() => undefined);
    }
    return { supported: true, selfDeviceId: this.options.localDeviceId, devices };
  }

  async pairStart(targetDeviceId: string): Promise<OutgoingDevicePairView> {
    this.suppressedAutoPairDeviceIds.delete(targetDeviceId);
    this.autoPairBackoff.delete(targetDeviceId);
    return this.startPairingInternal(targetDeviceId, { automatic: false });
  }

  private async startPairingInternal(
    targetDeviceId: string,
    opts: { automatic: boolean },
  ): Promise<OutgoingDevicePairView> {
    if (!this.isSignedIn()) {
      throw this.rpcError("account/signed-out", "Not signed in to a CodexHost account.");
    }
    if (targetDeviceId === this.options.localDeviceId) {
      throw this.rpcError("account/pair-self", "Cannot pair this device with itself.");
    }

    if (this.hasActiveOutgoing()) {
      await this.pairCancel(this.outgoing!.requestId).catch(() => undefined);
    } else if (this.outgoing) {
      this.destroyOutgoingKeys(this.outgoing);
      this.outgoing = undefined;
    }

    try {
      let targetMeta = this.deviceMetaCache.get(targetDeviceId);
      if (!targetMeta) {
        await this.fetchDevicesFromWorker().catch(() => []);
        targetMeta = this.deviceMetaCache.get(targetDeviceId);
      }

      const { privateKey, publicKeyBase64Url } = await generateEphemeralPairKeyPair();
      const response = await this.sendPairJson("/v1/devices/pair-requests", {
        fromDeviceId: this.options.localDeviceId,
        fromName: this.localDeviceName(),
        fromPlatform: this.platform,
        toDeviceId: targetDeviceId,
        initiatorPubKey: publicKeyBase64Url,
      });
      if (!response.ok) {
        throw this.rpcError(
          "account/pair-start-failed",
          await readErrorMessage(response, "Failed to start device pairing"),
          { status: response.status },
        );
      }

      const created = unwrapSinglePairRequest(await response.json(), this.now());
      if (!created) {
        throw this.rpcError(
          "account/invalid-response",
          "Invalid pair-start response from account service",
        );
      }

      const session: OutgoingPairSession = {
        requestId: created.requestId,
        targetDeviceId,
        targetName: created.targetName ?? created.toName ?? targetMeta?.name ?? targetDeviceId,
        targetPlatform:
          created.targetPlatform ?? created.toPlatform ?? targetMeta?.platform ?? "unknown",
        status: created.status,
        sasCode: null,
        expiresAt: created.expiresAt,
        automatic: opts.automatic,
        privateKey,
      };
      this.outgoing = session;
      this.emitChanged();
      this.scheduleOutgoingPoll(session.requestId);
      this.reconcileIncomingPollSchedule();
      return this.toOutgoingView(session);
    } catch (error) {
      if (opts.automatic) {
        this.recordAutoPairFailure(targetDeviceId);
      }
      throw error;
    }
  }

  private scheduleOutgoingPoll(requestId: string): void {
    const session = this.outgoing;
    if (!session || session.requestId !== requestId || session.cancelled || this.closed) return;
    session.pollTimer = this.scheduleTimer(session.pollTimer, this.outgoingPollIntervalMs, () => {
      if (this.outgoing === session) session.pollTimer = undefined;
      void this.pollOutgoingOnce(requestId);
    });
  }

  private async pollOutgoingOnce(requestId: string): Promise<void> {
    const session = this.outgoing;
    if (!session || session.requestId !== requestId || session.cancelled || this.closed) return;
    if (!this.isSignedIn()) {
      this.destroyOutgoingKeys(session);
      return;
    }

    if (this.now() >= session.expiresAt) {
      this.terminateOutgoing(session, "expired", "Device pairing request expired");
      return;
    }

    try {
      const response = await this.requestAuthorized(this.pairRequestPath(requestId), {
        method: "GET",
      });
      if (this.outgoing !== session || session.cancelled || this.closed) return;

      if (response.status === 404 || response.status === 410) {
        this.terminateOutgoing(session, "expired", "Device pairing request no longer exists");
        return;
      }
      if (!response.ok) {
        this.scheduleOutgoingPoll(requestId);
        return;
      }

      const req = unwrapSinglePairRequest(await response.json(), this.now());
      if (!req) {
        this.scheduleOutgoingPoll(requestId);
        return;
      }
      session.expiresAt = req.expiresAt;

      if (req.status === "pending") {
        this.scheduleOutgoingPoll(requestId);
        return;
      }

      if (req.status === "rejected" || req.status === "expired" || req.status === "failed") {
        const errors = {
          rejected: "Pairing request was rejected",
          expired: "Device pairing request expired",
          failed: "Device pairing failed",
        } as const;
        this.terminateOutgoing(session, req.status, errors[req.status]);
        return;
      }

      if (req.status === "verifying" || req.status === "approved") {
        if (!session.keyBtoA || !session.keyAtoB) {
          if (!req.responderPubKey || !session.privateKey) {
            throw new Error("Missing responder public key for SAS derivation");
          }
          const derived = await derivePairSessionKeys({
            ownPrivateKey: session.privateKey,
            peerPublicKeyBase64Url: req.responderPubKey,
            requestId: session.requestId,
            fromDeviceId: this.options.localDeviceId,
            toDeviceId: session.targetDeviceId,
          });
          session.privateKey = undefined;
          if (this.outgoing !== session || session.cancelled || this.closed) {
            return;
          }
          session.sasCode = derived.sasCode;
          session.keyBtoA = derived.keyBtoA;
          session.keyAtoB = derived.keyAtoB;
        }
        if (req.status === "verifying") {
          if (session.status !== "verifying") {
            session.status = "verifying";
            this.emitChanged();
          }
          this.scheduleOutgoingPoll(requestId);
          return;
        }
      }

      if (req.status === "approved") {
        if (session.finalizing) return;
        session.finalizing = true;
        if (session.status !== "approved") {
          session.status = "approved";
          this.emitChanged();
        }

        if (!req.responderCiphertext || !session.keyBtoA || !session.keyAtoB) {
          throw new Error("Missing encrypted peer share from target device");
        }
        const peerShare = await decryptPeerShareEnvelope(session.keyBtoA, req.responderCiphertext, {
          requestId: session.requestId,
          fromDeviceId: this.options.localDeviceId,
          toDeviceId: session.targetDeviceId,
          direction: "b2a",
        });
        session.keyBtoA = undefined;

        await this.introduceRemoteShare(peerShare, session.targetDeviceId);

        const selfShare = await this.resolveSelfShareSafe();

        let bidirectional = false;
        let finalizeBody: Record<string, unknown>;
        if ("error" in selfShare) {
          finalizeBody = {
            deviceId: this.options.localDeviceId,
            initiatorShareUnavailable: true,
          };
        } else {
          const initiatorCiphertext = await this.encryptSelfShare(
            session.keyAtoB,
            selfShare,
            session.requestId,
            this.options.localDeviceId,
            session.targetDeviceId,
            "a2b",
          );
          bidirectional = true;
          finalizeBody = {
            deviceId: this.options.localDeviceId,
            initiatorCiphertext,
            initiatorShareUnavailable: false,
          };
        }
        session.keyAtoB = undefined;

        const finalizeResponse = await this.sendPairJson(
          this.pairRequestPath(requestId, "finalize"),
          finalizeBody,
        );
        if (!finalizeResponse.ok) {
          throw new Error(await readErrorMessage(finalizeResponse, "Failed to finalize pairing"));
        }

        if (this.outgoing !== session || session.cancelled || this.closed) return;
        this.completeOutgoing(session, bidirectional);
        if (bidirectional) {
          try {
            this.options.onAfterBidirectionalFinalize?.(session.targetDeviceId);
          } catch {
            // Keep pairing completion resilient to post-finalize refresh hook errors.
          }
        }
        return;
      }

      if (req.status === "completed") {
        this.markDevicePaired(session.targetDeviceId);
        this.completeOutgoing(session, !req.initiatorShareUnavailable);
      }
    } catch (error) {
      if (this.outgoing !== session || session.cancelled || this.closed) return;
      this.terminateOutgoing(
        session,
        "failed",
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  async pairCancel(requestId: string): Promise<{ ok: true }> {
    const session = this.outgoing;
    if (!session || session.requestId !== requestId) {
      throw this.rpcError("account/pair-not-found", "Outgoing pairing request not found");
    }
    session.cancelled = true;
    session.pollTimer = clearTimer(session.pollTimer);
    this.destroyOutgoingKeys(session);
    this.outgoing = undefined;
    this.emitChanged();
    this.reconcileIncomingPollSchedule();

    await this.rejectPairRequestBestEffort(requestId);

    return { ok: true };
  }

  async pairApprove(requestId: string): Promise<DevicePairApproveResult> {
    const entry = this.incoming.get(requestId);
    if (!entry || entry.status !== "verifying" || !entry.keyBtoA || !entry.keyAtoB) {
      throw this.rpcError("account/pair-not-found", "Incoming pairing request is not active");
    }
    if (this.now() >= entry.expiresAt) {
      this.terminateIncoming(requestId, entry, "expired", "Device pairing request expired");
      throw this.rpcError("account/pair-expired", "Device pairing request expired");
    }

    const share = await this.resolveSelfShareSafe();
    if ("error" in share) {
      throw this.rpcError("account/pair-share-unavailable", share.error);
    }

    const responderCiphertext = await this.encryptSelfShare(
      entry.keyBtoA,
      share,
      requestId,
      entry.fromDeviceId,
      this.options.localDeviceId,
      "b2a",
    );

    const response = await this.sendPairJson(this.pairRequestPath(requestId, "approve"), {
      deviceId: this.options.localDeviceId,
      responderCiphertext,
    });
    if (!response.ok) {
      if (response.status === 404 || response.status === 409 || response.status === 410) {
        this.destroyIncomingKeys(entry);
        this.incoming.delete(requestId);
        this.ignoredIncomingIds.add(requestId);
        this.emitChanged();
        this.reconcileIncomingPollSchedule();
      }
      throw this.rpcError(
        "account/pair-approve-failed",
        await readErrorMessage(response, "Failed to approve device pairing"),
        { status: response.status },
      );
    }

    entry.keyBtoA = undefined;
    entry.status = "approved";
    entry.finalizeDeadlineMs = Math.min(
      entry.expiresAt,
      this.now() + this.approveFinalizeTimeoutMs,
    );
    this.emitChanged();
    this.scheduleIncomingFinalizePoll(requestId);
    this.reconcileIncomingPollSchedule();
    return { ok: true, status: "approved", bidirectional: false };
  }

  private scheduleIncomingFinalizePoll(requestId: string): void {
    const entry = this.incoming.get(requestId);
    if (!entry || entry.status !== "approved" || this.closed) return;
    entry.finalizeTimer = this.scheduleTimer(
      entry.finalizeTimer,
      this.outgoingPollIntervalMs,
      () => {
        if (this.incoming.get(requestId) === entry) entry.finalizeTimer = undefined;
        void this.pollIncomingFinalizeOnce(requestId);
      },
    );
  }

  private async pollIncomingFinalizeOnce(requestId: string): Promise<void> {
    const entry = this.incoming.get(requestId);
    if (!entry || entry.status !== "approved" || !this.isActive()) return;

    if (this.now() >= (entry.finalizeDeadlineMs ?? entry.expiresAt)) {
      await this.deletePairRequestBestEffort(requestId);
      this.terminateIncoming(
        requestId,
        entry,
        "failed",
        "Timed out waiting for peer to finalize pairing",
      );
      return;
    }

    try {
      const response = await this.requestAuthorized(this.pairRequestPath(requestId), {
        method: "GET",
      });
      if (this.incoming.get(requestId) !== entry || entry.status !== "approved" || this.closed)
        return;
      if (response.status === 404 || response.status === 410) {
        this.terminateIncoming(requestId, entry, "expired", "Device pairing request expired");
        return;
      }
      if (!response.ok) {
        this.scheduleIncomingFinalizePoll(requestId);
        return;
      }

      const req = unwrapSinglePairRequest(await response.json(), this.now());
      if (!req || req.status === "approved") {
        this.scheduleIncomingFinalizePoll(requestId);
        return;
      }
      if (req.status === "rejected" || req.status === "expired" || req.status === "failed") {
        this.terminateIncoming(requestId, entry, req.status);
        return;
      }

      if (req.status === "completed") {
        const keyAtoB = entry.keyAtoB;
        this.destroyIncomingKeys(entry);
        try {
          if (req.initiatorShareUnavailable) {
            entry.status = "completed";
            entry.bidirectional = false;
            entry.error = null;
          } else {
            if (!req.initiatorCiphertext || !keyAtoB)
              throw new Error("Missing initiator encrypted share");
            const initiatorShare = await decryptPeerShareEnvelope(
              keyAtoB,
              req.initiatorCiphertext,
              {
                requestId,
                fromDeviceId: entry.fromDeviceId,
                toDeviceId: this.options.localDeviceId,
                direction: "a2b",
              },
            );
            await this.introduceRemoteShare(initiatorShare, entry.fromDeviceId);
            entry.status = "completed";
            entry.bidirectional = true;
            entry.error = null;
          }
        } catch (error) {
          entry.status = "failed";
          entry.error = error instanceof Error ? error.message : String(error);
        } finally {
          await this.deletePairRequestBestEffort(requestId);
        }

        if (this.incoming.get(requestId) !== entry || this.closed) return;
        this.ignoredIncomingIds.add(requestId);
        this.scheduleIncomingPrune(requestId);
        this.emitChanged();
        this.reconcileIncomingPollSchedule();
      }
    } catch {
      if (this.incoming.get(requestId) === entry && entry.status === "approved" && !this.closed) {
        this.scheduleIncomingFinalizePoll(requestId);
      }
    }
  }

  private async deletePairRequestBestEffort(requestId: string): Promise<void> {
    await this.requestAuthorized(this.pairRequestPath(requestId), { method: "DELETE" }).catch(
      () => undefined,
    );
  }

  private scheduleIncomingPrune(requestId: string): void {
    const entry = this.incoming.get(requestId);
    if (!entry || this.closed) return;
    entry.pruneTimer = clearTimer(entry.pruneTimer);
    if (this.terminalIncomingGraceMs <= 0) return;
    entry.pruneTimer = this.scheduleTimer(entry.pruneTimer, this.terminalIncomingGraceMs, () => {
      const current = this.incoming.get(requestId);
      if (current === entry) {
        current.pruneTimer = undefined;
        this.incoming.delete(requestId);
        this.emitChanged();
      }
    });
  }

  async pairReject(requestId: string): Promise<{ ok: true }> {
    const entry = this.incoming.get(requestId);
    if (entry) {
      this.stopIncomingTimers(entry);
      this.destroyIncomingKeys(entry);
      this.incoming.delete(requestId);
    }
    this.ignoredIncomingIds.add(requestId);
    this.emitChanged();
    this.reconcileIncomingPollSchedule();
    await this.rejectPairRequestBestEffort(requestId);
    return { ok: true };
  }
}
