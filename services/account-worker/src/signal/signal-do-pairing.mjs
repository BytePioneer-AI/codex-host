/**
 * E2EE pairing message forwarding handlers for UserSignalDO.
 *
 * Strictly zero-trust: validates session/epoch/auth state, forwards opaque E2EE
 * ciphertexts over live WebSockets, and NEVER persists ciphertexts or credentials
 * into DO SQLite. Zero timers; hibernation-safe.
 */

import {
  isValidPublicKey,
  isValidRequestId,
  readTrimmedString,
  SIGNAL_MAX_PENDING_PAIRS,
  SIGNAL_PAIR_REQUEST_TTL_MS,
  validateCiphertext,
} from "./constants.mjs";

export async function handleDoPairRequest(host, ws, attachment, msg, nowMs) {
  const requestId = msg.requestId;
  const toDeviceId = readTrimmedString(msg.toDeviceId, 128);
  if (!isValidRequestId(requestId) || !toDeviceId.ok || !isValidPublicKey(msg.fromPublicKey)) {
    host.sendJson(ws, {
      type: "pair_error",
      requestId: requestId ?? null,
      code: "invalid_pair_request",
    });
    return;
  }
  if (toDeviceId.value === attachment.deviceId) {
    host.sendJson(ws, { type: "pair_error", requestId, code: "cannot_pair_self" });
    return;
  }
  if (host.store.countActivePairSessions(nowMs) >= SIGNAL_MAX_PENDING_PAIRS) {
    host.sendJson(ws, { type: "pair_error", requestId, code: "too_many_pending_pairs" });
    return;
  }
  if (host.store.getPairSession(requestId)) {
    host.sendJson(ws, { type: "pair_error", requestId, code: "duplicate_request_id" });
    return;
  }

  const active = host.collectHealthyActiveByDevice(nowMs);
  const target = active.get(toDeviceId.value);
  if (!target) {
    host.sendJson(ws, { type: "pair_error", requestId, code: "target_offline" });
    return;
  }

  const targetAuth = await host.verifySocketActiveInD1(target.ws, target.attachment, nowMs, {
    force: true,
  });
  if (!targetAuth.ok) {
    host.sendJson(ws, { type: "pair_error", requestId, code: "target_revoked" });
    return;
  }

  if (!target.attachment.profile?.remoteAccessEnabled) {
    host.sendJson(ws, { type: "pair_error", requestId, code: "target_remote_access_disabled" });
    return;
  }
  if (!target.attachment.profile?.supportsSignalPair) {
    host.sendJson(ws, { type: "pair_error", requestId, code: "target_pair_unsupported" });
    return;
  }

  const expiresAt = nowMs + SIGNAL_PAIR_REQUEST_TTL_MS;
  host.store.insertPairSession({
    requestId,
    fromDeviceId: attachment.deviceId,
    fromSessionId: attachment.sessionId,
    fromConnEpoch: attachment.connEpoch,
    toDeviceId: target.attachment.deviceId,
    toSessionId: target.attachment.sessionId,
    toConnEpoch: target.attachment.connEpoch,
    status: "requested",
    createdAt: nowMs,
    expiresAt,
  });

  const fromName =
    readTrimmedString(msg.fromName, 120, { required: false }).value ??
    attachment.profile?.name ??
    attachment.deviceId;
  const fromPlatform =
    readTrimmedString(msg.fromPlatform, 64, { required: false }).value ??
    attachment.profile?.platform ??
    "unknown";

  const delivered = host.sendJson(target.ws, {
    type: "pair_request",
    requestId,
    fromDeviceId: attachment.deviceId,
    fromName,
    fromPlatform,
    fromPublicKey: msg.fromPublicKey,
    expiresAt,
    serverTime: nowMs,
  });
  if (!delivered) {
    host.store.deletePairSession(requestId);
    host.sendJson(ws, { type: "pair_error", requestId, code: "target_unreachable" });
    return;
  }

  host.sendJson(ws, {
    type: "pair_request_ack",
    requestId,
    toDeviceId: target.attachment.deviceId,
    expiresAt,
    serverTime: nowMs,
  });
}

export async function handleDoPairResponse(host, ws, attachment, msg, nowMs) {
  const requestId = msg.requestId;
  if (!isValidRequestId(requestId) || typeof msg.ok !== "boolean") {
    host.sendJson(ws, {
      type: "pair_error",
      requestId: requestId ?? null,
      code: "invalid_pair_response",
    });
    return;
  }
  host.store.purgeExpiredPairSessions(nowMs);
  const pair = host.store.getPairSession(requestId);
  if (!pair) {
    host.sendJson(ws, { type: "pair_error", requestId, code: "pair_session_not_found" });
    return;
  }
  if (pair.toDeviceId !== attachment.deviceId || pair.toConnEpoch !== attachment.connEpoch) {
    host.sendJson(ws, { type: "pair_error", requestId, code: "forbidden_pair_session" });
    return;
  }
  if (pair.status !== "requested") {
    host.sendJson(ws, { type: "pair_error", requestId, code: "invalid_pair_state" });
    return;
  }

  if (msg.ok) {
    if (!isValidPublicKey(msg.toPublicKey)) {
      host.sendJson(ws, { type: "pair_error", requestId, code: "invalid_public_key" });
      return;
    }
    const ct = validateCiphertext(msg.bToACiphertext);
    if (!ct.ok) {
      host.sendJson(ws, { type: "pair_error", requestId, code: ct.code });
      return;
    }
  }

  const active = host.collectHealthyActiveByDevice(nowMs);
  const initiator = active.get(pair.fromDeviceId);
  if (!initiator || initiator.attachment.connEpoch !== pair.fromConnEpoch) {
    host.store.deletePairSession(requestId);
    host.sendJson(ws, { type: "pair_error", requestId, code: "initiator_offline" });
    return;
  }

  const initAuth = await host.verifySocketActiveInD1(initiator.ws, initiator.attachment, nowMs, {
    force: true,
  });
  if (!initAuth.ok) {
    host.store.deletePairSession(requestId);
    host.sendJson(ws, { type: "pair_error", requestId, code: "initiator_revoked" });
    return;
  }

  if (msg.ok) {
    const delivered = host.sendJson(initiator.ws, {
      type: "pair_response",
      requestId,
      toDeviceId: attachment.deviceId,
      ok: true,
      toPublicKey: msg.toPublicKey,
      bToACiphertext: msg.bToACiphertext,
      serverTime: nowMs,
    });
    if (!delivered) {
      host.store.deletePairSession(requestId);
      host.sendJson(ws, {
        type: "pair_error",
        requestId,
        code: "initiator_unreachable",
        serverTime: nowMs,
      });
      return;
    }
    host.store.updatePairSessionStatus(requestId, "responded");
  } else {
    host.store.deletePairSession(requestId);
    const delivered = host.sendJson(initiator.ws, {
      type: "pair_response",
      requestId,
      toDeviceId: attachment.deviceId,
      ok: false,
      code: typeof msg.code === "string" ? msg.code : "rejected",
      error: typeof msg.error === "string" ? msg.error : "pairing_rejected",
      serverTime: nowMs,
    });
    if (!delivered) {
      host.sendJson(ws, {
        type: "pair_error",
        requestId,
        code: "initiator_unreachable",
        serverTime: nowMs,
      });
    }
  }
}

export async function handleDoPairFinalize(host, ws, attachment, msg, nowMs) {
  const requestId = msg.requestId;
  if (!isValidRequestId(requestId)) {
    host.sendJson(ws, {
      type: "pair_error",
      requestId: requestId ?? null,
      code: "invalid_pair_finalize",
    });
    return;
  }
  host.store.purgeExpiredPairSessions(nowMs);
  const pair = host.store.getPairSession(requestId);
  if (!pair) {
    host.sendJson(ws, { type: "pair_error", requestId, code: "pair_session_not_found" });
    return;
  }
  if (pair.fromDeviceId !== attachment.deviceId || pair.fromConnEpoch !== attachment.connEpoch) {
    host.sendJson(ws, { type: "pair_error", requestId, code: "forbidden_pair_session" });
    return;
  }
  if (pair.status !== "responded") {
    host.sendJson(ws, { type: "pair_error", requestId, code: "invalid_pair_state" });
    return;
  }

  const shareUnavailable = msg.initiatorShareUnavailable === true;
  let aToBCiphertext = null;
  if (msg.aToBCiphertext !== undefined && msg.aToBCiphertext !== null) {
    const ct = validateCiphertext(msg.aToBCiphertext);
    if (!ct.ok) {
      host.sendJson(ws, { type: "pair_error", requestId, code: ct.code });
      return;
    }
    aToBCiphertext = ct.value;
  }
  if (Boolean(aToBCiphertext) === shareUnavailable) {
    host.sendJson(ws, { type: "pair_error", requestId, code: "invalid_initiator_share" });
    return;
  }

  host.store.deletePairSession(requestId);

  const active = host.collectHealthyActiveByDevice(nowMs);
  const target = active.get(pair.toDeviceId);
  if (!target || target.attachment.connEpoch !== pair.toConnEpoch) {
    host.sendJson(ws, {
      type: "pair_error",
      requestId,
      code: "target_offline",
      serverTime: nowMs,
    });
    return;
  }

  const targetAuth = await host.verifySocketActiveInD1(target.ws, target.attachment, nowMs, {
    force: true,
  });
  if (!targetAuth.ok) {
    host.sendJson(ws, {
      type: "pair_error",
      requestId,
      code: "target_revoked",
      serverTime: nowMs,
    });
    return;
  }

  const delivered = host.sendJson(target.ws, {
    type: "pair_finalize",
    requestId,
    fromDeviceId: attachment.deviceId,
    ...(aToBCiphertext ? { aToBCiphertext } : {}),
    initiatorShareUnavailable: shareUnavailable,
    serverTime: nowMs,
  });
  if (!delivered) {
    host.sendJson(ws, {
      type: "pair_error",
      requestId,
      code: "target_unreachable",
      serverTime: nowMs,
    });
    return;
  }

  host.sendJson(ws, { type: "pair_finalized", requestId, serverTime: nowMs });
}

export function handleDoPairCancel(host, _ws, attachment, msg, nowMs) {
  const requestId = msg.requestId;
  if (!isValidRequestId(requestId)) return;
  const pair = host.store.getPairSession(requestId);
  if (!pair) return;
  const isParticipant =
    (pair.fromDeviceId === attachment.deviceId && pair.fromConnEpoch === attachment.connEpoch) ||
    (pair.toDeviceId === attachment.deviceId && pair.toConnEpoch === attachment.connEpoch);
  if (!isParticipant) return;

  host.store.deletePairSession(requestId);
  const reason =
    typeof msg.reason === "string" && msg.reason.trim()
      ? msg.reason.trim().slice(0, 64)
      : "cancelled";
  host.abortPairsAndNotify([pair], reason, nowMs, attachment.deviceId);
}
