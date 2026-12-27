/**
 * Bounded on-demand retry scheduling and Relay-readiness helpers for same-account
 * automatic device pairing (zero background polling).
 */
import type { DeviceReachability } from "@codexhost/shared-contracts";
import {
  clearTimer,
  normalizeDeviceFingerprint,
  resolveAndRegisterDirectoryDevice,
  scheduleUnrefTimer,
  type AutoPairBackoffEntry,
  type CachedDeviceMeta,
  type LocalShareInfo,
  type OutgoingPairSession,
  type PairedPeerEntry,
  type WorkerDevice,
  type WorkerPairRequest,
} from "./account-device-pairing-helpers.ts";
import type { RelayV2OnlineAccountHost } from "./relay-account-pairing.ts";

export const DEFAULT_AUTO_PAIR_RETRY_DELAYS_MS = [3_000, 8_000, 20_000, 45_000] as const;

export interface AutoPairRetryEntry {
  attempts: number;
  nextRetryAt: number;
}

/** Bounded on-demand retry scheduler for automatic Relay v2 pairing without background polling. */
export class AutoPairRetryScheduler {
  private readonly pending = new Map<string, AutoPairRetryEntry>();
  private readonly exhausted = new Set<string>();
  private timer: NodeJS.Timeout | undefined;

  constructor(
    private readonly delaysMs: readonly number[],
    private readonly now: () => number,
  ) {}

  schedule(
    deviceId: string,
    nowMs: number,
    onDue: (tickNowMs: number) => void,
    options?: { reset?: boolean },
  ): number | undefined {
    if (this.delaysMs.length === 0) return undefined;
    if (options?.reset) {
      this.exhausted.delete(deviceId);
      this.pending.delete(deviceId);
    }
    if (this.exhausted.has(deviceId)) return undefined;
    const existing = this.pending.get(deviceId);
    if (existing && existing.nextRetryAt > nowMs) {
      this.reconcileTimer(nowMs, onDue);
      return existing.nextRetryAt;
    }
    const nextAttempts = (existing?.attempts ?? 0) + 1;
    if (nextAttempts > this.delaysMs.length) {
      this.pending.delete(deviceId);
      this.exhausted.add(deviceId);
      this.reconcileTimer(nowMs, onDue);
      return undefined;
    }
    const nextRetryAt = nowMs + this.delaysMs[nextAttempts - 1]!;
    this.pending.set(deviceId, { attempts: nextAttempts, nextRetryAt });
    this.reconcileTimer(nowMs, onDue);
    return nextRetryAt;
  }

  clearDevice(deviceId: string, clearExhausted = false): void {
    this.pending.delete(deviceId);
    if (clearExhausted) this.exhausted.delete(deviceId);
    if (this.pending.size === 0) this.stopTimer();
  }

  clearExhausted(deviceId: string): void {
    this.exhausted.delete(deviceId);
  }

  hasPending(deviceId?: string): boolean {
    return deviceId === undefined ? this.pending.size > 0 : this.pending.has(deviceId);
  }

  dueDevices(nowMs: number): string[] {
    const due: string[] = [];
    for (const [id, entry] of this.pending.entries()) {
      if (nowMs >= entry.nextRetryAt) due.push(id);
    }
    return due;
  }

  advanceDueAfterMiss(
    deviceIds: readonly string[],
    tickNowMs: number,
    nowMs: number,
    onDue: (nextTickNowMs: number) => void,
  ): void {
    for (const id of deviceIds) {
      const entry = this.pending.get(id);
      if (!entry || entry.nextRetryAt > tickNowMs) continue;
      if (entry.attempts >= this.delaysMs.length) {
        this.pending.delete(id);
        this.exhausted.add(id);
      } else {
        const nextAttempts = entry.attempts + 1;
        this.pending.set(id, {
          attempts: nextAttempts,
          nextRetryAt: nowMs + this.delaysMs[nextAttempts - 1]!,
        });
      }
    }
    this.reconcileTimer(nowMs, onDue);
  }

  reconcileTimer(nowMs: number, onDue: (tickNowMs: number) => void): void {
    if (this.pending.size === 0) {
      this.stopTimer();
      return;
    }
    let earliest = Number.POSITIVE_INFINITY;
    for (const entry of this.pending.values()) {
      if (entry.nextRetryAt < earliest) earliest = entry.nextRetryAt;
    }
    const targetWakeAt = earliest;
    const delayMs = Math.max(10, targetWakeAt - nowMs);
    this.timer = scheduleUnrefTimer(this.timer, delayMs, () => {
      this.timer = undefined;
      onDue(Math.max(this.now(), targetWakeAt));
    });
  }

  stopTimer(): void {
    this.timer = clearTimer(this.timer);
  }

  clearAll(): void {
    this.stopTimer();
    this.pending.clear();
    this.exhausted.clear();
  }
}

export function isRelayHostReadyForPair(host: RelayV2OnlineAccountHost | undefined): boolean {
  return Boolean(host?.supportsAccountPair && host.shareable);
}

export function clearRelayPendingForOnlineHosts(
  hosts: readonly RelayV2OnlineAccountHost[],
  autoPairBackoff: Map<string, AutoPairBackoffEntry>,
  retryScheduler: AutoPairRetryScheduler,
): void {
  for (const host of hosts) {
    const key = host.deviceId || host.hostId;
    if (!key || !isRelayHostReadyForPair(host)) continue;
    retryScheduler.clearExhausted(key);
    if (autoPairBackoff.get(key)?.relayPending) {
      autoPairBackoff.delete(key);
    }
  }
}

export function isPendingLegacyOutgoingRelayReady(
  outgoing: OutgoingPairSession | undefined,
  onlineByDeviceId: ReadonlyMap<string, RelayV2OnlineAccountHost>,
): outgoing is OutgoingPairSession {
  if (!outgoing || outgoing.status !== "pending") return false;
  return isRelayHostReadyForPair(onlineByDeviceId.get(outgoing.targetDeviceId));
}

export function pruneAndFilterDueRetryTargets(params: {
  dueIds: readonly string[];
  pairedByNodeId: ReadonlyMap<string, PairedPeerEntry>;
  suppressedDeviceIds: ReadonlySet<string>;
  syncedFingerprints: ReadonlyMap<string, string>;
  deviceMetaCache: ReadonlyMap<string, CachedDeviceMeta>;
  retryScheduler: AutoPairRetryScheduler;
}): string[] {
  const active: string[] = [];
  for (const id of params.dueIds) {
    if (params.suppressedDeviceIds.has(id)) {
      params.retryScheduler.clearDevice(id, true);
      continue;
    }
    const paired = params.pairedByNodeId.get(id);
    if (paired?.enabled === false) {
      params.retryScheduler.clearDevice(id, true);
      continue;
    }
    const knownFp = params.syncedFingerprints.get(id);
    const cachedFp = normalizeDeviceFingerprint(params.deviceMetaCache.get(id)?.shareFingerprint);
    const fpChanged = Boolean(cachedFp && knownFp !== undefined && cachedFp !== knownFp);
    if (paired && paired.online === true && !fpChanged) {
      params.retryScheduler.clearDevice(id, true);
      continue;
    }
    active.push(id);
  }
  return active;
}

export function collectOfflinePairedRetryTargets(params: {
  localDeviceId: string;
  workerDevices: readonly WorkerDevice[];
  pairedByNodeId: ReadonlyMap<string, PairedPeerEntry>;
  suppressedDeviceIds: ReadonlySet<string>;
  onlineByDeviceId: ReadonlyMap<string, RelayV2OnlineAccountHost>;
}): string[] {
  const targets: string[] = [];
  for (const device of params.workerDevices) {
    if (device.deviceId === params.localDeviceId) continue;
    if (params.suppressedDeviceIds.has(device.deviceId)) continue;
    const paired = params.pairedByNodeId.get(device.deviceId);
    if (!paired || paired.enabled === false || paired.online !== false) continue;
    if (isRelayHostReadyForPair(params.onlineByDeviceId.get(device.deviceId))) continue;
    targets.push(device.deviceId);
  }
  return targets;
}

export async function registerDirectoryFromLocalShare(params: {
  share: LocalShareInfo;
  shareable: boolean;
  reachability: DeviceReachability;
  shareFingerprint: string | null;
  userId: string | undefined;
  localDeviceId: string;
  localName: string;
  platform: string;
  appVersion: string | undefined;
  getPrimaryRelayUrl?: (() => string | undefined) | undefined;
  getRelayHostId?: (() => string | undefined) | undefined;
  getRelayPin?: (() => string | undefined) | undefined;
  getDirectOrigin?: (() => Promise<string | undefined> | string | undefined) | undefined;
  getHostPublicKey?: (() => string | undefined) | undefined;
  forceWrite: boolean;
  lastRegisteredProfileKey: string | undefined;
  sendPut: (body: Record<string, unknown>) => Promise<Response>;
  nowMs: number;
}): Promise<
  | { kind: "skipped" }
  | { kind: "rate_limited"; backoffUntilMs: number }
  | { kind: "failed" }
  | { kind: "ok"; profileKey: string; incomingRequests: readonly WorkerPairRequest[] }
> {
  const shareRelay = !("error" in params.share) ? params.share.relayV2 : undefined;
  const relayUrl = params.getPrimaryRelayUrl?.() ?? shareRelay?.relayUrl;
  const relayHostId = shareRelay?.hostId ?? params.getRelayHostId?.();
  const relayPin = shareRelay?.pin ?? params.getRelayPin?.();
  let directOrigin = await params.getDirectOrigin?.();
  if (!directOrigin && !("error" in params.share) && !shareRelay && params.share.origin) {
    directOrigin = URL.parse(params.share.origin)?.origin;
  }
  return resolveAndRegisterDirectoryDevice({
    userId: params.userId,
    localDeviceId: params.localDeviceId,
    localName: params.localName,
    platform: params.platform,
    appVersion: params.appVersion,
    relayHostId,
    relayUrl,
    relayPin,
    directOrigin,
    hostPublicKey: params.getHostPublicKey?.(),
    shareable: params.shareable,
    reachability: params.reachability,
    shareFingerprint: params.shareFingerprint,
    forceWrite: params.forceWrite,
    lastRegisteredProfileKey: params.lastRegisteredProfileKey,
    sendPut: params.sendPut,
    nowMs: params.nowMs,
  });
}
