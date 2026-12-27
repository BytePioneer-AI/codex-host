/**
 * Legacy Cloudflare Worker mailbox pairing helpers (`POST /v1/devices/pair-requests`,
 * outgoing status polling, and incoming approval/finalization polling).
 */
import type { DevicePairApproveResult } from "@codexhost/shared-contracts";
import {
  OUTGOING_TERMINAL_ERRORS,
  buildInitialOutgoingSession,
  encryptSelfShare,
  ensureOutgoingSessionKeys,
  finalizeApprovedOutgoingPair,
  finalizeCompletedIncomingPair,
  isTerminalPairStatus,
  readErrorMessage,
  unwrapSinglePairRequest,
  type CachedDeviceMeta,
  type IncomingPairSession,
  type LocalShareInfo,
  type OutgoingPairSession,
  type ShareEndpoint,
  type WorkerPairRequest,
} from "./account-device-pairing-helpers.ts";
import {
  decryptPeerShareEnvelope,
  derivePairSessionKeys,
  generateEphemeralPairKeyPair,
} from "./device-pair-crypto.ts";
import { RpcError } from "./transport.ts";

export async function createLegacyOutgoingSession(params: {
  localDeviceId: string;
  localName: string;
  platform: string;
  targetDeviceId: string;
  targetMeta: CachedDeviceMeta | undefined;
  automatic: boolean;
  nowMs: number;
  sendPairJson: (path: string, body: Record<string, unknown>) => Promise<Response>;
}): Promise<OutgoingPairSession> {
  const { privateKey, publicKeyBase64Url } = await generateEphemeralPairKeyPair();
  const response = await params.sendPairJson("/v1/devices/pair-requests", {
    fromDeviceId: params.localDeviceId,
    fromName: params.localName,
    fromPlatform: params.platform,
    toDeviceId: params.targetDeviceId,
    initiatorPubKey: publicKeyBase64Url,
  });
  if (!response.ok) {
    throw new RpcError(
      "account/pair-start-failed",
      await readErrorMessage(response, "Failed to start device pairing"),
      { status: response.status },
    );
  }
  const created = unwrapSinglePairRequest(await response.json(), params.nowMs);
  if (!created) {
    throw new RpcError(
      "account/invalid-response",
      "Invalid pair-start response from account service",
    );
  }
  return buildInitialOutgoingSession({
    created,
    targetDeviceId: params.targetDeviceId,
    targetMeta: params.targetMeta,
    automatic: params.automatic,
    privateKey,
  });
}

export async function stepLegacyOutgoingPoll(params: {
  requestId: string;
  session: OutgoingPairSession;
  localDeviceId: string;
  now: () => number;
  isCurrent: () => boolean;
  requestAuthorized: (path: string, init?: RequestInit) => Promise<Response>;
  sendPairJson: (path: string, body: Record<string, unknown>) => Promise<Response>;
  pairRequestPath: (requestId: string, action?: "finalize") => string;
  introduceRemoteShare: (share: ShareEndpoint, expectedNodeId: string) => Promise<void>;
  resolveSelfShare: () => Promise<LocalShareInfo>;
  scheduleNextPoll: () => void;
  emitChanged: () => void;
  markDevicePaired: (deviceId: string) => void;
  completeOutgoing: (session: OutgoingPairSession, bidirectional: boolean) => void;
  terminateOutgoing: (
    session: OutgoingPairSession,
    status: "expired" | "rejected" | "failed",
    error: string,
  ) => void;
  onAfterBidirectionalFinalize?: ((targetDeviceId: string) => void) | undefined;
}): Promise<void> {
  const { requestId, session } = params;
  if (params.now() >= session.expiresAt) {
    params.terminateOutgoing(session, "expired", "Device pairing request expired");
    return;
  }
  try {
    const response = await params.requestAuthorized(params.pairRequestPath(requestId), {
      method: "GET",
    });
    if (!params.isCurrent()) return;

    if (response.status === 404 || response.status === 410) {
      params.terminateOutgoing(session, "expired", "Device pairing request no longer exists");
      return;
    }
    if (!response.ok) {
      params.scheduleNextPoll();
      return;
    }

    const req = unwrapSinglePairRequest(await response.json(), params.now());
    if (!req) {
      params.scheduleNextPoll();
      return;
    }
    session.expiresAt = req.expiresAt;

    if (req.status === "pending") {
      params.scheduleNextPoll();
      return;
    }
    if (isTerminalPairStatus(req.status)) {
      params.terminateOutgoing(session, req.status, OUTGOING_TERMINAL_ERRORS[req.status]);
      return;
    }

    if (req.status === "verifying" || req.status === "approved") {
      const ready = await ensureOutgoingSessionKeys({
        session,
        responderPubKey: req.responderPubKey,
        localDeviceId: params.localDeviceId,
        deriveKeys: derivePairSessionKeys,
        isCurrent: params.isCurrent,
      });
      if (!ready) return;
      if (req.status === "verifying") {
        if (session.status !== "verifying") {
          session.status = "verifying";
          params.emitChanged();
        }
        params.scheduleNextPoll();
        return;
      }
    }

    if (req.status === "approved") {
      if (session.finalizing) return;
      session.finalizing = true;
      if (session.status !== "approved") {
        session.status = "approved";
        params.emitChanged();
      }

      const bidirectional = await finalizeApprovedOutgoingPair({
        session,
        req,
        localDeviceId: params.localDeviceId,
        decryptShare: decryptPeerShareEnvelope,
        introduceRemoteShare: params.introduceRemoteShare,
        resolveSelfShare: params.resolveSelfShare,
        sendFinalize: (body) =>
          params.sendPairJson(params.pairRequestPath(requestId, "finalize"), body),
      });

      if (!params.isCurrent()) return;
      params.completeOutgoing(session, bidirectional);
      if (bidirectional) {
        try {
          params.onAfterBidirectionalFinalize?.(session.targetDeviceId);
        } catch {
          // Keep pairing completion resilient to post-finalize refresh hook errors.
        }
      }
      return;
    }

    if (req.status === "completed") {
      params.markDevicePaired(session.targetDeviceId);
      params.completeOutgoing(session, !req.initiatorShareUnavailable);
    }
  } catch (error) {
    if (!params.isCurrent()) return;
    params.terminateOutgoing(
      session,
      "failed",
      error instanceof Error ? error.message : String(error),
    );
  }
}

export async function approveLegacyIncomingPair(params: {
  requestId: string;
  entry: IncomingPairSession | undefined;
  localDeviceId: string;
  approveFinalizeTimeoutMs: number;
  now: () => number;
  resolveSelfShare: () => Promise<LocalShareInfo>;
  sendApprove: (responderCiphertext: string) => Promise<Response>;
  onExpired: (entry: IncomingPairSession) => void;
  onGone: (entry: IncomingPairSession) => void;
  onApproved: (entry: IncomingPairSession) => void;
}): Promise<DevicePairApproveResult> {
  const { requestId, entry } = params;
  if (!entry || entry.status !== "verifying" || !entry.keyBtoA || !entry.keyAtoB) {
    throw new RpcError("account/pair-not-found", "Incoming pairing request is not active", {});
  }
  if (params.now() >= entry.expiresAt) {
    params.onExpired(entry);
    throw new RpcError("account/pair-expired", "Device pairing request expired", {});
  }

  const share = await params.resolveSelfShare();
  if ("error" in share) {
    throw new RpcError("account/pair-share-unavailable", share.error, {});
  }

  const responderCiphertext = await encryptSelfShare(
    entry.keyBtoA,
    share,
    requestId,
    entry.fromDeviceId,
    params.localDeviceId,
    "b2a",
  );

  const response = await params.sendApprove(responderCiphertext);
  if (!response.ok) {
    if (response.status === 404 || response.status === 409 || response.status === 410) {
      params.onGone(entry);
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
    params.now() + params.approveFinalizeTimeoutMs,
  );
  params.onApproved(entry);
  return { ok: true, status: "approved", bidirectional: false };
}

export async function stepLegacyIncomingFinalizePoll(params: {
  requestId: string;
  entry: IncomingPairSession;
  localDeviceId: string;
  now: () => number;
  isCurrent: () => boolean;
  isEntryCurrent: () => boolean;
  requestAuthorized: (path: string, init?: RequestInit) => Promise<Response>;
  pairRequestPath: (requestId: string) => string;
  destroyIncomingKeys: (entry: IncomingPairSession) => void;
  introduceRemoteShare: (share: ShareEndpoint, expectedNodeId: string) => Promise<void>;
  deletePairRequest: (requestId: string) => Promise<void>;
  terminateIncoming: (
    requestId: string,
    entry: IncomingPairSession,
    status: "expired" | "rejected" | "failed",
    error?: string | null,
  ) => void;
  scheduleNextPoll: () => void;
  onFinalized: (requestId: string) => void;
}): Promise<void> {
  const { requestId, entry } = params;
  if (params.now() >= (entry.finalizeDeadlineMs ?? entry.expiresAt)) {
    await params.deletePairRequest(requestId);
    params.terminateIncoming(
      requestId,
      entry,
      "failed",
      "Timed out waiting for peer to finalize pairing",
    );
    return;
  }
  try {
    const response = await params.requestAuthorized(params.pairRequestPath(requestId), {
      method: "GET",
    });
    if (!params.isCurrent()) return;
    if (response.status === 404 || response.status === 410) {
      params.terminateIncoming(requestId, entry, "expired", "Device pairing request expired");
      return;
    }
    if (!response.ok) {
      params.scheduleNextPoll();
      return;
    }

    const req = unwrapSinglePairRequest(await response.json(), params.now());
    if (!req || req.status === "approved") {
      params.scheduleNextPoll();
      return;
    }
    if (isTerminalPairStatus(req.status)) {
      params.terminateIncoming(requestId, entry, req.status);
      return;
    }

    if (req.status === "completed") {
      const keyAtoB = entry.keyAtoB;
      params.destroyIncomingKeys(entry);
      await finalizeCompletedIncomingPair({
        requestId,
        entry,
        req,
        localDeviceId: params.localDeviceId,
        keyAtoB,
        decryptShare: decryptPeerShareEnvelope,
        introduceRemoteShare: params.introduceRemoteShare,
        deletePairRequest: params.deletePairRequest,
      });
      if (!params.isEntryCurrent()) return;
      params.onFinalized(requestId);
    }
  } catch {
    if (params.isCurrent()) {
      params.scheduleNextPoll();
    }
  }
}

export async function reconcileLegacyIncomingRequests(params: {
  requests: readonly WorkerPairRequest[];
  localDeviceId: string;
  autoPair: boolean;
  nowMs: number;
  incoming: Map<string, IncomingPairSession>;
  ignoredIncomingIds: Set<string>;
  processingHelloIds: ReadonlySet<string>;
  handlePending: (req: WorkerPairRequest) => Promise<void>;
  autoApprove: (requestId: string) => Promise<void>;
  terminateIncoming: (
    requestId: string,
    entry: IncomingPairSession,
    status: "expired" | "rejected" | "failed",
  ) => void;
  destroyIncomingKeys: (entry: IncomingPairSession) => void;
  rejectBestEffort: (requestId: string) => void;
}): Promise<boolean> {
  const activeIds = new Set<string>();
  let changed = false;

  for (const req of params.requests) {
    if (req.toDeviceId !== params.localDeviceId || req.fromDeviceId === params.localDeviceId) {
      continue;
    }
    activeIds.add(req.requestId);
    if (params.ignoredIncomingIds.has(req.requestId)) continue;

    if (req.status === "pending") {
      if (params.nowMs >= req.expiresAt || params.incoming.has(req.requestId)) continue;
      await params.handlePending(req);
      continue;
    }

    if (isTerminalPairStatus(req.status)) {
      const existing = params.incoming.get(req.requestId);
      if (existing) {
        params.terminateIncoming(req.requestId, existing, req.status);
        changed = true;
      }
      continue;
    }

    if (req.status === "verifying") {
      const existing = params.incoming.get(req.requestId);
      if (existing && existing.status === "verifying" && params.autoPair) {
        await params.autoApprove(req.requestId);
        continue;
      }
    }

    if (
      (req.status === "verifying" || req.status === "approved") &&
      !params.incoming.has(req.requestId) &&
      !params.processingHelloIds.has(req.requestId)
    ) {
      // Stale server request from before a local restart where ephemeral private key no longer exists.
      params.ignoredIncomingIds.add(req.requestId);
      params.rejectBestEffort(req.requestId);
    }
  }

  for (const [id, existing] of params.incoming.entries()) {
    if (existing.status === "verifying" && !activeIds.has(id)) {
      params.destroyIncomingKeys(existing);
      params.incoming.delete(id);
      params.ignoredIncomingIds.add(id);
      changed = true;
    }
  }
  return changed;
}
