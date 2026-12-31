import { createAdminCfUsageMonitor } from "./admin-cf-usage.mjs";
import { handleAdminRoute } from "./admin-routes.mjs";
import { createSigningKeyCache, sha256Hex, signEd25519Jwt, verifyEd25519Jwt } from "./crypto.mjs";
import {
  consumeApprovedDeviceCode,
  createDeviceCode,
  createRefreshSession,
  deleteUserCascade,
  getDeviceCodeByHash,
  getUserSyncUsage,
  getUserWithProviders,
  isUserDisabled,
  revokeAllUserSessions,
  revokeRefreshSessionByToken,
  revokeUserDeviceOrSession,
  rotateRefreshSession,
  toPublicUser,
  updateDeviceCodeInterval,
} from "./db.mjs";
import { handleDevicesRoute } from "./devices.mjs";
import {
  getClientIp,
  jsonResponse,
  KeyedRateLimiter,
  parseBearerToken,
  readJsonBody,
} from "./http.mjs";
import {
  clearSessionCookieHeader,
  handleDevLogin,
  handleOAuthCallback,
  handleOAuthStart,
} from "./oauth.mjs";
import {
  handleSyncDelete,
  handleSyncGet,
  handleSyncList,
  handleSyncPut,
  resolveSyncQuotaBytes,
} from "./sync.mjs";
import { handleWebApiRoute } from "./web-api.mjs";
import { handleHostedPageRoute } from "./web-routes.mjs";

const SERVICE_NAME = "codexhost-account";
const SERVICE_VERSION = "0.1.0";
const ACCESS_TOKEN_AUD = "codexhost-account";
const ACCESS_TOKEN_TTL_SEC = 900;
const RELAY_TOKEN_TTL_SEC = 3600;
const SHARE_TOKEN_AUD = "codexhost-artifacts-share";
const SHARE_TOKEN_TTL_SEC = 900;

const IP_BURST = 60;
const IP_RATE_PER_SEC = 5;
const MAX_DEVICE_POLL_ENTRIES = 8192;
const BEARER_CORS_METHODS = "GET, POST, PUT, DELETE, OPTIONS";
const BEARER_CORS_HEADERS = "Authorization, Content-Type";

function isBearerCorsPath(pathname) {
  return (
    pathname === "/v1/device/start" ||
    pathname === "/v1/device/poll" ||
    pathname === "/v1/auth/refresh" ||
    pathname === "/v1/auth/logout" ||
    pathname === "/v1/me" ||
    pathname === "/v1/relay-token" ||
    pathname === "/v1/share-token" ||
    pathname === "/v1/devices" ||
    pathname.startsWith("/v1/devices/")
  );
}

function isAllowedBearerCorsOrigin(origin, env) {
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

function withBearerCorsHeaders(response, origin, env) {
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
  if (origin && isAllowedBearerCorsOrigin(origin, env)) {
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

function getIssuer(env) {
  return (
    (typeof env?.ACCOUNT_ISSUER === "string" && env.ACCOUNT_ISSUER.trim()) ||
    "https://account.chost.dev"
  );
}

function getRelayAudience(env) {
  return (
    (typeof env?.RELAY_AUDIENCE === "string" && env.RELAY_AUDIENCE.trim()) || "codexhost-relay-v2"
  );
}

async function issueUserTokens({ user, sessionId = null, env, keyInfo, nowMs }) {
  const iat = Math.floor(nowMs / 1000);
  const issuer = getIssuer(env);
  const relayAudience = getRelayAudience(env);

  const accessPayload = {
    iss: issuer,
    aud: ACCESS_TOKEN_AUD,
    sub: user.id,
    tier: user.tier || "free",
    scope: "account sync",
    iat,
    exp: iat + ACCESS_TOKEN_TTL_SEC,
  };
  if (typeof sessionId === "string" && sessionId.length > 0) {
    accessPayload.sid = sessionId;
  }

  const accessToken = await signEd25519Jwt(accessPayload, keyInfo);

  const relayExp = iat + RELAY_TOKEN_TTL_SEC;
  const relayToken = await signEd25519Jwt(
    {
      iss: issuer,
      aud: relayAudience,
      sub: user.id,
      tier: user.tier || "free",
      iat,
      exp: relayExp,
    },
    keyInfo,
  );

  return { accessToken, relayToken, relayExpiresAt: relayExp * 1000 };
}

async function authenticateBearer(request, { env, db, keyInfo, nowMs }) {
  const token = parseBearerToken(request);
  if (!token || !keyInfo) return null;
  const claims = await verifyEd25519Jwt(token, keyInfo.publicKey, {
    issuer: getIssuer(env),
    audience: ACCESS_TOKEN_AUD,
    nowMs,
  });
  if (!claims || typeof claims.sub !== "string") return null;

  const user = await getUserWithProviders(db, claims.sub);
  if (!user) return null;
  if (isUserDisabled(user)) {
    return { errorStatus: 403, error: "account_disabled" };
  }

  const sessionId = typeof claims.sid === "string" && claims.sid.length > 0 ? claims.sid : null;
  if (sessionId) {
    const sessionRow = await db
      .prepare("SELECT revoked_at FROM refresh_sessions WHERE id = ? AND user_id = ?")
      .bind(sessionId, claims.sub)
      .first();
    if (!sessionRow || (sessionRow.revoked_at !== null && sessionRow.revoked_at !== undefined)) {
      return { errorStatus: 401, error: "session_revoked" };
    }
  }

  return {
    user: toPublicUser(user),
    userId: user.id,
    tier: user.tier || "free",
    sessionId,
    claims,
  };
}

export function createAccountWorkerHandler(options = {}) {
  const fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
  const now = options.now ?? (() => Date.now());
  const getSigningKeyInfo = createSigningKeyCache(options.signingKeyPair ?? null);
  const cfUsageMonitor = createAdminCfUsageMonitor();
  const ipLimiter = new KeyedRateLimiter(IP_BURST, IP_RATE_PER_SEC);
  const devicePollLastSeen = new Map();

  function recordAndCheckDevicePoll(deviceCodeHash, intervalSec, nowMs) {
    if (devicePollLastSeen.size >= MAX_DEVICE_POLL_ENTRIES) {
      for (const [k, entry] of devicePollLastSeen) {
        if (nowMs >= entry.expiresAt) devicePollLastSeen.delete(k);
      }
      if (devicePollLastSeen.size >= MAX_DEVICE_POLL_ENTRIES) {
        devicePollLastSeen.clear();
      }
    }
    const prev = devicePollLastSeen.get(deviceCodeHash);
    if (prev && nowMs - prev.lastPollMs < intervalSec * 1000) {
      prev.lastPollMs = nowMs;
      return false;
    }
    devicePollLastSeen.set(deviceCodeHash, {
      lastPollMs: nowMs,
      expiresAt: nowMs + 15 * 60 * 1000,
    });
    return true;
  }

  async function dispatchFetch(request, env, url, pathname, nowMs) {
    if (pathname === "/health") {
      if (request.method !== "GET" && request.method !== "HEAD") {
        return jsonResponse(
          405,
          { ok: false, error: "method_not_allowed" },
          { allow: "GET, HEAD" },
        );
      }
      return jsonResponse(200, { ok: true, service: SERVICE_NAME, version: SERVICE_VERSION });
    }

    const keyInfo = await getSigningKeyInfo(env);

    if (pathname === "/.well-known/jwks.json") {
      if (request.method !== "GET" && request.method !== "HEAD") {
        return jsonResponse(
          405,
          { ok: false, error: "method_not_allowed" },
          { allow: "GET, HEAD" },
        );
      }
      if (!keyInfo) {
        return jsonResponse(503, { ok: false, error: "signing_key_not_configured" });
      }
      return jsonResponse(
        200,
        { keys: [keyInfo.publicJwk] },
        { "cache-control": "public, max-age=300" },
      );
    }

    const db = env.DB;
    const bucket = env.SYNC_BUCKET;
    if (!db || !bucket) {
      return jsonResponse(503, { ok: false, error: "storage_not_configured" });
    }

    const oauthStartMatch = /^\/auth\/(github|apple|google)\/start$/.exec(pathname);
    if (oauthStartMatch) {
      if (request.method !== "GET") {
        return jsonResponse(405, { ok: false, error: "method_not_allowed" }, { allow: "GET" });
      }
      return handleOAuthStart(oauthStartMatch[1], { request, url, env, keyInfo, nowMs });
    }

    const oauthCbMatch = /^\/auth\/(github|apple|google)\/callback$/.exec(pathname);
    if (oauthCbMatch) {
      const provider = oauthCbMatch[1];
      const allowed = provider === "apple" ? ["GET", "POST"] : ["GET"];
      if (!allowed.includes(request.method)) {
        return jsonResponse(
          405,
          { ok: false, error: "method_not_allowed" },
          { allow: allowed.join(", ") },
        );
      }
      return handleOAuthCallback(provider, { request, url, env, db, keyInfo, fetchImpl, nowMs });
    }

    if (pathname === "/auth/dev/login") {
      if (request.method !== "POST") {
        return jsonResponse(405, { ok: false, error: "method_not_allowed" }, { allow: "POST" });
      }
      return handleDevLogin({ request, url, env, db, keyInfo, nowMs });
    }

    const adminResponse = await handleAdminRoute({
      request,
      url,
      pathname,
      env,
      db,
      bucket,
      keyInfo,
      fetchImpl,
      cfUsageMonitor,
      nowMs,
    });
    if (adminResponse) return adminResponse;

    const webApiResponse = await handleWebApiRoute({
      request,
      url,
      pathname,
      env,
      db,
      bucket,
      keyInfo,
      nowMs,
    });
    if (webApiResponse) return webApiResponse;

    const hostedResponse = await handleHostedPageRoute({
      request,
      url,
      pathname,
      env,
      db,
      bucket,
      keyInfo,
      nowMs,
    });
    if (hostedResponse) return hostedResponse;

    if (pathname === "/v1/device/start") {
      if (request.method !== "POST") {
        return jsonResponse(405, { ok: false, error: "method_not_allowed" }, { allow: "POST" });
      }
      if (!ipLimiter.allow(`start:${getClientIp(request)}`, nowMs)) {
        return jsonResponse(429, { ok: false, error: "rate_limited" });
      }
      const body = await readJsonBody(request);
      if (body.errorStatus) {
        return jsonResponse(body.errorStatus, { ok: false, error: body.error });
      }
      const clientKind =
        typeof body.data.clientKind === "string" ? body.data.clientKind.trim() : "";
      const clientName =
        typeof body.data.clientName === "string" ? body.data.clientName.trim() : "";
      if (!clientKind || clientKind.length > 32 || !clientName || clientName.length > 128) {
        return jsonResponse(400, { ok: false, error: "invalid_client_info" });
      }
      const created = await createDeviceCode(db, { clientKind, clientName, nowMs });
      const verificationUri = `${url.origin}/device`;
      return jsonResponse(200, {
        deviceCode: created.deviceCode,
        userCode: created.userCode,
        verificationUri,
        verificationUriComplete: `${verificationUri}?user_code=${encodeURIComponent(created.userCode)}`,
        expiresIn: created.expiresIn,
        interval: created.interval,
      });
    }

    if (pathname === "/v1/device/poll") {
      if (request.method !== "POST") {
        return jsonResponse(405, { ok: false, error: "method_not_allowed" }, { allow: "POST" });
      }
      const body = await readJsonBody(request);
      if (body.errorStatus) {
        return jsonResponse(body.errorStatus, { ok: false, error: body.error });
      }
      const deviceCode = typeof body.data.deviceCode === "string" ? body.data.deviceCode : "";
      if (!deviceCode) {
        return jsonResponse(400, { ok: false, error: "invalid_device_code" });
      }
      const deviceCodeHash = await sha256Hex(deviceCode);
      const row = await getDeviceCodeByHash(db, deviceCodeHash);
      if (!row) {
        return jsonResponse(404, { ok: false, error: "device_code_not_found" });
      }
      if (row.status === "consumed" || nowMs >= Number(row.expires_at)) {
        return jsonResponse(200, { status: "expired" });
      }
      if (row.status === "denied") {
        return jsonResponse(200, { status: "denied" });
      }
      if (row.status === "pending") {
        const intervalSec = Number(row.interval_sec) || 5;
        if (!recordAndCheckDevicePoll(deviceCodeHash, intervalSec, nowMs)) {
          const nextInterval = Math.min(intervalSec + 5, 30);
          if (nextInterval !== intervalSec) {
            await updateDeviceCodeInterval(db, deviceCodeHash, nextInterval);
          }
          return jsonResponse(200, { status: "slow_down", interval: nextInterval });
        }
        return jsonResponse(200, { status: "pending" });
      }
      if (row.status === "approved") {
        if (!keyInfo) {
          return jsonResponse(503, { ok: false, error: "signing_key_not_configured" });
        }
        const preUser = row.user_id ? await getUserWithProviders(db, row.user_id) : null;
        if (isUserDisabled(preUser)) {
          return jsonResponse(403, { ok: false, error: "account_disabled" });
        }
        const claimed = await consumeApprovedDeviceCode(db, deviceCodeHash);
        const user = claimed ? preUser : null;
        if (!user) {
          return jsonResponse(200, { status: "expired" });
        }
        const session = await createRefreshSession(db, {
          userId: user.id,
          clientKind: row.client_kind,
          clientName: row.client_name,
          nowMs,
        });
        const tokens = await issueUserTokens({
          user,
          sessionId: session.sessionId,
          env,
          keyInfo,
          nowMs,
        });
        return jsonResponse(200, {
          status: "approved",
          accessToken: tokens.accessToken,
          refreshToken: session.refreshToken,
          relayToken: tokens.relayToken,
          user: toPublicUser(user),
        });
      }
      return jsonResponse(200, { status: "expired" });
    }

    if (pathname === "/v1/auth/refresh") {
      if (request.method !== "POST") {
        return jsonResponse(405, { ok: false, error: "method_not_allowed" }, { allow: "POST" });
      }
      if (!keyInfo) {
        return jsonResponse(503, { ok: false, error: "signing_key_not_configured" });
      }
      const body = await readJsonBody(request);
      if (body.errorStatus) {
        return jsonResponse(body.errorStatus, { ok: false, error: body.error });
      }
      const refreshToken = typeof body.data.refreshToken === "string" ? body.data.refreshToken : "";
      if (!refreshToken) {
        return jsonResponse(400, { ok: false, error: "missing_refresh_token" });
      }
      const rotated = await rotateRefreshSession(db, { refreshToken, nowMs });
      if (!rotated.ok) {
        return jsonResponse(rotated.status || 401, { ok: false, error: rotated.error });
      }
      const user = await getUserWithProviders(db, rotated.userId);
      if (!user) {
        return jsonResponse(401, { ok: false, error: "user_not_found" });
      }
      if (isUserDisabled(user)) {
        return jsonResponse(403, { ok: false, error: "account_disabled" });
      }
      const tokens = await issueUserTokens({
        user,
        sessionId: rotated.sessionId,
        env,
        keyInfo,
        nowMs,
      });
      return jsonResponse(200, {
        accessToken: tokens.accessToken,
        refreshToken: rotated.refreshToken,
        relayToken: tokens.relayToken,
        user: toPublicUser(user),
      });
    }

    if (pathname === "/v1/auth/logout") {
      if (request.method !== "POST") {
        return jsonResponse(405, { ok: false, error: "method_not_allowed" }, { allow: "POST" });
      }
      const body = await readJsonBody(request);
      if (body.errorStatus) {
        return jsonResponse(body.errorStatus, { ok: false, error: body.error });
      }
      const refreshToken = typeof body.data.refreshToken === "string" ? body.data.refreshToken : "";
      if (refreshToken) {
        await revokeRefreshSessionByToken(db, refreshToken);
      } else {
        const auth = await authenticateBearer(request, { env, db, keyInfo, nowMs });
        if (auth && !auth.errorStatus) {
          if (auth.sessionId) {
            await revokeUserDeviceOrSession(db, {
              userId: auth.userId,
              sessionId: auth.sessionId,
              nowMs,
            });
          } else {
            await revokeAllUserSessions(db, auth.userId, nowMs);
          }
        }
      }
      return jsonResponse(
        200,
        { ok: true },
        { "set-cookie": clearSessionCookieHeader(url.protocol === "https:") },
      );
    }

    if (
      pathname === "/v1/me" ||
      pathname === "/v1/relay-token" ||
      pathname === "/v1/share-token" ||
      pathname === "/v1/sync/list" ||
      pathname === "/v1/sync/object" ||
      pathname === "/v1/devices" ||
      pathname.startsWith("/v1/devices/")
    ) {
      const auth = await authenticateBearer(request, { env, db, keyInfo, nowMs });
      if (!auth || auth.errorStatus) {
        return jsonResponse(auth?.errorStatus || 401, {
          ok: false,
          error: auth?.error || "unauthorized",
        });
      }

      if (pathname === "/v1/devices" || pathname.startsWith("/v1/devices/")) {
        const deviceResponse = await handleDevicesRoute({
          request,
          url,
          pathname,
          db,
          userId: auth.userId,
          sessionId: auth.sessionId,
          issuer: getIssuer(env),
          keyInfo,
          nowMs,
        });
        if (deviceResponse) return deviceResponse;
        return jsonResponse(404, { ok: false, error: "not_found" });
      }

      if (pathname === "/v1/me") {
        if (request.method === "GET") {
          const usedBytes = await getUserSyncUsage(db, auth.user.id);
          return jsonResponse(200, {
            user: auth.user,
            syncUsage: { usedBytes, quotaBytes: resolveSyncQuotaBytes(env) },
          });
        }
        if (request.method === "DELETE") {
          await deleteUserCascade(db, bucket, auth.user.id);
          return jsonResponse(
            200,
            { deleted: true },
            { "set-cookie": clearSessionCookieHeader(url.protocol === "https:") },
          );
        }
        return jsonResponse(
          405,
          { ok: false, error: "method_not_allowed" },
          { allow: "GET, DELETE" },
        );
      }

      if (pathname === "/v1/relay-token") {
        if (request.method !== "POST") {
          return jsonResponse(405, { ok: false, error: "method_not_allowed" }, { allow: "POST" });
        }
        const tokens = await issueUserTokens({
          user: auth.user,
          sessionId: auth.sessionId,
          env,
          keyInfo,
          nowMs,
        });
        return jsonResponse(200, {
          relayToken: tokens.relayToken,
          expiresAt: tokens.relayExpiresAt,
        });
      }

      if (pathname === "/v1/share-token") {
        if (request.method !== "POST") {
          return jsonResponse(405, { ok: false, error: "method_not_allowed" }, { allow: "POST" });
        }
        const iat = Math.floor(nowMs / 1000);
        const exp = iat + SHARE_TOKEN_TTL_SEC;
        const sharePayload = {
          iss: getIssuer(env),
          aud: SHARE_TOKEN_AUD,
          sub: auth.userId,
          iat,
          exp,
        };
        if (typeof auth.sessionId === "string" && auth.sessionId.length > 0) {
          sharePayload.sid = auth.sessionId;
        }
        const shareToken = await signEd25519Jwt(sharePayload, keyInfo);
        return jsonResponse(200, {
          ok: true,
          shareToken,
          expiresAt: exp * 1000,
        });
      }

      if (pathname === "/v1/sync/list") {
        if (request.method !== "GET") {
          return jsonResponse(405, { ok: false, error: "method_not_allowed" }, { allow: "GET" });
        }
        return handleSyncList({ env, db, userId: auth.user.id });
      }

      if (request.method === "GET") {
        return handleSyncGet({ request, url, env, db, userId: auth.user.id });
      }
      if (request.method === "PUT") {
        return handleSyncPut({ request, url, env, db, userId: auth.user.id, nowMs });
      }
      if (request.method === "DELETE") {
        return handleSyncDelete({ url, env, db, userId: auth.user.id });
      }
      return jsonResponse(
        405,
        { ok: false, error: "method_not_allowed" },
        { allow: "GET, PUT, DELETE" },
      );
    }

    return jsonResponse(404, { ok: false, error: "not_found" });
  }

  return async function handleFetch(request, env = {}) {
    const url = new URL(request.url);
    const pathname = url.pathname;
    const nowMs = now();
    const bearerCors = isBearerCorsPath(pathname);
    const origin = request.headers.get("origin") || "";

    if (bearerCors && request.method === "OPTIONS") {
      if (!isAllowedBearerCorsOrigin(origin, env)) {
        return new Response(null, { status: 403, headers: { vary: "Origin" } });
      }
      return new Response(null, {
        status: 204,
        headers: {
          "access-control-allow-origin": origin,
          vary: "Origin",
          "access-control-allow-methods": BEARER_CORS_METHODS,
          "access-control-allow-headers": BEARER_CORS_HEADERS,
          "access-control-max-age": "600",
        },
      });
    }

    const response = await dispatchFetch(request, env, url, pathname, nowMs);
    return bearerCors ? withBearerCorsHeaders(response, origin, env) : response;
  };
}

const defaultHandler = createAccountWorkerHandler();

export default {
  fetch: defaultHandler,
};
