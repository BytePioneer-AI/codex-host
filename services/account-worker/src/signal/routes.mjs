/**
 * Independent /v1/signal/* HTTP + WebSocket routes and internal DO RPC bridge.
 *
 * Keeps signaling completely isolated from production /v1/devices/* and /v1/relay-token:
 *  - POST /v1/signal/token      (Bearer accessToken -> isolated signalToken)
 *  - GET  /v1/signal/ws         (Bearer signalToken or Sec-WebSocket-Protocol -> UserSignalDO)
 *  - GET  /v1/signal/devices    (Bearer signalToken -> DO real-time presence + offline D1 directory)
 *  - PUT  /v1/signal/directory  (Bearer signalToken -> low-frequency D1 directory upsert)
 *  - POST /v1/signal/reconcile  (Bearer signalToken -> explicit D1-to-DO revocation reconciliation)
 */

import { jsonResponse, readJsonBody } from "../http.mjs";
import {
  authenticateAccountAccessBearer,
  authenticateSignalRequest,
  claimOrVerifyDeviceSessionOwnership,
  issueSignalToken,
} from "./auth.mjs";
import {
  getSignalPublicWsUrl,
  isSignalEnabledForUser,
  normalizeDeviceProfile,
  readTrimmedString,
  SIGNAL_DIRECTORY_RENEW_INTERVAL_MS,
  SIGNAL_DIRECTORY_STALE_WINDOW_MS,
  SIGNAL_DISABLED_RETRY_AFTER_SEC,
  SIGNAL_KEEPALIVE_INTERVAL_MS,
  SIGNAL_ONLINE_TIMEOUT_MS,
  VALID_CLIENT_ROLES,
} from "./constants.mjs";

const SIGNAL_CORS_METHODS = "GET, POST, PUT, OPTIONS";
const SIGNAL_CORS_HEADERS = "Authorization, Content-Type";
const REVOKE_RPC_MAX_ATTEMPTS = 2;

export function isSignalPath(pathname) {
  return pathname === "/v1/signal" || pathname.startsWith("/v1/signal/");
}

function isAllowedSignalCorsOrigin(origin, env) {
  if (typeof origin !== "string" || !origin) return false;
  try {
    const parsed = new URL(origin);
    if (parsed.origin !== origin) return false;
    if (parsed.protocol === "https:") return true;
    if (
      env?.ALLOW_DEV_AUTH === "true" &&
      parsed.protocol === "http:" &&
      (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1")
    ) {
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

export function withSignalCorsHeaders(response, origin, env) {
  if (!response || response.status === 101) return response;
  const headers = new Headers(response.headers);
  const existingVary = headers.get("vary");
  if (!existingVary) {
    headers.set("vary", "Origin");
  } else if (
    !existingVary
      .toLowerCase()
      .split(",")
      .map((part) => part.trim())
      .includes("origin")
  ) {
    headers.set("vary", `${existingVary}, Origin`);
  }
  headers.delete("access-control-allow-credentials");
  if (origin && isAllowedSignalCorsOrigin(origin, env)) {
    headers.set("access-control-allow-origin", origin);
  } else {
    headers.delete("access-control-allow-origin");
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function getUserSignalStub(env, userId) {
  const ns = env?.SIGNAL_HUB;
  if (!ns || typeof ns.idFromName !== "function" || typeof ns.get !== "function") {
    return null;
  }
  const id = ns.idFromName(`user:${userId}`);
  return ns.get(id);
}

/**
 * Notify UserSignalDO via internal binding RPC after authoritative D1 revocation.
 * Acquires a fresh DO stub on every retry attempt per Cloudflare DO stub guidance
 * (a stub that throws an exception must never be reused).
 */
export async function notifySignalRevoke(
  env,
  {
    userId,
    scope = "device",
    deviceId = null,
    sessionId = null,
    reason = "session_revoked",
    persistTombstone = true,
  },
) {
  if (!userId) return { ok: false, error: "missing_user_id" };
  const ns = env?.SIGNAL_HUB;
  if (!ns || typeof ns.idFromName !== "function" || typeof ns.get !== "function") {
    return { ok: false, error: "signal_hub_not_configured" };
  }

  let lastError = "rpc_failed";
  for (let attempt = 1; attempt <= REVOKE_RPC_MAX_ATTEMPTS; attempt += 1) {
    const stub = getUserSignalStub(env, userId);
    try {
      const res = await stub.fetch(
        new Request("https://signal.internal/internal/revoke", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-signal-user-id": userId,
          },
          body: JSON.stringify({
            scope,
            ...(scope === "device" && deviceId ? { deviceId } : {}),
            ...(scope !== "user" && sessionId ? { sessionId } : {}),
            reason,
            persistTombstone,
          }),
        }),
      );
      if (res.ok) {
        const data = await res.json().catch(() => ({ ok: true }));
        return { ok: true, attempts: attempt, ...data };
      }
      lastError = `http_${res.status}`;
    } catch (err) {
      lastError = err?.message || "rpc_exception";
    }
  }
  return { ok: false, error: lastError, attempts: REVOKE_RPC_MAX_ATTEMPTS };
}

function isClientOnlyPlatformOrKind(value) {
  if (typeof value !== "string") return false;
  const normalized = value.trim().toLowerCase();
  return (
    normalized === "ios" ||
    normalized === "android" ||
    normalized === "mobile" ||
    normalized === "web" ||
    normalized.startsWith("web-")
  );
}

function inferDirectoryClientRole(deviceId, platform, knownRoles) {
  const known = knownRoles && typeof knownRoles === "object" ? knownRoles[deviceId] : null;
  if (known === "client" || known === "host") return known;
  return isClientOnlyPlatformOrKind(platform) ? "client" : "host";
}

function buildDefaultDeviceRow({ deviceId, clientName, clientKind }) {
  return {
    name:
      typeof clientName === "string" && clientName.trim()
        ? clientName.trim().slice(0, 120)
        : deviceId,
    platform:
      typeof clientKind === "string" && clientKind.trim()
        ? clientKind.trim().slice(0, 64)
        : "unknown",
    appVersion: null,
    relayHostId: null,
    shareable: 0,
    shareFingerprint: null,
    reachability: "none",
  };
}

function mapDirectoryReachabilityToLegacy(reachability) {
  if (reachability === "global") return "global";
  if (reachability === "tailscale" || reachability === "lan") return "lan";
  return "none";
}

function mergeSignalLiveAndDirectoryDevices(liveDevices, directoryRows, knownRoles = {}) {
  const merged = [];
  const seenDeviceIds = new Set();

  for (const dev of liveDevices) {
    seenDeviceIds.add(dev.deviceId);
    merged.push({
      ...dev,
      signalManaged: true,
      source: "signal_live",
    });
  }

  for (const row of directoryRows) {
    const deviceId = String(row.device_id);
    if (seenDeviceIds.has(deviceId)) continue;
    seenDeviceIds.add(deviceId);
    const remoteAccessEnabled = Boolean(row.shareable);
    const clientRole = inferDirectoryClientRole(deviceId, row.platform, knownRoles);
    const signalManaged = Boolean(
      knownRoles && typeof knownRoles === "object" && knownRoles[deviceId],
    );
    merged.push({
      deviceId,
      name: String(row.name),
      platform: String(row.platform),
      appVersion: row.app_version ?? null,
      clientRole,
      // Directory rows NEVER overwrite real-time online status.
      signalOnline: false,
      signalManaged,
      remoteAccessEnabled,
      reachability: remoteAccessEnabled ? (row.reachability ?? "none") : "none",
      transportKinds: [],
      relayHostId: remoteAccessEnabled ? (row.relay_host_id ?? null) : null,
      shareFingerprint: remoteAccessEnabled ? (row.share_fingerprint ?? null) : null,
      supportsSignalPair: false,
      connEpoch: 0,
      connectedAt: null,
      lastSeenAt: Number(row.last_seen_at ?? 0),
      registered: false,
      source: "directory_cache",
    });
  }

  return merged;
}

export async function handleSignalRoute({ request, url, pathname, env, db, keyInfo, nowMs }) {
  if (!isSignalPath(pathname)) return null;

  const origin = request.headers.get("origin") || "";
  if (request.method === "OPTIONS") {
    if (!isAllowedSignalCorsOrigin(origin, env)) {
      return new Response(null, { status: 403, headers: { vary: "Origin" } });
    }
    return new Response(null, {
      status: 204,
      headers: {
        "access-control-allow-origin": origin,
        vary: "Origin",
        "access-control-allow-methods": SIGNAL_CORS_METHODS,
        "access-control-allow-headers": SIGNAL_CORS_HEADERS,
        "access-control-max-age": "600",
      },
    });
  }

  const respond = (res) => withSignalCorsHeaders(res, origin, env);

  if (pathname === "/v1/signal/token") {
    if (request.method !== "POST") {
      return respond(
        jsonResponse(405, { ok: false, error: "method_not_allowed" }, { allow: "POST" }),
      );
    }
    if (!keyInfo) {
      return respond(jsonResponse(503, { ok: false, error: "signing_key_not_configured" }));
    }
    const auth = await authenticateAccountAccessBearer(request, { env, db, keyInfo, nowMs });
    if (!auth || auth.errorStatus) {
      return respond(
        jsonResponse(auth?.errorStatus || 401, { ok: false, error: auth?.error || "unauthorized" }),
      );
    }
    if (!isSignalEnabledForUser(env, auth.userId)) {
      return respond(
        jsonResponse(
          503,
          {
            ok: false,
            error: "signal_disabled",
            retryAfterSec: SIGNAL_DISABLED_RETRY_AFTER_SEC,
          },
          { "retry-after": String(SIGNAL_DISABLED_RETRY_AFTER_SEC) },
        ),
      );
    }
    const body = await readJsonBody(request);
    if (body.errorStatus) {
      return respond(jsonResponse(body.errorStatus, { ok: false, error: body.error }));
    }
    const deviceId = readTrimmedString(body.data.deviceId, 128);
    if (!deviceId.ok) {
      return respond(jsonResponse(400, { ok: false, error: "invalid_device_id" }));
    }

    let clientRole = isClientOnlyPlatformOrKind(auth.clientKind) ? "client" : "host";
    if (body.data.clientRole !== undefined) {
      if (
        typeof body.data.clientRole !== "string" ||
        !VALID_CLIENT_ROLES.has(body.data.clientRole)
      ) {
        return respond(jsonResponse(400, { ok: false, error: "invalid_client_role" }));
      }
      clientRole = body.data.clientRole;
    }

    const ownership = await claimOrVerifyDeviceSessionOwnership(db, {
      userId: auth.userId,
      deviceId: deviceId.value,
      sessionId: auth.sessionId,
      sessionCreatedAt: auth.sessionCreatedAt,
      sessionRowId: auth.sessionRowId,
      createIfMissing: clientRole === "host",
      insertRow:
        clientRole === "host"
          ? buildDefaultDeviceRow({
              deviceId: deviceId.value,
              clientName: auth.clientName,
              clientKind: auth.clientKind,
            })
          : null,
      nowMs,
    });
    if (!ownership.ok) {
      return respond(jsonResponse(ownership.status || 409, { ok: false, error: ownership.error }));
    }

    if (ownership.supersededSessionId) {
      await notifySignalRevoke(env, {
        userId: auth.userId,
        scope: "session",
        sessionId: ownership.supersededSessionId,
        reason: "device_session_superseded",
      });
    }

    const minted = await issueSignalToken({
      userId: auth.userId,
      sessionId: auth.sessionId,
      deviceId: deviceId.value,
      env,
      keyInfo,
      nowMs,
    });
    return respond(
      jsonResponse(200, {
        signalToken: minted.signalToken,
        expiresAt: minted.expiresAt,
        signalUrl: getSignalPublicWsUrl(url, env),
        keepaliveIntervalMs: SIGNAL_KEEPALIVE_INTERVAL_MS,
        onlineTimeoutMs: SIGNAL_ONLINE_TIMEOUT_MS,
        directoryRenewIntervalMs: SIGNAL_DIRECTORY_RENEW_INTERVAL_MS,
      }),
    );
  }

  if (!keyInfo) {
    return respond(jsonResponse(503, { ok: false, error: "signing_key_not_configured" }));
  }

  const sigAuth = await authenticateSignalRequest(request, url, { env, db, keyInfo, nowMs });
  if (!sigAuth.ok) {
    // Compensation: if D1 says this user/session is revoked, best-effort evict ONLY that
    // revoked scope in DO (never pass deviceId for session-scoped revocations, or a delayed
    // old-session retry would clobber a freshly re-authenticated session on the same device).
    if (sigAuth.revokeScope && sigAuth.userId) {
      if (sigAuth.revokeScope === "user") {
        await notifySignalRevoke(env, {
          userId: sigAuth.userId,
          scope: "user",
          reason: sigAuth.error,
        });
      } else {
        await notifySignalRevoke(env, {
          userId: sigAuth.userId,
          scope: "session",
          sessionId: sigAuth.sessionId,
          reason: sigAuth.error,
        });
      }
    }
    return respond(jsonResponse(sigAuth.status || 401, { ok: false, error: sigAuth.error }));
  }

  if (!isSignalEnabledForUser(env, sigAuth.userId)) {
    return respond(
      jsonResponse(
        503,
        {
          ok: false,
          error: "signal_disabled",
          retryAfterSec: SIGNAL_DISABLED_RETRY_AFTER_SEC,
        },
        { "retry-after": String(SIGNAL_DISABLED_RETRY_AFTER_SEC) },
      ),
    );
  }

  const stub = getUserSignalStub(env, sigAuth.userId);
  if (!stub) {
    return respond(jsonResponse(503, { ok: false, error: "signal_hub_not_configured" }));
  }

  if (pathname === "/v1/signal/ws") {
    if (request.method !== "GET") {
      return respond(
        jsonResponse(405, { ok: false, error: "method_not_allowed" }, { allow: "GET" }),
      );
    }
    const ownership = await claimOrVerifyDeviceSessionOwnership(db, {
      userId: sigAuth.userId,
      deviceId: sigAuth.deviceId,
      sessionId: sigAuth.sessionId,
      sessionCreatedAt: sigAuth.sessionCreatedAt,
      sessionRowId: sigAuth.sessionRowId,
      createIfMissing: false,
      nowMs,
    });
    if (!ownership.ok) {
      return respond(jsonResponse(ownership.status || 409, { ok: false, error: ownership.error }));
    }

    if (ownership.supersededSessionId) {
      await notifySignalRevoke(env, {
        userId: sigAuth.userId,
        scope: "session",
        sessionId: ownership.supersededSessionId,
        reason: "device_session_superseded",
      });
    }
    const headers = new Headers();
    const upgrade = request.headers.get("upgrade");
    if (upgrade) headers.set("upgrade", upgrade);
    headers.set("x-signal-user-id", sigAuth.userId);
    headers.set("x-signal-session-id", sigAuth.sessionId);
    headers.set("x-signal-device-id", sigAuth.deviceId);
    headers.set("x-signal-token-iat", String(sigAuth.iat));
    headers.set("x-signal-token-exp", String(sigAuth.exp));
    headers.set("x-signal-session-created-at", String(sigAuth.sessionCreatedAt));
    headers.set("x-signal-session-rowid", String(sigAuth.sessionRowId));
    if (sigAuth.selectedProtocol) {
      headers.set("x-signal-selected-protocol", sigAuth.selectedProtocol);
    }
    const doRes = await stub.fetch(
      new Request("https://signal.internal/internal/ws", { method: "GET", headers }),
    );
    return doRes.status === 101 ? doRes : respond(doRes);
  }

  if (pathname === "/v1/signal/devices") {
    if (request.method !== "GET") {
      return respond(
        jsonResponse(405, { ok: false, error: "method_not_allowed" }, { allow: "GET" }),
      );
    }
    const doRes = await stub.fetch(
      new Request("https://signal.internal/internal/devices", {
        method: "GET",
        headers: { "x-signal-user-id": sigAuth.userId },
      }),
    );
    if (!doRes.ok) {
      return respond(jsonResponse(502, { ok: false, error: "signal_hub_unavailable" }));
    }
    const livePayload = await doRes.json();
    const liveDevices = Array.isArray(livePayload?.devices) ? livePayload.devices : [];
    const knownRoles =
      livePayload && typeof livePayload.knownRoles === "object" && livePayload.knownRoles
        ? livePayload.knownRoles
        : {};

    const staleCutoff = nowMs - SIGNAL_DIRECTORY_STALE_WINDOW_MS;
    const { results } = await db
      .prepare(
        `SELECT device_id, name, platform, app_version, relay_host_id, shareable, share_fingerprint, reachability, last_seen_at
         FROM account_devices
         WHERE user_id = ? AND last_seen_at >= ?
         ORDER BY last_seen_at DESC, device_id ASC`,
      )
      .bind(sigAuth.userId, staleCutoff)
      .all();
    const directoryRows = Array.isArray(results) ? results : [];
    const devices = mergeSignalLiveAndDirectoryDevices(liveDevices, directoryRows, knownRoles);

    return respond(
      jsonResponse(200, {
        serverTime: nowMs,
        devices,
      }),
    );
  }

  if (pathname === "/v1/signal/directory") {
    if (request.method !== "PUT") {
      return respond(
        jsonResponse(405, { ok: false, error: "method_not_allowed" }, { allow: "PUT" }),
      );
    }
    const body = await readJsonBody(request);
    if (body.errorStatus) {
      return respond(jsonResponse(body.errorStatus, { ok: false, error: body.error }));
    }
    const requestedDeviceId = readTrimmedString(body.data.deviceId ?? sigAuth.deviceId, 128);
    if (!requestedDeviceId.ok || requestedDeviceId.value !== sigAuth.deviceId) {
      return respond(jsonResponse(403, { ok: false, error: "device_id_mismatch" }));
    }
    const normalized = normalizeDeviceProfile(body.data);
    if (!normalized.ok) {
      return respond(jsonResponse(400, { ok: false, error: normalized.error }));
    }
    const p = normalized.profile;
    if (p.clientRole !== "host") {
      return respond(jsonResponse(400, { ok: false, error: "directory_host_only" }));
    }
    const ownership = await claimOrVerifyDeviceSessionOwnership(db, {
      userId: sigAuth.userId,
      deviceId: sigAuth.deviceId,
      sessionId: sigAuth.sessionId,
      sessionCreatedAt: sigAuth.sessionCreatedAt,
      sessionRowId: sigAuth.sessionRowId,
      createIfMissing: true,
      directoryUpdate: {
        name: p.name,
        platform: p.platform,
        appVersion: p.appVersion,
        relayHostId: p.relayHostId,
        shareable: p.remoteAccessEnabled ? 1 : 0,
        shareFingerprint: p.shareFingerprint,
        reachability: mapDirectoryReachabilityToLegacy(p.reachability),
      },
      nowMs,
    });
    if (!ownership.ok) {
      return respond(jsonResponse(ownership.status || 409, { ok: false, error: ownership.error }));
    }

    if (ownership.supersededSessionId) {
      await notifySignalRevoke(env, {
        userId: sigAuth.userId,
        scope: "session",
        sessionId: ownership.supersededSessionId,
        reason: "device_session_superseded",
      });
    }

    return respond(
      jsonResponse(200, {
        ok: true,
        deviceId: sigAuth.deviceId,
        serverTime: nowMs,
        nextRenewAfterMs: SIGNAL_DIRECTORY_RENEW_INTERVAL_MS,
      }),
    );
  }

  if (pathname === "/v1/signal/reconcile") {
    if (request.method !== "POST") {
      return respond(
        jsonResponse(405, { ok: false, error: "method_not_allowed" }, { allow: "POST" }),
      );
    }
    const doRes = await stub.fetch(
      new Request("https://signal.internal/internal/reconcile", {
        method: "POST",
        headers: { "x-signal-user-id": sigAuth.userId },
      }),
    );
    return respond(doRes);
  }

  return respond(jsonResponse(404, { ok: false, error: "not_found" }));
}
