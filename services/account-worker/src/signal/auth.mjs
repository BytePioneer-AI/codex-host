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
      "SELECT id, revoked_at, expires_at, created_at, client_kind, client_name FROM refresh_sessions WHERE id = ? AND user_id = ?",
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
              s.id AS session_id, s.revoked_at AS revoked_at,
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
  };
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
    selectedProtocol: extracted.selectedProtocol,
  };
}
