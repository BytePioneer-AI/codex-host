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
import { z } from "zod";
import type { AccountClient } from "./account-client.ts";
import { encryptPeerShareEnvelope } from "./device-pair-crypto.ts";
import { isLocalNetworkAddress } from "./network-urls.ts";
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
  onSignedIn?: ((listener: () => void) => () => void) | undefined;
  onSignedOut?: ((listener: () => void) => () => void) | undefined;
  onBeforeLogout?: ((hook: () => Promise<void>) => () => void) | undefined;
}

export interface AccountDevicePairingOptions {
  readonly accountClient: AccountDevicePairingAccountClient;
  readonly data?: DataDir | undefined;
  readonly localDeviceId: string;
  readonly getLocalName: () => string;
  readonly platform?: string | undefined;
  readonly appVersion?: string | undefined;
  readonly getRelayHostId?: (() => string | undefined) | undefined;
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
