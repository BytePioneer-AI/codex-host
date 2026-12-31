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
  LOGOUT_DEVICE_DELETE_TIMEOUT_MS,
  applyRevokedDeviceLocalTracking,
  buildCompletedRelayOutgoingSession,
  buildNextAutoPairBackoff,
  buildRelayAccountProfile,
  cacheWorkerDeviceMeta,
  clampPairingTimings,
  classifyShareReachability,
  clearPersistedDevicePairingState,
  clearRevokedDevicePairSessions,
  clearTimer,
  computeShareFingerprint,
  introduceRemoteShareWithLanGuard,
  isActiveOutgoingSession,
  isPairingAuthError,
  loadPersistedDevicePairingState,
  parseIncomingPollRequests,
  parseRetryAfterMs,
  performIncomingHelloExchange,
  readErrorMessage,
  reconcilePairedPeersState,
  savePersistedDevicePairingState,
  scheduleUnrefTimer,
  selectNextAutoPairTarget,
  shouldPollIncomingOnActivity,
  shouldRunIncomingPollLoop,
  toAccountDeviceView,
  toIncomingPairView,
  toOutgoingPairView,
  workerDevicesListResponseSchema,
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
  approveLegacyIncomingPair,
  createLegacyOutgoingSession,
  reconcileLegacyIncomingRequests,
  stepLegacyIncomingFinalizePoll,
  stepLegacyOutgoingPoll,
} from "./account-device-pairing-legacy.ts";
import {
  AutoPairRetryScheduler,
  DEFAULT_AUTO_PAIR_RETRY_DELAYS_MS,
  clearRelayPendingForOnlineHosts,
  collectOfflinePairedRetryTargets,
  isPendingLegacyOutgoingRelayReady,
  isRelayHostReadyForPair,
  pruneAndFilterDueRetryTargets,
  registerDirectoryFromLocalShare,
} from "./account-device-pairing-retry.ts";
import { derivePairSessionKeys, generateEphemeralPairKeyPair } from "./device-pair-crypto.ts";
import {
  mergeRelayOnlineHostsWithDirectory,
  RelayAccountPairingBridge,
  type RelayV2AccountPresenceHooks,
  type RelayV2AccountProfile,
} from "./relay-account-pairing.ts";
import { RpcError } from "./transport.ts";

const PAIR_REJECT_TIMEOUT_MS = 2_000;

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
  private readonly autoPairRetry: AutoPairRetryScheduler;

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
  private autoRetryInFlight = false;
  private interruptingLegacyOutgoing = false;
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
    const timings = clampPairingTimings(options, DEFAULT_AUTO_PAIR_RETRY_DELAYS_MS);
    this.heartbeatIntervalMs = timings.heartbeatIntervalMs;
    this.incomingPollIntervalMs = timings.incomingPollIntervalMs;
    this.outgoingPollIntervalMs = timings.outgoingPollIntervalMs;
    this.approveFinalizeTimeoutMs = timings.approveFinalizeTimeoutMs;
    this.terminalIncomingGraceMs = timings.terminalIncomingGraceMs;
    this.autoPairRetry = new AutoPairRetryScheduler(timings.autoPairRetryDelaysMs, this.now);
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
    this.lastRegisteredProfileKey = loaded.lastRegisteredProfileKey;
  }

  private persistPairingState(): void {
    savePersistedDevicePairingState(
      this.options.data,
      this.suppressedAutoPairDeviceIds,
      this.syncedFingerprints,
      this.lastRegisteredProfileKey,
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
          this.lastRegisteredProfileKey = undefined;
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
    return buildRelayAccountProfile({
      deviceId: this.options.localDeviceId,
      name: this.localDeviceName(),
      platform: this.platform,
      primaryRelayUrl: this.options.getPrimaryRelayUrl?.(),
      shareFingerprint: this.lastLocalShareFingerprint,
      shareable: this.lastLocalShareable,
    });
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

  /** Recompute local share state/fingerprint before pushing Relay v2 profile and syncing account ledger. */
  notifyLocalStateChanged(): void {
    if (!this.isActive()) return;
    void this.sendHeartbeat().catch(() => undefined);
  }

  /** Schedule bounded on-demand Relay re-discovery when a known same-account paired peer drops offline. */
  notifyPeerDisconnected(nodeId: string): void {
    if (
      !this.isActive() ||
      !this.autoPair ||
      this.allowLegacyAutoPairFallback() ||
      this.suppressedAutoPairDeviceIds.has(nodeId) ||
      !this.isKnownAccountDevice(nodeId)
    ) {
      return;
    }
    const paired = this.syncPairedPeersState().get(nodeId);
    if (!paired || paired.enabled === false || paired.online !== false) return;
    this.autoPairRetry.clearExhausted(nodeId);
    this.scheduleAutoPairRetry(nodeId);
  }

  /** Trigger non-blocking same-account Relay discovery/re-pairing when reconnecting an offline same-account peer. */
  notifyPeerReconnectRequested(nodeId: string): void {
    if (
      !this.isActive() ||
      !this.autoPair ||
      this.suppressedAutoPairDeviceIds.has(nodeId) ||
      !this.isKnownAccountDevice(nodeId)
    ) {
      return;
    }
    const paired = this.syncPairedPeersState().get(nodeId);
    if (!paired || paired.enabled === false || paired.online !== false) return;
    this.autoPairBackoff.delete(nodeId);
    this.autoPairRetry.clearExhausted(nodeId);
    void this.refreshFromRelayHosts({ allowAutoPair: true })
      .then(() => {
        if (!this.isActive() || this.allowLegacyAutoPairFallback()) return;
        const latest = this.syncPairedPeersState().get(nodeId);
        if (!latest || latest.enabled === false || latest.online !== false) return;
        if (!isRelayHostReadyForPair(this.relayBridge.onlineByDeviceId.get(nodeId))) {
          this.scheduleAutoPairRetry(nodeId, true);
        }
      })
      .catch(() => undefined);
  }

  /** Trigger a single on-demand legacy `/incoming` check when Relay presence is unavailable or degraded. */
  notifyClientActivity(): void {
    if (!this.isActive()) return;
    if (
      shouldPollIncomingOnActivity({
        enableLegacyIncomingPollOnClientActive: this.options.enableLegacyIncomingPollOnClientActive,
        hasRelayToken: Boolean(this.options.accountClient.currentRelayToken?.()),
        getPrimaryRelayUrl: this.options.getPrimaryRelayUrl,
        lastRelaySyncFailed: this.lastRelaySyncFailed,
      })
    ) {
      void this.pollIncomingOnce().catch(() => undefined);
    }
  }

  /** Whether this host allows same-account auto-connect / auto-pairing. */
  isAutoPairEnabled(): boolean {
    return this.autoPair;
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

  private allowLegacyAutoPairFallback(): boolean {
    return (
      this.heartbeatIntervalMs > 0 || this.options.enableLegacyIncomingPollOnClientActive === true
    );
  }

  private isKnownAccountDevice(deviceId: string): boolean {
    return (
      this.syncedFingerprints.has(deviceId) ||
      this.deviceMetaCache.has(deviceId) ||
      this.relayBridge.onlineByDeviceId.has(deviceId)
    );
  }

  private async resolveRelayToken(): Promise<string | undefined> {
    if (typeof this.options.accountClient.ensureValidRelayToken === "function") {
      return this.options.accountClient.ensureValidRelayToken().catch(() => undefined);
    }
    return this.options.accountClient.currentRelayToken?.();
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
    this.autoPairRetry.stopTimer();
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
    this.autoPairRetry.clearAll();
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
    return isActiveOutgoingSession(this.outgoing);
  }

  private hasActiveIncomingFrom(deviceId: string): boolean {
    return [...this.incoming.values()].some(
      (i) => i.fromDeviceId === deviceId && (i.status === "verifying" || i.status === "approved"),
    );
  }

  private recordAutoPairFailure(deviceId: string): void {
    this.autoPairRetry.clearDevice(deviceId, false);
    this.autoPairBackoff.set(
      deviceId,
      buildNextAutoPairBackoff({
        prev: this.autoPairBackoff.get(deviceId),
        cachedFingerprint: this.deviceMetaCache.get(deviceId)?.shareFingerprint,
        nowMs: this.now(),
      }),
    );
  }

  private scheduleAutoPairRetry(deviceId: string, reset = false): number | undefined {
    if (!this.isActive() || !this.autoPair) return undefined;
    return this.autoPairRetry.schedule(
      deviceId,
      this.now(),
      (tickNowMs) => {
        void this.runScheduledAutoPairRetry(tickNowMs);
      },
      { reset },
    );
  }

  private deferAutoPairUntilRelayReady(targetDeviceId: string): void {
    const nextRetryAt = this.scheduleAutoPairRetry(targetDeviceId);
    if (nextRetryAt !== undefined) {
      const prev = this.autoPairBackoff.get(targetDeviceId);
      this.autoPairBackoff.set(targetDeviceId, {
        failures: (prev?.failures ?? 0) + 1,
        nextRetryAt,
        relayPending: true,
      });
    } else {
      this.recordAutoPairFailure(targetDeviceId);
    }
  }

  private async runScheduledAutoPairRetry(tickNowMs: number): Promise<void> {
    if (!this.isActive() || !this.autoPair || this.autoRetryInFlight) return;
    const due = pruneAndFilterDueRetryTargets({
      dueIds: this.autoPairRetry.dueDevices(tickNowMs),
      pairedByNodeId: this.syncPairedPeersState(),
      suppressedDeviceIds: this.suppressedAutoPairDeviceIds,
      syncedFingerprints: this.syncedFingerprints,
      deviceMetaCache: this.deviceMetaCache,
      retryScheduler: this.autoPairRetry,
    });
    if (due.length === 0) {
      this.autoPairRetry.reconcileTimer(this.now(), (nextTick) => {
        void this.runScheduledAutoPairRetry(nextTick);
      });
      return;
    }
    this.autoRetryInFlight = true;
    try {
      await this.refreshFromRelayHosts({ allowAutoPair: true });
    } finally {
      this.autoRetryInFlight = false;
      if (this.isActive() && this.autoPair) {
        this.autoPairRetry.advanceDueAfterMiss(due, tickNowMs, this.now(), (nextTick) => {
          void this.runScheduledAutoPairRetry(nextTick);
        });
      }
    }
  }

  private markDevicePaired(deviceId: string): void {
    this.knownPairedDeviceIds.add(deviceId);
    const unsuppressed = this.suppressedAutoPairDeviceIds.delete(deviceId);
    this.autoPairBackoff.delete(deviceId);
    this.autoPairRetry.clearDevice(deviceId, true);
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
    signal?: AbortSignal,
  ): Promise<Response> {
    return this.requestAuthorized(path, {
      method,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      ...(signal ? { signal } : {}),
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
    await this.sendPairJson(
      this.pairRequestPath(requestId, "reject"),
      { deviceId: this.options.localDeviceId },
      "POST",
      AbortSignal.timeout(PAIR_REJECT_TIMEOUT_MS),
    ).catch(() => undefined);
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
          const reg = await registerDirectoryFromLocalShare({
            share,
            shareable,
            reachability,
            shareFingerprint,
            userId: this.options.accountClient.status().user?.id,
            localDeviceId: this.options.localDeviceId,
            localName: this.localDeviceName(),
            platform: this.platform,
            appVersion: this.appVersion,
            getPrimaryRelayUrl: this.options.getPrimaryRelayUrl,
            getRelayHostId: this.options.getRelayHostId,
            getRelayPin: this.options.getRelayPin,
            getDirectOrigin: this.options.getDirectOrigin,
            getHostPublicKey: this.options.getHostPublicKey,
            forceWrite: this.heartbeatIntervalMs > 0,
            lastRegisteredProfileKey: this.lastRegisteredProfileKey,
            sendPut: (body) => this.sendPairJson("/v1/devices/heartbeat?dir=1", body, "PUT"),
            nowMs: this.now(),
          });
          if (reg.kind === "rate_limited") {
            this.legacyBackoffUntilMs = reg.backoffUntilMs;
          } else if (reg.kind === "ok" && this.isActive()) {
            this.lastRegisteredProfileKey = reg.profileKey;
            this.persistPairingState();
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
    return shouldRunIncomingPollLoop({
      disabled: this.legacyIncomingPollDisabled,
      closed: this.closed,
      started: this.started,
      signedIn: this.isSignedIn(),
      clientCount: this.options.events?.clientCount ?? 0,
      allowClientActive: this.options.enableLegacyIncomingPollOnClientActive === true,
      hasActiveOutgoing: this.hasActiveOutgoing(),
      incoming: this.incoming,
    });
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
      const incoming = parseIncomingPollRequests(await response.json(), this.now());
      if (!incoming) return;
      await this.reconcileIncomingRequests(incoming);
    } catch {
      // Transient poll errors retry on the next tick.
    } finally {
      this.incomingPollInFlight = false;
    }
  }

  private async reconcileIncomingRequests(requests: readonly WorkerPairRequest[]): Promise<void> {
    if (this.closed || !this.isSignedIn()) return;
    const changed = await reconcileLegacyIncomingRequests({
      requests,
      localDeviceId: this.options.localDeviceId,
      autoPair: this.autoPair,
      nowMs: this.now(),
      incoming: this.incoming,
      ignoredIncomingIds: this.ignoredIncomingIds,
      processingHelloIds: this.processingHelloIds,
      handlePending: (req) => this.handlePendingIncomingRequest(req),
      autoApprove: (id) => this.autoApproveIncomingRequest(id),
      terminateIncoming: (id, existing, status) =>
        this.terminateIncoming(id, existing, status, undefined, false),
      destroyIncomingKeys: (existing) => this.destroyIncomingKeys(existing),
      rejectBestEffort: (id) => {
        void this.rejectPairRequestBestEffort(id);
      },
    });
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
      const result = await performIncomingHelloExchange({
        req,
        initiatorPubKey: req.initiatorPubKey,
        localDeviceId: this.options.localDeviceId,
        generateKeyPair: generateEphemeralPairKeyPair,
        deriveKeys: derivePairSessionKeys,
        sendHello: (responderPubKey) =>
          this.sendPairJson(this.pairRequestPath(req.requestId, "hello"), {
            deviceId: this.options.localDeviceId,
            responderPubKey,
          }),
        isStale: () =>
          this.closed || !this.isSignedIn() || this.ignoredIncomingIds.has(req.requestId),
        nowMs: this.now,
      });
      if (result.kind === "rejected") {
        this.ignoredIncomingIds.add(req.requestId);
        return;
      }
      if (result.kind !== "ok") return;
      this.incoming.set(req.requestId, result.entry);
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
    cacheWorkerDeviceMeta(this.deviceMetaCache, parsed.data.devices);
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

  private async interruptPendingLegacyOutgoingIfRelayReady(): Promise<boolean> {
    if (this.interruptingLegacyOutgoing || !this.isActive()) return false;
    if (!isPendingLegacyOutgoingRelayReady(this.outgoing, this.relayBridge.onlineByDeviceId)) {
      return false;
    }
    const { requestId, targetDeviceId } = this.outgoing;
    const automatic = this.outgoing.automatic === true;
    const pairGeneration = this.relayPairGeneration;
    this.interruptingLegacyOutgoing = true;
    try {
      if (!this.cancelOutgoingSessionLocally(requestId)) return true;
      void this.rejectPairRequestBestEffort(requestId);
      if (
        !this.isActive() ||
        this.hasActiveOutgoing() ||
        this.relayPairGeneration !== pairGeneration
      ) {
        return true;
      }
      if (automatic && this.suppressedAutoPairDeviceIds.has(targetDeviceId)) return true;
      this.autoPairBackoff.delete(targetDeviceId);
      this.autoPairRetry.clearDevice(targetDeviceId, true);
      await this.startPairingInternal(targetDeviceId, { automatic }).catch(() => undefined);
      return true;
    } finally {
      this.interruptingLegacyOutgoing = false;
    }
  }

  private async refreshFromRelayHosts(opts: { allowAutoPair: boolean }): Promise<boolean> {
    const relayToken = await this.resolveRelayToken();
    if (!relayToken || !this.isActive()) return false;
    const hosts = await this.fetchRelayHosts(relayToken);
    if (hosts === null || !this.isActive()) return false;
    clearRelayPendingForOnlineHosts(hosts, this.autoPairBackoff, this.autoPairRetry);
    const liveDevices = mergeRelayOnlineHostsWithDirectory({
      directoryDevices: [],
      relayHosts: hosts,
      localDeviceId: this.options.localDeviceId,
      nowMs: this.now(),
    });
    this.notifyDevicesObserved(liveDevices);
    await this.interruptPendingLegacyOutgoingIfRelayReady();
    if (opts.allowAutoPair && this.autoPair && this.isActive() && !this.hasActiveOutgoing()) {
      await this.maybeAutoPairDevices(liveDevices);
    }
    return true;
  }

  async listDevices(): Promise<AccountDevicesListResult> {
    if (!this.isActive()) {
      throw this.rpcError("account/signed-out", "Not signed in to a CodexHost account.");
    }
    let relayToken = await this.resolveRelayToken();
    if (!this.isActive()) {
      throw this.rpcError("account/signed-out", "Not signed in to a CodexHost account.");
    }
    const [directoryDevices, initialRelayHosts] = await Promise.all([
      this.fetchDevicesFromWorker().catch((err) => {
        if (!relayToken || isPairingAuthError(err) || !this.isActive()) throw err;
        return null;
      }),
      relayToken ? this.fetchRelayHosts(relayToken) : Promise.resolve(null),
    ]);
    let relayHosts = initialRelayHosts;
    if (!relayToken && this.isActive()) {
      const refreshedToken = this.options.accountClient.currentRelayToken?.();
      if (refreshedToken) {
        relayToken = refreshedToken;
        relayHosts = await this.fetchRelayHosts(refreshedToken);
      }
    }
    if (!this.isActive()) {
      throw this.rpcError("account/signed-out", "Not signed in to a CodexHost account.");
    }
    if (relayHosts) {
      clearRelayPendingForOnlineHosts(relayHosts, this.autoPairBackoff, this.autoPairRetry);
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
    const nowMs = this.now();
    const workerDevices = mergeRelayOnlineHostsWithDirectory({
      directoryDevices: directoryDevices ?? [],
      relayHosts: relayHosts ?? [],
      localDeviceId: this.options.localDeviceId,
      nowMs,
    });
    const pairedByNodeId = this.syncPairedPeersState();
    const devices = workerDevices.map((d) =>
      toAccountDeviceView(d, this.options.localDeviceId, pairedByNodeId.get(d.deviceId), nowMs),
    );
    if (this.isActive()) {
      void this.interruptPendingLegacyOutgoingIfRelayReady()
        .then(() => {
          if (this.autoPair && this.isActive() && !this.hasActiveOutgoing()) {
            return this.maybeAutoPairDevices(workerDevices);
          }
          return undefined;
        })
        .catch(() => undefined);
      if (this.autoPair && !this.allowLegacyAutoPairFallback()) {
        const offlineTargets = collectOfflinePairedRetryTargets({
          localDeviceId: this.options.localDeviceId,
          workerDevices,
          pairedByNodeId,
          suppressedDeviceIds: this.suppressedAutoPairDeviceIds,
          onlineByDeviceId: this.relayBridge.onlineByDeviceId,
        });
        for (const id of offlineTargets) this.scheduleAutoPairRetry(id);
      }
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
    if (
      applyRevokedDeviceLocalTracking({
        deviceId,
        deviceMetaCache: this.deviceMetaCache,
        autoPairBackoff: this.autoPairBackoff,
        syncedFingerprints: this.syncedFingerprints,
        knownPairedDeviceIds: this.knownPairedDeviceIds,
        suppressedAutoPairDeviceIds: this.suppressedAutoPairDeviceIds,
      })
    ) {
      this.persistPairingState();
    }
    this.relayBridge.deleteSessionsByFromDeviceId(deviceId);
    this.autoPairRetry.clearDevice(deviceId, true);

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
    this.autoPairRetry.clearDevice(targetDeviceId, true);
    return (await this.startPairingInternal(targetDeviceId, { automatic: false }))!;
  }

  private async startPairingInternal(
    targetDeviceId: string,
    opts: { automatic: boolean },
  ): Promise<OutgoingDevicePairView | null> {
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
      const relayToken = await this.resolveRelayToken();
      if (generation !== this.relayPairGeneration || !this.isActive()) {
        throw this.rpcError(
          this.isActive() ? "account/pair-cancelled" : "account/signed-out",
          this.isActive()
            ? "Device pairing operation was superseded or cancelled."
            : "Not signed in to a CodexHost account.",
        );
      }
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
          const session = buildCompletedRelayOutgoingSession({
            ...relayResult,
            targetDeviceId,
            expiresAt: this.now() + 60_000,
            automatic: opts.automatic,
          });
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

      if (opts.automatic && !this.allowLegacyAutoPairFallback()) {
        this.deferAutoPairUntilRelayReady(targetDeviceId);
        return null;
      }

      let targetMeta = this.deviceMetaCache.get(targetDeviceId);
      if (!targetMeta) {
        await this.fetchDevicesFromWorker().catch(() => []);
        targetMeta = this.deviceMetaCache.get(targetDeviceId);
      }

      const session = await createLegacyOutgoingSession({
        localDeviceId: this.options.localDeviceId,
        localName: this.localDeviceName(),
        platform: this.platform,
        targetDeviceId,
        targetMeta,
        automatic: opts.automatic,
        nowMs: this.now(),
        sendPairJson: (path, body) => this.sendPairJson(path, body),
      });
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
    await stepLegacyOutgoingPoll({
      requestId,
      session,
      localDeviceId: this.options.localDeviceId,
      now: this.now,
      isCurrent: () => this.outgoing === session && !session.cancelled && !this.closed,
      requestAuthorized: (path, init) => this.requestAuthorized(path, init),
      sendPairJson: (path, body) => this.sendPairJson(path, body),
      pairRequestPath: (id, action) => this.pairRequestPath(id, action),
      introduceRemoteShare: (share, nodeId) => this.introduceRemoteShare(share, nodeId),
      resolveSelfShare: () => this.resolveSelfShareSafe(),
      scheduleNextPoll: () => this.scheduleOutgoingPoll(requestId),
      emitChanged: () => this.emitChanged(),
      markDevicePaired: (id) => this.markDevicePaired(id),
      completeOutgoing: (s, bidirectional) => this.completeOutgoing(s, bidirectional),
      terminateOutgoing: (s, status, error) => this.terminateOutgoing(s, status, error),
      onAfterBidirectionalFinalize: this.options.onAfterBidirectionalFinalize,
    });
  }

  private cancelOutgoingSessionLocally(requestId: string): boolean {
    const session = this.outgoing;
    if (!session || session.requestId !== requestId) return false;
    session.cancelled = true;
    session.pollTimer = clearTimer(session.pollTimer);
    this.destroyOutgoingKeys(session);
    this.outgoing = undefined;
    this.emitChanged();
    this.reconcileIncomingPollSchedule();
    return true;
  }

  async pairCancel(requestId: string): Promise<{ ok: true }> {
    if (!this.cancelOutgoingSessionLocally(requestId)) {
      throw this.rpcError("account/pair-not-found", "Outgoing pairing request not found");
    }

    await this.rejectPairRequestBestEffort(requestId);

    return { ok: true };
  }

  async pairApprove(requestId: string): Promise<DevicePairApproveResult> {
    return approveLegacyIncomingPair({
      requestId,
      entry: this.incoming.get(requestId),
      localDeviceId: this.options.localDeviceId,
      approveFinalizeTimeoutMs: this.approveFinalizeTimeoutMs,
      now: this.now,
      resolveSelfShare: () => this.resolveSelfShareSafe(),
      sendApprove: (responderCiphertext) =>
        this.sendPairJson(this.pairRequestPath(requestId, "approve"), {
          deviceId: this.options.localDeviceId,
          responderCiphertext,
        }),
      onExpired: (entry) =>
        this.terminateIncoming(requestId, entry, "expired", "Device pairing request expired"),
      onGone: (entry) => {
        this.destroyIncomingKeys(entry);
        this.incoming.delete(requestId);
        this.ignoredIncomingIds.add(requestId);
        this.emitChanged();
        this.reconcileIncomingPollSchedule();
      },
      onApproved: () => {
        this.emitChanged();
        this.scheduleIncomingFinalizePoll(requestId);
        this.reconcileIncomingPollSchedule();
      },
    });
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
    await stepLegacyIncomingFinalizePoll({
      requestId,
      entry,
      localDeviceId: this.options.localDeviceId,
      now: this.now,
      isCurrent: () =>
        this.incoming.get(requestId) === entry && entry.status === "approved" && !this.closed,
      isEntryCurrent: () => this.incoming.get(requestId) === entry && !this.closed,
      requestAuthorized: (path, init) => this.requestAuthorized(path, init),
      pairRequestPath: (id) => this.pairRequestPath(id),
      destroyIncomingKeys: (e) => this.destroyIncomingKeys(e),
      introduceRemoteShare: (share, nodeId) => this.introduceRemoteShare(share, nodeId),
      deletePairRequest: (id) => this.deletePairRequestBestEffort(id),
      terminateIncoming: (id, e, status, error) => this.terminateIncoming(id, e, status, error),
      scheduleNextPoll: () => this.scheduleIncomingFinalizePoll(requestId),
      onFinalized: (id) => {
        this.ignoredIncomingIds.add(id);
        this.scheduleIncomingPrune(id);
        this.emitChanged();
        this.reconcileIncomingPollSchedule();
      },
    });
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
