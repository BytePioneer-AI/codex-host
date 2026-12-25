import {
  ACCOUNT_DEVICE_PAIR_CHANGED_EVENT,
  deviceRevokeResultSchema,
  type AccountDevicesListResult,
  type DevicePairApproveResult,
  type DevicePairStatusResult,
  type DeviceReachability,
  type DeviceRevokeResult,
  type OutgoingDevicePairView,
} from "@codexhost/shared-contracts";
import {
  DEFAULT_APPROVE_FINALIZE_TIMEOUT_MS,
  DEFAULT_INCOMING_POLL_INTERVAL_MS,
  DEFAULT_OUTGOING_POLL_INTERVAL_MS,
  DEFAULT_TERMINAL_INCOMING_GRACE_MS,
  LOGOUT_DEVICE_DELETE_TIMEOUT_MS,
  buildNextAutoPairBackoff,
  classifyShareReachability,
  clearPersistedDevicePairingState,
  clearRevokedDevicePairSessions,
  clearTimer,
  computeShareFingerprint,
  encryptSelfShare,
  finalizeCompletedIncomingPair,
  introduceRemoteShareWithLanGuard,
  loadPersistedDevicePairingState,
  normalizePairRequest,
  parseRetryAfterMs,
  readErrorMessage,
  reconcilePairedPeersState,
  resolveAndRegisterDirectoryDevice,
  savePersistedDevicePairingState,
  scheduleUnrefTimer,
  selectNextAutoPairTarget,
  toAccountDeviceView,
  toIncomingPairView,
  toOutgoingPairView,
  unwrapSinglePairRequest,
  workerDevicesListResponseSchema,
  workerIncomingEnvelopeSchema,
  workerRevokeResponseSchema,
  type AccountDevicePairingAccountClient,
  type AccountDevicePairingOptions,
  type AccountDevicePairingServiceOptions,
  type AutoPairBackoffEntry,
  type CachedDeviceMeta,
  type IncomingPairSession,
  type LocalShareInfo,
  type OutgoingPairSession,
  type PairedPeerEntry,
  type ShareEndpoint,
  type WorkerDevice,
  type WorkerPairRequest,
} from "./account-device-pairing-helpers.ts";
import {
  decryptPeerShareEnvelope,
  derivePairSessionKeys,
  generateEphemeralPairKeyPair,
} from "./device-pair-crypto.ts";
import {
  mergeRelayOnlineHostsWithDirectory,
  RelayAccountPairingBridge,
  type RelayV2AccountPresenceHooks,
  type RelayV2AccountProfile,
} from "./relay-account-pairing.ts";
import { RpcError } from "./transport.ts";

export {
  classifyShareReachability,
  computeShareFingerprint,
  type AccountDevicePairingAccountClient,
  type AccountDevicePairingOptions,
  type AccountDevicePairingServiceOptions,
  type LocalShareInfo,
  type PairedPeerEntry,
};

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

  private readonly deviceMetaCache = new Map<string, CachedDeviceMeta>();
  private readonly incoming = new Map<string, IncomingPairSession>();
  private readonly processingHelloIds = new Set<string>();
  private readonly processingApproveIds = new Set<string>();
  private readonly ignoredIncomingIds = new Set<string>();
  private readonly knownPairedDeviceIds = new Set<string>();
  private readonly suppressedAutoPairDeviceIds = new Set<string>();
  private readonly autoPairBackoff = new Map<string, AutoPairBackoffEntry>();
  private readonly syncedFingerprints = new Map<string, string>();
  private readonly relayBridge = new RelayAccountPairingBridge();

  private lastLocalReachability: DeviceReachability | undefined;
  private lastLocalShareable = false;
  private lastLocalShareFingerprint: string | undefined;
  private lastRegisteredProfileKey: string | undefined;
  private legacyIncomingPollDisabled = false;
  private legacyBackoffUntilMs = 0;
  private lastRelaySyncFailed = false;
  private outgoing: OutgoingPairSession | undefined;
  private heartbeatTimer: NodeJS.Timeout | undefined;
  private incomingPollTimer: NodeJS.Timeout | undefined;
  private incomingPollInFlight = false;
  private heartbeatInFlight = false;
  private heartbeatPending = false;
  private relayPairGeneration = 0;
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
    this.heartbeatIntervalMs =
      options.heartbeatIntervalMs !== undefined && options.heartbeatIntervalMs > 0
        ? Math.max(50, options.heartbeatIntervalMs)
        : 0;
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
    this.loadPersistedPairingState();
  }

  private loadPersistedPairingState(): void {
    const loaded = loadPersistedDevicePairingState(this.options.data);
    if (!loaded) return;
    for (const id of loaded.suppressedAutoPairDeviceIds) this.suppressedAutoPairDeviceIds.add(id);
    for (const [id, fp] of Object.entries(loaded.syncedFingerprints)) {
      this.syncedFingerprints.set(id, fp);
      this.knownPairedDeviceIds.add(id);
    }
  }

  private persistPairingState(): void {
    savePersistedDevicePairingState(
      this.options.data,
      this.suppressedAutoPairDeviceIds,
      this.syncedFingerprints,
    );
  }

  private clearPersistedPairingState(): void {
    clearPersistedDevicePairingState(this.options.data);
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

    const { accountClient, events } = this.options;
    if (accountClient.onSignedIn) {
      this.cleanups.push(
        accountClient.onSignedIn(() => {
          if (this.isActive()) this.beginOnlineSync();
        }),
      );
    }
    if (accountClient.onBeforeLogout) {
      this.cleanups.push(accountClient.onBeforeLogout(() => this.deleteDeviceOnLogout()));
    }
    if (accountClient.onSignedOut) {
      this.cleanups.push(
        accountClient.onSignedOut(() => {
          this.stopAllTimers();
          this.clearPairingState(true, true);
        }),
      );
    }
    if (events) {
      this.cleanups.push(
        events.onClientCountChange((count) => {
          const becameActive = this.previousClientCount === 0 && count > 0;
          this.previousClientCount = count;
          if (becameActive && this.isActive()) {
            this.notifyClientActivity();
          }
          this.reconcileIncomingPollSchedule();
        }),
      );
    }
    if (this.isSignedIn()) this.beginOnlineSync();
  }

  stop(): void {
    this.closed = true;
    this.started = false;
    this.relayPairGeneration += 1;
    this.heartbeatPending = false;
    for (const cleanup of this.cleanups.splice(0)) cleanup();
    this.stopAllTimers();
    this.relayBridge.clear();
    this.clearPairingState(false);
  }

  /** Current non-sensitive device profile advertised on Relay v2 `/v2/host`. */
  currentRelayAccountProfile(): RelayV2AccountProfile {
    const primaryRelayUrl = this.options.getPrimaryRelayUrl?.();
    const fp = this.lastLocalShareFingerprint;
    return {
      deviceId: this.options.localDeviceId,
      name: this.localDeviceName(),
      platform: this.platform,
      ...(primaryRelayUrl ? { primaryRelayUrl } : {}),
      ...(fp ? { shareFingerprint: fp } : {}),
      shareable: this.lastLocalShareable,
      supportsAccountPair: true,
    };
  }

  /** Hooks wired into `RemoteRelay` for zero-polling real-time presence and 1-RTT E2EE pairing. */
  relayPresenceHooks(): RelayV2AccountPresenceHooks {
    return this.relayBridge.createPresenceHooks({
      isActive: () => this.isActive(),
      getProfile: () => (this.isSignedIn() ? this.currentRelayAccountProfile() : undefined),
      onHostsChanged: () => {
        void this.refreshFromRelayHosts({ allowAutoPair: true });
      },
      localDeviceId: this.options.localDeviceId,
      autoPair: this.autoPair,
      isSuppressed: (id) => this.suppressedAutoPairDeviceIds.has(id),
      resolveSelfShare: () => this.resolveSelfShareSafe(),
      introducePeer: (input, options) => {
        if (!input.expectedNodeId) {
          return this.options.introducePeer(input, options);
        }
        return this.introduceRemoteShare(
          {
            origin: input.origin,
            token: input.token,
            name: input.name,
            ...(input.relayV2 !== undefined ? { relayV2: input.relayV2 } : {}),
          },
          input.expectedNodeId,
        );
      },
      now: this.now,
    });
  }

  /** Push local rename / relay changes to Relay v2 immediately and sync account ledger once if changed. */
  notifyLocalStateChanged(): void {
    if (!this.isActive()) return;
    this.options.onRelayProfileUpdated?.(this.currentRelayAccountProfile());
    void this.sendHeartbeat().catch(() => undefined);
  }

  /** Trigger a single on-demand legacy `/incoming` check when Relay presence is unavailable or degraded. */
  notifyClientActivity(): void {
    if (!this.isActive()) return;
    if (
      this.options.enableLegacyIncomingPollOnClientActive === true ||
      !this.isRelayPresenceAvailable() ||
      this.lastRelaySyncFailed
    ) {
      void this.pollIncomingOnce().catch(() => undefined);
    }
  }

  private isRelayPresenceAvailable(): boolean {
    const hasToken = Boolean(this.options.accountClient.currentRelayToken?.());
    if (!hasToken) return false;
    if (this.options.getPrimaryRelayUrl !== undefined) {
      return Boolean(this.options.getPrimaryRelayUrl());
    }
    return true;
  }

  /** Exposed for unit tests to confirm zero ephemeral keys remain in memory after completion/rejection. */
  hasActiveCryptoMaterial(): boolean {
    const out = this.outgoing;
    if (out && (out.privateKey || out.keyBtoA || out.keyAtoB)) return true;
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

  private clearPairingState(emitEvent: boolean, clearPersisted = false): void {
    this.relayPairGeneration += 1;
    this.heartbeatPending = false;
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
    for (const c of [
      this.incoming,
      this.processingHelloIds,
      this.processingApproveIds,
      this.ignoredIncomingIds,
      this.deviceMetaCache,
      this.knownPairedDeviceIds,
      this.suppressedAutoPairDeviceIds,
      this.autoPairBackoff,
      this.syncedFingerprints,
    ]) {
      c.clear();
    }
    this.relayBridge.clear();
    this.lastRegisteredProfileKey = undefined;
    this.legacyIncomingPollDisabled = false;
    this.legacyBackoffUntilMs = 0;
    this.lastRelaySyncFailed = false;
    if (clearPersisted) this.clearPersistedPairingState();
    this.lastLocalReachability = undefined;
    if (emitEvent && hadState) this.emitChanged();
  }

  /** Reconcile paired peers against previously observed pairings to suppress auto-reconnect after manual removal. */
  syncPairedPeersState(): Map<string, PairedPeerEntry> {
    const { current, stateChanged } = reconcilePairedPeersState({
      pairedPeers: this.options.listPairedPeers(),
      knownPairedDeviceIds: this.knownPairedDeviceIds,
      suppressedAutoPairDeviceIds: this.suppressedAutoPairDeviceIds,
      syncedFingerprints: this.syncedFingerprints,
      autoPairBackoff: this.autoPairBackoff,
    });
    if (stateChanged) this.persistPairingState();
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
    this.autoPairBackoff.set(
      deviceId,
      buildNextAutoPairBackoff({
        prev: this.autoPairBackoff.get(deviceId),
        cachedFingerprint: this.deviceMetaCache.get(deviceId)?.shareFingerprint,
        nowMs: this.now(),
      }),
    );
  }

  private markDevicePaired(deviceId: string): void {
    this.knownPairedDeviceIds.add(deviceId);
    const unsuppressed = this.suppressedAutoPairDeviceIds.delete(deviceId);
    this.autoPairBackoff.delete(deviceId);
    if (unsuppressed) {
      this.persistPairingState();
    }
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

  private async introduceRemoteShare(share: ShareEndpoint, expectedNodeId: string): Promise<void> {
    const localReachability =
      this.lastLocalReachability ?? classifyShareReachability(await this.resolveSelfShareSafe());
    const fingerprint = await introduceRemoteShareWithLanGuard({
      share,
      expectedNodeId,
      introducePeer: this.options.introducePeer,
      localReachability,
      remoteCachedReachability: this.deviceMetaCache.get(expectedNodeId)?.reachability,
    });
    if (fingerprint) {
      this.syncedFingerprints.set(expectedNodeId, fingerprint);
      this.persistPairingState();
    }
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

  private async deleteDeviceOnLogout(): Promise<void> {
    if (this.closed) return;
    await this.requestAuthorized(`/v1/devices/${encodeURIComponent(this.options.localDeviceId)}`, {
      method: "DELETE",
      signal: AbortSignal.timeout(LOGOUT_DEVICE_DELETE_TIMEOUT_MS),
    }).catch(() => undefined);
  }

  pairStatus(): DevicePairStatusResult {
    this.expireStaleLocalSessions();
    return {
      outgoing: this.outgoing ? toOutgoingPairView(this.outgoing) : null,
      incoming: [...this.incoming.values()].map((item) => toIncomingPairView(item)),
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

  private scheduleNextHeartbeat(): void {
    this.heartbeatTimer = clearTimer(this.heartbeatTimer);
    if (this.heartbeatIntervalMs <= 0 || this.closed || !this.started || !this.isSignedIn()) return;
    this.heartbeatTimer = scheduleUnrefTimer(this.heartbeatTimer, this.heartbeatIntervalMs, () => {
      this.heartbeatTimer = undefined;
      void this.sendHeartbeat().finally(() => {
        if (!this.closed && this.started && this.isSignedIn()) this.scheduleNextHeartbeat();
      });
    });
  }

  async sendHeartbeat(): Promise<void> {
    if (!this.isActive()) return;
    if (this.heartbeatInFlight) {
      this.heartbeatPending = true;
      return;
    }
    this.heartbeatInFlight = true;
    try {
      const share = await this.resolveSelfShareSafe();
      const shareable = !("error" in share);
      const reachability = classifyShareReachability(share);
      const shareFingerprint = computeShareFingerprint(share);
      this.lastLocalReachability = reachability;
      this.lastLocalShareable = shareable;
      this.lastLocalShareFingerprint = shareFingerprint ?? undefined;
      if (!this.isActive()) return;

      this.options.onRelayProfileUpdated?.(this.currentRelayAccountProfile());

      if (this.now() >= this.legacyBackoffUntilMs) {
        try {
          const reg = await resolveAndRegisterDirectoryDevice({
            localDeviceId: this.options.localDeviceId,
            localName: this.localDeviceName(),
            platform: this.platform,
            appVersion: this.appVersion,
            relayHostId: this.options.getRelayHostId?.(),
            shareable,
            reachability,
            shareFingerprint,
            forceWrite: this.heartbeatIntervalMs > 0,
            lastRegisteredProfileKey: this.lastRegisteredProfileKey,
            sendPut: (body) => this.sendPairJson("/v1/devices/heartbeat", body, "PUT"),
            nowMs: this.now(),
          });
          if (reg.kind === "rate_limited") {
            this.legacyBackoffUntilMs = reg.backoffUntilMs;
          } else if (reg.kind === "ok" && this.isActive()) {
            this.lastRegisteredProfileKey = reg.profileKey;
            if (reg.incomingRequests.length > 0) {
              await this.reconcileIncomingRequests(reg.incomingRequests);
            }
          }
        } catch {
          // Directory 429 or network failures must not block Relay presence discovery.
        }
      }
      this.syncPairedPeersState();
      if (this.autoPair && this.isActive()) {
        const syncedViaRelay = await this.refreshFromRelayHosts({ allowAutoPair: true });
        if (!syncedViaRelay && this.heartbeatIntervalMs > 0) {
          await this.maybeAutoPairDevices();
        }
      }
    } catch {
      // Transient registration failures are retried on the next state change.
    } finally {
      this.heartbeatInFlight = false;
      if (this.heartbeatPending) {
        this.heartbeatPending = false;
        if (this.isActive()) {
          void this.sendHeartbeat().catch(() => undefined);
        }
      }
    }
  }

  private shouldRunFastIncomingPoll(): boolean {
    if (this.legacyIncomingPollDisabled || this.closed || !this.started || !this.isSignedIn()) {
      return false;
    }
    const clientCount = this.options.events?.clientCount ?? 0;
    const allowClientActive = this.options.enableLegacyIncomingPollOnClientActive === true;
    const hasActiveIncoming = [...this.incoming.values()].some(
      (item) => item.status === "verifying" || item.status === "approved",
    );
    return (allowClientActive && clientCount > 0) || this.hasActiveOutgoing() || hasActiveIncoming;
  }

  private reconcileIncomingPollSchedule(): void {
    if (!this.shouldRunFastIncomingPoll()) {
      this.incomingPollTimer = clearTimer(this.incomingPollTimer);
      return;
    }
    if (this.incomingPollTimer !== undefined) return;
    this.incomingPollTimer = scheduleUnrefTimer(
      this.incomingPollTimer,
      this.incomingPollIntervalMs,
      () => {
        this.incomingPollTimer = undefined;
        void this.pollIncomingOnce().finally(() => this.reconcileIncomingPollSchedule());
      },
    );
  }

  async pollIncomingOnce(): Promise<void> {
    if (
      this.legacyIncomingPollDisabled ||
      this.closed ||
      !this.isSignedIn() ||
      this.incomingPollInFlight ||
      this.now() < this.legacyBackoffUntilMs
    ) {
      return;
    }
    this.incomingPollInFlight = true;
    try {
      const response = await this.requestAuthorized(
        `/v1/devices/pair-requests/incoming?deviceId=${encodeURIComponent(this.options.localDeviceId)}&active=1`,
        { method: "GET" },
      );
      if (response.status === 410 || response.status === 403) {
        this.legacyIncomingPollDisabled = true;
        this.incomingPollTimer = clearTimer(this.incomingPollTimer);
        return;
      }
      if (response.status === 429) {
        this.legacyBackoffUntilMs =
          this.now() + (parseRetryAfterMs(response, this.now()) || 60_000);
        return;
      }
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

    if (
      createdEntry &&
      this.autoPair &&
      this.isActive() &&
      !this.suppressedAutoPairDeviceIds.has(req.fromDeviceId)
    ) {
      await this.autoApproveIncomingRequest(req.requestId);
    }
  }

  private async autoApproveIncomingRequest(requestId: string): Promise<void> {
    if (!this.autoPair || !this.isActive() || this.processingApproveIds.has(requestId)) return;
    const entry = this.incoming.get(requestId);
    if (!entry || entry.status !== "verifying") return;
    if (this.suppressedAutoPairDeviceIds.has(entry.fromDeviceId)) return;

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

  private async maybeAutoPairDevices(preloadedDevices?: readonly WorkerDevice[]): Promise<void> {
    if (!this.autoPair || !this.isActive() || this.autoDiscoverInFlight || this.hasActiveOutgoing())
      return;
    this.autoDiscoverInFlight = true;
    try {
      const pairedByNodeId = this.syncPairedPeersState();
      const workerDevices = preloadedDevices ?? (await this.fetchDevicesFromWorker());
      if (!this.autoPair || !this.isActive() || this.hasActiveOutgoing()) return;
      const prevFingerprintCount = this.syncedFingerprints.size;
      const target = selectNextAutoPairTarget({
        localDeviceId: this.options.localDeviceId,
        workerDevices,
        pairedByNodeId,
        syncedFingerprints: this.syncedFingerprints,
        suppressedDeviceIds: this.suppressedAutoPairDeviceIds,
        backoffByDeviceId: this.autoPairBackoff,
        hasActiveIncomingFrom: (id) => this.hasActiveIncomingFrom(id),
        nowMs: this.now(),
      });
      if (this.syncedFingerprints.size !== prevFingerprintCount) {
        this.persistPairingState();
      }
      if (target) await this.startPairingInternal(target.deviceId, { automatic: true });
    } catch {
      // Transient discovery errors or backoff-recorded pairStart failures retry on subsequent ticks.
    } finally {
      this.autoDiscoverInFlight = false;
    }
  }

  private async fetchDevicesFromWorker(): Promise<WorkerDevice[]> {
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
    if (!this.isActive()) {
      throw this.rpcError("account/signed-out", "Not signed in to a CodexHost account.");
    }
    for (const d of parsed.data.devices) {
      this.deviceMetaCache.set(d.deviceId, {
        name: d.name,
        platform: d.platform,
        ...(d.reachability !== undefined ? { reachability: d.reachability } : {}),
        ...(d.shareFingerprint !== undefined ? { shareFingerprint: d.shareFingerprint } : {}),
      });
    }
    this.notifyDevicesObserved(parsed.data.devices);
    return parsed.data.devices;
  }

  private notifyDevicesObserved(devices: readonly { deviceId: string; name: string }[]): void {
    try {
      this.options.onDevicesObserved?.(
        devices
          .filter((d) => d.deviceId !== this.options.localDeviceId)
          .map((d) => ({ deviceId: d.deviceId, name: d.name })),
      );
    } catch {}
  }

  private async fetchRelayHosts(relayToken: string) {
    const hosts = await this.relayBridge.fetchAndCacheHosts({
      relayBaseUrl: this.options.relayPresenceBaseUrl,
      relayToken,
      fetchImpl: this.fetchImpl,
      deviceMetaCache: this.deviceMetaCache,
    });
    if (!this.isActive()) {
      this.relayBridge.clear();
      return null;
    }
    this.lastRelaySyncFailed = hosts === null;
    return hosts;
  }

  private async refreshFromRelayHosts(opts: { allowAutoPair: boolean }): Promise<boolean> {
    const relayToken = this.options.accountClient.currentRelayToken?.();
    if (!relayToken || !this.isActive()) return false;
    const hosts = await this.fetchRelayHosts(relayToken);
    if (hosts === null || !this.isActive()) return false;
    const liveDevices = mergeRelayOnlineHostsWithDirectory({
      directoryDevices: [],
      relayHosts: hosts,
      localDeviceId: this.options.localDeviceId,
      nowMs: this.now(),
    });
    this.notifyDevicesObserved(liveDevices);
    if (opts.allowAutoPair && this.autoPair && this.isActive() && !this.hasActiveOutgoing()) {
      await this.maybeAutoPairDevices(liveDevices);
    }
    return true;
  }

  async listDevices(): Promise<AccountDevicesListResult> {
    if (!this.isActive()) {
      throw this.rpcError("account/signed-out", "Not signed in to a CodexHost account.");
    }
    const pairedByNodeId = this.syncPairedPeersState();
    const relayToken = this.options.accountClient.currentRelayToken?.();
    const isAuthError = (err: unknown): boolean => {
      if (!(err instanceof RpcError)) return false;
      if (err.code === "account/signed-out") return true;
      const status = (err.details as { status?: unknown } | undefined)?.status;
      return status === 401 || status === 403;
    };
    const [directoryDevices, relayHosts] = await Promise.all([
      this.fetchDevicesFromWorker().catch((err) => {
        if (!relayToken || isAuthError(err) || !this.isActive()) throw err;
        return null;
      }),
      relayToken ? this.fetchRelayHosts(relayToken) : Promise.resolve(null),
    ]);
    if (!this.isActive()) {
      throw this.rpcError("account/signed-out", "Not signed in to a CodexHost account.");
    }
    if (
      !relayToken ||
      relayHosts === null ||
      (this.options.getPrimaryRelayUrl !== undefined && !this.options.getPrimaryRelayUrl())
    ) {
      void this.pollIncomingOnce().catch(() => undefined);
    }
    if (directoryDevices === null && relayHosts === null) {
      throw this.rpcError("account/devices-list-failed", "Failed to list account devices");
    }
    const workerDevices = mergeRelayOnlineHostsWithDirectory({
      directoryDevices: directoryDevices ?? [],
      relayHosts: relayHosts ?? [],
      localDeviceId: this.options.localDeviceId,
      nowMs: this.now(),
    });
    const devices = workerDevices.map((d) =>
      toAccountDeviceView(d, this.options.localDeviceId, pairedByNodeId.get(d.deviceId)?.peerId),
    );
    if (this.autoPair && this.isActive() && !this.hasActiveOutgoing()) {
      void this.maybeAutoPairDevices(workerDevices).catch(() => undefined);
    }
    return { supported: true, selfDeviceId: this.options.localDeviceId, devices };
  }

  async revokeDevice(deviceId: string): Promise<DeviceRevokeResult> {
    if (!this.isSignedIn()) {
      throw this.rpcError("account/signed-out", "Not signed in to a CodexHost account.");
    }
    const response = await this.requestAuthorized(
      `/v1/devices/${encodeURIComponent(deviceId)}/revoke`,
      { method: "POST" },
    );
    if (!response.ok) {
      throw this.rpcError(
        "account/device-revoke-failed",
        await readErrorMessage(response, "Failed to revoke device"),
        { status: response.status },
      );
    }
    const raw = await response.json().catch(() => ({}));
    const parsed = workerRevokeResponseSchema.safeParse(raw);
    const result = deviceRevokeResultSchema.parse({
      ok: true,
      revokedSession: parsed.success ? parsed.data.revokedSession : false,
    });

    this.options.removePairedPeerByNodeId?.(deviceId);
    this.deviceMetaCache.delete(deviceId);
    this.autoPairBackoff.delete(deviceId);
    const removedFp = this.syncedFingerprints.delete(deviceId);
    this.knownPairedDeviceIds.delete(deviceId);
    const addedSuppressed = !this.suppressedAutoPairDeviceIds.has(deviceId);
    this.suppressedAutoPairDeviceIds.add(deviceId);
    if (removedFp || addedSuppressed) {
      this.persistPairingState();
    }
    this.relayBridge.deleteSessionsByFromDeviceId(deviceId);

    const pairStateChanged = clearRevokedDevicePairSessions({
      deviceId,
      outgoing: this.outgoing,
      incoming: this.incoming,
      ignoredIncomingIds: this.ignoredIncomingIds,
      clearOutgoing: () => {
        if (this.outgoing) this.destroyOutgoingKeys(this.outgoing);
        this.outgoing = undefined;
      },
      destroyIncoming: (entry) => {
        this.stopIncomingTimers(entry);
        this.destroyIncomingKeys(entry);
      },
    });
    if (pairStateChanged) {
      this.emitChanged();
      this.reconcileIncomingPollSchedule();
    }
    return result;
  }

  async pairStart(targetDeviceId: string): Promise<OutgoingDevicePairView> {
    if (this.suppressedAutoPairDeviceIds.delete(targetDeviceId)) {
      this.persistPairingState();
    }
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

    const generation = ++this.relayPairGeneration;
    try {
      const relayToken = this.options.accountClient.currentRelayToken?.();
      if (relayToken) {
        const relayResult = await this.relayBridge.tryInitiatePair({
          relayBaseUrl: this.options.relayPresenceBaseUrl,
          relayToken,
          targetDeviceId,
          localDeviceId: this.options.localDeviceId,
          localName: this.localDeviceName(),
          localPlatform: this.platform,
          resolveSelfShare: () => this.resolveSelfShareSafe(),
          introducePeer: (input, options) => this.options.introducePeer(input, options),
          fetchImpl: this.fetchImpl,
          deviceMetaCache: this.deviceMetaCache,
        });
        if (generation !== this.relayPairGeneration || !this.isActive()) {
          throw this.rpcError(
            this.isActive() ? "account/pair-cancelled" : "account/signed-out",
            this.isActive()
              ? "Device pairing operation was superseded or cancelled."
              : "Not signed in to a CodexHost account.",
          );
        }
        if (relayResult.kind === "completed") {
          const session: OutgoingPairSession = {
            requestId: relayResult.requestId,
            targetDeviceId,
            targetName: relayResult.targetName,
            targetPlatform: relayResult.targetPlatform,
            status: "completed",
            sasCode: relayResult.sasCode,
            bidirectional: relayResult.bidirectional,
            error: null,
            expiresAt: this.now() + 60_000,
            automatic: opts.automatic,
          };
          this.outgoing = session;
          this.markDevicePaired(targetDeviceId);
          if (relayResult.shareFingerprint) {
            this.syncedFingerprints.set(targetDeviceId, relayResult.shareFingerprint);
            this.persistPairingState();
          }
          this.emitChanged();
          if (relayResult.bidirectional)
            this.options.onAfterBidirectionalFinalize?.(targetDeviceId);
          return toOutgoingPairView(session);
        }
        if (relayResult.kind === "failed") {
          throw this.rpcError("account/pair-start-failed", relayResult.error, {
            code: relayResult.code,
          });
        }
      }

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
      return toOutgoingPairView(session);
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
    session.pollTimer = scheduleUnrefTimer(session.pollTimer, this.outgoingPollIntervalMs, () => {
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
          const initiatorCiphertext = await encryptSelfShare(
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

    const responderCiphertext = await encryptSelfShare(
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
    entry.finalizeTimer = scheduleUnrefTimer(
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
        await finalizeCompletedIncomingPair({
          requestId,
          entry,
          req,
          localDeviceId: this.options.localDeviceId,
          keyAtoB,
          decryptShare: decryptPeerShareEnvelope,
          introduceRemoteShare: (share, nodeId) => this.introduceRemoteShare(share, nodeId),
          deletePairRequest: (id) => this.deletePairRequestBestEffort(id),
        });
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
      () => {},
    );
  }

  private scheduleIncomingPrune(requestId: string): void {
    const entry = this.incoming.get(requestId);
    if (!entry || this.closed) return;
    entry.pruneTimer = clearTimer(entry.pruneTimer);
    if (this.terminalIncomingGraceMs <= 0) return;
    entry.pruneTimer = scheduleUnrefTimer(entry.pruneTimer, this.terminalIncomingGraceMs, () => {
      if (this.incoming.get(requestId) !== entry) return;
      entry.pruneTimer = undefined;
      this.incoming.delete(requestId);
      this.emitChanged();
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
