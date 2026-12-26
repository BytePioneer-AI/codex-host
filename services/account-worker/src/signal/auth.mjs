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
 * Authoritative D1 check for whether a user + session is currently active (not disabled / not revoked).
 */
export async function checkSessionActiveInD1(db, { userId, sessionId, nowMs }) {
  if (!db) {
    return { ok: false, status: 503, error: "storage_not_configured" };
  }
  const row = await db
    .prepare(
      `SELECT u.id AS user_id, u.disabled_at AS disabled_at,
              s.id AS session_id, s.rowid AS session_rowid, s.revoked_at AS revoked_at,
              s.expires_at AS expires_at, s.created_at AS created_at
       FROM users u
       LEFT JOIN refresh_sessions s
         ON s.id = ? AND s.user_id = u.id
       WHERE u.id = ?`,
    )
    .bind(sessionId, userId)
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

  return {
    ok: true,
    sessionCreatedAt: Number(row.created_at ?? 0),
    sessionRowId: Number(row.session_rowid ?? 0),
  };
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
 * Unified monotonic device-to-session ownership rule in D1 (`account_devices.session_id`).
 *
 * Ordering uses `(refresh_sessions.created_at, refresh_sessions.rowid)` so a superseded older
 * session can NEVER reclaim ownership via delayed token mint, WS reconnect, directory renewal,
 * or DO profile registration — even when two sessions were created in the same millisecond.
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
    return { ok: true };
  }

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const existing = await db
      .prepare(
        `SELECT d.session_id AS cur_sid,
                s.rowid AS cur_rowid,
                s.created_at AS cur_created_at,
                s.revoked_at AS cur_revoked_at,
                s.expires_at AS cur_expires_at
         FROM account_devices d
         LEFT JOIN refresh_sessions s
           ON s.id = d.session_id AND s.user_id = d.user_id
         WHERE d.user_id = ? AND d.device_id = ?`,
      )
      .bind(userId, deviceId)
      .first();

    if (existing) {
      const curSid =
        typeof existing.cur_sid === "string" && existing.cur_sid.length > 0
          ? existing.cur_sid
          : null;
      const curActive =
        Boolean(curSid) &&
        existing.cur_rowid !== null &&
        existing.cur_rowid !== undefined &&
        (existing.cur_revoked_at === null || existing.cur_revoked_at === undefined) &&
        Number(existing.cur_expires_at) > nowMs;

      if (
        curSid &&
        curSid !== sessionId &&
        curActive &&
        isSessionStrictlyOlder(
          sessionCreatedAt,
          sessionRowId,
          existing.cur_created_at,
          existing.cur_rowid,
        )
      ) {
        return {
          ok: false,
          status: 409,
          error: "device_session_superseded",
          ownerSessionId: curSid,
        };
      }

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
          return { ok: true };
        }
        continue;
      }

      if (curSid === sessionId) {
        return { ok: true };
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
        return { ok: true };
      }
      continue;
    }

    if (!createIfMissing && !directoryUpdate) {
      return { ok: true };
    }

    const row = directoryUpdate ?? insertRow;
    if (!row) {
      return { ok: true };
    }

    const ins = await db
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
    if ((ins?.meta?.changes ?? 0) === 1) {
      return { ok: true };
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
