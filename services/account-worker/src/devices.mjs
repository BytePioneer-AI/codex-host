import { base64UrlDecodeBytes, randomHex, signEd25519Jwt } from "./crypto.mjs";
import { jsonResponse, readJsonBody } from "./http.mjs";

export const DEVICE_ONLINE_WINDOW_MS = 150_000;
export const DEVICE_STALE_WINDOW_MS = 30 * 86_400_000;
export const CONNECT_TICKET_AUD = "codexhost-device-connect";
export const CONNECT_TICKET_TTL_SEC = 60;
export const PAIR_REQUEST_TTL_MS = 180_000;
export const PAIR_COMPLETED_EXTENSION_MS = 60_000;
export const EXPIRED_CLEANUP_GRACE_MS = 300_000;
export const MAX_CIPHERTEXT_BYTES = 16 * 1024;
const MAX_CIPHERTEXT_JSON_BYTES = 32 * 1024;
const MAX_ENTRY_URL_LENGTH = 1024;
const BASE64URL_PUBKEY_RE = /^[A-Za-z0-9_-]{40,256}$/;
const ED25519_PUBKEY_B64URL_RE = /^[A-Za-z0-9_-]{43}$/;
const RELAY_PIN_RE = /^[A-Za-z0-9_-]{43}$/;
const SHARE_FINGERPRINT_RE = /^[A-Za-z0-9_-]{8,64}$/;
const VALID_REACHABILITY = new Set(["global", "lan", "none"]);
const textEncoder = new TextEncoder();

function readOptionalUrl(value, { originOnly = false } = {}) {
  if (value === undefined || value === null) {
    return { ok: true, value: null };
  }
  if (typeof value !== "string") {
    return { ok: false };
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return { ok: true, value: null };
  }
  if (trimmed.length > MAX_ENTRY_URL_LENGTH) {
    return { ok: false };
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false };
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return { ok: false };
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    return { ok: false };
  }
  if (originOnly) {
    if (parsed.pathname !== "/") {
      return { ok: false };
    }
    return { ok: true, value: parsed.origin };
  }
  const normalized = parsed.toString().replace(/\/+$/u, "");
  return { ok: true, value: normalized };
}

function readOptionalRelayPin(value) {
  if (value === undefined || value === null) {
    return { ok: true, value: null };
  }
  if (typeof value !== "string") {
    return { ok: false };
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return { ok: true, value: null };
  }
  if (!RELAY_PIN_RE.test(trimmed)) {
    return { ok: false };
  }
  return { ok: true, value: trimmed };
}

function readOptionalHostPublicKey(value) {
  if (value === undefined || value === null) {
    return { ok: true, value: null };
  }
  if (typeof value !== "string") {
    return { ok: false };
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return { ok: true, value: null };
  }
  if (!ED25519_PUBKEY_B64URL_RE.test(trimmed)) {
    return { ok: false };
  }
  try {
    if (base64UrlDecodeBytes(trimmed).byteLength !== 32) {
      return { ok: false };
    }
  } catch {
    return { ok: false };
  }
  return { ok: true, value: trimmed };
}

function readShareFingerprint(value) {
  if (value === undefined || value === null) {
    return { ok: true, value: null };
  }
  if (typeof value !== "string" || !SHARE_FINGERPRINT_RE.test(value)) {
    return { ok: false };
  }
  return { ok: true, value };
}

function readReachability(value) {
  if (value === undefined || value === null) {
    return { ok: true, value: null };
  }
  if (typeof value !== "string" || !VALID_REACHABILITY.has(value)) {
    return { ok: false };
  }
  return { ok: true, value };
}

function readTrimmedString(value, maxLen, { required = true } = {}) {
  if (value === undefined || value === null) {
    return required ? { ok: false } : { ok: true, value: null };
  }
  if (typeof value !== "string") {
    return { ok: false };
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return required ? { ok: false } : { ok: true, value: null };
  }
  if (trimmed.length > maxLen) {
    return { ok: false };
  }
  return { ok: true, value: trimmed };
}

function decodePathSegment(raw) {
  try {
    const decoded = decodeURIComponent(raw).trim();
    return decoded || null;
  } catch {
    return null;
  }
}

function isValidPubKey(value) {
  return typeof value === "string" && BASE64URL_PUBKEY_RE.test(value);
}

function validateCiphertext(value) {
  if (typeof value !== "string" || value.trim().length === 0) {
    return { ok: false, status: 400, error: "invalid_ciphertext" };
  }
  if (textEncoder.encode(value).byteLength > MAX_CIPHERTEXT_BYTES) {
    return { ok: false, status: 413, error: "ciphertext_too_large" };
  }
  return { ok: true, value };
}

function formatDeviceView(row, nowMs) {
  const lastSeenAt = Number(row.last_seen_at);
  return {
    deviceId: row.device_id,
    name: row.name,
    platform: row.platform,
    appVersion: row.app_version ?? null,
    relayHostId: row.relay_host_id ?? null,
    relayUrl: row.relay_url ?? null,
    relayPin: row.relay_pin ?? null,
    directOrigin: row.direct_origin ?? null,
    hostPublicKey: row.host_public_key ?? null,
    shareable: Boolean(row.shareable),
    shareFingerprint: row.share_fingerprint ?? null,
    reachability: row.reachability ?? null,
    online: nowMs - lastSeenAt <= DEVICE_ONLINE_WINDOW_MS,
    lastSeenAt,
  };
}

function formatPairRequestView(row, nowMs) {
  const expiresAt = Number(row.expires_at);
  const isNonTerminal =
    row.status === "pending" || row.status === "verifying" || row.status === "approved";
  const isExpired = isNonTerminal && expiresAt <= nowMs;
  return {
    id: row.id,
    fromDeviceId: row.from_device_id,
    fromName: row.from_name,
    fromPlatform: row.from_platform,
    toDeviceId: row.to_device_id,
    status: isExpired ? "expired" : row.status,
    initiatorPubKey: row.initiator_pub_key,
    responderPubKey: row.responder_pub_key ?? null,
    responderCiphertext: isExpired ? null : (row.responder_ciphertext ?? null),
    initiatorCiphertext: isExpired ? null : (row.initiator_ciphertext ?? null),
    initiatorShareUnavailable: Boolean(row.initiator_share_unavailable),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    expiresAt,
  };
}

async function getPairRequestForUser(db, id, userId) {
  return db
    .prepare("SELECT * FROM device_pair_requests WHERE id = ? AND user_id = ?")
    .bind(id, userId)
    .first();
}

async function handleHeartbeat({ request, db, userId, sessionId = null, nowMs }) {
  const body = await readJsonBody(request);
  if (body.errorStatus) {
    return jsonResponse(body.errorStatus, { ok: false, error: body.error });
  }

  const deviceId = readTrimmedString(body.data.deviceId, 128);
  const name = readTrimmedString(body.data.name, 120);
  const platform = readTrimmedString(body.data.platform, 64);
  const appVersion = readTrimmedString(body.data.appVersion, 64, { required: false });
  const relayHostId = readTrimmedString(body.data.relayHostId, 128, { required: false });
  const relayUrl = readOptionalUrl(body.data.relayUrl);
  const relayPin = readOptionalRelayPin(body.data.relayPin);
  const directOrigin = readOptionalUrl(body.data.directOrigin, { originOnly: true });
  const hostPublicKey = readOptionalHostPublicKey(body.data.hostPublicKey);
  const shareFingerprint = readShareFingerprint(body.data.shareFingerprint);
  const reachability = readReachability(body.data.reachability);
  const shareableRaw = body.data.shareable;

  if (
    !deviceId.ok ||
    !name.ok ||
    !platform.ok ||
    !appVersion.ok ||
    !relayHostId.ok ||
    !relayUrl.ok ||
    !relayPin.ok ||
    !directOrigin.ok ||
    !hostPublicKey.ok ||
    !shareFingerprint.ok ||
    !reachability.ok ||
    (shareableRaw !== undefined && typeof shareableRaw !== "boolean")
  ) {
    return jsonResponse(400, { ok: false, error: "invalid_device_payload" });
  }

  const shareableInt = shareableRaw === false ? 0 : 1;
  const boundSessionId = typeof sessionId === "string" && sessionId.length > 0 ? sessionId : null;
  const cleanupCutoff = nowMs - EXPIRED_CLEANUP_GRACE_MS;

  await db.batch([
    db
      .prepare(
        `INSERT INTO account_devices
          (user_id, device_id, name, platform, app_version, relay_host_id, relay_url, relay_pin, direct_origin, host_public_key, shareable, share_fingerprint, reachability, session_id, last_seen_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (user_id, device_id) DO UPDATE SET
           name = excluded.name,
           platform = excluded.platform,
           app_version = excluded.app_version,
           relay_host_id = excluded.relay_host_id,
           relay_url = excluded.relay_url,
           relay_pin = excluded.relay_pin,
           direct_origin = excluded.direct_origin,
           host_public_key = excluded.host_public_key,
           shareable = excluded.shareable,
           share_fingerprint = excluded.share_fingerprint,
           reachability = excluded.reachability,
           session_id = COALESCE(excluded.session_id, account_devices.session_id),
           last_seen_at = excluded.last_seen_at,
           updated_at = excluded.updated_at`,
      )
      .bind(
        userId,
        deviceId.value,
        name.value,
        platform.value,
        appVersion.value,
        relayHostId.value,
        relayUrl.value,
        relayPin.value,
        directOrigin.value,
        hostPublicKey.value,
        shareableInt,
        shareFingerprint.value,
        reachability.value,
        boundSessionId,
        nowMs,
        nowMs,
      ),
    db.prepare("DELETE FROM device_pair_requests WHERE expires_at <= ?").bind(cleanupCutoff),
  ]);

  const { results } = await db
    .prepare(
      `SELECT * FROM device_pair_requests
       WHERE user_id = ? AND to_device_id = ? AND status IN ('pending', 'verifying') AND expires_at > ?
       ORDER BY created_at DESC`,
    )
    .bind(userId, deviceId.value, nowMs)
    .all();

  const incomingRequests = Array.isArray(results)
    ? results.map((row) => formatPairRequestView(row, nowMs))
    : [];

  return jsonResponse(200, {
    serverTime: nowMs,
    incomingRequests,
  });
}

async function handleListDevices({ db, userId, nowMs }) {
  const { results } = await db
    .prepare(
      `SELECT user_id, device_id, name, platform, app_version, relay_host_id,
              relay_url, relay_pin, direct_origin, host_public_key,
              shareable, share_fingerprint, reachability, last_seen_at, updated_at
       FROM account_devices
       WHERE user_id = ?
       ORDER BY updated_at DESC, device_id ASC`,
    )
    .bind(userId)
    .all();

  const devices = Array.isArray(results) ? results.map((row) => formatDeviceView(row, nowMs)) : [];
  return jsonResponse(200, {
    serverTime: nowMs,
    devices,
  });
}

async function handleIssueConnectTicket({
  request,
  db,
  userId,
  sessionId,
  deviceId,
  issuer,
  keyInfo,
  nowMs,
}) {
  if (!keyInfo) {
    return jsonResponse(503, { ok: false, error: "signing_key_not_configured" });
  }
  const body = await readJsonBody(request);
  if (body.errorStatus) {
    return jsonResponse(body.errorStatus, { ok: false, error: body.error });
  }

  const clientDeviceId = readTrimmedString(body.data.clientDeviceId, 128);
  const clientName = readTrimmedString(body.data.clientName, 120, { required: false });
  const clientPlatform = readTrimmedString(body.data.clientPlatform, 64, { required: false });
  if (!clientDeviceId.ok || !clientName.ok || !clientPlatform.ok) {
    return jsonResponse(400, { ok: false, error: "invalid_connect_ticket_payload" });
  }

  const targetDevice = await db
    .prepare("SELECT device_id FROM account_devices WHERE user_id = ? AND device_id = ?")
    .bind(userId, deviceId)
    .first();
  if (!targetDevice) {
    return jsonResponse(404, { ok: false, error: "device_not_found" });
  }

  const iat = Math.floor(nowMs / 1000);
  const exp = iat + CONNECT_TICKET_TTL_SEC;
  const claims = {
    iss: issuer,
    aud: CONNECT_TICKET_AUD,
    sub: userId,
    ...(typeof sessionId === "string" && sessionId.length > 0 ? { sid: sessionId } : {}),
    fromDid: clientDeviceId.value,
    toDid: deviceId,
    jti: `ctk_${randomHex(8)}`,
    iat,
    exp,
  };

  const ticket = await signEd25519Jwt(claims, keyInfo);
  return jsonResponse(200, {
    ticket,
    expiresAt: exp * 1000,
    targetDeviceId: deviceId,
  });
}

function rejectDevicePairRequestsStatement(db, userId, deviceId, nowMs) {
  return db
    .prepare(
      `UPDATE device_pair_requests
       SET status = 'rejected',
           responder_ciphertext = NULL,
           initiator_ciphertext = NULL,
           updated_at = ?
       WHERE user_id = ?
         AND (from_device_id = ? OR to_device_id = ?)
         AND status IN ('pending', 'verifying', 'approved')`,
    )
    .bind(nowMs, userId, deviceId, deviceId);
}

async function handleDeleteDevice({ db, userId, deviceId, nowMs }) {
  await db.batch([
    db
      .prepare("DELETE FROM account_devices WHERE user_id = ? AND device_id = ?")
      .bind(userId, deviceId),
    rejectDevicePairRequestsStatement(db, userId, deviceId, nowMs),
  ]);

  return jsonResponse(200, { ok: true });
}

async function handleRevokeDevice({ db, userId, deviceId, nowMs }) {
  const row = await db
    .prepare("SELECT session_id FROM account_devices WHERE user_id = ? AND device_id = ?")
    .bind(userId, deviceId)
    .first();
  if (!row) {
    return jsonResponse(404, { ok: false, error: "device_not_found" });
  }

  const hasSession = typeof row.session_id === "string" && row.session_id.length > 0;
  const statements = [];
  if (hasSession) {
    statements.push(
      db
        .prepare(
          `UPDATE refresh_sessions
           SET revoked_at = COALESCE(revoked_at, ?)
           WHERE id = ? AND user_id = ?`,
        )
        .bind(nowMs, row.session_id, userId),
    );
  }
  statements.push(
    db
      .prepare("DELETE FROM account_devices WHERE user_id = ? AND device_id = ?")
      .bind(userId, deviceId),
    rejectDevicePairRequestsStatement(db, userId, deviceId, nowMs),
  );

  await db.batch(statements);
  return jsonResponse(200, { ok: true, revokedSession: hasSession });
}

async function handleCreatePairRequest({ request, db, userId, nowMs }) {
  const body = await readJsonBody(request);
  if (body.errorStatus) {
    return jsonResponse(body.errorStatus, { ok: false, error: body.error });
  }

  const fromDeviceId = readTrimmedString(body.data.fromDeviceId, 128);
  const fromName = readTrimmedString(body.data.fromName, 120);
  const fromPlatform = readTrimmedString(body.data.fromPlatform, 64);
  const toDeviceId = readTrimmedString(body.data.toDeviceId, 128);
  const initiatorPubKey = body.data.initiatorPubKey;

  if (!fromDeviceId.ok || !fromName.ok || !fromPlatform.ok || !toDeviceId.ok) {
    return jsonResponse(400, { ok: false, error: "invalid_pair_request_payload" });
  }
  if (fromDeviceId.value === toDeviceId.value) {
    return jsonResponse(400, { ok: false, error: "cannot_pair_self" });
  }
  if (!isValidPubKey(initiatorPubKey)) {
    return jsonResponse(400, { ok: false, error: "invalid_public_key" });
  }

  const targetDevice = await db
    .prepare("SELECT device_id FROM account_devices WHERE user_id = ? AND device_id = ?")
    .bind(userId, toDeviceId.value)
    .first();
  if (!targetDevice) {
    return jsonResponse(404, { ok: false, error: "target_device_not_found" });
  }

  const id = crypto.randomUUID();
  const expiresAt = nowMs + PAIR_REQUEST_TTL_MS;

  await db.batch([
    db
      .prepare(
        `UPDATE device_pair_requests
         SET status = 'rejected',
             responder_ciphertext = NULL,
             initiator_ciphertext = NULL,
             updated_at = ?
         WHERE user_id = ?
           AND from_device_id = ?
           AND to_device_id = ?
           AND status IN ('pending', 'verifying', 'approved')`,
      )
      .bind(nowMs, userId, fromDeviceId.value, toDeviceId.value),
    db
      .prepare(
        `INSERT INTO device_pair_requests
          (id, user_id, from_device_id, from_name, from_platform, to_device_id, status,
           initiator_pub_key, responder_pub_key, responder_ciphertext, initiator_ciphertext,
           initiator_share_unavailable, created_at, updated_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, NULL, NULL, NULL, 0, ?, ?, ?)`,
      )
      .bind(
        id,
        userId,
        fromDeviceId.value,
        fromName.value,
        fromPlatform.value,
        toDeviceId.value,
        initiatorPubKey,
        nowMs,
        nowMs,
        expiresAt,
      ),
  ]);

  const created = await getPairRequestForUser(db, id, userId);
  return jsonResponse(201, formatPairRequestView(created, nowMs));
}

async function handleIncomingPairRequests({ url, db, userId, nowMs }) {
  const deviceId = readTrimmedString(url.searchParams.get("deviceId"), 128);
  if (!deviceId.ok) {
    return jsonResponse(400, { ok: false, error: "invalid_device_id" });
  }

  const { results } = await db
    .prepare(
      `SELECT * FROM device_pair_requests
       WHERE user_id = ?
         AND to_device_id = ?
         AND expires_at > ?
         AND status IN ('pending', 'verifying', 'approved', 'completed')
       ORDER BY created_at DESC`,
    )
    .bind(userId, deviceId.value, nowMs)
    .all();

  const requests = Array.isArray(results)
    ? results.map((row) => formatPairRequestView(row, nowMs))
    : [];
  return jsonResponse(200, { requests });
}

async function handleGetPairRequest({ db, userId, id, nowMs }) {
  const row = await getPairRequestForUser(db, id, userId);
  if (!row) {
    return jsonResponse(404, { ok: false, error: "pair_request_not_found" });
  }
  return jsonResponse(200, formatPairRequestView(row, nowMs));
}

async function handleHelloPairRequest({ request, db, userId, id, nowMs }) {
  const body = await readJsonBody(request);
  if (body.errorStatus) {
    return jsonResponse(body.errorStatus, { ok: false, error: body.error });
  }

  const deviceId = readTrimmedString(body.data.deviceId, 128);
  const responderPubKey = body.data.responderPubKey;
  if (!deviceId.ok) {
    return jsonResponse(400, { ok: false, error: "invalid_device_id" });
  }
  if (!isValidPubKey(responderPubKey)) {
    return jsonResponse(400, { ok: false, error: "invalid_public_key" });
  }

  const row = await getPairRequestForUser(db, id, userId);
  if (!row) {
    return jsonResponse(404, { ok: false, error: "pair_request_not_found" });
  }
  if (row.to_device_id !== deviceId.value) {
    return jsonResponse(403, { ok: false, error: "forbidden_device" });
  }
  if (Number(row.expires_at) <= nowMs) {
    return jsonResponse(409, { ok: false, error: "pair_request_expired" });
  }
  if (row.status === "verifying" && row.responder_pub_key === responderPubKey) {
    return jsonResponse(200, formatPairRequestView(row, nowMs));
  }
  if (row.status !== "pending") {
    return jsonResponse(409, { ok: false, error: "invalid_pair_request_state" });
  }

  const res = await db
    .prepare(
      `UPDATE device_pair_requests
       SET status = 'verifying', responder_pub_key = ?, updated_at = ?
       WHERE id = ? AND user_id = ? AND to_device_id = ? AND status = 'pending' AND expires_at > ?`,
    )
    .bind(responderPubKey, nowMs, id, userId, deviceId.value, nowMs)
    .run();

  const updated = await getPairRequestForUser(db, id, userId);
  if ((res?.meta?.changes ?? 0) !== 1) {
    if (
      updated &&
      updated.status === "verifying" &&
      updated.responder_pub_key === responderPubKey &&
      Number(updated.expires_at) > nowMs
    ) {
      return jsonResponse(200, formatPairRequestView(updated, nowMs));
    }
    return jsonResponse(409, { ok: false, error: "invalid_pair_request_state" });
  }

  return jsonResponse(200, formatPairRequestView(updated, nowMs));
}

async function handleApprovePairRequest({ request, db, userId, id, nowMs }) {
  const body = await readJsonBody(request, MAX_CIPHERTEXT_JSON_BYTES);
  if (body.errorStatus) {
    return jsonResponse(body.errorStatus, { ok: false, error: body.error });
  }

  const deviceId = readTrimmedString(body.data.deviceId, 128);
  if (!deviceId.ok) {
    return jsonResponse(400, { ok: false, error: "invalid_device_id" });
  }
  const ciphertextCheck = validateCiphertext(body.data.responderCiphertext);
  if (!ciphertextCheck.ok) {
    return jsonResponse(ciphertextCheck.status, { ok: false, error: ciphertextCheck.error });
  }

  const row = await getPairRequestForUser(db, id, userId);
  if (!row) {
    return jsonResponse(404, { ok: false, error: "pair_request_not_found" });
  }
  if (row.to_device_id !== deviceId.value) {
    return jsonResponse(403, { ok: false, error: "forbidden_device" });
  }
  if (Number(row.expires_at) <= nowMs) {
    return jsonResponse(409, { ok: false, error: "pair_request_expired" });
  }
  if (row.status !== "verifying") {
    return jsonResponse(409, { ok: false, error: "invalid_pair_request_state" });
  }

  const nextExpiresAt = Math.max(Number(row.expires_at), nowMs + PAIR_COMPLETED_EXTENSION_MS);
  const res = await db
    .prepare(
      `UPDATE device_pair_requests
       SET status = 'approved',
           responder_ciphertext = ?,
           updated_at = ?,
           expires_at = ?
       WHERE id = ? AND user_id = ? AND to_device_id = ? AND status = 'verifying' AND expires_at > ?`,
    )
    .bind(ciphertextCheck.value, nowMs, nextExpiresAt, id, userId, deviceId.value, nowMs)
    .run();

  if ((res?.meta?.changes ?? 0) !== 1) {
    return jsonResponse(409, { ok: false, error: "invalid_pair_request_state" });
  }

  const updated = await getPairRequestForUser(db, id, userId);
  return jsonResponse(200, formatPairRequestView(updated, nowMs));
}

async function handleFinalizePairRequest({ request, db, userId, id, nowMs }) {
  const body = await readJsonBody(request, MAX_CIPHERTEXT_JSON_BYTES);
  if (body.errorStatus) {
    return jsonResponse(body.errorStatus, { ok: false, error: body.error });
  }

  const deviceId = readTrimmedString(body.data.deviceId, 128);
  if (!deviceId.ok) {
    return jsonResponse(400, { ok: false, error: "invalid_device_id" });
  }

  const shareUnavailableRaw = body.data.initiatorShareUnavailable;
  if (shareUnavailableRaw !== undefined && typeof shareUnavailableRaw !== "boolean") {
    return jsonResponse(400, { ok: false, error: "invalid_initiator_share" });
  }
  const shareUnavailable = shareUnavailableRaw === true;

  let initiatorCiphertext = null;
  if (body.data.initiatorCiphertext !== undefined && body.data.initiatorCiphertext !== null) {
    const ciphertextCheck = validateCiphertext(body.data.initiatorCiphertext);
    if (!ciphertextCheck.ok) {
      return jsonResponse(ciphertextCheck.status, { ok: false, error: ciphertextCheck.error });
    }
    initiatorCiphertext = ciphertextCheck.value;
  }

  const hasCiphertext = initiatorCiphertext !== null;
  if (hasCiphertext === shareUnavailable) {
    return jsonResponse(400, { ok: false, error: "invalid_initiator_share" });
  }

  const row = await getPairRequestForUser(db, id, userId);
  if (!row) {
    return jsonResponse(404, { ok: false, error: "pair_request_not_found" });
  }
  if (row.from_device_id !== deviceId.value) {
    return jsonResponse(403, { ok: false, error: "forbidden_device" });
  }
  if (Number(row.expires_at) <= nowMs) {
    return jsonResponse(409, { ok: false, error: "pair_request_expired" });
  }
  if (row.status !== "approved") {
    return jsonResponse(409, { ok: false, error: "invalid_pair_request_state" });
  }

  const nextExpiresAt = Math.max(Number(row.expires_at), nowMs + PAIR_COMPLETED_EXTENSION_MS);
  const res = await db
    .prepare(
      `UPDATE device_pair_requests
       SET status = 'completed',
           responder_ciphertext = NULL,
           initiator_ciphertext = ?,
           initiator_share_unavailable = ?,
           updated_at = ?,
           expires_at = ?
       WHERE id = ? AND user_id = ? AND from_device_id = ? AND status = 'approved' AND expires_at > ?`,
    )
    .bind(
      shareUnavailable ? null : initiatorCiphertext,
      shareUnavailable ? 1 : 0,
      nowMs,
      nextExpiresAt,
      id,
      userId,
      deviceId.value,
      nowMs,
    )
    .run();

  if ((res?.meta?.changes ?? 0) !== 1) {
    return jsonResponse(409, { ok: false, error: "invalid_pair_request_state" });
  }

  const updated = await getPairRequestForUser(db, id, userId);
  return jsonResponse(200, formatPairRequestView(updated, nowMs));
}

async function handleRejectPairRequest({ request, db, userId, id, nowMs }) {
  const body = await readJsonBody(request);
  if (body.errorStatus) {
    return jsonResponse(body.errorStatus, { ok: false, error: body.error });
  }

  const deviceId = readTrimmedString(body.data.deviceId, 128);
  if (!deviceId.ok) {
    return jsonResponse(400, { ok: false, error: "invalid_device_id" });
  }

  const row = await getPairRequestForUser(db, id, userId);
  if (!row) {
    return jsonResponse(404, { ok: false, error: "pair_request_not_found" });
  }
  if (deviceId.value !== row.from_device_id && deviceId.value !== row.to_device_id) {
    return jsonResponse(403, { ok: false, error: "forbidden_device" });
  }

  await db
    .prepare(
      `UPDATE device_pair_requests
       SET status = 'rejected',
           responder_ciphertext = NULL,
           initiator_ciphertext = NULL,
           updated_at = ?
       WHERE id = ? AND user_id = ?`,
    )
    .bind(nowMs, id, userId)
    .run();

  const updated = await getPairRequestForUser(db, id, userId);
  return jsonResponse(200, formatPairRequestView(updated, nowMs));
}

async function handleDeletePairRequest({ db, userId, id }) {
  const res = await db
    .prepare("DELETE FROM device_pair_requests WHERE id = ? AND user_id = ?")
    .bind(id, userId)
    .run();
  if ((res?.meta?.changes ?? 0) === 0) {
    return jsonResponse(404, { ok: false, error: "pair_request_not_found" });
  }
  return jsonResponse(200, { ok: true });
}

export async function handleDevicesRoute({
  request,
  url,
  pathname,
  db,
  userId,
  sessionId = null,
  issuer = "https://account.chost.dev",
  keyInfo = null,
  nowMs,
}) {
  if (pathname === "/v1/devices") {
    if (request.method !== "GET") {
      return jsonResponse(405, { ok: false, error: "method_not_allowed" }, { allow: "GET" });
    }
    return handleListDevices({ db, userId, nowMs });
  }

  if (pathname === "/v1/devices/heartbeat") {
    if (request.method !== "PUT") {
      return jsonResponse(405, { ok: false, error: "method_not_allowed" }, { allow: "PUT" });
    }
    return handleHeartbeat({ request, db, userId, sessionId, nowMs });
  }

  if (pathname === "/v1/devices/pair-requests") {
    if (request.method !== "POST") {
      return jsonResponse(405, { ok: false, error: "method_not_allowed" }, { allow: "POST" });
    }
    return handleCreatePairRequest({ request, db, userId, nowMs });
  }

  if (pathname === "/v1/devices/pair-requests/incoming") {
    if (request.method !== "GET") {
      return jsonResponse(405, { ok: false, error: "method_not_allowed" }, { allow: "GET" });
    }
    return handleIncomingPairRequests({ url, db, userId, nowMs });
  }

  const pairActionMatch =
    /^\/v1\/devices\/pair-requests\/([^/]+)\/(hello|approve|finalize|reject)$/.exec(pathname);
  if (pairActionMatch) {
    if (request.method !== "POST") {
      return jsonResponse(405, { ok: false, error: "method_not_allowed" }, { allow: "POST" });
    }
    const id = decodePathSegment(pairActionMatch[1]);
    if (!id || id.length > 128) {
      return jsonResponse(400, { ok: false, error: "invalid_pair_request_id" });
    }
    const action = pairActionMatch[2];
    if (action === "hello") return handleHelloPairRequest({ request, db, userId, id, nowMs });
    if (action === "approve") return handleApprovePairRequest({ request, db, userId, id, nowMs });
    if (action === "finalize") return handleFinalizePairRequest({ request, db, userId, id, nowMs });
    return handleRejectPairRequest({ request, db, userId, id, nowMs });
  }

  const pairIdMatch = /^\/v1\/devices\/pair-requests\/([^/]+)$/.exec(pathname);
  if (pairIdMatch) {
    const id = decodePathSegment(pairIdMatch[1]);
    if (!id || id.length > 128) {
      return jsonResponse(400, { ok: false, error: "invalid_pair_request_id" });
    }
    if (request.method === "GET") {
      return handleGetPairRequest({ db, userId, id, nowMs });
    }
    if (request.method === "DELETE") {
      return handleDeletePairRequest({ db, userId, id });
    }
    return jsonResponse(405, { ok: false, error: "method_not_allowed" }, { allow: "GET, DELETE" });
  }

  const deviceConnectTicketMatch = /^\/v1\/devices\/([^/]+)\/connect-ticket$/.exec(pathname);
  if (deviceConnectTicketMatch) {
    if (request.method !== "POST") {
      return jsonResponse(405, { ok: false, error: "method_not_allowed" }, { allow: "POST" });
    }
    const deviceId = decodePathSegment(deviceConnectTicketMatch[1]);
    if (!deviceId || deviceId.length > 128) {
      return jsonResponse(400, { ok: false, error: "invalid_device_id" });
    }
    return handleIssueConnectTicket({
      request,
      db,
      userId,
      sessionId,
      deviceId,
      issuer,
      keyInfo,
      nowMs,
    });
  }

  const deviceRevokeMatch = /^\/v1\/devices\/([^/]+)\/revoke$/.exec(pathname);
  if (deviceRevokeMatch) {
    if (request.method !== "POST") {
      return jsonResponse(405, { ok: false, error: "method_not_allowed" }, { allow: "POST" });
    }
    const deviceId = decodePathSegment(deviceRevokeMatch[1]);
    if (!deviceId || deviceId.length > 128) {
      return jsonResponse(400, { ok: false, error: "invalid_device_id" });
    }
    return handleRevokeDevice({ db, userId, deviceId, nowMs });
  }

  const deviceIdMatch = /^\/v1\/devices\/([^/]+)$/.exec(pathname);
  if (deviceIdMatch) {
    if (request.method !== "DELETE") {
      return jsonResponse(405, { ok: false, error: "method_not_allowed" }, { allow: "DELETE" });
    }
    const deviceId = decodePathSegment(deviceIdMatch[1]);
    if (!deviceId || deviceId.length > 128) {
      return jsonResponse(400, { ok: false, error: "invalid_device_id" });
    }
    return handleDeleteDevice({ db, userId, deviceId, nowMs });
  }

  return null;
}
