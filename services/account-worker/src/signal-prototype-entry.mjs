/**
 * Independent prototype Worker entry point for PR 1 (UserSignalDO + /v1/signal/*).
 *
 * Wraps the existing account-worker handler WITHOUT modifying src/index.mjs or wrangler.toml:
 *  1. Routes /v1/signal/* to the isolated signaling module backed by UserSignalDO.
 *  2. Forwards all other paths to createAccountWorkerHandler unchanged.
 *  3. After authoritative D1 revocation endpoints succeed, dispatches internal DO kick RPCs
 *     without altering existing production response codes or payloads.
 */

import { createSigningKeyCache, sha256Hex, verifyEd25519Jwt } from "./crypto.mjs";
import { jsonResponse, parseBearerToken, readJsonBody } from "./http.mjs";
import { createAccountWorkerHandler } from "./index.mjs";
import { readWebSessionState } from "./oauth.mjs";
import {
  authenticateAccountAccessBearer,
  claimOrVerifyDeviceSessionOwnership,
  deleteSignalUserOwnership,
  getAccountIssuer,
  getAuthoritativeDeviceOwnerSessionId,
  markSignalDeviceOwnershipRevoked,
  markSignalUserOwnershipRevoked,
  verifyDeviceSelfDeleteOwnership,
} from "./signal/auth.mjs";
import { readTrimmedString } from "./signal/constants.mjs";
import {
  handleSignalRoute,
  isSignalPath,
  notifySignalRevoke,
  withSignalCorsHeaders,
} from "./signal/routes.mjs";
import { UserSignalDO } from "./signal/user-signal-do.mjs";

export { UserSignalDO };

function decodePathSegment(raw) {
  try {
    const decoded = decodeURIComponent(raw).trim();
    return decoded || null;
  } catch {
    return null;
  }
}

async function resolveBearerIdentity(request, { env, keyInfo, nowMs }) {
  const token = parseBearerToken(request);
  if (!token || !keyInfo) return null;
  const claims = await verifyEd25519Jwt(token, keyInfo.publicKey, {
    issuer: getAccountIssuer(env),
    audience: "codexhost-account",
    nowMs,
  });
  if (!claims || typeof claims.sub !== "string") return null;
  return {
    userId: claims.sub,
    sessionId: typeof claims.sid === "string" && claims.sid.trim() ? claims.sid.trim() : null,
  };
}

/**
 * Inspect revocation intent BEFORE forwarding to the untouched base account-worker handler,
 * because some endpoints delete D1 rows (refresh_sessions / account_devices) during execution.
 */
async function captureRevocationIntent(request, pathname, { env, db, keyInfo, nowMs }) {
  if (!db) return null;

  const deviceRevokeMatch = /^\/v1\/devices\/([^/]+)\/revoke$/.exec(pathname);
  if (deviceRevokeMatch && request.method === "POST") {
    const deviceId = decodePathSegment(deviceRevokeMatch[1]);
    const identity = await resolveBearerIdentity(request, { env, keyInfo, nowMs });
    if (!identity || !deviceId) return null;
    const row = await db
      .prepare("SELECT session_id FROM account_devices WHERE user_id = ? AND device_id = ?")
      .bind(identity.userId, deviceId)
      .first();
    const ownerSessionId =
      (typeof row?.session_id === "string" && row.session_id) ||
      (await getAuthoritativeDeviceOwnerSessionId(db, { userId: identity.userId, deviceId }));
    return {
      userId: identity.userId,
      scope: "device",
      deviceId,
      sessionId: ownerSessionId || null,
      reason: "session_revoked",
      markOwnership: "device",
    };
  }

  const deviceDeleteMatch = /^\/v1\/devices\/([^/]+)$/.exec(pathname);
  if (deviceDeleteMatch && request.method === "DELETE") {
    const deviceId = decodePathSegment(deviceDeleteMatch[1]);
    const identity = await resolveBearerIdentity(request, { env, keyInfo, nowMs });
    if (!identity || !deviceId) return null;
    // Self-cleanup DELETE /v1/devices/:id only disconnects the caller's own session on DO;
    // it does NOT revoke the refresh_session or set revoked_at on signal_device_ownership.
    return {
      userId: identity.userId,
      scope: identity.sessionId ? "session" : "device",
      deviceId,
      sessionId: identity.sessionId,
      reason: "device_removed",
      persistTombstone: false,
      markOwnership: null,
    };
  }

  if (pathname === "/v1/auth/logout" && request.method === "POST") {
    const cloned = request.clone();
    const body = await readJsonBody(cloned);
    const refreshToken =
      !body.errorStatus && typeof body.data.refreshToken === "string"
        ? body.data.refreshToken.trim()
        : "";
    if (refreshToken) {
      const tokenHash = await sha256Hex(refreshToken);
      const row = await db
        .prepare("SELECT id, user_id FROM refresh_sessions WHERE token_hash = ?")
        .bind(tokenHash)
        .first();
      if (!row) return null;
      return {
        userId: String(row.user_id),
        scope: "session",
        sessionId: String(row.id),
        deviceId: null,
        reason: "session_revoked",
      };
    }
    const identity = await resolveBearerIdentity(request, { env, keyInfo, nowMs });
    if (!identity) return null;
    return {
      userId: identity.userId,
      scope: identity.sessionId ? "session" : "user",
      sessionId: identity.sessionId,
      deviceId: null,
      reason: "session_revoked",
    };
  }

  if (pathname === "/v1/me" && request.method === "DELETE") {
    const identity = await resolveBearerIdentity(request, { env, keyInfo, nowMs });
    if (!identity) return null;
    return {
      userId: identity.userId,
      scope: "user",
      sessionId: null,
      deviceId: null,
      reason: "account_deleted",
      markOwnership: "delete_user",
    };
  }

  if (
    (pathname === "/v1/web/devices/revoke" ||
      pathname === "/v1/web/logout-all" ||
      pathname === "/v1/web/delete") &&
    request.method === "POST"
  ) {
    const webState = await readWebSessionState(request, { env, db, keyInfo, nowMs });
    if (!webState || webState.disabled) return null;
    if (pathname === "/v1/web/logout-all" || pathname === "/v1/web/delete") {
      return {
        userId: webState.user.id,
        scope: "user",
        sessionId: null,
        deviceId: null,
        reason: pathname === "/v1/web/delete" ? "account_deleted" : "session_revoked",
        markOwnership: pathname === "/v1/web/delete" ? "delete_user" : "user",
      };
    }
    const body = await readJsonBody(request.clone());
    if (body.errorStatus) return null;
    const deviceId = typeof body.data.deviceId === "string" ? body.data.deviceId.trim() : "";
    let sessionId = typeof body.data.sessionId === "string" ? body.data.sessionId.trim() : "";
    if (deviceId && !sessionId) {
      const row = await db
        .prepare("SELECT session_id FROM account_devices WHERE user_id = ? AND device_id = ?")
        .bind(webState.user.id, deviceId)
        .first();
      sessionId =
        (typeof row?.session_id === "string" && row.session_id) ||
        (await getAuthoritativeDeviceOwnerSessionId(db, { userId: webState.user.id, deviceId })) ||
        "";
    }
    if (!deviceId && !sessionId) return null;
    return {
      userId: webState.user.id,
      scope: deviceId ? "device" : "session",
      deviceId: deviceId || null,
      sessionId: sessionId || null,
      reason: "session_revoked",
      markOwnership: deviceId ? "device" : null,
    };
  }

  const adminUserActionMatch = /^\/v1\/admin\/users\/([^/]+)\/(disable|revoke-all)$/.exec(pathname);
  if (adminUserActionMatch && request.method === "POST") {
    const userId = decodePathSegment(adminUserActionMatch[1]);
    if (!userId) return null;
    return {
      userId,
      scope: "user",
      sessionId: null,
      deviceId: null,
      reason: adminUserActionMatch[2] === "disable" ? "account_disabled" : "session_revoked",
      markOwnership: "user",
    };
  }

  const adminDeleteUserMatch = /^\/v1\/admin\/users\/([^/]+)$/.exec(pathname);
  if (adminDeleteUserMatch && request.method === "DELETE") {
    const userId = decodePathSegment(adminDeleteUserMatch[1]);
    if (!userId) return null;
    return {
      userId,
      scope: "user",
      sessionId: null,
      deviceId: null,
      reason: "account_deleted",
      markOwnership: "delete_user",
    };
  }

  const adminDevRevokeMatch = /^\/v1\/admin\/users\/([^/]+)\/devices\/([^/]+)\/revoke$/.exec(
    pathname,
  );
  if (adminDevRevokeMatch && request.method === "POST") {
    const userId = decodePathSegment(adminDevRevokeMatch[1]);
    const deviceId = decodePathSegment(adminDevRevokeMatch[2]);
    if (!userId || !deviceId) return null;
    const row = await db
      .prepare("SELECT session_id FROM account_devices WHERE user_id = ? AND device_id = ?")
      .bind(userId, deviceId)
      .first();
    const ownerSessionId =
      (typeof row?.session_id === "string" && row.session_id) ||
      (await getAuthoritativeDeviceOwnerSessionId(db, { userId, deviceId }));
    return {
      userId,
      scope: "device",
      deviceId,
      sessionId: ownerSessionId || null,
      reason: "session_revoked",
      markOwnership: "device",
    };
  }

  const adminSessRevokeMatch = /^\/v1\/admin\/users\/([^/]+)\/sessions\/([^/]+)\/revoke$/.exec(
    pathname,
  );
  if (adminSessRevokeMatch && request.method === "POST") {
    const userId = decodePathSegment(adminSessRevokeMatch[1]);
    const sessionId = decodePathSegment(adminSessRevokeMatch[2]);
    if (!userId || !sessionId) return null;
    return {
      userId,
      scope: "session",
      deviceId: null,
      sessionId,
      reason: "session_revoked",
    };
  }

  return null;
}

export function createSignalPrototypeHandler(options = {}) {
  const baseHandler = createAccountWorkerHandler(options);
  const now = options.now ?? (() => Date.now());
  const getSigningKeyInfo = createSigningKeyCache(options.signingKeyPair ?? null);

  return async function handleFetch(request, env = {}, ctx = undefined) {
    const url = new URL(request.url);
    const pathname = url.pathname;
    const nowMs = now();

    if (isSignalPath(pathname)) {
      const keyInfo = await getSigningKeyInfo(env);
      const signalResponse = await handleSignalRoute({
        request,
        url,
        pathname,
        env,
        db: env.DB,
        keyInfo,
        nowMs,
      });
      if (signalResponse) return signalResponse;
    }

    const keyInfo = await getSigningKeyInfo(env);

    // Prototype ownership gate for legacy PUT /v1/devices/heartbeat (including ?dir=1):
    // prevent a superseded older session from overwriting `account_devices.session_id`
    // in untouched production devices.mjs while preserving identical legacy error handling.
    if (pathname === "/v1/devices/heartbeat" && request.method === "PUT" && env.DB && keyInfo) {
      const auth = await authenticateAccountAccessBearer(request, {
        env,
        db: env.DB,
        keyInfo,
        nowMs,
      });
      if (auth && !auth.errorStatus) {
        const clonedBody = await readJsonBody(request.clone());
        const deviceId = !clonedBody.errorStatus
          ? readTrimmedString(clonedBody.data.deviceId, 128)
          : { ok: false };
        if (deviceId.ok) {
          const ownership = await claimOrVerifyDeviceSessionOwnership(env.DB, {
            userId: auth.userId,
            deviceId: deviceId.value,
            sessionId: auth.sessionId,
            sessionCreatedAt: auth.sessionCreatedAt,
            sessionRowId: auth.sessionRowId,
            createIfMissing: false,
            nowMs,
          });
          if (!ownership.ok) {
            const origin = request.headers.get("origin") || "";
            return withSignalCorsHeaders(
              jsonResponse(ownership.status || 409, { ok: false, error: ownership.error }),
              origin,
              env,
            );
          }
          if (ownership.supersededSessionId) {
            await notifySignalRevoke(env, {
              userId: auth.userId,
              scope: "session",
              sessionId: ownership.supersededSessionId,
              reason: "device_session_superseded",
            });
          }
        }
      }
    }

    // Prototype ownership gate for legacy DELETE /v1/devices/:deviceId (self-cleanup on logout):
    // prevent a superseded older session from deleting the directory row or kicking a newer login
    // while keeping active remote kicking on POST /v1/devices/:deviceId/revoke intact.
    const legacyDeviceDeleteMatch =
      request.method === "DELETE" ? /^\/v1\/devices\/([^/]+)$/.exec(pathname) : null;
    if (legacyDeviceDeleteMatch && env.DB && keyInfo) {
      const targetDeviceId = decodePathSegment(legacyDeviceDeleteMatch[1]);
      if (targetDeviceId) {
        const auth = await authenticateAccountAccessBearer(request, {
          env,
          db: env.DB,
          keyInfo,
          nowMs,
        });
        if (auth && !auth.errorStatus) {
          const check = await verifyDeviceSelfDeleteOwnership(env.DB, {
            userId: auth.userId,
            deviceId: targetDeviceId,
            sessionId: auth.sessionId,
            nowMs,
          });
          if (!check.ok) {
            const origin = request.headers.get("origin") || "";
            return withSignalCorsHeaders(
              jsonResponse(check.status || 409, { ok: false, error: check.error }),
              origin,
              env,
            );
          }
        }
      }
    }

    const revokeIntent = await captureRevocationIntent(request, pathname, {
      env,
      db: env.DB,
      keyInfo,
      nowMs,
    });

    const response = await baseHandler(request, env, ctx);

    if (revokeIntent && response.ok) {
      if (env.DB) {
        if (revokeIntent.markOwnership === "device" && revokeIntent.deviceId) {
          await markSignalDeviceOwnershipRevoked(env.DB, {
            userId: revokeIntent.userId,
            deviceId: revokeIntent.deviceId,
            nowMs,
          });
        } else if (revokeIntent.markOwnership === "user") {
          await markSignalUserOwnershipRevoked(env.DB, {
            userId: revokeIntent.userId,
            nowMs,
          });
        } else if (revokeIntent.markOwnership === "delete_user") {
          await deleteSignalUserOwnership(env.DB, { userId: revokeIntent.userId });
        }
      }
      await notifySignalRevoke(env, revokeIntent);
    }

    return response;
  };
}

const defaultHandler = createSignalPrototypeHandler();

export default {
  fetch: defaultHandler,
};
