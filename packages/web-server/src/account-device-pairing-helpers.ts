import { createHash, type webcrypto } from "node:crypto";
import {
  DEVICE_PAIR_LAN_UNREACHABLE_ERROR,
  deviceReachabilitySchema,
  outgoingDevicePairStatusSchema,
  type AccountDeviceView,
  type DeviceReachability,
  type IncomingDevicePairStatus,
  type IncomingDevicePairView,
  type OutgoingDevicePairStatus,
  type OutgoingDevicePairView,
  type RemotePeerRelayV2Config,
} from "@codexhost/shared-contracts";
import { existsSync, rmSync } from "node:fs";
import { z } from "zod";
import { atomicWriteFileSync, readJsonSafe } from "./sync-domain-helpers.ts";
import type { AccountClient } from "./account-client.ts";
import { encryptPeerShareEnvelope, type decryptPeerShareEnvelope } from "./device-pair-crypto.ts";
import { isLocalNetworkAddress } from "./network-urls.ts";
import type { RelayV2AccountProfile } from "./relay-account-pairing.ts";
import type { DataDir } from "./store.ts";
import type { EventHub } from "./transport.ts";

export const DEVICE_PAIRING_STATE_FILENAME = "device-pairing-state-v1.json";

export const DEFAULT_HEARTBEAT_INTERVAL_MS = 60_000;
export const DEFAULT_INCOMING_POLL_INTERVAL_MS = 2_500;
export const DEFAULT_OUTGOING_POLL_INTERVAL_MS = 1_500;
export const DEFAULT_APPROVE_FINALIZE_TIMEOUT_MS = 30_000;
export const DEFAULT_TERMINAL_INCOMING_GRACE_MS = 10_000;
export const DEFAULT_PAIR_TTL_MS = 180_000;
export const LOGOUT_DEVICE_DELETE_TIMEOUT_MS = 2_000;
export const AUTO_PAIR_BACKOFF_MS = [15_000, 60_000, 300_000] as const;

export const LAN_UNREACHABLE_ERROR_MESSAGE = `${DEVICE_PAIR_LAN_UNREACHABLE_ERROR}: Cross-network pairing requires Official or Self-hosted Relay`;

export const workerDeviceSchema = z.object({
  deviceId: z.string().min(1),
  name: z.string().min(1),
  platform: z.string().min(1),
  appVersion: z.string().nullable().optional(),
  relayHostId: z.string().nullable().optional(),
  shareable: z.boolean().optional().default(false),
  reachability: deviceReachabilitySchema.optional(),
  shareFingerprint: z.string().nullable().optional(),
  online: z.boolean().optional().default(false),
  lastSeenAt: z.number().int().nonnegative(),
});

export type WorkerDevice = z.infer<typeof workerDeviceSchema>;

export const workerDevicesListResponseSchema = z.object({
  devices: z.array(workerDeviceSchema),
});

export const rawWorkerPairRequestSchema = z.object({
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

export type WorkerPairRequest = Omit<
  z.infer<typeof rawWorkerPairRequestSchema>,
  "id" | "requestId" | "expiresAt"
> & {
  requestId: string;
  expiresAt: number;
};

export const workerIncomingEnvelopeSchema = z.object({
  requests: z.array(rawWorkerPairRequestSchema).optional(),
  incomingRequests: z.array(rawWorkerPairRequestSchema).optional(),
});

export const workerHeartbeatResponseSchema = z.object({
  ok: z.boolean().optional(),
  incomingRequests: z.array(rawWorkerPairRequestSchema).optional(),
});

export const workerRevokeResponseSchema = z.object({
  ok: z.boolean().optional(),
  revokedSession: z.boolean().optional().default(false),
});

export interface PairedPeerEntry {
  readonly peerId: string;
  readonly nodeId?: string | undefined;
  readonly online?: boolean | undefined;
  readonly enabled?: boolean | undefined;
}

export type ShareEndpoint = {
  readonly origin: string;
  readonly token: string;
  readonly name: string;
  readonly relayV2?: RemotePeerRelayV2Config | undefined;
};

export type LocalShareInfo =
  | ShareEndpoint
  | {
      readonly error: string;
      readonly status?: "failed" | "skipped" | undefined;
    };

export interface AccountDevicePairingAccountClient extends Pick<
  AccountClient,
  "serviceUrl" | "status" | "currentAccessToken" | "fetchAuthorized"
> {
  currentRelayToken?: (() => string | undefined) | undefined;
  onSignedIn?: ((listener: () => void) => () => void) | undefined;
  onSignedOut?: ((listener: () => void) => () => void) | undefined;
  onBeforeLogout?: ((hook: () => Promise<void>) => () => void) | undefined;
}

export function parseRetryAfterMs(response: Pick<Response, "headers">, nowMs: number): number {
  const raw = response.headers.get("retry-after")?.trim();
  if (!raw) return 0;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds > 0) {
    return Math.min(30 * 60_000, Math.round(seconds * 1000));
  }
  const dateMs = Date.parse(raw);
  if (Number.isFinite(dateMs) && dateMs > nowMs) {
    return Math.min(30 * 60_000, dateMs - nowMs);
  }
  return 0;
}

const persistedDevicePairingStateSchema = z.object({
  version: z.literal(1),
  suppressedAutoPairDeviceIds: z.array(z.string().min(1)).default([]),
  syncedFingerprints: z.record(z.string().min(1), z.string().min(1)).default({}),
});

export function loadPersistedDevicePairingState(data: DataDir | undefined): {
  suppressedAutoPairDeviceIds: string[];
  syncedFingerprints: Record<string, string>;
} | null {
  if (!data) return null;
  const target = data.path(DEVICE_PAIRING_STATE_FILENAME);
  if (!existsSync(target)) return null;
  const parsed = persistedDevicePairingStateSchema.safeParse(readJsonSafe(target));
  return parsed.success ? parsed.data : null;
}

export function savePersistedDevicePairingState(
  data: DataDir | undefined,
  suppressed: ReadonlySet<string>,
  fingerprints: ReadonlyMap<string, string>,
): void {
  if (!data) return;
  const payload = {
    version: 1 as const,
    suppressedAutoPairDeviceIds: [...suppressed].sort(),
    syncedFingerprints: Object.fromEntries(
      [...fingerprints.entries()].sort(([a], [b]) => a.localeCompare(b)),
    ),
  };
  atomicWriteFileSync(
    data.path(DEVICE_PAIRING_STATE_FILENAME),
    `${JSON.stringify(payload, null, 2)}\n`,
    0o600,
  );
}

export function clearPersistedDevicePairingState(data: DataDir | undefined): void {
  if (!data) return;
  rmSync(data.path(DEVICE_PAIRING_STATE_FILENAME), { force: true });
}

export function reconcilePairedPeersState(params: {
  pairedPeers: readonly PairedPeerEntry[];
  knownPairedDeviceIds: Set<string>;
  suppressedAutoPairDeviceIds: Set<string>;
  syncedFingerprints: Map<string, string>;
  autoPairBackoff: Map<string, AutoPairBackoffEntry>;
}): { current: Map<string, PairedPeerEntry>; stateChanged: boolean } {
  const current = new Map<string, PairedPeerEntry>();
  for (const peer of params.pairedPeers) {
    if (peer.nodeId) current.set(peer.nodeId, peer);
  }
  let stateChanged = false;
  for (const prevId of [...params.knownPairedDeviceIds]) {
    if (!current.has(prevId)) {
      params.knownPairedDeviceIds.delete(prevId);
      if (params.syncedFingerprints.delete(prevId)) stateChanged = true;
      if (!params.suppressedAutoPairDeviceIds.has(prevId)) {
        params.suppressedAutoPairDeviceIds.add(prevId);
        stateChanged = true;
      }
    }
  }
  for (const id of current.keys()) {
    const wasKnown = params.knownPairedDeviceIds.has(id);
    params.knownPairedDeviceIds.add(id);
    if (params.suppressedAutoPairDeviceIds.delete(id)) stateChanged = true;
    if (!wasKnown) params.autoPairBackoff.delete(id);
  }
  return { current, stateChanged };
}

export function buildNextAutoPairBackoff(params: {
  prev: AutoPairBackoffEntry | undefined;
  cachedFingerprint: string | null | undefined;
  nowMs: number;
}): AutoPairBackoffEntry {
  const failures = (params.prev?.failures ?? 0) + 1;
  const delayMs = AUTO_PAIR_BACKOFF_MS[Math.min(failures - 1, AUTO_PAIR_BACKOFF_MS.length - 1)]!;
  const cachedFp = normalizeDeviceFingerprint(params.cachedFingerprint);
  return {
    failures,
    nextRetryAt: params.nowMs + delayMs,
    ...(cachedFp ? { fingerprint: cachedFp } : {}),
  };
}

export async function introduceRemoteShareWithLanGuard(params: {
  share: ShareEndpoint;
  expectedNodeId: string;
  introducePeer: AccountDevicePairingOptions["introducePeer"];
  localReachability: DeviceReachability | undefined;
  remoteCachedReachability: DeviceReachability | undefined;
}): Promise<string | null> {
  try {
    await params.introducePeer(
      {
        origin: params.share.origin,
        token: params.share.token,
        name: params.share.name,
        ...(params.share.relayV2 !== undefined ? { relayV2: params.share.relayV2 } : {}),
        expectedNodeId: params.expectedNodeId,
      },
      { allowSameAccountUpdate: true },
    );
  } catch (error) {
    if (!isNonConnectivityIntroduceError(error)) {
      const remoteReachability =
        classifyShareReachability(params.share) === "lan" ? "lan" : params.remoteCachedReachability;
      if (params.localReachability === "lan" || remoteReachability === "lan") {
        throw new Error(LAN_UNREACHABLE_ERROR_MESSAGE);
      }
    }
    throw error;
  }
  return computeShareFingerprint(params.share);
}

export async function resolveAndRegisterDirectoryDevice(params: {
  localDeviceId: string;
  localName: string;
  platform: string;
  appVersion: string | undefined;
  relayHostId: string | undefined;
  shareable: boolean;
  reachability: DeviceReachability;
  shareFingerprint: string | null;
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
  const profileKey = JSON.stringify([
    params.localName,
    params.platform,
    params.appVersion ?? "",
    params.relayHostId ?? "",
    params.shareable,
    params.reachability,
    params.shareFingerprint ?? "",
  ]);
  if (!params.forceWrite && profileKey === params.lastRegisteredProfileKey) {
    return { kind: "skipped" };
  }
  const response = await params.sendPut({
    deviceId: params.localDeviceId,
    name: params.localName,
    platform: params.platform,
    ...(params.appVersion ? { appVersion: params.appVersion } : {}),
    ...(params.relayHostId ? { relayHostId: params.relayHostId } : {}),
    shareable: params.shareable,
    reachability: params.reachability,
    shareFingerprint: params.shareFingerprint,
  });
  if (response.status === 429) {
    return {
      kind: "rate_limited",
      backoffUntilMs: params.nowMs + (parseRetryAfterMs(response, params.nowMs) || 60_000),
    };
  }
  if (!response.ok) return { kind: "failed" };
  const parsed = workerHeartbeatResponseSchema.safeParse(await response.json());
  return {
    kind: "ok",
    profileKey,
    incomingRequests: parsed.success
      ? (parsed.data.incomingRequests ?? []).map((req) => normalizePairRequest(req, params.nowMs))
      : [],
  };
}

export async function finalizeCompletedIncomingPair(params: {
  requestId: string;
  entry: IncomingPairSession;
  req: WorkerPairRequest;
  localDeviceId: string;
  keyAtoB: webcrypto.CryptoKey | undefined;
  decryptShare: typeof decryptPeerShareEnvelope;
  introduceRemoteShare: (share: ShareEndpoint, expectedNodeId: string) => Promise<void>;
  deletePairRequest: (requestId: string) => Promise<void>;
}): Promise<void> {
  const { requestId, entry, req, localDeviceId, keyAtoB } = params;
  try {
    if (req.initiatorShareUnavailable) {
      entry.status = "completed";
      entry.bidirectional = false;
      entry.error = null;
    } else {
      if (!req.initiatorCiphertext || !keyAtoB)
        throw new Error("Missing initiator encrypted share");
      const initiatorShare = await params.decryptShare(keyAtoB, req.initiatorCiphertext, {
        requestId,
        fromDeviceId: entry.fromDeviceId,
        toDeviceId: localDeviceId,
        direction: "a2b",
      });
      await params.introduceRemoteShare(initiatorShare, entry.fromDeviceId);
      entry.status = "completed";
      entry.bidirectional = true;
      entry.error = null;
    }
  } catch (error) {
    entry.status = "failed";
    entry.error = error instanceof Error ? error.message : String(error);
  } finally {
    await params.deletePairRequest(requestId);
  }
}

export function clearRevokedDevicePairSessions(params: {
  deviceId: string;
  outgoing: OutgoingPairSession | undefined;
  incoming: Map<string, IncomingPairSession>;
  ignoredIncomingIds: Set<string>;
  clearOutgoing: () => void;
  destroyIncoming: (entry: IncomingPairSession) => void;
}): boolean {
  let changed = false;
  if (params.outgoing?.targetDeviceId === params.deviceId) {
    params.outgoing.cancelled = true;
    params.outgoing.pollTimer = clearTimer(params.outgoing.pollTimer);
    params.clearOutgoing();
    changed = true;
  }
  for (const [reqId, entry] of [...params.incoming.entries()]) {
    if (entry.fromDeviceId !== params.deviceId) continue;
    params.destroyIncoming(entry);
    params.incoming.delete(reqId);
    params.ignoredIncomingIds.add(reqId);
    changed = true;
  }
  return changed;
}

export interface AccountDevicePairingOptions {
  readonly accountClient: AccountDevicePairingAccountClient;
  readonly data?: DataDir | undefined;
  readonly localDeviceId: string;
  readonly getLocalName: () => string;
  readonly platform?: string | undefined;
  readonly appVersion?: string | undefined;
  readonly getRelayHostId?: (() => string | undefined) | undefined;
  readonly getPrimaryRelayUrl?: (() => string | undefined) | undefined;
  readonly relayPresenceBaseUrl?: string | undefined;
  readonly onRelayProfileUpdated?: ((profile: RelayV2AccountProfile) => void) | undefined;
  /** Enable legacy 2.5s incoming polling whenever a browser UI is open (default `false` — zero idle polling). */
  readonly enableLegacyIncomingPollOnClientActive?: boolean | undefined;
  readonly resolveSelfShare: () => Promise<LocalShareInfo>;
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
  readonly listPairedPeers: () => readonly PairedPeerEntry[];
  readonly removePairedPeerByNodeId?: ((nodeId: string) => void) | undefined;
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
  /** Invoked whenever the account device directory returns non-self device names. */
  readonly onDevicesObserved?:
    ((devices: readonly { deviceId: string; name: string }[]) => void) | undefined;
}

export type AccountDevicePairingServiceOptions = AccountDevicePairingOptions;

export interface OutgoingPairSession {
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

export interface IncomingPairSession {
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

export interface AutoPairBackoffEntry {
  readonly failures: number;
  readonly nextRetryAt: number;
  readonly fingerprint?: string | undefined;
}

export interface CachedDeviceMeta {
  readonly name: string;
  readonly platform: string;
  readonly reachability?: DeviceReachability | undefined;
  readonly shareFingerprint?: string | null | undefined;
}

export function clearTimer(timer: NodeJS.Timeout | undefined): undefined {
  if (timer !== undefined) clearTimeout(timer);
  return undefined;
}

export function scheduleUnrefTimer(
  current: NodeJS.Timeout | undefined,
  delayMs: number,
  onTick: () => void,
): NodeJS.Timeout {
  clearTimer(current);
  const timer = setTimeout(onTick, delayMs);
  timer.unref();
  return timer;
}

export function normalizePairRequest(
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

export function unwrapSinglePairRequest(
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

export async function readErrorMessage(response: Response, fallback: string): Promise<string> {
  try {
    const json = (await response.json()) as { error?: unknown; message?: unknown };
    if (typeof json.error === "string" && json.error.trim()) return json.error.trim();
    if (typeof json.message === "string" && json.message.trim()) return json.message.trim();
  } catch {
    // ignore non-JSON error bodies
  }
  return `${fallback} (HTTP ${String(response.status)})`;
}

/** Non-plaintext 16-char SHA-256 fingerprint of a share endpoint's origin and token. */
export function computeShareFingerprint(
  share: Pick<ShareEndpoint, "origin" | "token"> | LocalShareInfo | undefined,
): string | null {
  if (!share || "error" in share || !share.origin || !share.token) return null;
  return createHash("sha256").update(`${share.origin}\0${share.token}`).digest("hex").slice(0, 16);
}

/** Classify a share endpoint's network reachability as `"global"`, `"lan"`, or `"none"`. */
export function classifyShareReachability(
  share: Pick<ShareEndpoint, "origin" | "relayV2"> | LocalShareInfo | undefined,
): DeviceReachability {
  if (!share || "error" in share || !share.origin) return "none";
  if (share.relayV2 !== undefined) return "global";
  const parsed = URL.parse(share.origin);
  if (!parsed) return "none";
  const bare = parsed.hostname
    .replace(/^\[|\]$/gu, "")
    .replace(/\.$/u, "")
    .toLowerCase();
  if (!bare) return "none";
  if (
    bare === "localhost" ||
    bare.endsWith(".localhost") ||
    bare.endsWith(".local") ||
    bare === "0.0.0.0" ||
    bare === "::" ||
    bare === "0:0:0:0:0:0:0:0" ||
    isLocalNetworkAddress(bare)
  ) {
    return "lan";
  }
  return "global";
}

export function normalizeDeviceFingerprint(
  raw: string | null | undefined,
): string | null | undefined {
  if (raw === undefined || raw === null) return raw;
  const trimmed = raw.trim();
  return trimmed.length >= 8 && trimmed.length <= 64 ? trimmed : null;
}

export function isNonConnectivityIntroduceError(error: unknown): boolean {
  const status =
    typeof error === "object" && error !== null && "status" in error
      ? (error as { status?: unknown }).status
      : undefined;
  return status === 400 || status === 409;
}

export function encryptSelfShare(
  key: webcrypto.CryptoKey,
  share: ShareEndpoint,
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

function toPairViewCommon(session: {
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

export function toOutgoingPairView(session: OutgoingPairSession): OutgoingDevicePairView {
  return {
    ...toPairViewCommon(session),
    targetDeviceId: session.targetDeviceId,
    targetName: session.targetName,
    targetPlatform: session.targetPlatform,
    status: session.status,
    sasCode: session.sasCode,
  };
}

export function toIncomingPairView(session: IncomingPairSession): IncomingDevicePairView {
  return {
    ...toPairViewCommon(session),
    fromDeviceId: session.fromDeviceId,
    fromName: session.fromName,
    fromPlatform: session.fromPlatform,
    status: session.status,
    sasCode: session.sasCode,
  };
}

export function toAccountDeviceView(
  device: WorkerDevice,
  localDeviceId: string,
  pairedPeerId: string | undefined,
): AccountDeviceView {
  const shareFingerprint = normalizeDeviceFingerprint(device.shareFingerprint);
  return {
    deviceId: device.deviceId,
    name: device.name,
    platform: device.platform,
    ...(device.appVersion ? { appVersion: device.appVersion } : {}),
    online: device.online,
    shareable: device.shareable,
    ...(device.reachability !== undefined ? { reachability: device.reachability } : {}),
    ...(shareFingerprint !== undefined ? { shareFingerprint } : {}),
    lastSeenAt: device.lastSeenAt,
    paired: pairedPeerId !== undefined,
    ...(pairedPeerId !== undefined ? { pairedPeerId } : {}),
    isSelf: device.deviceId === localDeviceId,
  };
}

export interface AutoPairCandidateInput {
  readonly localDeviceId: string;
  readonly workerDevices: readonly WorkerDevice[];
  readonly pairedByNodeId: ReadonlyMap<string, PairedPeerEntry>;
  readonly syncedFingerprints: Map<string, string>;
  readonly suppressedDeviceIds: ReadonlySet<string>;
  readonly backoffByDeviceId: Map<string, AutoPairBackoffEntry>;
  readonly hasActiveIncomingFrom: (deviceId: string) => boolean;
  readonly nowMs: number;
}

/**
 * Select the next sibling device requiring automatic initial pairing or silent link-change
 * reconnection, seeding baseline fingerprints when already-paired peers are observed online.
 */
export function selectNextAutoPairTarget(input: AutoPairCandidateInput): WorkerDevice | undefined {
  const candidates = [...input.workerDevices].sort((a, b) => (a.deviceId < b.deviceId ? -1 : 1));
  for (const device of candidates) {
    if (
      device.deviceId === input.localDeviceId ||
      !device.online ||
      !device.shareable ||
      input.suppressedDeviceIds.has(device.deviceId) ||
      input.hasActiveIncomingFrom(device.deviceId)
    ) {
      continue;
    }

    const deviceFp = normalizeDeviceFingerprint(device.shareFingerprint) ?? undefined;
    const backoff = input.backoffByDeviceId.get(device.deviceId);
    if (backoff !== undefined) {
      if (deviceFp && backoff.fingerprint && deviceFp !== backoff.fingerprint) {
        input.backoffByDeviceId.delete(device.deviceId);
      } else if (input.nowMs < backoff.nextRetryAt) {
        continue;
      }
    }

    const pairedPeer = input.pairedByNodeId.get(device.deviceId);
    if (!pairedPeer) {
      if (input.localDeviceId < device.deviceId) {
        return device;
      }
      continue;
    }

    if (pairedPeer.enabled === false) {
      continue;
    }

    if (pairedPeer.online !== false && deviceFp && !input.syncedFingerprints.has(device.deviceId)) {
      input.syncedFingerprints.set(device.deviceId, deviceFp);
    }
    const knownFp = input.syncedFingerprints.get(device.deviceId);
    const fpChanged = Boolean(deviceFp && knownFp !== undefined && deviceFp !== knownFp);
    const missingFpWhileOffline =
      pairedPeer.online === false && knownFp === undefined && Boolean(deviceFp);
    const linkBroken =
      pairedPeer.online === false && (knownFp !== undefined || missingFpWhileOffline);
    if (!fpChanged && !linkBroken) {
      continue;
    }

    if (input.localDeviceId < device.deviceId || linkBroken) {
      return device;
    }
  }
  return undefined;
}
