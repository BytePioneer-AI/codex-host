/**
 * Zero-polling Relay v2 account presence & 1-RTT E2EE pairing client helpers.
 *
 * Talks directly to the Relay v2 anchor (`https://ws.chost.dev`) using the offline-verified
 * Ed25519 `relayToken` so real-time online state and E2EE credential handshakes consume zero
 * Cloudflare Workers quota and require zero periodic HTTP polling.
 */
import { randomUUID, type webcrypto } from "node:crypto";
import type { RemotePeerRelayV2Config } from "@codexhost/shared-contracts";
import { z } from "zod";
import {
  decryptPeerShareEnvelope,
  derivePairSessionKeys,
  generateEphemeralPairKeyPair,
} from "./device-pair-crypto.ts";
import {
  encryptSelfShare,
  type CachedDeviceMeta,
  type LocalShareInfo,
  type WorkerDevice,
} from "./account-device-pairing-helpers.ts";
import { OFFICIAL_RELAY_V2_URL } from "./remote-relay/settings.ts";

export const DEFAULT_ACCOUNT_PRESENCE_RELAY_URL = OFFICIAL_RELAY_V2_URL;
const RELAY_ACCOUNT_HTTP_TIMEOUT_MS = 12_000;

export interface RelayV2AccountProfile {
  readonly deviceId: string;
  readonly name: string;
  readonly platform: string;
  readonly primaryRelayUrl?: string | undefined;
  readonly shareFingerprint?: string | undefined;
  readonly shareable: boolean;
  readonly supportsAccountPair: true;
}

export interface RelayV2AccountPairRequest {
  readonly requestId: string;
  readonly fromDeviceId: string;
  readonly fromName: string;
  readonly fromPlatform: string;
  readonly fromPublicKey: string;
}

export interface RelayV2AccountPairResponse {
  readonly ok: boolean;
  readonly code?: string | undefined;
  readonly error?: string | undefined;
  readonly toDeviceId?: string | undefined;
  readonly toPublicKey?: string | undefined;
  readonly bToACiphertext?: string | undefined;
}

export interface RelayV2AccountPairFinalize {
  readonly requestId: string;
  readonly fromDeviceId: string;
  readonly aToBCiphertext: string;
}

export interface RelayV2AccountPairFinalizeAck {
  readonly ok: boolean;
  readonly code?: string | undefined;
  readonly error?: string | undefined;
}

export interface RelayV2AccountPresenceHooks {
  readonly getProfile: () => RelayV2AccountProfile | undefined;
  readonly onHostsChanged?: (() => void) | undefined;
  readonly onPairRequest?:
    ((req: RelayV2AccountPairRequest) => Promise<RelayV2AccountPairResponse>) | undefined;
  readonly onPairFinalize?:
    ((req: RelayV2AccountPairFinalize) => Promise<RelayV2AccountPairFinalizeAck>) | undefined;
}

const relayOnlineAccountHostSchema = z.object({
  hostId: z.string().min(1),
  deviceId: z.string().optional().default(""),
  name: z.string().optional().default(""),
  platform: z.string().optional().default(""),
  appVersion: z.string().optional(),
  primaryRelayUrl: z.string().optional(),
  shareFingerprint: z.string().optional(),
  shareable: z.boolean().optional().default(false),
  supportsAccountPair: z.boolean().optional().default(false),
  online: z.boolean().optional().default(true),
  connectedAt: z.number().optional().default(0),
});

const relayAccountHostsResponseSchema = z.object({
  hosts: z.array(relayOnlineAccountHostSchema),
});

const relayPairResponseSchema = z.object({
  ok: z.boolean(),
  code: z.string().optional(),
  error: z.string().optional(),
  toDeviceId: z.string().optional(),
  toPublicKey: z.string().optional(),
  bToACiphertext: z.string().optional(),
});

const relayPairFinalizeResponseSchema = z.object({
  ok: z.boolean(),
  code: z.string().optional(),
  error: z.string().optional(),
});

export type RelayV2OnlineAccountHost = z.infer<typeof relayOnlineAccountHostSchema>;

function normalizeRelayBase(raw: string | undefined): string {
  return (raw?.trim() || DEFAULT_ACCOUNT_PRESENCE_RELAY_URL).replace(/\/+$/u, "");
}

export async function fetchRelayAccountHosts(params: {
  relayBaseUrl?: string | undefined;
  relayToken: string;
  fetchImpl?: typeof fetch | undefined;
}): Promise<RelayV2OnlineAccountHost[] | null> {
  const token = params.relayToken.trim();
  if (!token) return null;
  const fetchFn = params.fetchImpl ?? fetch;
  const base = normalizeRelayBase(params.relayBaseUrl);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), RELAY_ACCOUNT_HTTP_TIMEOUT_MS);
  timer.unref();
  try {
    const res = await fetchFn(`${base}/v2/account/hosts`, {
      method: "GET",
      headers: { authorization: `Bearer ${token}` },
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const parsed = relayAccountHostsResponseSchema.safeParse(await res.json());
    return parsed.success ? parsed.data.hosts : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function sendRelayAccountPairRequest(params: {
  relayBaseUrl?: string | undefined;
  hostId: string;
  relayToken: string;
  body: RelayV2AccountPairRequest;
  fetchImpl?: typeof fetch | undefined;
}): Promise<{ status: number; data: RelayV2AccountPairResponse | null }> {
  const fetchFn = params.fetchImpl ?? fetch;
  const base = normalizeRelayBase(params.relayBaseUrl);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), RELAY_ACCOUNT_HTTP_TIMEOUT_MS);
  timer.unref();
  try {
    const res = await fetchFn(`${base}/v2/account/pair/${encodeURIComponent(params.hostId)}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${params.relayToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(params.body),
      signal: controller.signal,
    });
    const parsed = relayPairResponseSchema.safeParse(await res.json().catch(() => null));
    return { status: res.status, data: parsed.success ? parsed.data : null };
  } finally {
    clearTimeout(timer);
  }
}

export async function sendRelayAccountPairFinalize(params: {
  relayBaseUrl?: string | undefined;
  hostId: string;
  relayToken: string;
  body: RelayV2AccountPairFinalize;
  fetchImpl?: typeof fetch | undefined;
}): Promise<{ status: number; data: RelayV2AccountPairFinalizeAck | null }> {
  const fetchFn = params.fetchImpl ?? fetch;
  const base = normalizeRelayBase(params.relayBaseUrl);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), RELAY_ACCOUNT_HTTP_TIMEOUT_MS);
  timer.unref();
  try {
    const res = await fetchFn(
      `${base}/v2/account/pair/${encodeURIComponent(params.hostId)}/finalize`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${params.relayToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(params.body),
        signal: controller.signal,
      },
    );
    const parsed = relayPairFinalizeResponseSchema.safeParse(await res.json().catch(() => null));
    return { status: res.status, data: parsed.success ? parsed.data : null };
  } finally {
    clearTimeout(timer);
  }
}

export interface PendingRelayResponderSession {
  readonly fromDeviceId: string;
  readonly keyAtoB: webcrypto.CryptoKey;
  readonly expiresAt: number;
}

/** Short-lived in-memory key store and host cache for zero-polling Relay v2 presence & 1-RTT pairing. */
export class RelayAccountPairingBridge {
  private readonly sessions = new RelayAccountPairSessionCache();
  readonly onlineByDeviceId = new Map<string, RelayV2OnlineAccountHost>();

  clear(): void {
    this.sessions.clear();
    this.onlineByDeviceId.clear();
  }

  cacheHosts(
    hosts: readonly RelayV2OnlineAccountHost[],
    deviceMetaCache: Map<string, CachedDeviceMeta>,
  ): void {
    this.onlineByDeviceId.clear();
    for (const host of hosts) {
      const key = host.deviceId || host.hostId;
      if (!key) continue;
      this.onlineByDeviceId.set(key, host);
      deviceMetaCache.set(key, {
        name: host.name || host.hostId.slice(0, 12),
        platform: host.platform || "unknown",
        reachability: host.shareable ? "global" : "none",
        ...(host.shareFingerprint ? { shareFingerprint: host.shareFingerprint } : {}),
      });
    }
  }

  async fetchAndCacheHosts(params: {
    relayBaseUrl?: string | undefined;
    relayToken: string;
    fetchImpl?: typeof fetch | undefined;
    deviceMetaCache: Map<string, CachedDeviceMeta>;
  }): Promise<RelayV2OnlineAccountHost[] | null> {
    const hosts = await fetchRelayAccountHosts({
      relayBaseUrl: params.relayBaseUrl,
      relayToken: params.relayToken,
      fetchImpl: params.fetchImpl,
    });
    if (hosts !== null) this.cacheHosts(hosts, params.deviceMetaCache);
    return hosts;
  }

  handlePairRequest(params: {
    request: RelayV2AccountPairRequest;
    localDeviceId: string;
    autoPair: boolean;
    isSuppressed: (fromDeviceId: string) => boolean;
    resolveSelfShare: () => Promise<LocalShareInfo>;
    nowMs: number;
  }): Promise<RelayV2AccountPairResponse> {
    return handleRelayAccountPairRequest({ ...params, sessionCache: this.sessions });
  }

  handlePairFinalize(params: {
    finalize: RelayV2AccountPairFinalize;
    localDeviceId: string;
    isSuppressed?: ((fromDeviceId: string) => boolean) | undefined;
    introducePeer: Parameters<typeof handleRelayAccountPairFinalize>[0]["introducePeer"];
    nowMs: number;
  }): Promise<RelayV2AccountPairFinalizeAck> {
    return handleRelayAccountPairFinalize({ ...params, sessionCache: this.sessions });
  }

  deleteSessionsByFromDeviceId(deviceId: string): number {
    return this.sessions.deleteByFromDeviceId(deviceId);
  }

  createPresenceHooks(deps: {
    isActive: () => boolean;
    getProfile: () => RelayV2AccountProfile | undefined;
    onHostsChanged: () => void;
    localDeviceId: string;
    autoPair: boolean;
    isSuppressed: (fromDeviceId: string) => boolean;
    resolveSelfShare: () => Promise<LocalShareInfo>;
    introducePeer: Parameters<typeof handleRelayAccountPairFinalize>[0]["introducePeer"];
    now: () => number;
  }): RelayV2AccountPresenceHooks {
    return {
      getProfile: deps.getProfile,
      onHostsChanged: () => {
        if (deps.isActive()) deps.onHostsChanged();
      },
      onPairRequest: (request) =>
        deps.isActive()
          ? this.handlePairRequest({
              request,
              localDeviceId: deps.localDeviceId,
              autoPair: deps.autoPair,
              isSuppressed: deps.isSuppressed,
              resolveSelfShare: deps.resolveSelfShare,
              nowMs: deps.now(),
            })
          : Promise.resolve({ ok: false, code: "signed_out", error: "Host is signed out" }),
      onPairFinalize: (finalize) =>
        deps.isActive()
          ? this.handlePairFinalize({
              finalize,
              localDeviceId: deps.localDeviceId,
              isSuppressed: deps.isSuppressed,
              introducePeer: deps.introducePeer,
              nowMs: deps.now(),
            })
          : Promise.resolve({ ok: false, code: "signed_out", error: "Host is signed out" }),
    };
  }

  async tryInitiatePair(params: {
    relayBaseUrl?: string | undefined;
    relayToken: string;
    targetDeviceId: string;
    localDeviceId: string;
    localName: string;
    localPlatform: string;
    resolveSelfShare: () => Promise<LocalShareInfo>;
    introducePeer: Parameters<typeof executeRelayAccountPairInitiator>[0]["introducePeer"];
    fetchImpl?: typeof fetch | undefined;
    deviceMetaCache: Map<string, CachedDeviceMeta>;
  }): Promise<
    | {
        kind: "completed";
        requestId: string;
        bidirectional: boolean;
        sasCode: string;
        targetName: string;
        targetPlatform: string;
        shareFingerprint?: string | undefined;
      }
    | { kind: "fallback"; reason: string }
    | { kind: "failed"; code: string; error: string }
  > {
    let liveTarget = this.onlineByDeviceId.get(params.targetDeviceId);
    if (!liveTarget) {
      await this.fetchAndCacheHosts({
        relayBaseUrl: params.relayBaseUrl,
        relayToken: params.relayToken,
        fetchImpl: params.fetchImpl,
        deviceMetaCache: params.deviceMetaCache,
      });
      liveTarget = this.onlineByDeviceId.get(params.targetDeviceId);
    }
    if (!liveTarget?.supportsAccountPair) {
      return { kind: "fallback", reason: "not_online_on_relay" };
    }
    const res = await executeRelayAccountPairInitiator({
      ...params,
      targetHostId: liveTarget.hostId,
    });
    if (res.kind !== "completed") return res;
    return {
      ...res,
      targetName: liveTarget.name || params.targetDeviceId,
      targetPlatform: liveTarget.platform || "unknown",
      ...(liveTarget.shareFingerprint ? { shareFingerprint: liveTarget.shareFingerprint } : {}),
    };
  }
}

export class RelayAccountPairSessionCache {
  private readonly sessions = new Map<string, PendingRelayResponderSession>();
  private readonly ttlMs: number;

  constructor(ttlMs = 30_000) {
    this.ttlMs = ttlMs;
  }

  set(
    requestId: string,
    fromDeviceId: string,
    keyAtoB: webcrypto.CryptoKey,
    nowMs = Date.now(),
  ): void {
    this.prune(nowMs);
    this.sessions.set(requestId, {
      fromDeviceId,
      keyAtoB,
      expiresAt: nowMs + this.ttlMs,
    });
  }

  take(requestId: string, nowMs = Date.now()): PendingRelayResponderSession | undefined {
    this.prune(nowMs);
    const entry = this.sessions.get(requestId);
    if (!entry) return undefined;
    this.sessions.delete(requestId);
    return entry;
  }

  deleteByFromDeviceId(fromDeviceId: string): number {
    let removed = 0;
    for (const [id, entry] of this.sessions.entries()) {
      if (entry.fromDeviceId === fromDeviceId) {
        this.sessions.delete(id);
        removed += 1;
      }
    }
    return removed;
  }

  clear(): void {
    this.sessions.clear();
  }

  private prune(nowMs: number): void {
    for (const [id, entry] of this.sessions.entries()) {
      if (nowMs >= entry.expiresAt) {
        this.sessions.delete(id);
      }
    }
  }
}

export interface MergedRelayWorkerDevice extends WorkerDevice {
  readonly relayOnlineHostId?: string | undefined;
  readonly supportsRelayAccountPair?: boolean | undefined;
}

/** Merge live in-memory Relay v2 online hosts with persisted account directory devices. */
export function mergeRelayOnlineHostsWithDirectory(params: {
  directoryDevices: readonly WorkerDevice[];
  relayHosts: readonly RelayV2OnlineAccountHost[];
  localDeviceId: string;
  nowMs: number;
}): MergedRelayWorkerDevice[] {
  const byDeviceId = new Map<string, MergedRelayWorkerDevice>();
  const relayByDeviceId = new Map<string, RelayV2OnlineAccountHost>();
  for (const host of params.relayHosts) {
    const key = host.deviceId || host.hostId;
    if (!key) continue;
    relayByDeviceId.set(key, host);
  }
  for (const dev of params.directoryDevices) {
    const live = relayByDeviceId.get(dev.deviceId);
    if (live) {
      byDeviceId.set(dev.deviceId, {
        ...dev,
        name: live.name || dev.name,
        platform: live.platform || dev.platform,
        ...(live.appVersion ? { appVersion: live.appVersion } : {}),
        relayHostId: live.hostId,
        shareable: live.shareable || dev.shareable,
        ...(live.shareFingerprint ? { shareFingerprint: live.shareFingerprint } : {}),
        online: true,
        lastSeenAt: Math.max(dev.lastSeenAt, live.connectedAt || params.nowMs),
        relayOnlineHostId: live.hostId,
        supportsRelayAccountPair: live.supportsAccountPair,
      });
      relayByDeviceId.delete(dev.deviceId);
    } else {
      byDeviceId.set(dev.deviceId, dev);
    }
  }
  for (const [deviceId, live] of relayByDeviceId.entries()) {
    if (deviceId === params.localDeviceId) continue;
    byDeviceId.set(deviceId, {
      deviceId,
      name: live.name || live.hostId.slice(0, 12),
      platform: live.platform || "unknown",
      ...(live.appVersion ? { appVersion: live.appVersion } : {}),
      relayHostId: live.hostId,
      shareable: live.shareable,
      reachability: live.shareable ? "global" : "none",
      ...(live.shareFingerprint ? { shareFingerprint: live.shareFingerprint } : {}),
      online: true,
      lastSeenAt: live.connectedAt || params.nowMs,
      relayOnlineHostId: live.hostId,
      supportsRelayAccountPair: live.supportsAccountPair,
    });
  }
  return [...byDeviceId.values()];
}

/** Handle an incoming 1-RTT Relay v2 `account_pair_request` on the responder Host B. */
export async function handleRelayAccountPairRequest(params: {
  request: RelayV2AccountPairRequest;
  localDeviceId: string;
  autoPair: boolean;
  isSuppressed: (fromDeviceId: string) => boolean;
  resolveSelfShare: () => Promise<LocalShareInfo>;
  sessionCache: RelayAccountPairSessionCache;
  nowMs: number;
}): Promise<RelayV2AccountPairResponse> {
  if (!params.autoPair) {
    return { ok: false, code: "rejected", error: "Auto-pairing is disabled on this device" };
  }
  if (params.isSuppressed(params.request.fromDeviceId)) {
    return { ok: false, code: "suppressed", error: "Device pairing was suppressed on this device" };
  }
  const selfShare = await params.resolveSelfShare();
  if ("error" in selfShare) {
    return { ok: false, code: "share_unavailable", error: selfShare.error };
  }
  const { privateKey, publicKeyBase64Url } = await generateEphemeralPairKeyPair();
  const keys = await derivePairSessionKeys({
    ownPrivateKey: privateKey,
    peerPublicKeyBase64Url: params.request.fromPublicKey,
    requestId: params.request.requestId,
    fromDeviceId: params.request.fromDeviceId,
    toDeviceId: params.localDeviceId,
  });
  const bToACiphertext = await encryptSelfShare(
    keys.keyBtoA,
    selfShare,
    params.request.requestId,
    params.request.fromDeviceId,
    params.localDeviceId,
    "b2a",
  );
  params.sessionCache.set(
    params.request.requestId,
    params.request.fromDeviceId,
    keys.keyAtoB,
    params.nowMs,
  );
  return {
    ok: true,
    toDeviceId: params.localDeviceId,
    toPublicKey: publicKeyBase64Url,
    bToACiphertext,
  };
}

/** Handle an incoming Relay v2 `account_pair_finalize` on Host B to complete bidirectional pairing. */
export async function handleRelayAccountPairFinalize(params: {
  finalize: RelayV2AccountPairFinalize;
  localDeviceId: string;
  sessionCache: RelayAccountPairSessionCache;
  isSuppressed?: ((fromDeviceId: string) => boolean) | undefined;
  introducePeer: (
    input: {
      origin: string;
      token: string;
      name: string;
      relayV2?: RemotePeerRelayV2Config | undefined;
      expectedNodeId?: string | undefined;
    },
    options?: { allowSameAccountUpdate?: boolean },
  ) => Promise<unknown>;
  nowMs: number;
}): Promise<RelayV2AccountPairFinalizeAck> {
  if (params.isSuppressed?.(params.finalize.fromDeviceId)) {
    params.sessionCache.deleteByFromDeviceId(params.finalize.fromDeviceId);
    return { ok: false, code: "suppressed", error: "Device pairing was suppressed on this device" };
  }
  const session = params.sessionCache.take(params.finalize.requestId, params.nowMs);
  if (!session || session.fromDeviceId !== params.finalize.fromDeviceId) {
    return { ok: false, code: "not_found", error: "Pairing session expired or not found" };
  }
  try {
    const peerShare = await decryptPeerShareEnvelope(
      session.keyAtoB,
      params.finalize.aToBCiphertext,
      {
        requestId: params.finalize.requestId,
        fromDeviceId: params.finalize.fromDeviceId,
        toDeviceId: params.localDeviceId,
        direction: "a2b",
      },
    );
    await params.introducePeer(
      {
        origin: peerShare.origin,
        token: peerShare.token,
        name: peerShare.name,
        ...(peerShare.relayV2 !== undefined ? { relayV2: peerShare.relayV2 } : {}),
        expectedNodeId: params.finalize.fromDeviceId,
      },
      { allowSameAccountUpdate: true },
    );
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      code: "failed",
      error: error instanceof Error ? error.message : "Failed to finalize bidirectional pairing",
    };
  }
}

/** Execute a 1-RTT (+ optional bidirectional finalize) pairing over Relay v2 from Desktop A. */
export async function executeRelayAccountPairInitiator(params: {
  relayBaseUrl?: string | undefined;
  relayToken: string;
  targetHostId: string;
  targetDeviceId: string;
  localDeviceId: string;
  localName: string;
  localPlatform: string;
  resolveSelfShare: () => Promise<LocalShareInfo>;
  introducePeer: (
    input: {
      origin: string;
      token: string;
      name: string;
      relayV2?: RemotePeerRelayV2Config | undefined;
      expectedNodeId?: string | undefined;
    },
    options?: { allowSameAccountUpdate?: boolean },
  ) => Promise<unknown>;
  fetchImpl?: typeof fetch | undefined;
}): Promise<
  | { kind: "completed"; requestId: string; bidirectional: boolean; sasCode: string }
  | { kind: "fallback"; reason: string }
  | { kind: "failed"; code: string; error: string }
> {
  const requestId = randomUUID();
  const { privateKey, publicKeyBase64Url } = await generateEphemeralPairKeyPair();
  let pairRes: { status: number; data: RelayV2AccountPairResponse | null };
  try {
    pairRes = await sendRelayAccountPairRequest({
      relayBaseUrl: params.relayBaseUrl,
      hostId: params.targetHostId,
      relayToken: params.relayToken,
      body: {
        requestId,
        fromDeviceId: params.localDeviceId,
        fromName: params.localName,
        fromPlatform: params.localPlatform,
        fromPublicKey: publicKeyBase64Url,
      },
      fetchImpl: params.fetchImpl,
    });
  } catch (error) {
    return {
      kind: "fallback",
      reason: error instanceof Error ? error.message : "Relay pair request unreachable",
    };
  }

  if (
    pairRes.status === 404 ||
    pairRes.status === 501 ||
    pairRes.status === 502 ||
    pairRes.status === 503 ||
    pairRes.status === 504
  ) {
    return { kind: "fallback", reason: pairRes.data?.code ?? `http_${String(pairRes.status)}` };
  }
  if (
    pairRes.status !== 200 ||
    !pairRes.data?.ok ||
    !pairRes.data.toPublicKey ||
    !pairRes.data.bToACiphertext
  ) {
    return {
      kind: "failed",
      code: pairRes.data?.code ?? "pair_failed",
      error: pairRes.data?.error ?? `Relay pairing failed (HTTP ${String(pairRes.status)})`,
    };
  }

  const reportedToDeviceId = pairRes.data.toDeviceId?.trim() || "";
  const expectStrictDeviceId =
    params.targetDeviceId.length > 0 && params.targetDeviceId !== params.targetHostId;
  if (expectStrictDeviceId && reportedToDeviceId && reportedToDeviceId !== params.targetDeviceId) {
    return {
      kind: "failed",
      code: "device_id_mismatch",
      error: "Relay pairing response deviceId does not match target device",
    };
  }
  const toDeviceId = expectStrictDeviceId
    ? params.targetDeviceId
    : reportedToDeviceId || params.targetDeviceId;
  const keys = await derivePairSessionKeys({
    ownPrivateKey: privateKey,
    peerPublicKeyBase64Url: pairRes.data.toPublicKey,
    requestId,
    fromDeviceId: params.localDeviceId,
    toDeviceId,
  });

  try {
    const peerShare = await decryptPeerShareEnvelope(keys.keyBtoA, pairRes.data.bToACiphertext, {
      requestId,
      fromDeviceId: params.localDeviceId,
      toDeviceId,
      direction: "b2a",
    });
    await params.introducePeer(
      {
        origin: peerShare.origin,
        token: peerShare.token,
        name: peerShare.name,
        ...(peerShare.relayV2 !== undefined ? { relayV2: peerShare.relayV2 } : {}),
        expectedNodeId: toDeviceId,
      },
      { allowSameAccountUpdate: true },
    );

    let bidirectional = false;
    const selfShare = await params.resolveSelfShare();
    if (!("error" in selfShare)) {
      const aToBCiphertext = await encryptSelfShare(
        keys.keyAtoB,
        selfShare,
        requestId,
        params.localDeviceId,
        toDeviceId,
        "a2b",
      );
      const fin = await sendRelayAccountPairFinalize({
        relayBaseUrl: params.relayBaseUrl,
        hostId: params.targetHostId,
        relayToken: params.relayToken,
        body: { requestId, fromDeviceId: params.localDeviceId, aToBCiphertext },
        fetchImpl: params.fetchImpl,
      }).catch(() => ({ status: 0, data: null }));
      bidirectional = fin.status === 200 && fin.data?.ok === true;
    }

    return { kind: "completed", requestId, bidirectional, sasCode: keys.sasCode };
  } catch (error) {
    return {
      kind: "failed",
      code: "introduce_failed",
      error: error instanceof Error ? error.message : "Failed to apply peer credentials",
    };
  }
}
