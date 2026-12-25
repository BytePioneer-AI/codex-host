import { loadAccountPortalData } from "./account-portal.mjs";
import { isAdminUser } from "./admin-routes.mjs";
import { constantTimeEqual } from "./crypto.mjs";
import { deleteUserCascade, revokeAllUserSessions, revokeUserDeviceOrSession } from "./db.mjs";
import { jsonResponse, readJsonBody } from "./http.mjs";
import { clearSessionCookieHeader, readWebSessionState } from "./oauth.mjs";

const DEFAULT_WEBSITE_ORIGINS = ["https://chost.dev", "https://www.chost.dev"];

export function getWebsiteOrigin(env) {
  const raw = typeof env?.WEBSITE_ORIGIN === "string" ? env.WEBSITE_ORIGIN.trim() : "";
  if (raw) {
    try {
      return new URL(raw).origin;
    } catch {
      // Fall back to canonical production origin
    }
  }
  return "https://chost.dev";
}

function isAllowedWebOrigin(origin, { url, env }) {
  if (typeof origin !== "string" || !origin) return false;
  if (origin === url.origin) return true;
  if (DEFAULT_WEBSITE_ORIGINS.includes(origin)) return true;
  if (origin === getWebsiteOrigin(env)) return true;
  if (env?.ALLOW_DEV_AUTH === "true") {
    try {
      const parsed = new URL(origin);
      if (
        parsed.protocol === "http:" &&
        (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1")
      ) {
        return true;
      }
    } catch {
      return false;
    }
  }
  return false;
}

function buildCorsHeaders(origin, { url, env }) {
  const headers = {
    "cache-control": "no-store",
    vary: "Origin",
  };
  if (origin && isAllowedWebOrigin(origin, { url, env })) {
    headers["access-control-allow-origin"] = origin;
    headers["access-control-allow-credentials"] = "true";
  }
  return headers;
}

function webJson(status, payload, { origin, url, env, extraHeaders = undefined }) {
  return jsonResponse(status, payload, {
    ...buildCorsHeaders(origin, { url, env }),
    ...extraHeaders,
  });
}

function serializeWebUser(user) {
  return {
    id: user.id,
    displayName: user.displayName,
    email: user.email ?? null,
    avatarUrl: user.avatarUrl ?? null,
    tier: user.tier || "free",
    providers: Array.isArray(user.providers) ? user.providers : [],
    createdAt: Number(user.createdAt ?? 0),
  };
}

export async function handleWebApiRoute({
  request,
  url,
  pathname,
  env,
  db,
  bucket,
  keyInfo,
  nowMs,
}) {
  if (!pathname.startsWith("/v1/web/")) return null;

  const origin = request.headers.get("origin") || "";
  const isHttps = url.protocol === "https:";

  if (request.method === "OPTIONS") {
    if (!isAllowedWebOrigin(origin, { url, env })) {
      return new Response(null, { status: 403, headers: { vary: "Origin" } });
    }
    return new Response(null, {
      status: 204,
      headers: {
        ...buildCorsHeaders(origin, { url, env }),
        "access-control-allow-methods": "GET, POST, OPTIONS",
        "access-control-allow-headers": "Content-Type, X-CSRF-Token",
        "access-control-max-age": "600",
      },
    });
  }

  if (pathname === "/v1/web/session") {
    if (request.method !== "GET") {
      return webJson(
        405,
        { ok: false, error: "method_not_allowed" },
        { origin, url, env, extraHeaders: { allow: "GET, OPTIONS" } },
      );
    }
    const sessionState = await readWebSessionState(request, { env, db, keyInfo, nowMs });
    if (!sessionState) {
      return webJson(200, { ok: true, authenticated: false }, { origin, url, env });
    }
    if (sessionState.disabled) {
      const resp = webJson(
        200,
        { ok: true, authenticated: false, disabled: true },
        { origin, url, env },
      );
      resp.headers.append("set-cookie", clearSessionCookieHeader(isHttps));
      return resp;
    }
    return webJson(
      200,
      {
        ok: true,
        authenticated: true,
        user: serializeWebUser(sessionState.user),
        isAdmin: isAdminUser(sessionState.user, env),
        csrfToken: sessionState.csrfToken,
      },
      { origin, url, env },
    );
  }

  if (pathname === "/v1/web/account") {
    if (request.method !== "GET") {
      return webJson(
        405,
        { ok: false, error: "method_not_allowed" },
        { origin, url, env, extraHeaders: { allow: "GET, OPTIONS" } },
      );
    }
    const sessionState = await readWebSessionState(request, { env, db, keyInfo, nowMs });
    if (!sessionState) {
      return webJson(401, { ok: false, error: "unauthorized" }, { origin, url, env });
    }
    if (sessionState.disabled) {
      const resp = webJson(403, { ok: false, error: "account_disabled" }, { origin, url, env });
      resp.headers.append("set-cookie", clearSessionCookieHeader(isHttps));
      return resp;
    }
    const data = await loadAccountPortalData(db, sessionState.user.id, nowMs);
    return webJson(
      200,
      {
        ok: true,
        user: serializeWebUser(sessionState.user),
        isAdmin: isAdminUser(sessionState.user, env),
        csrfToken: sessionState.csrfToken,
        devices: data.devices,
        syncObjects: data.syncObjects,
        serverNowMs: nowMs,
      },
      { origin, url, env },
    );
  }

  const isMutatingRoute =
    pathname === "/v1/web/devices/revoke" ||
    pathname === "/v1/web/logout" ||
    pathname === "/v1/web/logout-all" ||
    pathname === "/v1/web/delete";

  if (!isMutatingRoute) {
    return webJson(404, { ok: false, error: "not_found" }, { origin, url, env });
  }

  if (request.method !== "POST") {
    return webJson(
      405,
      { ok: false, error: "method_not_allowed" },
      { origin, url, env, extraHeaders: { allow: "POST, OPTIONS" } },
    );
  }

  if (!isAllowedWebOrigin(origin, { url, env })) {
    return webJson(403, { ok: false, error: "csrf_failed" }, { origin, url, env });
  }

  const sessionState = await readWebSessionState(request, { env, db, keyInfo, nowMs });
  if (!sessionState) {
    if (pathname === "/v1/web/logout") {
      const resp = webJson(200, { ok: true }, { origin, url, env });
      resp.headers.append("set-cookie", clearSessionCookieHeader(isHttps));
      return resp;
    }
    return webJson(401, { ok: false, error: "unauthorized" }, { origin, url, env });
  }

  const headerCsrf = request.headers.get("x-csrf-token") || "";
  if (!constantTimeEqual(headerCsrf, sessionState.csrfToken)) {
    return webJson(403, { ok: false, error: "csrf_failed" }, { origin, url, env });
  }

  if (pathname === "/v1/web/logout") {
    const resp = webJson(200, { ok: true }, { origin, url, env });
    resp.headers.append("set-cookie", clearSessionCookieHeader(isHttps));
    return resp;
  }

  if (sessionState.disabled) {
    const resp = webJson(403, { ok: false, error: "account_disabled" }, { origin, url, env });
    resp.headers.append("set-cookie", clearSessionCookieHeader(isHttps));
    return resp;
  }

  if (pathname === "/v1/web/devices/revoke") {
    const body = await readJsonBody(request);
    if (body.errorStatus) {
      return webJson(body.errorStatus, { ok: false, error: body.error }, { origin, url, env });
    }
    const deviceId = typeof body.data.deviceId === "string" ? body.data.deviceId.trim() : "";
    const sessionId = typeof body.data.sessionId === "string" ? body.data.sessionId.trim() : "";
    if (!deviceId && !sessionId) {
      return webJson(400, { ok: false, error: "invalid_parameters" }, { origin, url, env });
    }
    const result = await revokeUserDeviceOrSession(db, {
      userId: sessionState.user.id,
      deviceId: deviceId || undefined,
      sessionId: sessionId || undefined,
      nowMs,
    });
    if (!result.ok) {
      return webJson(404, { ok: false, error: result.reason }, { origin, url, env });
    }
    return webJson(200, { ok: true, revokedSession: result.revokedSession }, { origin, url, env });
  }

  if (pathname === "/v1/web/logout-all") {
    await revokeAllUserSessions(db, sessionState.user.id, nowMs);
    const resp = webJson(200, { ok: true }, { origin, url, env });
    resp.headers.append("set-cookie", clearSessionCookieHeader(isHttps));
    return resp;
  }

  // POST /v1/web/delete
  await deleteUserCascade(db, bucket, sessionState.user.id);
  const resp = webJson(200, { ok: true, deleted: true }, { origin, url, env });
  resp.headers.append("set-cookie", clearSessionCookieHeader(isHttps));
  return resp;
}
