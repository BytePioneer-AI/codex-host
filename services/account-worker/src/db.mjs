import {
  constantTimeEqual,
  randomBase64Url,
  randomBytes,
  randomHex,
  sha256Hex,
} from "./crypto.mjs";

const USER_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

export const DEFAULT_REFRESH_TTL_MS = 90 * 24 * 60 * 60 * 1000;
export const REFRESH_ROTATION_GRACE_MS = 20_000;
export const EXPIRED_REFRESH_CLEANUP_AGE_MS = 7 * 24 * 60 * 60 * 1000;
export const CLEANUP_BATCH_LIMIT = 50;
export const DEFAULT_DEVICE_EXPIRES_SEC = 600;
export const DEFAULT_DEVICE_INTERVAL_SEC = 5;

export function normalizeUserCode(raw) {
  if (typeof raw !== "string") return "";
  const cleaned = raw.toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (cleaned.length !== 8) return "";
  return `${cleaned.slice(0, 4)}-${cleaned.slice(4, 8)}`;
}

function generateFriendlyUserCode() {
  const bytes = randomBytes(8);
  let out = "";
  for (let i = 0; i < 8; i += 1) {
    out += USER_CODE_ALPHABET[bytes[i] % USER_CODE_ALPHABET.length];
    if (i === 3) out += "-";
  }
  return out;
}

export async function upsertOAuthUser(
  db,
  { provider, providerSub, displayName, avatarUrl = null, email = null, nowMs },
) {
  const existing = await db
    .prepare("SELECT user_id FROM oauth_identities WHERE provider = ? AND provider_sub = ?")
    .bind(provider, providerSub)
    .first();

  const safeName = (displayName || email || `${provider} user`).trim().slice(0, 120);
  const safeAvatar = avatarUrl ? String(avatarUrl).slice(0, 512) : null;
  const safeEmail = email ? String(email).trim().slice(0, 254) : null;

  if (existing?.user_id) {
    await db.batch([
      db
        .prepare(
          `UPDATE users
           SET display_name = COALESCE(NULLIF(?, ''), display_name),
               avatar_url = COALESCE(?, avatar_url),
               email = COALESCE(?, email),
               updated_at = ?
           WHERE id = ?`,
        )
        .bind(safeName, safeAvatar, safeEmail, nowMs, existing.user_id),
      db
        .prepare(
          `UPDATE oauth_identities
           SET email = COALESCE(?, email)
           WHERE provider = ? AND provider_sub = ?`,
        )
        .bind(safeEmail, provider, providerSub),
    ]);
    return existing.user_id;
  }

  const userId = `usr_${randomHex(12)}`;
  await db.batch([
    db
      .prepare(
        `INSERT INTO users (id, display_name, avatar_url, email, tier, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'free', ?, ?)`,
      )
      .bind(userId, safeName, safeAvatar, safeEmail, nowMs, nowMs),
    db
      .prepare(
        `INSERT INTO oauth_identities (provider, provider_sub, user_id, email, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .bind(provider, providerSub, userId, safeEmail, nowMs),
  ]);
  return userId;
}

export async function getUserWithProviders(db, userId) {
  const user = await db
    .prepare(
      "SELECT id, display_name, avatar_url, email, tier, created_at, updated_at, disabled_at, web_session_version FROM users WHERE id = ?",
    )
    .bind(userId)
    .first();
  if (!user) return null;

  const { results } = await db
    .prepare("SELECT provider FROM oauth_identities WHERE user_id = ? ORDER BY created_at ASC")
    .bind(userId)
    .all();

  return {
    id: user.id,
    displayName: user.display_name,
    avatarUrl: user.avatar_url ?? null,
    email: user.email ?? null,
    tier: user.tier || "free",
    createdAt: Number(user.created_at ?? 0),
    updatedAt: Number(user.updated_at ?? 0),
    disabledAt:
      user.disabled_at !== null && user.disabled_at !== undefined ? Number(user.disabled_at) : null,
    webSessionVersion: Number(user.web_session_version ?? 0),
    providers: Array.isArray(results) ? results.map((r) => r.provider) : [],
  };
}

export function isUserDisabled(user) {
  return Boolean(user && user.disabledAt !== null && user.disabledAt !== undefined);
}

export function toPublicUser(user) {
  if (!user) return null;
  return {
    id: user.id,
    displayName: user.displayName,
    avatarUrl: user.avatarUrl ?? null,
    email: user.email ?? null,
    tier: user.tier || "free",
    providers: Array.isArray(user.providers) ? user.providers : [],
  };
}

export async function getUserSyncUsage(db, userId) {
  const stats = await getUserSyncStats(db, userId);
  return stats.usedBytes;
}

export async function getUserSyncStats(db, userId) {
  const row = await db
    .prepare(
      "SELECT COALESCE(SUM(size_bytes), 0) AS used_bytes, COUNT(*) AS object_count FROM sync_metadata WHERE user_id = ?",
    )
    .bind(userId)
    .first();
  return {
    usedBytes: Number(row?.used_bytes ?? 0),
    objectCount: Number(row?.object_count ?? 0),
  };
}

export async function cleanupExpiredDeviceCodes(db, nowMs, limit = CLEANUP_BATCH_LIMIT) {
  await db
    .prepare(
      `DELETE FROM device_codes
       WHERE device_code_hash IN (
         SELECT device_code_hash FROM device_codes
         WHERE expires_at <= ?
         LIMIT ?
       )`,
    )
    .bind(nowMs, limit)
    .run();
}

export async function cleanupExpiredRefreshSessions(
  db,
  nowMs,
  { retentionMs = EXPIRED_REFRESH_CLEANUP_AGE_MS, limit = CLEANUP_BATCH_LIMIT } = {},
) {
  const cutoff = nowMs - retentionMs;
  await db
    .prepare(
      `DELETE FROM refresh_sessions
       WHERE id IN (
         SELECT id FROM refresh_sessions
         WHERE expires_at <= ? OR (revoked_at IS NOT NULL AND revoked_at <= ?)
         LIMIT ?
       )`,
    )
    .bind(cutoff, cutoff, limit)
    .run();
}

export async function createRefreshSession(
  db,
  { userId, clientKind, clientName, nowMs, ttlMs = DEFAULT_REFRESH_TTL_MS },
) {
  await cleanupExpiredRefreshSessions(db, nowMs);
  const sessionId = `rs_${randomHex(12)}`;
  const refreshToken = `${sessionId}.${randomBase64Url(32)}`;
  const tokenHash = await sha256Hex(refreshToken);
  const expiresAt = nowMs + ttlMs;

  await db
    .prepare(
      `INSERT INTO refresh_sessions
       (id, user_id, token_hash, client_kind, client_name, expires_at, created_at, last_used_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(sessionId, userId, tokenHash, clientKind, clientName, expiresAt, nowMs, nowMs)
    .run();

  return { sessionId, refreshToken, expiresAt };
}

function isWithinRotationGrace(row, incomingHash, nowMs, graceMs) {
  if (
    !row ||
    typeof row.prev_token_hash !== "string" ||
    row.prev_token_hash.length === 0 ||
    row.rotated_at === null ||
    row.rotated_at === undefined
  ) {
    return false;
  }
  if (!constantTimeEqual(row.prev_token_hash, incomingHash)) {
    return false;
  }
  const elapsed = nowMs - Number(row.rotated_at);
  return elapsed >= 0 && elapsed <= graceMs && nowMs < Number(row.expires_at);
}

export async function rotateRefreshSession(
  db,
  { refreshToken, nowMs, ttlMs = DEFAULT_REFRESH_TTL_MS, graceMs = REFRESH_ROTATION_GRACE_MS },
) {
  if (typeof refreshToken !== "string") {
    return { ok: false, error: "invalid_refresh_token", status: 401 };
  }
  const dotIdx = refreshToken.indexOf(".");
  if (dotIdx <= 0 || dotIdx === refreshToken.length - 1) {
    return { ok: false, error: "invalid_refresh_token", status: 401 };
  }
  const sessionId = refreshToken.slice(0, dotIdx);
  const row = await db
    .prepare(
      `SELECT id, user_id, token_hash, prev_token_hash, rotated_at, client_kind, client_name, expires_at, revoked_at
       FROM refresh_sessions WHERE id = ?`,
    )
    .bind(sessionId)
    .first();

  if (!row) {
    return { ok: false, error: "invalid_refresh_token", status: 401 };
  }

  const userRow = await db
    .prepare("SELECT disabled_at FROM users WHERE id = ?")
    .bind(row.user_id)
    .first();
  if (!userRow) {
    return { ok: false, error: "user_not_found", status: 401 };
  }
  if (userRow.disabled_at !== null && userRow.disabled_at !== undefined) {
    return { ok: false, error: "account_disabled", status: 403 };
  }

  if (row.revoked_at !== null && row.revoked_at !== undefined) {
    return { ok: false, error: "session_revoked", status: 401 };
  }

  const incomingHash = await sha256Hex(refreshToken);
  if (!constantTimeEqual(row.token_hash, incomingHash)) {
    if (isWithinRotationGrace(row, incomingHash, nowMs, graceMs)) {
      return { ok: false, error: "refresh_already_rotated", status: 409 };
    }
    await db.prepare("DELETE FROM refresh_sessions WHERE id = ?").bind(sessionId).run();
    return { ok: false, error: "refresh_token_reused", status: 401 };
  }

  if (nowMs >= Number(row.expires_at)) {
    await db.prepare("DELETE FROM refresh_sessions WHERE id = ?").bind(sessionId).run();
    return { ok: false, error: "refresh_token_expired", status: 401 };
  }

  const nextRefreshToken = `${sessionId}.${randomBase64Url(32)}`;
  const nextHash = await sha256Hex(nextRefreshToken);
  const nextExpiresAt = nowMs + ttlMs;

  const updateRes = await db
    .prepare(
      `UPDATE refresh_sessions
       SET prev_token_hash = ?, rotated_at = ?, token_hash = ?, expires_at = ?, last_used_at = ?
       WHERE id = ? AND token_hash = ? AND revoked_at IS NULL`,
    )
    .bind(incomingHash, nowMs, nextHash, nextExpiresAt, nowMs, sessionId, incomingHash)
    .run();

  if ((updateRes?.meta?.changes ?? 0) !== 1) {
    const latest = await db
      .prepare(
        "SELECT prev_token_hash, rotated_at, expires_at, revoked_at FROM refresh_sessions WHERE id = ?",
      )
      .bind(sessionId)
      .first();
    if (
      latest &&
      (latest.revoked_at === null || latest.revoked_at === undefined) &&
      isWithinRotationGrace(latest, incomingHash, nowMs, graceMs)
    ) {
      return { ok: false, error: "refresh_already_rotated", status: 409 };
    }
    await db.prepare("DELETE FROM refresh_sessions WHERE id = ?").bind(sessionId).run();
    return { ok: false, error: "refresh_token_reused", status: 401 };
  }

  return {
    ok: true,
    sessionId: row.id,
    userId: row.user_id,
    refreshToken: nextRefreshToken,
    clientKind: row.client_kind,
    clientName: row.client_name,
  };
}

export async function revokeRefreshSessionByToken(db, refreshToken) {
  if (typeof refreshToken !== "string" || !refreshToken) return;
  const tokenHash = await sha256Hex(refreshToken);
  await db.prepare("DELETE FROM refresh_sessions WHERE token_hash = ?").bind(tokenHash).run();
}

export async function revokeAllUserSessions(db, userId, nowMs = Date.now()) {
  await db.batch([
    db
      .prepare(
        `UPDATE users
         SET web_session_version = COALESCE(web_session_version, 0) + 1
         WHERE id = ?`,
      )
      .bind(userId),
    db
      .prepare(
        `UPDATE refresh_sessions
         SET revoked_at = COALESCE(revoked_at, ?)
         WHERE user_id = ?`,
      )
      .bind(nowMs, userId),
    db.prepare("DELETE FROM device_codes WHERE user_id = ?").bind(userId),
    db.prepare("DELETE FROM account_devices WHERE user_id = ?").bind(userId),
    db
      .prepare(
        `UPDATE device_pair_requests
         SET status = 'rejected',
             responder_ciphertext = NULL,
             initiator_ciphertext = NULL,
             updated_at = ?
         WHERE user_id = ?
           AND status IN ('pending', 'verifying', 'approved')`,
      )
      .bind(nowMs, userId),
  ]);
}

export async function revokeUserDeviceOrSession(
  db,
  { userId, deviceId = null, sessionId = null, nowMs },
) {
  if (deviceId) {
    const row = await db
      .prepare("SELECT session_id FROM account_devices WHERE user_id = ? AND device_id = ?")
      .bind(userId, deviceId)
      .first();
    if (!row) return { ok: false, reason: "device_not_found" };
    const boundSessionId =
      typeof row.session_id === "string" && row.session_id.length > 0 ? row.session_id : null;
    const statements = [];
    if (boundSessionId) {
      statements.push(
        db
          .prepare(
            `UPDATE refresh_sessions
             SET revoked_at = COALESCE(revoked_at, ?)
             WHERE id = ? AND user_id = ?`,
          )
          .bind(nowMs, boundSessionId, userId),
      );
    }
    statements.push(
      db
        .prepare("DELETE FROM account_devices WHERE user_id = ? AND device_id = ?")
        .bind(userId, deviceId),
      db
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
        .bind(nowMs, userId, deviceId, deviceId),
    );
    await db.batch(statements);
    return { ok: true, revokedSession: Boolean(boundSessionId) };
  }

  if (sessionId) {
    const row = await db
      .prepare("SELECT id FROM refresh_sessions WHERE id = ? AND user_id = ?")
      .bind(sessionId, userId)
      .first();
    if (!row) return { ok: false, reason: "session_not_found" };
    await db.batch([
      db
        .prepare(
          `UPDATE refresh_sessions
           SET revoked_at = COALESCE(revoked_at, ?)
           WHERE id = ? AND user_id = ?`,
        )
        .bind(nowMs, sessionId, userId),
      db
        .prepare("DELETE FROM account_devices WHERE user_id = ? AND session_id = ?")
        .bind(userId, sessionId),
    ]);
    return { ok: true, revokedSession: true };
  }

  return { ok: false, reason: "missing_target" };
}

export async function clearUserSyncData(db, bucket, userId) {
  const prefix = `users/${userId}/`;
  const keysToDelete = new Set();

  if (bucket) {
    let cursor;
    do {
      const listed = await bucket.list(cursor ? { prefix, cursor } : { prefix });
      if (Array.isArray(listed?.objects)) {
        for (const obj of listed.objects) {
          if (obj?.key) keysToDelete.add(obj.key);
        }
      }
      cursor = listed?.truncated ? listed.cursor : undefined;
    } while (cursor);
  }

  const metaRows = await db
    .prepare("SELECT object_key FROM sync_metadata WHERE user_id = ?")
    .bind(userId)
    .all();
  if (Array.isArray(metaRows?.results)) {
    for (const row of metaRows.results) {
      if (row?.object_key) keysToDelete.add(`${prefix}${row.object_key}`);
    }
  }

  if (bucket && keysToDelete.size > 0) {
    const allKeys = [...keysToDelete];
    for (let i = 0; i < allKeys.length; i += 500) {
      await bucket.delete(allKeys.slice(i, i + 500));
    }
  }

  await db.prepare("DELETE FROM sync_metadata WHERE user_id = ?").bind(userId).run();
  return { deletedObjects: keysToDelete.size };
}

export async function createDeviceCode(
  db,
  {
    clientKind,
    clientName,
    nowMs,
    expiresInSec = DEFAULT_DEVICE_EXPIRES_SEC,
    intervalSec = DEFAULT_DEVICE_INTERVAL_SEC,
  },
) {
  await cleanupExpiredDeviceCodes(db, nowMs);
  const deviceCode = randomBase64Url(32);
  const deviceCodeHash = await sha256Hex(deviceCode);
  const expiresAt = nowMs + expiresInSec * 1000;

  for (let attempt = 0; attempt < 5; attempt += 1) {
    const userCode = generateFriendlyUserCode();
    try {
      await db
        .prepare(
          `INSERT INTO device_codes
           (device_code_hash, user_code, client_kind, client_name, status, user_id, expires_at, interval_sec, created_at)
           VALUES (?, ?, ?, ?, 'pending', NULL, ?, ?, ?)`,
        )
        .bind(deviceCodeHash, userCode, clientKind, clientName, expiresAt, intervalSec, nowMs)
        .run();
      return {
        deviceCode,
        deviceCodeHash,
        userCode,
        expiresIn: expiresInSec,
        interval: intervalSec,
      };
    } catch (err) {
      if (attempt === 4) throw err;
    }
  }
  throw new Error("Failed to allocate unique user code");
}

export async function getDeviceCodeByHash(db, deviceCodeHash) {
  return db
    .prepare(
      `SELECT device_code_hash, user_code, client_kind, client_name, status, user_id, expires_at, interval_sec, created_at
       FROM device_codes WHERE device_code_hash = ?`,
    )
    .bind(deviceCodeHash)
    .first();
}

export async function getDeviceCodeByUserCode(db, rawUserCode) {
  const userCode = normalizeUserCode(rawUserCode);
  if (!userCode) return null;
  return db
    .prepare(
      `SELECT device_code_hash, user_code, client_kind, client_name, status, user_id, expires_at, interval_sec, created_at
       FROM device_codes WHERE user_code = ?`,
    )
    .bind(userCode)
    .first();
}

export async function updateDeviceCodeInterval(db, deviceCodeHash, intervalSec) {
  await db
    .prepare("UPDATE device_codes SET interval_sec = ? WHERE device_code_hash = ?")
    .bind(intervalSec, deviceCodeHash)
    .run();
}

export async function approveOrDenyDeviceCode(db, { userCode, userId, action, nowMs }) {
  const normalized = normalizeUserCode(userCode);
  if (!normalized) return { ok: false, reason: "invalid_code" };

  const row = await getDeviceCodeByUserCode(db, normalized);
  if (!row) return { ok: false, reason: "not_found" };
  if (nowMs >= Number(row.expires_at)) return { ok: false, reason: "expired" };
  if (row.status !== "pending") return { ok: false, reason: "already_decided" };

  const nextStatus = action === "deny" ? "denied" : "approved";
  const res = await db
    .prepare(
      `UPDATE device_codes
       SET status = ?, user_id = ?
       WHERE device_code_hash = ? AND status = 'pending' AND expires_at > ?`,
    )
    .bind(nextStatus, nextStatus === "approved" ? userId : null, row.device_code_hash, nowMs)
    .run();

  if ((res?.meta?.changes ?? 0) !== 1) {
    return { ok: false, reason: "already_decided" };
  }
  return { ok: true, status: nextStatus, clientName: row.client_name, userCode: normalized };
}

export async function consumeApprovedDeviceCode(db, deviceCodeHash) {
  const res = await db
    .prepare(
      "UPDATE device_codes SET status = 'consumed' WHERE device_code_hash = ? AND status = 'approved'",
    )
    .bind(deviceCodeHash)
    .run();
  return (res?.meta?.changes ?? 0) === 1;
}

export async function deleteUserCascade(db, bucket, userId) {
  await clearUserSyncData(db, bucket, userId);

  await db.batch([
    db.prepare("DELETE FROM sync_metadata WHERE user_id = ?").bind(userId),
    db.prepare("DELETE FROM refresh_sessions WHERE user_id = ?").bind(userId),
    db.prepare("DELETE FROM oauth_identities WHERE user_id = ?").bind(userId),
    db.prepare("DELETE FROM device_codes WHERE user_id = ?").bind(userId),
    db.prepare("DELETE FROM device_pair_requests WHERE user_id = ?").bind(userId),
    db.prepare("DELETE FROM account_devices WHERE user_id = ?").bind(userId),
    db.prepare("DELETE FROM users WHERE id = ?").bind(userId),
  ]);
}
