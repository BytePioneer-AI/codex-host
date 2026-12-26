import { randomHex, signEd25519Jwt, verifyEd25519Jwt } from "../crypto.mjs";
import { getUserWithProviders, isUserDisabled } from "../db.mjs";
import { parseBearerToken } from "../http.mjs";
import {
  getSignalAudience,
  getSignalTokenTtlSec,
  readTrimmedString,
  SIGNAL_TOKEN_SCOPE,
  SIGNAL_WS_SUBPROTOCOL,
  SIGNAL_WS_TOKEN_SUBPROTOCOL_PREFIX,
} from "./constants.mjs";

const ACCESS_TOKEN_AUD = "codexhost-account";
const initializedOwnershipDbs = new WeakSet();

const CREATE_SIGNAL_OWNERSHIP_TABLE_SQL = `CREATE TABLE IF NOT EXISTS signal_device_ownership (
  user_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  owner_session_id TEXT NOT NULL,
  owner_created_at INTEGER NOT NULL,
  owner_rowid INTEGER NOT NULL DEFAULT 0,
  revoked_at INTEGER,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, device_id),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
)`;

/**
 * Lazily ensure the prototype-only authoritative device-session ownership table in D1.
 * Kept separate from the deletable `account_devices` display directory so revoking/deleting
 * a device never erases the monotonic session high-water mark.
 * Uses `prepare().run()` instead of `db.exec()` because Cloudflare D1's `exec()` splits
 * SQL by newline and rejects multi-line DDL statements with `incomplete input`.
 */
export async function ensureSignalOwnershipTable(db) {
  if (!db || initializedOwnershipDbs.has(db)) return;
  await db.prepare(CREATE_SIGNAL_OWNERSHIP_TABLE_SQL).run();
  initializedOwnershipDbs.add(db);
}

export async function markSignalDeviceOwnershipRevoked(db, { userId, deviceId, nowMs }) {
  if (!db || !userId || !deviceId) return;
  await ensureSignalOwnershipTable(db);
  await db
    .prepare(
      `UPDATE signal_device_ownership
       SET revoked_at = COALESCE(revoked_at, ?), updated_at = ?
       WHERE user_id = ? AND device_id = ?`,
    )
    .bind(nowMs, nowMs, userId, deviceId)
    .run();
}

export async function markSignalUserOwnershipRevoked(db, { userId, nowMs }) {
  if (!db || !userId) return;
  await ensureSignalOwnershipTable(db);
  await db
    .prepare(
      `UPDATE signal_device_ownership
       SET revoked_at = COALESCE(revoked_at, ?), updated_at = ?
       WHERE user_id = ?`,
    )
    .bind(nowMs, nowMs, userId)
    .run();
}

export async function deleteSignalUserOwnership(db, { userId }) {
  if (!db || !userId) return;
  await ensureSignalOwnershipTable(db);
  await db.prepare("DELETE FROM signal_device_ownership WHERE user_id = ?").bind(userId).run();
}

export async function getAuthoritativeDeviceOwnerSessionId(db, { userId, deviceId }) {
  if (!db || !userId || !deviceId) return null;
  await ensureSignalOwnershipTable(db);
  const row = await db
    .prepare(
      "SELECT owner_session_id FROM signal_device_ownership WHERE user_id = ? AND device_id = ?",
    )
    .bind(userId, deviceId)
    .first();
  return typeof row?.owner_session_id === "string" && row.owner_session_id.length > 0
    ? row.owner_session_id
    : null;
}

/**
 * Verify whether `sessionId` is permitted to execute self-cleanup (`DELETE /v1/devices/:deviceId`).
 * Rejects superseded or non-owning sessions when a different session owns `deviceId`, so a
 * delayed logout from an older session cannot delete the directory row or kick a newer login.
 * Active remote kicking remains on `POST /v1/devices/:deviceId/revoke`.
 */
export async function verifyDeviceSelfDeleteOwnership(db, { userId, deviceId, sessionId, nowMs }) {
  if (!db || !userId || !deviceId || !sessionId) return { ok: true };
  await ensureSignalOwnershipTable(db);

  const ownerRow = await db
    .prepare(
      `SELECT owner_session_id, revoked_at
       FROM signal_device_ownership
       WHERE user_id = ? AND device_id = ?`,
    )
    .bind(userId, deviceId)
    .first();
  if (ownerRow) {
    const ownerSid = String(ownerRow.owner_session_id);
    if (ownerSid !== sessionId) {
      return {
        ok: false,
        status: 409,
        error: "device_session_superseded",
        ownerSessionId: ownerSid,
      };
    }
    return { ok: true, ownerSessionId: ownerSid };
  }

  const dirRow = await db
    .prepare(
      `SELECT d.session_id AS cur_sid, s.revoked_at AS cur_revoked_at, s.expires_at AS cur_expires_at
       FROM account_devices d
       LEFT JOIN refresh_sessions s
         ON s.id = d.session_id AND s.user_id = d.user_id
       WHERE d.user_id = ? AND d.device_id = ?`,
    )
    .bind(userId, deviceId)
    .first();
  if (
    dirRow &&
    typeof dirRow.cur_sid === "string" &&
    dirRow.cur_sid.length > 0 &&
    dirRow.cur_sid !== sessionId &&
    (dirRow.cur_revoked_at === null || dirRow.cur_revoked_at === undefined) &&
    Number(dirRow.cur_expires_at) > nowMs
  ) {
    return {
      ok: false,
      status: 409,
      error: "device_session_superseded",
      ownerSessionId: dirRow.cur_sid,
    };
  }
  return { ok: true, ownerSessionId: sessionId };
}

export function getAccountIssuer(env) {
  return (
    (typeof env?.ACCOUNT_ISSUER === "string" && env.ACCOUNT_ISSUER.trim()) ||
    "https://account.chost.dev"
  );
}

/**
 * Verify the caller's existing Account accessToken (aud = codexhost-account)
 * against D1 authoritative user + session state. Rejects relayToken & signalToken.
 */
export async function authenticateAccountAccessBearer(request, { env, db, keyInfo, nowMs }) {
  const token = parseBearerToken(request);
  if (!token || !keyInfo) return null;

  const claims = await verifyEd25519Jwt(token, keyInfo.publicKey, {
    issuer: getAccountIssuer(env),
    audience: ACCESS_TOKEN_AUD,
    nowMs,
  });
  if (!claims || typeof claims.sub !== "string") return null;

  const user = await getUserWithProviders(db, claims.sub);
  if (!user) return null;
  if (isUserDisabled(user)) {
    return { errorStatus: 403, error: "account_disabled" };
  }

  const sessionId = typeof claims.sid === "string" && claims.sid.trim() ? claims.sid.trim() : null;
  if (!sessionId) {
    return { errorStatus: 403, error: "session_binding_required" };
  }

  const sessionRow = await db
    .prepare(
      "SELECT rowid AS session_rowid, id, revoked_at, expires_at, created_at, client_kind, client_name FROM refresh_sessions WHERE id = ? AND user_id = ?",
    )
    .bind(sessionId, claims.sub)
    .first();
  if (
    !sessionRow ||
    (sessionRow.revoked_at !== null && sessionRow.revoked_at !== undefined) ||
    Number(sessionRow.expires_at) <= nowMs
  ) {
    return { errorStatus: 401, error: "session_revoked" };
  }

  return {
    userId: user.id,
    sessionId,
    sessionCreatedAt: Number(sessionRow.created_at ?? 0),
    sessionRowId: Number(sessionRow.session_rowid ?? 0),
    clientKind: typeof sessionRow.client_kind === "string" ? sessionRow.client_kind : "",
    clientName: typeof sessionRow.client_name === "string" ? sessionRow.client_name : "",
    tier: user.tier || "free",
    claims,
  };
}

/**
 * Mint an isolated short-lived signalToken bound to (sub, sid, did, aud=codexhost-signal).
 */
export async function issueSignalToken({ userId, sessionId, deviceId, env, keyInfo, nowMs }) {
  const iat = Math.floor(nowMs / 1000);
  const ttlSec = getSignalTokenTtlSec(env);
  const exp = iat + ttlSec;
  const jti = `sig_${randomHex(8)}`;
  const token = await signEd25519Jwt(
    {
      iss: getAccountIssuer(env),
      aud: getSignalAudience(env),
      sub: userId,
      sid: sessionId,
      did: deviceId,
      scope: SIGNAL_TOKEN_SCOPE,
      jti,
      iat,
      exp,
    },
    keyInfo,
  );
  return {
    signalToken: token,
    expiresAt: exp * 1000,
    iat,
    exp,
    jti,
  };
}

/**
 * Extract signalToken from either:
 *  - Authorization: Bearer <jwt>
 *  - Sec-WebSocket-Protocol: codexhost-signal-v1, codexhost-sig.<jwt>
 * Explicitly forbids query-string tokens (?token= / ?signalToken=) to avoid URL/log leakage.
 */
export function extractSignalTokenFromRequest(request, url) {
  if (url.searchParams.has("token") || url.searchParams.has("signalToken")) {
    return { ok: false, status: 400, error: "token_in_query_forbidden" };
  }

  const bearer = parseBearerToken(request);
  const wsProtoHeader = request.headers.get("sec-websocket-protocol") || "";
  const offeredProtocols = wsProtoHeader
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);

  if (bearer) {
    const selectedProtocol = offeredProtocols.includes(SIGNAL_WS_SUBPROTOCOL)
      ? SIGNAL_WS_SUBPROTOCOL
      : null;
    return { ok: true, token: bearer, selectedProtocol };
  }

  let subprotocolToken = null;
  for (const proto of offeredProtocols) {
    if (proto.startsWith(SIGNAL_WS_TOKEN_SUBPROTOCOL_PREFIX)) {
      const candidate = proto.slice(SIGNAL_WS_TOKEN_SUBPROTOCOL_PREFIX.length).trim();
      if (candidate) {
        subprotocolToken = candidate;
        break;
      }
    }
  }

  if (!subprotocolToken) {
    return { ok: false, status: 401, error: "unauthorized" };
  }

  // RFC 6455 security invariant: NEVER echo the token-bearing subprotocol back in response headers.
  // Callers using Sec-WebSocket-Protocol auth MUST also offer the non-secret protocol token.
  if (!offeredProtocols.includes(SIGNAL_WS_SUBPROTOCOL)) {
    return { ok: false, status: 400, error: "missing_signal_subprotocol" };
  }

  return { ok: true, token: subprotocolToken, selectedProtocol: SIGNAL_WS_SUBPROTOCOL };
}

/**
 * Verify signalToken signature + claims (strictly isolated to aud=codexhost-signal & scope=signal)
 * WITHOUT hitting D1 (used for pure JWT validation inside DO in-place refresh).
 */
export async function verifySignalJwtOnly(token, { env, keyInfo, nowMs }) {
  if (!token || !keyInfo) return null;
  const claims = await verifyEd25519Jwt(token, keyInfo.publicKey, {
    issuer: getAccountIssuer(env),
    audience: getSignalAudience(env),
    nowMs,
  });
  if (!claims) return null;
  if (claims.scope !== SIGNAL_TOKEN_SCOPE) return null;
  const sub = readTrimmedString(claims.sub, 128);
  const sid = readTrimmedString(claims.sid, 128);
  const did = readTrimmedString(claims.did, 128);
  if (!sub.ok || !sid.ok || !did.ok) return null;
  if (typeof claims.iat !== "number" || typeof claims.exp !== "number") return null;

  return {
    userId: sub.value,
    sessionId: sid.value,
    deviceId: did.value,
    iat: claims.iat,
    exp: claims.exp,
    jti: typeof claims.jti === "string" ? claims.jti : "",
  };
}

/**
 * Authoritative D1 check for whether a user + session is currently active (not disabled / not revoked)
 * and, when deviceId is provided, has not been superseded by a newer session in `signal_device_ownership`.
 */
export async function checkSessionActiveInD1(db, { userId, sessionId, deviceId = null, nowMs }) {
  if (!db) {
    return { ok: false, status: 503, error: "storage_not_configured" };
  }
  await ensureSignalOwnershipTable(db);
  const row = await db
    .prepare(
      `SELECT u.id AS user_id, u.disabled_at AS disabled_at,
              s.id AS session_id, s.rowid AS session_rowid, s.revoked_at AS revoked_at,
              s.expires_at AS expires_at, s.created_at AS created_at,
              o.owner_session_id AS owner_session_id,
              o.owner_created_at AS owner_created_at,
              o.owner_rowid AS owner_rowid,
              o.revoked_at AS owner_revoked_at
       FROM users u
       LEFT JOIN refresh_sessions s
         ON s.id = ? AND s.user_id = u.id
       LEFT JOIN signal_device_ownership o
         ON o.user_id = u.id AND o.device_id = ?
       WHERE u.id = ?`,
    )
    .bind(sessionId, deviceId ?? "", userId)
    .first();
  if (!row) {
    return { ok: false, status: 401, error: "user_not_found", revokeScope: "user" };
  }
  if (row.disabled_at !== null && row.disabled_at !== undefined) {
    return { ok: false, status: 403, error: "account_disabled", revokeScope: "user" };
  }
  if (
    !row.session_id ||
    (row.revoked_at !== null && row.revoked_at !== undefined) ||
    Number(row.expires_at) <= nowMs
  ) {
    return { ok: false, status: 401, error: "session_revoked", revokeScope: "session" };
  }

  const sessionCreatedAt = Number(row.created_at ?? 0);
  const sessionRowId = Number(row.session_rowid ?? 0);

  if (deviceId && typeof row.owner_session_id === "string" && row.owner_session_id.length > 0) {
    if (
      row.owner_session_id !== sessionId &&
      isSessionStrictlyOlder(sessionCreatedAt, sessionRowId, row.owner_created_at, row.owner_rowid)
    ) {
      return {
        ok: false,
        status: 409,
        error: "device_session_superseded",
        revokeScope: "session",
      };
    }
    if (
      row.owner_session_id === sessionId &&
      row.owner_revoked_at !== null &&
      row.owner_revoked_at !== undefined
    ) {
      return { ok: false, status: 401, error: "session_revoked", revokeScope: "session" };
    }
  }

  return {
    ok: true,
    sessionCreatedAt,
    sessionRowId,
  };
}

/**
 * Batched authoritative D1 session + device-ownership verification for a single user's
 * active DO sockets. Collapses N sequential per-socket D1 queries into a single `db.batch`
 * round-trip (3 indexed SELECTs regardless of active device count up to 64).
 */
export async function checkSessionsActiveBatchInD1(db, { userId, entries, nowMs }) {
  const results = new Map();
  if (!Array.isArray(entries) || entries.length === 0) {
    return results;
  }
  if (!db) {
    for (const entry of entries) {
      results.set(entry.deviceId, { ok: false, status: 503, error: "storage_not_configured" });
    }
    return results;
  }
  if (entries.length === 1) {
    const only = entries[0];
    results.set(
      only.deviceId,
      await checkSessionActiveInD1(db, {
        userId,
        sessionId: only.sessionId,
        deviceId: only.deviceId,
        nowMs,
      }),
    );
    return results;
  }

  await ensureSignalOwnershipTable(db);

  const uniqueSessionIds = [...new Set(entries.map((e) => e.sessionId).filter(Boolean))];
  const uniqueDeviceIds = [...new Set(entries.map((e) => e.deviceId).filter(Boolean))];
  const sessPlaceholders = uniqueSessionIds.map(() => "?").join(", ");
  const devPlaceholders = uniqueDeviceIds.map(() => "?").join(", ");

  const [userBatch, sessionsBatch, ownersBatch] = await db.batch([
    db.prepare("SELECT id, disabled_at FROM users WHERE id = ?").bind(userId),
    db
      .prepare(
        `SELECT id, rowid AS session_rowid, revoked_at, expires_at, created_at
         FROM refresh_sessions
         WHERE user_id = ? AND id IN (${sessPlaceholders})`,
      )
      .bind(userId, ...uniqueSessionIds),
    db
      .prepare(
        `SELECT device_id, owner_session_id, owner_created_at, owner_rowid, revoked_at
         FROM signal_device_ownership
         WHERE user_id = ? AND device_id IN (${devPlaceholders})`,
      )
      .bind(userId, ...uniqueDeviceIds),
  ]);

  const userRow = Array.isArray(userBatch?.results) ? (userBatch.results[0] ?? null) : null;
  if (!userRow) {
    for (const entry of entries) {
      results.set(entry.deviceId, {
        ok: false,
        status: 401,
        error: "user_not_found",
        revokeScope: "user",
      });
    }
    return results;
  }
  if (userRow.disabled_at !== null && userRow.disabled_at !== undefined) {
    for (const entry of entries) {
      results.set(entry.deviceId, {
        ok: false,
        status: 403,
        error: "account_disabled",
        revokeScope: "user",
      });
    }
    return results;
  }

  const sessionMap = new Map();
  for (const row of Array.isArray(sessionsBatch?.results) ? sessionsBatch.results : []) {
    sessionMap.set(String(row.id), row);
  }
  const ownerMap = new Map();
  for (const row of Array.isArray(ownersBatch?.results) ? ownersBatch.results : []) {
    ownerMap.set(String(row.device_id), row);
  }

  for (const entry of entries) {
    const sessRow = sessionMap.get(entry.sessionId);
    if (
      !sessRow ||
      (sessRow.revoked_at !== null && sessRow.revoked_at !== undefined) ||
      Number(sessRow.expires_at) <= nowMs
    ) {
      results.set(entry.deviceId, {
        ok: false,
        status: 401,
        error: "session_revoked",
        revokeScope: "session",
      });
      continue;
    }

    const sessionCreatedAt = Number(sessRow.created_at ?? 0);
    const sessionRowId = Number(sessRow.session_rowid ?? 0);
    const ownerRow = ownerMap.get(entry.deviceId);
    if (
      ownerRow &&
      typeof ownerRow.owner_session_id === "string" &&
      ownerRow.owner_session_id.length > 0
    ) {
      if (
        ownerRow.owner_session_id !== entry.sessionId &&
        isSessionStrictlyOlder(
          sessionCreatedAt,
          sessionRowId,
          ownerRow.owner_created_at,
          ownerRow.owner_rowid,
        )
      ) {
        results.set(entry.deviceId, {
          ok: false,
          status: 409,
          error: "device_session_superseded",
          revokeScope: "session",
        });
        continue;
      }
      if (
        ownerRow.owner_session_id === entry.sessionId &&
        ownerRow.revoked_at !== null &&
        ownerRow.revoked_at !== undefined
      ) {
        results.set(entry.deviceId, {
          ok: false,
          status: 401,
          error: "session_revoked",
          revokeScope: "session",
        });
        continue;
      }
    }

    results.set(entry.deviceId, {
      ok: true,
      sessionCreatedAt,
      sessionRowId,
    });
  }

  return results;
}

export function isSessionStrictlyOlder(
  candidateCreatedAt,
  candidateRowId,
  ownerCreatedAt,
  ownerRowId,
) {
  const cCreated = Number(candidateCreatedAt || 0);
  const oCreated = Number(ownerCreatedAt || 0);
  if (cCreated !== oCreated) {
    return cCreated < oCreated;
  }
  return Number(candidateRowId || 0) < Number(ownerRowId || 0);
}

/**
 * Unified monotonic device-to-session ownership rule backed by `signal_device_ownership`
 * (independent of the deletable `account_devices` display directory).
 *
 * Ordering uses `(refresh_sessions.created_at, refresh_sessions.rowid)` so a superseded older
 * session can NEVER reclaim ownership via delayed token mint, WS reconnect, directory renewal,
 * legacy heartbeat, or DO profile registration — even after the newer session is revoked and
 * `account_devices` is deleted.
 */
export async function claimOrVerifyDeviceSessionOwnership(
  db,
  {
    userId,
    deviceId,
    sessionId,
    sessionCreatedAt = 0,
    sessionRowId = 0,
    createIfMissing = false,
    insertRow = null,
    directoryUpdate = null,
    nowMs,
  },
) {
  if (!db || !userId || !deviceId || !sessionId) {
    return { ok: true, supersededSessionId: null };
  }
  await ensureSignalOwnershipTable(db);

  let supersededSessionId = null;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    // 1. Authoritative monotonic check/claim in `signal_device_ownership` (persists across revoke).
    const ownerRow = await db
      .prepare(
        `SELECT owner_session_id, owner_created_at, owner_rowid, revoked_at
         FROM signal_device_ownership
         WHERE user_id = ? AND device_id = ?`,
      )
      .bind(userId, deviceId)
      .first();

    if (ownerRow) {
      const ownerSid = String(ownerRow.owner_session_id);
      if (ownerSid === sessionId) {
        if (ownerRow.revoked_at !== null && ownerRow.revoked_at !== undefined) {
          return { ok: false, status: 401, error: "session_revoked" };
        }
      } else if (
        isSessionStrictlyOlder(
          sessionCreatedAt,
          sessionRowId,
          ownerRow.owner_created_at,
          ownerRow.owner_rowid,
        )
      ) {
        return {
          ok: false,
          status: 409,
          error: "device_session_superseded",
          ownerSessionId: ownerSid,
        };
      } else {
        // Strictly newer session claims monotonic ownership via conditional CAS.
        const claimRes = await db
          .prepare(
            `UPDATE signal_device_ownership
             SET owner_session_id = ?,
                 owner_created_at = ?,
                 owner_rowid = ?,
                 revoked_at = NULL,
                 updated_at = ?
             WHERE user_id = ? AND device_id = ?
               AND (owner_created_at < ? OR (owner_created_at = ? AND owner_rowid < ?))`,
          )
          .bind(
            sessionId,
            sessionCreatedAt,
            sessionRowId,
            nowMs,
            userId,
            deviceId,
            sessionCreatedAt,
            sessionCreatedAt,
            sessionRowId,
          )
          .run();
        if ((claimRes?.meta?.changes ?? 0) !== 1) {
          continue;
        }
        supersededSessionId = ownerSid;
      }
    } else {
      // Seed check: respect any pre-existing active newer row in `account_devices` (e.g. legacy heartbeat before signal).
      const legacyRow = await db
        .prepare(
          `SELECT d.session_id AS cur_sid, s.rowid AS cur_rowid, s.created_at AS cur_created_at,
                  s.revoked_at AS cur_revoked_at, s.expires_at AS cur_expires_at
           FROM account_devices d
           LEFT JOIN refresh_sessions s
             ON s.id = d.session_id AND s.user_id = d.user_id
           WHERE d.user_id = ? AND d.device_id = ?`,
        )
        .bind(userId, deviceId)
        .first();
      if (
        legacyRow &&
        typeof legacyRow.cur_sid === "string" &&
        legacyRow.cur_sid.length > 0 &&
        legacyRow.cur_sid !== sessionId &&
        legacyRow.cur_rowid !== null &&
        legacyRow.cur_rowid !== undefined &&
        (legacyRow.cur_revoked_at === null || legacyRow.cur_revoked_at === undefined) &&
        Number(legacyRow.cur_expires_at) > nowMs &&
        isSessionStrictlyOlder(
          sessionCreatedAt,
          sessionRowId,
          legacyRow.cur_created_at,
          legacyRow.cur_rowid,
        )
      ) {
        return {
          ok: false,
          status: 409,
          error: "device_session_superseded",
          ownerSessionId: legacyRow.cur_sid,
        };
      }

      const insOwner = await db
        .prepare(
          `INSERT OR IGNORE INTO signal_device_ownership
            (user_id, device_id, owner_session_id, owner_created_at, owner_rowid, revoked_at, updated_at)
           VALUES (?, ?, ?, ?, ?, NULL, ?)`,
        )
        .bind(userId, deviceId, sessionId, sessionCreatedAt, sessionRowId, nowMs)
        .run();
      if ((insOwner?.meta?.changes ?? 0) !== 1) {
        continue;
      }
      if (legacyRow && typeof legacyRow.cur_sid === "string" && legacyRow.cur_sid !== sessionId) {
        supersededSessionId = legacyRow.cur_sid;
      }
    }

    // 2. Now that `sessionId` is verified/claimed as authoritative owner, sync `account_devices` directory.
    const existingDir = await db
      .prepare("SELECT session_id FROM account_devices WHERE user_id = ? AND device_id = ?")
      .bind(userId, deviceId)
      .first();

    if (existingDir) {
      const curSid =
        typeof existingDir.session_id === "string" && existingDir.session_id.length > 0
          ? existingDir.session_id
          : null;
      if (directoryUpdate) {
        const res = await db
          .prepare(
            `UPDATE account_devices
             SET name = ?,
                 platform = ?,
                 app_version = ?,
                 relay_host_id = ?,
                 shareable = ?,
                 share_fingerprint = ?,
                 reachability = ?,
                 session_id = ?,
                 last_seen_at = ?,
                 updated_at = ?
             WHERE user_id = ?
               AND device_id = ?
               AND ((? IS NULL AND session_id IS NULL) OR session_id = ?)`,
          )
          .bind(
            directoryUpdate.name,
            directoryUpdate.platform,
            directoryUpdate.appVersion,
            directoryUpdate.relayHostId,
            directoryUpdate.shareable,
            directoryUpdate.shareFingerprint,
            directoryUpdate.reachability,
            sessionId,
            nowMs,
            nowMs,
            userId,
            deviceId,
            curSid,
            curSid,
          )
          .run();
        if ((res?.meta?.changes ?? 0) === 1) {
          return { ok: true, supersededSessionId };
        }
        continue;
      }
      if (curSid === sessionId) {
        return { ok: true, supersededSessionId };
      }
      const res = await db
        .prepare(
          `UPDATE account_devices
           SET session_id = ?, updated_at = ?
           WHERE user_id = ?
             AND device_id = ?
             AND ((? IS NULL AND session_id IS NULL) OR session_id = ?)`,
        )
        .bind(sessionId, nowMs, userId, deviceId, curSid, curSid)
        .run();
      if ((res?.meta?.changes ?? 0) === 1) {
        return { ok: true, supersededSessionId };
      }
      continue;
    }

    if (!createIfMissing && !directoryUpdate) {
      return { ok: true, supersededSessionId };
    }
    const row = directoryUpdate ?? insertRow;
    if (!row) {
      return { ok: true, supersededSessionId };
    }
    const insDir = await db
      .prepare(
        `INSERT OR IGNORE INTO account_devices
          (user_id, device_id, name, platform, app_version, relay_host_id, shareable, share_fingerprint, reachability, session_id, last_seen_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        userId,
        deviceId,
        row.name,
        row.platform,
        row.appVersion ?? null,
        row.relayHostId ?? null,
        row.shareable ?? 0,
        row.shareFingerprint ?? null,
        row.reachability ?? "none",
        sessionId,
        nowMs,
        nowMs,
      )
      .run();
    if ((insDir?.meta?.changes ?? 0) === 1) {
      return { ok: true, supersededSessionId };
    }
  }

  return { ok: false, status: 409, error: "device_session_superseded" };
}

/**
 * Authenticate an incoming /v1/signal/* request (WS upgrade or HTTP) using signalToken
 * plus D1 authoritative revocation verification.
 */
export async function authenticateSignalRequest(request, url, { env, db, keyInfo, nowMs }) {
  const extracted = extractSignalTokenFromRequest(request, url);
  if (!extracted.ok) {
    return { ok: false, status: extracted.status, error: extracted.error };
  }

  const verified = await verifySignalJwtOnly(extracted.token, { env, keyInfo, nowMs });
  if (!verified) {
    return { ok: false, status: 401, error: "invalid_signal_token" };
  }

  const d1State = await checkSessionActiveInD1(db, {
    userId: verified.userId,
    sessionId: verified.sessionId,
    deviceId: verified.deviceId,
    nowMs,
  });
  if (!d1State.ok) {
    return {
      ok: false,
      status: d1State.status,
      error: d1State.error,
      revokeScope: d1State.revokeScope,
      userId: verified.userId,
      sessionId: verified.sessionId,
      deviceId: verified.deviceId,
    };
  }

  return {
    ok: true,
    ...verified,
    sessionCreatedAt: d1State.sessionCreatedAt,
    sessionRowId: d1State.sessionRowId,
    selectedProtocol: extracted.selectedProtocol,
  };
}
