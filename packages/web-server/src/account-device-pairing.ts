import { webcrypto } from "node:crypto";
import {
  ACCOUNT_DEVICE_PAIR_CHANGED_EVENT,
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
  status: z.enum([
    "pending",
    "verifying",
    "approved",
    "completed",
    "rejected",
    "expired",
    "failed",
  ]),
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
}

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

  private readonly deviceMetaCache = new Map<string, { name: string; platform: string }>();
  private readonly incoming = new Map<string, IncomingPairSession>();
  private readonly processingHelloIds = new Set<string>();
  private readonly ignoredIncomingIds = new Set<string>();

  private outgoing: OutgoingPairSession | undefined;
  private heartbeatTimer: NodeJS.Timeout | undefined;
  private incomingPollTimer: NodeJS.Timeout | undefined;
  private incomingPollInFlight = false;
  private heartbeatInFlight = false;
  private started = false;
  private closed = false;
  private previousClientCount = 0;

  private readonly cleanups: Array<() => void> = [];

  constructor(private readonly options: AccountDevicePairingOptions) {
    this.platform = options.platform ?? process.platform;
    this.appVersion = options.appVersion;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.now = options.now ?? (() => Date.now());
    this.heartbeatIntervalMs = Math.max(
      50,
      options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS,
    );
    this.incomingPollIntervalMs = Math.max(
      20,
      options.incomingPollIntervalMs ?? DEFAULT_INCOMING_POLL_INTERVAL_MS,
    );
    this.outgoingPollIntervalMs = Math.max(
      20,
      options.outgoingPollIntervalMs ?? DEFAULT_OUTGOING_POLL_INTERVAL_MS,
    );
    this.approveFinalizeTimeoutMs = Math.max(
      100,
      options.approveFinalizeTimeoutMs ?? DEFAULT_APPROVE_FINALIZE_TIMEOUT_MS,
    );
    this.terminalIncomingGraceMs = Math.max(
      0,
      options.terminalIncomingGraceMs ?? DEFAULT_TERMINAL_INCOMING_GRACE_MS,
    );
  }

  start(): void {
    if (this.closed || this.started) return;
    this.started = true;
    this.previousClientCount = this.options.events?.clientCount ?? 0;

    if (this.options.accountClient.onSignedIn) {
      this.cleanups.push(
        this.options.accountClient.onSignedIn(() => {
          if (this.closed || !this.started) return;
          this.scheduleNextHeartbeat();
          void this.sendHeartbeat().catch(() => undefined);
          this.reconcileIncomingPollSchedule();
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
          this.handleSignedOut();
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
      this.scheduleNextHeartbeat();
      void this.sendHeartbeat().catch(() => undefined);
      this.reconcileIncomingPollSchedule();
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
      (this.outgoing.privateKey !== undefined ||
        this.outgoing.keyBtoA !== undefined ||
        this.outgoing.keyAtoB !== undefined)
    ) {
      return true;
    }
    for (const item of this.incoming.values()) {
      if (item.keyBtoA !== undefined || item.keyAtoB !== undefined) {
        return true;
      }
    }
    return false;
  }

  private isSignedIn(): boolean {
    return this.options.accountClient.status().state === "signed-in";
  }

  private async requestAuthorized(path: string, init: RequestInit = {}): Promise<Response> {
    if (typeof this.options.accountClient.fetchAuthorized === "function") {
      return this.options.accountClient.fetchAuthorized(path, init);
    }
    const token = this.options.accountClient.currentAccessToken();
    if (!token) {
      throw new RpcError("account/signed-out", "Not signed in to a CodexHost account.", {});
    }
    const headers = new Headers(init.headers);
    headers.set("authorization", `Bearer ${token}`);
    const url = `${this.options.accountClient.serviceUrl}${path.startsWith("/") ? path : `/${path}`}`;
    return this.fetchImpl(url, { ...init, headers });
  }

  private stopAllTimers(): void {
    if (this.heartbeatTimer !== undefined) {
      clearTimeout(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
    if (this.incomingPollTimer !== undefined) {
      clearTimeout(this.incomingPollTimer);
      this.incomingPollTimer = undefined;
    }
    if (this.outgoing?.pollTimer !== undefined) {
      clearTimeout(this.outgoing.pollTimer);
      this.outgoing.pollTimer = undefined;
    }
    for (const item of this.incoming.values()) {
      if (item.finalizeTimer !== undefined) {
        clearTimeout(item.finalizeTimer);
        item.finalizeTimer = undefined;
      }
      if (item.pruneTimer !== undefined) {
        clearTimeout(item.pruneTimer);
        item.pruneTimer = undefined;
      }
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
      if (this.outgoing.pollTimer !== undefined) {
        clearTimeout(this.outgoing.pollTimer);
        this.outgoing.pollTimer = undefined;
      }
      this.outgoing.cancelled = true;
      this.destroyOutgoingKeys(this.outgoing);
      this.outgoing = undefined;
    }
    for (const item of this.incoming.values()) {
      if (item.finalizeTimer !== undefined) {
        clearTimeout(item.finalizeTimer);
        item.finalizeTimer = undefined;
      }
      if (item.pruneTimer !== undefined) {
        clearTimeout(item.pruneTimer);
        item.pruneTimer = undefined;
      }
      this.destroyIncomingKeys(item);
    }
    this.incoming.clear();
    this.processingHelloIds.clear();
    this.ignoredIncomingIds.clear();
    this.deviceMetaCache.clear();
    if (emitEvent && hadState) {
      this.emitChanged();
    }
  }

  private handleSignedOut(): void {
    this.stopAllTimers();
    this.clearPairingState(true);
  }

  private async deleteDeviceOnLogout(): Promise<void> {
    if (this.closed) return;
    try {
      await this.requestAuthorized(
        `/v1/devices/${encodeURIComponent(this.options.localDeviceId)}`,
        {
          method: "DELETE",
          signal: AbortSignal.timeout(LOGOUT_DEVICE_DELETE_TIMEOUT_MS),
        },
      );
    } catch {
      // Logout must stay resilient even when offline or unreachable.
    }
  }

  private toOutgoingView(session: OutgoingPairSession): OutgoingDevicePairView {
    return {
      requestId: session.requestId,
      targetDeviceId: session.targetDeviceId,
      targetName: session.targetName,
      targetPlatform: session.targetPlatform,
      status: session.status,
      sasCode: session.sasCode,
      ...(session.bidirectional !== undefined ? { bidirectional: session.bidirectional } : {}),
      ...(session.error !== undefined ? { error: session.error } : {}),
      expiresAt: session.expiresAt,
    };
  }

  private toIncomingView(session: IncomingPairSession): IncomingDevicePairView {
    return {
      requestId: session.requestId,
      fromDeviceId: session.fromDeviceId,
      fromName: session.fromName,
      fromPlatform: session.fromPlatform,
      status: session.status,
      sasCode: session.sasCode,
      ...(session.bidirectional !== undefined ? { bidirectional: session.bidirectional } : {}),
      ...(session.error !== undefined ? { error: session.error } : {}),
      expiresAt: session.expiresAt,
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
    if (
      this.outgoing &&
      (this.outgoing.status === "pending" ||
        this.outgoing.status === "verifying" ||
        this.outgoing.status === "approved") &&
      nowMs >= this.outgoing.expiresAt
    ) {
      if (this.outgoing.pollTimer !== undefined) {
        clearTimeout(this.outgoing.pollTimer);
        this.outgoing.pollTimer = undefined;
      }
      this.destroyOutgoingKeys(this.outgoing);
      this.outgoing.status = "expired";
      this.outgoing.error = "Device pairing request expired";
      changed = true;
    }
    for (const [id, item] of this.incoming.entries()) {
      if ((item.status === "verifying" || item.status === "approved") && nowMs >= item.expiresAt) {
        if (item.finalizeTimer !== undefined) {
          clearTimeout(item.finalizeTimer);
          item.finalizeTimer = undefined;
        }
        this.destroyIncomingKeys(item);
        item.status = "expired";
        item.error = "Device pairing request expired";
        this.ignoredIncomingIds.add(id);
        this.scheduleIncomingPrune(id);
        changed = true;
      }
    }
    if (changed) {
      this.reconcileIncomingPollSchedule();
    }
  }

  private scheduleNextHeartbeat(): void {
    if (this.heartbeatTimer !== undefined) {
      clearTimeout(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
    if (this.closed || !this.started || !this.isSignedIn()) return;
    this.heartbeatTimer = setTimeout(() => {
      this.heartbeatTimer = undefined;
      void this.sendHeartbeat().finally(() => {
        if (!this.closed && this.started && this.isSignedIn()) {
          this.scheduleNextHeartbeat();
        }
      });
    }, this.heartbeatIntervalMs);
    this.heartbeatTimer.unref();
  }

  async sendHeartbeat(): Promise<void> {
    if (this.closed || !this.isSignedIn() || this.heartbeatInFlight) return;
    this.heartbeatInFlight = true;
    try {
      let shareable = false;
      try {
        const share = await this.options.resolveSelfShare();
        shareable = !("error" in share);
      } catch {
        shareable = false;
      }
      if (this.closed || !this.isSignedIn()) return;

      const relayHostId = this.options.getRelayHostId?.();
      const localName =
        this.options.getLocalName().trim() || this.options.localDeviceId.slice(0, 12);
      const body = {
        deviceId: this.options.localDeviceId,
        name: localName,
        platform: this.platform,
        ...(this.appVersion ? { appVersion: this.appVersion } : {}),
        ...(relayHostId ? { relayHostId } : {}),
        shareable,
      };
      const response = await this.requestAuthorized("/v1/devices/heartbeat", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!response.ok || this.closed || !this.isSignedIn()) return;
      const parsed = workerHeartbeatResponseSchema.safeParse(await response.json());
      if (parsed.success && parsed.data.incomingRequests) {
        await this.reconcileIncomingRequests(
          parsed.data.incomingRequests.map((req) => normalizePairRequest(req, this.now())),
        );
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
    const hasActiveOutgoing =
      this.outgoing !== undefined &&
      (this.outgoing.status === "pending" ||
        this.outgoing.status === "verifying" ||
        this.outgoing.status === "approved");
    const hasActiveIncoming = [...this.incoming.values()].some(
      (item) => item.status === "verifying" || item.status === "approved",
    );
    return clientCount > 0 || hasActiveOutgoing || hasActiveIncoming;
  }

  private reconcileIncomingPollSchedule(): void {
    if (!this.shouldRunFastIncomingPoll()) {
      if (this.incomingPollTimer !== undefined) {
        clearTimeout(this.incomingPollTimer);
        this.incomingPollTimer = undefined;
      }
      return;
    }
    if (this.incomingPollTimer !== undefined) return;
    this.incomingPollTimer = setTimeout(() => {
      this.incomingPollTimer = undefined;
      void this.pollIncomingOnce().finally(() => {
        this.reconcileIncomingPollSchedule();
      });
    }, this.incomingPollIntervalMs);
    this.incomingPollTimer.unref();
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
      if (req.toDeviceId !== this.options.localDeviceId) continue;
      if (req.fromDeviceId === this.options.localDeviceId) continue;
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
          if (existing.finalizeTimer !== undefined) {
            clearTimeout(existing.finalizeTimer);
            existing.finalizeTimer = undefined;
          }
          this.destroyIncomingKeys(existing);
          existing.status = req.status;
          this.ignoredIncomingIds.add(req.requestId);
          this.scheduleIncomingPrune(req.requestId);
          changed = true;
        }
        continue;
      }

      if (
        (req.status === "verifying" || req.status === "approved") &&
        !this.incoming.has(req.requestId) &&
        !this.processingHelloIds.has(req.requestId)
      ) {
        // Stale server request from before a local restart where ephemeral private key no longer exists.
        this.ignoredIncomingIds.add(req.requestId);
        void this.requestAuthorized(
          `/v1/devices/pair-requests/${encodeURIComponent(req.requestId)}/reject`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ deviceId: this.options.localDeviceId }),
          },
        ).catch(() => undefined);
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
      const response = await this.requestAuthorized(
        `/v1/devices/pair-requests/${encodeURIComponent(req.requestId)}/hello`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            deviceId: this.options.localDeviceId,
            responderPubKey: publicKeyBase64Url,
          }),
        },
      );
      if (!response.ok) {
        this.ignoredIncomingIds.add(req.requestId);
        return;
      }
      const updated = unwrapSinglePairRequest(
        await response.json().catch(() => undefined),
        this.now(),
      );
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
      this.emitChanged();
      this.reconcileIncomingPollSchedule();
    } catch {
      // Do not poison requestId on transient network failures; allow retry if still pending.
    } finally {
      this.processingHelloIds.delete(req.requestId);
    }
  }

  private async fetchDevicesFromWorker(): Promise<z.infer<typeof workerDeviceSchema>[]> {
    const response = await this.requestAuthorized("/v1/devices", { method: "GET" });
    if (!response.ok) {
      throw new RpcError(
        "account/devices-list-failed",
        await readErrorMessage(response, "Failed to list account devices"),
        { status: response.status },
      );
    }
    const parsed = workerDevicesListResponseSchema.safeParse(await response.json());
    if (!parsed.success) {
      throw new RpcError(
        "account/invalid-response",
        "Invalid devices list response from account service",
        {},
      );
    }
    for (const device of parsed.data.devices) {
      this.deviceMetaCache.set(device.deviceId, { name: device.name, platform: device.platform });
    }
    return parsed.data.devices;
  }

  async listDevices(): Promise<AccountDevicesListResult> {
    if (!this.isSignedIn()) {
      throw new RpcError("account/signed-out", "Not signed in to a CodexHost account.", {});
    }
    const workerDevices = await this.fetchDevicesFromWorker();
    const pairedByNodeId = new Map<string, string>();
    for (const peer of this.options.listPairedPeers()) {
      if (peer.nodeId) {
        pairedByNodeId.set(peer.nodeId, peer.peerId);
      }
    }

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

    return {
      supported: true,
      selfDeviceId: this.options.localDeviceId,
      devices,
    };
  }

  async pairStart(targetDeviceId: string): Promise<OutgoingDevicePairView> {
    if (!this.isSignedIn()) {
      throw new RpcError("account/signed-out", "Not signed in to a CodexHost account.", {});
    }
    if (targetDeviceId === this.options.localDeviceId) {
      throw new RpcError("account/pair-self", "Cannot pair this device with itself.", {});
    }

    if (
      this.outgoing &&
      (this.outgoing.status === "pending" ||
        this.outgoing.status === "verifying" ||
        this.outgoing.status === "approved")
    ) {
      await this.pairCancel(this.outgoing.requestId).catch(() => undefined);
    } else if (this.outgoing) {
      this.destroyOutgoingKeys(this.outgoing);
      this.outgoing = undefined;
    }

    let targetMeta = this.deviceMetaCache.get(targetDeviceId);
    if (!targetMeta) {
      await this.fetchDevicesFromWorker().catch(() => []);
      targetMeta = this.deviceMetaCache.get(targetDeviceId);
    }

    const { privateKey, publicKeyBase64Url } = await generateEphemeralPairKeyPair();
    const localName = this.options.getLocalName().trim() || this.options.localDeviceId.slice(0, 12);
    const response = await this.requestAuthorized("/v1/devices/pair-requests", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        fromDeviceId: this.options.localDeviceId,
        fromName: localName,
        fromPlatform: this.platform,
        toDeviceId: targetDeviceId,
        initiatorPubKey: publicKeyBase64Url,
      }),
    });
    if (!response.ok) {
      throw new RpcError(
        "account/pair-start-failed",
        await readErrorMessage(response, "Failed to start device pairing"),
        { status: response.status },
      );
    }

    const created = unwrapSinglePairRequest(await response.json(), this.now());
    if (!created) {
      throw new RpcError(
        "account/invalid-response",
        "Invalid pair-start response from account service",
        {},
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
      privateKey,
    };
    this.outgoing = session;
    this.emitChanged();
    this.scheduleOutgoingPoll(session.requestId);
    this.reconcileIncomingPollSchedule();
    return this.toOutgoingView(session);
  }

  private scheduleOutgoingPoll(requestId: string): void {
    const session = this.outgoing;
    if (!session || session.requestId !== requestId || session.cancelled || this.closed) return;
    if (session.pollTimer !== undefined) {
      clearTimeout(session.pollTimer);
    }
    session.pollTimer = setTimeout(() => {
      if (this.outgoing === session) {
        session.pollTimer = undefined;
      }
      void this.pollOutgoingOnce(requestId);
    }, this.outgoingPollIntervalMs);
    session.pollTimer.unref();
  }

  private async pollOutgoingOnce(requestId: string): Promise<void> {
    const session = this.outgoing;
    if (!session || session.requestId !== requestId || session.cancelled || this.closed) return;
    if (!this.isSignedIn()) {
      this.destroyOutgoingKeys(session);
      return;
    }

    if (this.now() >= session.expiresAt) {
      this.destroyOutgoingKeys(session);
      session.status = "expired";
      session.error = "Device pairing request expired";
      this.emitChanged();
      this.reconcileIncomingPollSchedule();
      return;
    }

    try {
      const response = await this.requestAuthorized(
        `/v1/devices/pair-requests/${encodeURIComponent(requestId)}`,
        { method: "GET" },
      );
      if (this.outgoing !== session || session.cancelled || this.closed) return;

      if (response.status === 404 || response.status === 410) {
        this.destroyOutgoingKeys(session);
        session.status = "expired";
        session.error = "Device pairing request no longer exists";
        this.emitChanged();
        this.reconcileIncomingPollSchedule();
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
        this.destroyOutgoingKeys(session);
        session.status = req.status;
        session.error =
          req.status === "rejected"
            ? "Pairing request was rejected"
            : req.status === "expired"
              ? "Device pairing request expired"
              : "Device pairing failed";
        this.emitChanged();
        this.reconcileIncomingPollSchedule();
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
          if (req.status === "verifying") {
            session.status = "verifying";
            this.emitChanged();
          }
        } else if (req.status === "verifying" && session.status !== "verifying") {
          session.status = "verifying";
          this.emitChanged();
        }
      }

      if (req.status === "verifying") {
        this.scheduleOutgoingPoll(requestId);
        return;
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

        await this.options.introducePeer({
          origin: peerShare.origin,
          token: peerShare.token,
          name: peerShare.name,
          ...(peerShare.relayV2 !== undefined ? { relayV2: peerShare.relayV2 } : {}),
          expectedNodeId: session.targetDeviceId,
        });

        let selfShare: LocalShareInfo;
        try {
          selfShare = await this.options.resolveSelfShare();
        } catch (error) {
          selfShare = {
            error: error instanceof Error ? error.message : "Share unavailable",
          };
        }

        let bidirectional = false;
        let finalizeBody: Record<string, unknown>;
        if ("error" in selfShare) {
          finalizeBody = {
            deviceId: this.options.localDeviceId,
            initiatorShareUnavailable: true,
          };
        } else {
          const initiatorCiphertext = await encryptPeerShareEnvelope(
            session.keyAtoB,
            {
              v: 1,
              origin: selfShare.origin,
              token: selfShare.token,
              name: selfShare.name,
              ...(selfShare.relayV2 !== undefined ? { relayV2: selfShare.relayV2 } : {}),
            },
            {
              requestId: session.requestId,
              fromDeviceId: this.options.localDeviceId,
              toDeviceId: session.targetDeviceId,
              direction: "a2b",
            },
          );
          bidirectional = true;
          finalizeBody = {
            deviceId: this.options.localDeviceId,
            initiatorCiphertext,
            initiatorShareUnavailable: false,
          };
        }
        session.keyAtoB = undefined;

        const finalizeResponse = await this.requestAuthorized(
          `/v1/devices/pair-requests/${encodeURIComponent(requestId)}/finalize`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(finalizeBody),
          },
        );
        if (!finalizeResponse.ok) {
          throw new Error(await readErrorMessage(finalizeResponse, "Failed to finalize pairing"));
        }

        if (this.outgoing !== session || session.cancelled || this.closed) return;
        this.destroyOutgoingKeys(session);
        session.status = "completed";
        session.bidirectional = bidirectional;
        session.error = null;
        this.emitChanged();
        this.reconcileIncomingPollSchedule();
        return;
      }

      if (req.status === "completed") {
        this.destroyOutgoingKeys(session);
        session.status = "completed";
        session.bidirectional = !req.initiatorShareUnavailable;
        this.emitChanged();
        this.reconcileIncomingPollSchedule();
      }
    } catch (error) {
      if (this.outgoing !== session || session.cancelled || this.closed) return;
      this.destroyOutgoingKeys(session);
      session.status = "failed";
      session.error = error instanceof Error ? error.message : String(error);
      this.emitChanged();
      this.reconcileIncomingPollSchedule();
    }
  }

  async pairCancel(requestId: string): Promise<{ ok: true }> {
    const session = this.outgoing;
    if (!session || session.requestId !== requestId) {
      throw new RpcError("account/pair-not-found", "Outgoing pairing request not found", {});
    }
    session.cancelled = true;
    if (session.pollTimer !== undefined) {
      clearTimeout(session.pollTimer);
      session.pollTimer = undefined;
    }
    this.destroyOutgoingKeys(session);
    this.outgoing = undefined;
    this.emitChanged();
    this.reconcileIncomingPollSchedule();

    await this.requestAuthorized(
      `/v1/devices/pair-requests/${encodeURIComponent(requestId)}/reject`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ deviceId: this.options.localDeviceId }),
      },
    ).catch(() => undefined);

    return { ok: true };
  }

  async pairApprove(requestId: string): Promise<DevicePairApproveResult> {
    const entry = this.incoming.get(requestId);
    if (!entry || entry.status !== "verifying" || !entry.keyBtoA || !entry.keyAtoB) {
      throw new RpcError("account/pair-not-found", "Incoming pairing request is not active", {});
    }
    if (this.now() >= entry.expiresAt) {
      this.destroyIncomingKeys(entry);
      entry.status = "expired";
      entry.error = "Device pairing request expired";
      this.ignoredIncomingIds.add(requestId);
      this.scheduleIncomingPrune(requestId);
      this.emitChanged();
      this.reconcileIncomingPollSchedule();
      throw new RpcError("account/pair-expired", "Device pairing request expired", {});
    }

    const share = await this.options.resolveSelfShare();
    if ("error" in share) {
      throw new RpcError("account/pair-share-unavailable", share.error, {});
    }

    const responderCiphertext = await encryptPeerShareEnvelope(
      entry.keyBtoA,
      {
        v: 1,
        origin: share.origin,
        token: share.token,
        name: share.name,
        ...(share.relayV2 !== undefined ? { relayV2: share.relayV2 } : {}),
      },
      {
        requestId,
        fromDeviceId: entry.fromDeviceId,
        toDeviceId: this.options.localDeviceId,
        direction: "b2a",
      },
    );

    const response = await this.requestAuthorized(
      `/v1/devices/pair-requests/${encodeURIComponent(requestId)}/approve`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          deviceId: this.options.localDeviceId,
          responderCiphertext,
        }),
      },
    );
    if (!response.ok) {
      if (response.status === 404 || response.status === 409 || response.status === 410) {
        this.destroyIncomingKeys(entry);
        this.incoming.delete(requestId);
        this.ignoredIncomingIds.add(requestId);
        this.emitChanged();
        this.reconcileIncomingPollSchedule();
      }
      throw new RpcError(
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
    if (entry.finalizeTimer !== undefined) {
      clearTimeout(entry.finalizeTimer);
    }
    entry.finalizeTimer = setTimeout(() => {
      if (this.incoming.get(requestId) === entry) {
        entry.finalizeTimer = undefined;
      }
      void this.pollIncomingFinalizeOnce(requestId);
    }, this.outgoingPollIntervalMs);
    entry.finalizeTimer.unref();
  }

  private async pollIncomingFinalizeOnce(requestId: string): Promise<void> {
    const entry = this.incoming.get(requestId);
    if (!entry || entry.status !== "approved" || this.closed || !this.isSignedIn()) return;

    const deadlineMs = entry.finalizeDeadlineMs ?? entry.expiresAt;
    if (this.now() >= deadlineMs) {
      this.destroyIncomingKeys(entry);
      entry.status = "failed";
      entry.error = "Timed out waiting for peer to finalize pairing";
      this.ignoredIncomingIds.add(requestId);
      await this.deletePairRequestBestEffort(requestId);
      this.scheduleIncomingPrune(requestId);
      this.emitChanged();
      this.reconcileIncomingPollSchedule();
      return;
    }

    try {
      const response = await this.requestAuthorized(
        `/v1/devices/pair-requests/${encodeURIComponent(requestId)}`,
        { method: "GET" },
      );
      if (this.incoming.get(requestId) !== entry || entry.status !== "approved" || this.closed) {
        return;
      }
      if (response.status === 404 || response.status === 410) {
        this.destroyIncomingKeys(entry);
        entry.status = "expired";
        entry.error = "Device pairing request expired";
        this.ignoredIncomingIds.add(requestId);
        this.scheduleIncomingPrune(requestId);
        this.emitChanged();
        this.reconcileIncomingPollSchedule();
        return;
      }
      if (!response.ok) {
        this.scheduleIncomingFinalizePoll(requestId);
        return;
      }

      const req = unwrapSinglePairRequest(await response.json(), this.now());
      if (!req) {
        this.scheduleIncomingFinalizePoll(requestId);
        return;
      }

      if (req.status === "approved") {
        this.scheduleIncomingFinalizePoll(requestId);
        return;
      }

      if (req.status === "rejected" || req.status === "expired" || req.status === "failed") {
        this.destroyIncomingKeys(entry);
        entry.status = req.status;
        this.ignoredIncomingIds.add(requestId);
        this.scheduleIncomingPrune(requestId);
        this.emitChanged();
        this.reconcileIncomingPollSchedule();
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
            if (!req.initiatorCiphertext || !keyAtoB) {
              throw new Error("Missing initiator encrypted share");
            }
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
            await this.options.introducePeer({
              origin: initiatorShare.origin,
              token: initiatorShare.token,
              name: initiatorShare.name,
              ...(initiatorShare.relayV2 !== undefined ? { relayV2: initiatorShare.relayV2 } : {}),
              expectedNodeId: entry.fromDeviceId,
            });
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
    await this.requestAuthorized(`/v1/devices/pair-requests/${encodeURIComponent(requestId)}`, {
      method: "DELETE",
    }).catch(() => undefined);
  }

  private scheduleIncomingPrune(requestId: string): void {
    const entry = this.incoming.get(requestId);
    if (!entry || this.closed) return;
    if (entry.pruneTimer !== undefined) {
      clearTimeout(entry.pruneTimer);
      entry.pruneTimer = undefined;
    }
    if (this.terminalIncomingGraceMs <= 0) return;
    entry.pruneTimer = setTimeout(() => {
      const current = this.incoming.get(requestId);
      if (current === entry) {
        current.pruneTimer = undefined;
        this.incoming.delete(requestId);
        this.emitChanged();
      }
    }, this.terminalIncomingGraceMs);
    entry.pruneTimer.unref();
  }

  async pairReject(requestId: string): Promise<{ ok: true }> {
    const entry = this.incoming.get(requestId);
    if (entry) {
      if (entry.finalizeTimer !== undefined) {
        clearTimeout(entry.finalizeTimer);
        entry.finalizeTimer = undefined;
      }
      if (entry.pruneTimer !== undefined) {
        clearTimeout(entry.pruneTimer);
        entry.pruneTimer = undefined;
      }
      this.destroyIncomingKeys(entry);
      this.incoming.delete(requestId);
    }
    this.ignoredIncomingIds.add(requestId);
    this.emitChanged();
    this.reconcileIncomingPollSchedule();

    await this.requestAuthorized(
      `/v1/devices/pair-requests/${encodeURIComponent(requestId)}/reject`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ deviceId: this.options.localDeviceId }),
      },
    ).catch(() => undefined);

    return { ok: true };
  }
}
