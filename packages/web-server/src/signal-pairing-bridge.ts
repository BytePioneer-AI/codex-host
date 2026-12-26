/**
 * Bridge helpers connecting `AccountDevicePairingService` with `SignalAccountClient` and
 * `RelayAccountPairingBridge` for unified multi-source device discovery and fast E2EE pairing.
 */

import type { DeviceReachability } from "@codexhost/shared-contracts";
import type { AccountClient } from "./account-client.ts";
import {
  buildCompletedRelayOutgoingSession,
  type CachedDeviceMeta,
  type LocalShareInfo,
  type OutgoingPairSession,
  type WorkerDevice,
} from "./account-device-pairing-helpers.ts";
import {
  mergeRelayOnlineHostsWithDirectory,
  type RelayAccountPairingBridge,
  type RelayV2OnlineAccountHost,
} from "./relay-account-pairing.ts";
import {
  buildDesktopSignalProfile,
  SignalAccountClient,
  SignalPairError,
  type SignalAccountClientOptions,
  type SignalDeviceView,
  type SignalReachability,
} from "./signal-account-client.ts";

export function mapSignalReachabilityToDeviceReachability(
  reachability: SignalReachability | undefined,
): DeviceReachability {
  if (reachability === "global" || reachability === "tailscale") return "global";
  if (reachability === "lan") return "lan";
  return "none";
}

/** Overlay authoritative DO signal presence (official, self-hosted, Tailscale, LAN) onto worker devices. */
export function mergeSignalDevicesWithWorkerDevices(params: {
  baseDevices: readonly WorkerDevice[];
  signalDevices: readonly SignalDeviceView[];
  nowMs: number;
  deviceMetaCache?: Map<string, CachedDeviceMeta> | undefined;
}): WorkerDevice[] {
  const byId = new Map<string, WorkerDevice>();
  for (const dev of params.baseDevices) {
    byId.set(dev.deviceId, dev);
  }
  for (const sig of params.signalDevices) {
    const existing = byId.get(sig.deviceId);
    const reachability = mapSignalReachabilityToDeviceReachability(sig.reachability);
    const shareable = sig.clientRole === "host" && sig.remoteAccessEnabled;
    const merged: WorkerDevice = {
      deviceId: sig.deviceId,
      name: sig.name || existing?.name || sig.deviceId.slice(0, 12),
      platform: sig.platform || existing?.platform || "unknown",
      ...((sig.appVersion ?? existing?.appVersion)
        ? { appVersion: sig.appVersion ?? existing?.appVersion }
        : {}),
      relayHostId: sig.relayHostId ?? existing?.relayHostId ?? null,
      shareable: sig.signalOnline ? shareable : Boolean(existing?.shareable || shareable),
      reachability: sig.signalOnline ? reachability : (existing?.reachability ?? reachability),
      shareFingerprint: sig.shareFingerprint ?? existing?.shareFingerprint ?? null,
      // For signal-managed devices, DO real-time state is authoritative (immediate offline on disconnect);
      // for legacy devices that never connected to DO (`signalManaged !== true`), keep legacy online status.
      online: sig.signalOnline
        ? true
        : sig.signalManaged === true
          ? false
          : Boolean(existing?.online),
      lastSeenAt: Math.max(
        existing?.lastSeenAt ?? 0,
        sig.lastSeenAt || (sig.signalOnline ? params.nowMs : 0),
      ),
    };
    byId.set(sig.deviceId, merged);
    params.deviceMetaCache?.set(sig.deviceId, {
      name: merged.name,
      platform: merged.platform,
      reachability: merged.reachability,
      shareFingerprint: merged.shareFingerprint,
    });
  }
  return [...byId.values()];
}

export async function tryInitiateSignalPair(params: {
  signalClient: SignalAccountClient;
  targetDeviceId: string;
  deviceMetaCache: Map<string, CachedDeviceMeta>;
  expiresAt: number;
  automatic: boolean;
}): Promise<
  | {
      kind: "completed";
      session: OutgoingPairSession;
      bidirectional: boolean;
      shareFingerprint?: string | null | undefined;
    }
  | { kind: "fallback"; reason: string }
  | { kind: "failed"; code: string; error: string }
> {
  if (!params.signalClient.isConnected) {
    return { kind: "fallback", reason: "not_connected" };
  }
  try {
    const result = await params.signalClient.pairDevice(params.targetDeviceId);
    const meta = params.deviceMetaCache.get(params.targetDeviceId);
    const session = buildCompletedRelayOutgoingSession({
      requestId: result.requestId,
      targetDeviceId: params.targetDeviceId,
      targetName: meta?.name ?? params.targetDeviceId.slice(0, 12),
      targetPlatform: meta?.platform ?? "unknown",
      sasCode: result.sasCode,
      bidirectional: result.bidirectional,
      expiresAt: params.expiresAt,
      automatic: params.automatic,
    });
    return {
      kind: "completed",
      session,
      bidirectional: result.bidirectional,
      shareFingerprint: result.shareFingerprint,
    };
  } catch (err) {
    if (err instanceof SignalPairError && err.fallbackable) {
      return { kind: "fallback", reason: err.code };
    }
    if (err instanceof SignalPairError) {
      return { kind: "failed", code: err.code, error: err.message };
    }
    return {
      kind: "failed",
      code: "signal_pair_failed",
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export function mergeAllDiscoveryDevices(params: {
  directoryDevices: readonly WorkerDevice[];
  relayHosts: readonly RelayV2OnlineAccountHost[];
  signalDevices: readonly SignalDeviceView[] | null;
  localDeviceId: string;
  nowMs: number;
  deviceMetaCache?: Map<string, CachedDeviceMeta> | undefined;
}): WorkerDevice[] {
  const mergedRelay = mergeRelayOnlineHostsWithDirectory({
    directoryDevices: params.directoryDevices,
    relayHosts: params.relayHosts,
    localDeviceId: params.localDeviceId,
    nowMs: params.nowMs,
  });
  return params.signalDevices
    ? mergeSignalDevicesWithWorkerDevices({
        baseDevices: mergedRelay,
        signalDevices: params.signalDevices,
        nowMs: params.nowMs,
        deviceMetaCache: params.deviceMetaCache,
      })
    : mergedRelay;
}

export async function tryFastChannelPair(params: {
  signalClient?: SignalAccountClient | undefined;
  relayBridge: RelayAccountPairingBridge;
  relayToken?: string | undefined;
  relayPresenceBaseUrl?: string | undefined;
  targetDeviceId: string;
  localDeviceId: string;
  localName: string;
  localPlatform: string;
  resolveSelfShare: () => Promise<LocalShareInfo>;
  introducePeer: SignalAccountClientOptions["introducePeer"];
  fetchImpl: typeof fetch;
  deviceMetaCache: Map<string, CachedDeviceMeta>;
  expiresAt: number;
  automatic: boolean;
  assertActive: () => void;
}): Promise<
  | {
      kind: "completed";
      session: OutgoingPairSession;
      bidirectional: boolean;
      shareFingerprint?: string | null | undefined;
    }
  | { kind: "fallback" }
  | { kind: "failed"; code: string; error: string }
> {
  if (params.signalClient) {
    const sigResult = await tryInitiateSignalPair({
      signalClient: params.signalClient,
      targetDeviceId: params.targetDeviceId,
      deviceMetaCache: params.deviceMetaCache,
      expiresAt: params.expiresAt,
      automatic: params.automatic,
    });
    params.assertActive();
    if (sigResult.kind === "completed" || sigResult.kind === "failed") return sigResult;
  }
  if (params.relayToken) {
    const relayResult = await params.relayBridge.tryInitiatePair({
      relayBaseUrl: params.relayPresenceBaseUrl,
      relayToken: params.relayToken,
      targetDeviceId: params.targetDeviceId,
      localDeviceId: params.localDeviceId,
      localName: params.localName,
      localPlatform: params.localPlatform,
      resolveSelfShare: params.resolveSelfShare,
      introducePeer: params.introducePeer,
      fetchImpl: params.fetchImpl,
      deviceMetaCache: params.deviceMetaCache,
    });
    params.assertActive();
    if (relayResult.kind === "completed") {
      const session = buildCompletedRelayOutgoingSession({
        ...relayResult,
        targetDeviceId: params.targetDeviceId,
        expiresAt: params.expiresAt,
        automatic: params.automatic,
      });
      return {
        kind: "completed",
        session,
        bidirectional: relayResult.bidirectional,
        shareFingerprint: relayResult.shareFingerprint,
      };
    }
    if (relayResult.kind === "failed") return relayResult;
  }
  return { kind: "fallback" };
}

export async function fetchAndMergeAccountDevices(params: {
  signalClient?: SignalAccountClient | undefined;
  relayToken?: string | undefined;
  fetchDirectory: () => Promise<WorkerDevice[]>;
  fetchRelayHosts: (token: string) => Promise<RelayV2OnlineAccountHost[] | null>;
  isPairingAuthError: (err: unknown) => boolean;
  isActive: () => boolean;
  localDeviceId: string;
  nowMs: number;
  deviceMetaCache: Map<string, CachedDeviceMeta>;
  getPrimaryRelayUrl?: (() => string | undefined) | undefined;
  onFallbackPollIncoming?: (() => void) | undefined;
}): Promise<WorkerDevice[] | null> {
  const [directoryDevices, relayHosts, signalDevices] = await Promise.all([
    params.fetchDirectory().catch((err) => {
      if (
        (!params.relayToken && !params.signalClient) ||
        params.isPairingAuthError(err) ||
        !params.isActive()
      ) {
        throw err;
      }
      return null;
    }),
    params.relayToken ? params.fetchRelayHosts(params.relayToken) : Promise.resolve(null),
    params.signalClient
      ? params.signalClient.listDevices().catch(() => null)
      : Promise.resolve(null),
  ]);
  if (!params.isActive()) return null;
  if (directoryDevices === null && relayHosts === null && signalDevices === null) {
    return null;
  }
  if (
    !signalDevices &&
    (!params.relayToken ||
      relayHosts === null ||
      (params.getPrimaryRelayUrl !== undefined && !params.getPrimaryRelayUrl()))
  ) {
    params.onFallbackPollIncoming?.();
  }
  return mergeAllDiscoveryDevices({
    directoryDevices: directoryDevices ?? [],
    relayHosts: relayHosts ?? [],
    signalDevices,
    localDeviceId: params.localDeviceId,
    nowMs: params.nowMs,
    deviceMetaCache: params.deviceMetaCache,
  });
}

export async function refreshSignalChannelDevices(params: {
  signalClient?: SignalAccountClient | undefined;
  isActive: () => boolean;
  nowMs: number;
  deviceMetaCache: Map<string, CachedDeviceMeta>;
  notifyDevicesObserved: (devices: WorkerDevice[]) => void;
  maybeAutoPair?: ((devices: WorkerDevice[]) => Promise<void>) | undefined;
}): Promise<void> {
  if (!params.signalClient || !params.isActive()) return;
  const signalDevices = await params.signalClient.listDevices().catch(() => null);
  if (!signalDevices || !params.isActive()) return;
  const merged = mergeSignalDevicesWithWorkerDevices({
    baseDevices: [],
    signalDevices,
    nowMs: params.nowMs,
    deviceMetaCache: params.deviceMetaCache,
  });
  params.notifyDevicesObserved(merged);
  if (params.maybeAutoPair && params.isActive()) {
    await params.maybeAutoPair(merged);
  }
}

export function createSignalClientForPairing(params: {
  accountClient: {
    status: AccountClient["status"];
    mintSignalToken?: AccountClient["mintSignalToken"] | undefined;
  };
  localDeviceId: string;
  getLocalName: () => string;
  platform: string;
  appVersion?: string | undefined;
  getRelayHostId?: (() => string | undefined) | undefined;
  resolveSelfShare: () => Promise<LocalShareInfo | undefined>;
  introducePeer: SignalAccountClientOptions["introducePeer"];
  isSuppressed: (deviceId: string) => boolean;
  autoPair: boolean;
  isActive: () => boolean;
  deviceMetaCache: Map<string, CachedDeviceMeta>;
  notifyDevicesObserved: (devices: WorkerDevice[]) => void;
  maybeAutoPair?: ((devices: WorkerDevice[]) => Promise<void>) | undefined;
  createWebSocket?: SignalAccountClientOptions["createWebSocket"] | undefined;
  fetchImpl: typeof fetch;
  now: () => number;
}): SignalAccountClient | undefined {
  const mintSignalToken = params.accountClient.mintSignalToken;
  if (!mintSignalToken) return undefined;
  const client: SignalAccountClient = new SignalAccountClient({
    accountClient: {
      status: () => params.accountClient.status(),
      mintSignalToken: (deviceId, opts) =>
        mintSignalToken.call(params.accountClient, deviceId, opts),
    },
    localDeviceId: params.localDeviceId,
    getProfile: async () =>
      buildDesktopSignalProfile({
        name: params.getLocalName(),
        platform: params.platform,
        appVersion: params.appVersion,
        share: await params.resolveSelfShare(),
        relayHostId: params.getRelayHostId?.(),
      }),
    resolveSelfShare: params.resolveSelfShare,
    introducePeer: params.introducePeer,
    isSuppressed: params.isSuppressed,
    autoPair: params.autoPair,
    onDeviceEvent: () => {
      void refreshSignalChannelDevices({
        signalClient: client,
        isActive: params.isActive,
        nowMs: params.now(),
        deviceMetaCache: params.deviceMetaCache,
        notifyDevicesObserved: params.notifyDevicesObserved,
        maybeAutoPair: params.maybeAutoPair,
      });
    },
    ...(params.createWebSocket ? { createWebSocket: params.createWebSocket } : {}),
    fetchImpl: params.fetchImpl,
    now: params.now,
  });
  return client;
}
