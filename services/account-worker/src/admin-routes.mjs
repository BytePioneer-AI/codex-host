import { ACCOUNT_DEVICE_ONLINE_MS } from "./account-portal.mjs";
import { handleAdminArtifactsProxy } from "./admin-artifacts-proxy.mjs";
import { createAdminCfUsageMonitor } from "./admin-cf-usage.mjs";
import { renderAdminHtml } from "./admin-page.mjs";
import { constantTimeEqual, sha256Hex, signEd25519Jwt, verifyEd25519Jwt } from "./crypto.mjs";
import {
  clearUserSyncData,
  deleteUserCascade,
  getUserWithProviders,
  isUserDisabled,
  revokeAllUserSessions,
  revokeUserDeviceOrSession,
} from "./db.mjs";
import { jsonResponse, parseCookies, readJsonBody, serializeCookie } from "./http.mjs";
import { clearSessionCookieHeader, readWebSession } from "./oauth.mjs";

export const ADMIN_COOKIE_NAME = "chost_admin_session";
const ADMIN_SESSION_AUD = "codexhost-admin-session";
const ADMIN_SESSION_TTL_SEC = 7 * 24 * 60 * 60;
const VALID_TIERS = new Set(["free", "pro", "sponsor", "team"]);
const VALID_PROVIDERS = new Set(["github", "google", "apple", "dev"]);

const ADMIN_PAGE_CSP =
  "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data: https://dl.chost.dev https://avatars.githubusercontent.com https://lh3.googleusercontent.com; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'";

function parseCsvList(raw, { lowercase = false } = {}) {
  if (typeof raw !== "string" || !raw.trim()) return new Set();
  const out = new Set();
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    out.add(lowercase ? trimmed.toLowerCase() : trimmed);
  }
  return out;
}

export function isAdminUser(user, env) {
  if (!user || isUserDisabled(user)) return false;
  const allowedIds = parseCsvList(env?.ADMIN_USER_IDS);
  if (allowedIds.has(user.id)) return true;
  if (typeof user.email === "string" && user.email.trim()) {
    const allowedEmails = parseCsvList(env?.ADMIN_EMAILS, { lowercase: true });
    if (allowedEmails.has(user.email.trim().toLowerCase())) return true;
  }
  return false;
}

function getConfiguredAdminToken(env) {
  return typeof env?.ADMIN_TOKEN === "string" ? env.ADMIN_TOKEN.trim() : "";
}

function adminJson(status, payload, extraHeaders = undefined) {
  return jsonResponse(status, payload, {
    "x-robots-tag": "noindex, nofollow",
    "cache-control": "no-store",
    ...extraHeaders,
  });
}

function adminHtmlResponse(status, html, extraHeaders = undefined) {
  const headers = new Headers({
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "content-security-policy": ADMIN_PAGE_CSP,
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "referrer-policy": "no-referrer",
    "x-robots-tag": "noindex, nofollow",
  });
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      headers.set(k, v);
    }
  }
  return new Response(html, { status, headers });
}

function verifySameOrigin(request, url) {
  const origin = request.headers.get("origin");
  if (origin) {
    return origin === url.origin;
  }
  const referer = request.headers.get("referer");
  if (referer) {
    try {
      return new URL(referer).origin === url.origin;
    } catch {
      return false;
    }
  }
  return false;
}

function clearAdminCookieHeader(isHttps) {
  return serializeCookie(ADMIN_COOKIE_NAME, "", {
    path: "/",
    maxAge: 0,
    httpOnly: true,
    secure: isHttps,
    sameSite: "Lax",
  });
}

async function createAdminTokenCookie(adminToken, { env, keyInfo, nowMs, isHttps }) {
  const iat = Math.floor(nowMs / 1000);
  const issuer = (env?.ACCOUNT_ISSUER || "https://account.chost.dev").trim();
  const tokenHash = (await sha256Hex(`admin-token:${adminToken}`)).slice(0, 24);
  const jwt = await signEd25519Jwt(
    {
      iss: issuer,
      aud: ADMIN_SESSION_AUD,
      sub: "admin-token",
      th: tokenHash,
      iat,
      exp: iat + ADMIN_SESSION_TTL_SEC,
    },
    keyInfo,
  );
  const csrfToken = (await sha256Hex(`admin-csrf:${jwt}`)).slice(0, 32);
  const cookieHeader = serializeCookie(ADMIN_COOKIE_NAME, jwt, {
    path: "/",
    maxAge: ADMIN_SESSION_TTL_SEC,
    httpOnly: true,
    secure: isHttps,
    sameSite: "Lax",
  });
  return { cookieHeader, csrfToken };
}

async function resolveAdminAuth(request, { env, db, keyInfo, nowMs }) {
  const webSession = await readWebSession(request, { env, db, keyInfo, nowMs });
  if (webSession && isAdminUser(webSession.user, env)) {
    const csrfToken = (await sha256Hex(`admin-csrf:${webSession.rawToken}`)).slice(0, 32);
    return {
      ok: true,
      via: "user",
      user: webSession.user,
      userId: webSession.user.id,
      csrfToken,
    };
  }

  const configuredToken = getConfiguredAdminToken(env);
  if (configuredToken && keyInfo) {
    const cookies = parseCookies(request);
    const rawAdmin = cookies.get(ADMIN_COOKIE_NAME);
    if (rawAdmin) {
      const issuer = (env?.ACCOUNT_ISSUER || "https://account.chost.dev").trim();
      const claims = await verifyEd25519Jwt(rawAdmin, keyInfo.publicKey, {
        issuer,
        audience: ADMIN_SESSION_AUD,
        nowMs,
      });
      const expectedHash = (await sha256Hex(`admin-token:${configuredToken}`)).slice(0, 24);
      if (
        claims &&
        claims.sub === "admin-token" &&
        typeof claims.th === "string" &&
        constantTimeEqual(claims.th, expectedHash)
      ) {
        const csrfToken = (await sha256Hex(`admin-csrf:${rawAdmin}`)).slice(0, 32);
        return {
          ok: true,
          via: "token",
          user: null,
          userId: null,
          csrfToken,
        };
      }
    }
  }

  return {
    ok: false,
    tokenConfigured: Boolean(configuredToken),
  };
}

function escapeSqlLike(raw) {
  return String(raw).replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_");
}

function decodePathParam(raw) {
  try {
    const decoded = decodeURIComponent(raw).trim();
    return decoded || null;
  } catch {
    return null;
  }
}

async function handleOverview({ db, nowMs }) {
  const nowDate = new Date(nowMs);
  const startOfTodayUtcMs = Date.UTC(
    nowDate.getUTCFullYear(),
    nowDate.getUTCMonth(),
    nowDate.getUTCDate(),
  );
  const sevenDaysAgoMs = nowMs - 7 * 86_400_000;
  const onlineCutoffMs = nowMs - ACCOUNT_DEVICE_ONLINE_MS;

  const [userStats, deviceStats, sessionStats, syncStats, providerRows, tierRows] =
    await Promise.all([
      db
        .prepare(
          `SELECT
             COUNT(*) AS total_users,
             SUM(CASE WHEN created_at >= ? THEN 1 ELSE 0 END) AS new_today,
             SUM(CASE WHEN created_at >= ? THEN 1 ELSE 0 END) AS new_7d,
             SUM(CASE WHEN disabled_at IS NOT NULL THEN 1 ELSE 0 END) AS disabled_users
           FROM users`,
        )
        .bind(startOfTodayUtcMs, sevenDaysAgoMs)
        .first(),
      db
        .prepare(
          `SELECT
             COUNT(*) AS total_devices,
             SUM(CASE WHEN last_seen_at >= ? THEN 1 ELSE 0 END) AS online_devices,
             SUM(CASE WHEN last_seen_at >= ? THEN 1 ELSE 0 END) AS active_7d_devices
           FROM account_devices`,
        )
        .bind(onlineCutoffMs, sevenDaysAgoMs)
        .first(),
      db
        .prepare(
          `SELECT COUNT(*) AS active_sessions
           FROM refresh_sessions
           WHERE revoked_at IS NULL AND expires_at > ?`,
        )
        .bind(nowMs)
        .first(),
      db
        .prepare(
          `SELECT
             COUNT(DISTINCT user_id) AS sync_users,
             COUNT(*) AS sync_objects,
             COALESCE(SUM(size_bytes), 0) AS sync_bytes
           FROM sync_metadata`,
        )
        .first(),
      db
        .prepare(
          `SELECT lower(provider) AS provider, COUNT(DISTINCT user_id) AS cnt
           FROM oauth_identities
           GROUP BY lower(provider)`,
        )
        .all(),
      db
        .prepare(
          `SELECT tier, COUNT(*) AS cnt
           FROM users
           GROUP BY tier`,
        )
        .all(),
    ]);

  const providers = { github: 0, google: 0, apple: 0 };
  if (Array.isArray(providerRows?.results)) {
    for (const row of providerRows.results) {
      if (row?.provider) providers[row.provider] = Number(row.cnt ?? 0);
    }
  }

  const tiers = { free: 0, pro: 0, sponsor: 0, team: 0 };
  if (Array.isArray(tierRows?.results)) {
    for (const row of tierRows.results) {
      if (row?.tier) tiers[row.tier] = Number(row.cnt ?? 0);
    }
  }

  return adminJson(200, {
    totalUsers: Number(userStats?.total_users ?? 0),
    newTodayUsers: Number(userStats?.new_today ?? 0),
    new7dUsers: Number(userStats?.new_7d ?? 0),
    disabledUsers: Number(userStats?.disabled_users ?? 0),
    totalDevices: Number(deviceStats?.total_devices ?? 0),
    onlineDevices: Number(deviceStats?.online_devices ?? 0),
    active7dDevices: Number(deviceStats?.active_7d_devices ?? 0),
    activeSessions: Number(sessionStats?.active_sessions ?? 0),
    syncUsers: Number(syncStats?.sync_users ?? 0),
    syncObjects: Number(syncStats?.sync_objects ?? 0),
    syncTotalBytes: Number(syncStats?.sync_bytes ?? 0),
    providers,
    tiers,
    generatedAt: new Date(nowMs).toISOString(),
  });
}

async function handleListUsers({ url, db, nowMs }) {
  const q = (url.searchParams.get("q") || "").trim().slice(0, 120);
  const tier = (url.searchParams.get("tier") || "all").trim().toLowerCase();
  const status = (url.searchParams.get("status") || "all").trim().toLowerCase();
  const provider = (url.searchParams.get("provider") || "all").trim().toLowerCase();
  const page = Math.max(1, Number.parseInt(url.searchParams.get("page") || "1", 10) || 1);
  const pageSize = Math.min(
    100,
    Math.max(10, Number.parseInt(url.searchParams.get("pageSize") || "25", 10) || 25),
  );

  const where = [];
  const params = [];

  if (q) {
    const pattern = `%${escapeSqlLike(q.toLowerCase())}%`;
    where.push(
      "(lower(u.display_name) LIKE ? ESCAPE '\\' OR lower(COALESCE(u.email, '')) LIKE ? ESCAPE '\\' OR lower(u.id) LIKE ? ESCAPE '\\')",
    );
    params.push(pattern, pattern, pattern);
  }
  if (tier !== "all" && VALID_TIERS.has(tier)) {
    where.push("u.tier = ?");
    params.push(tier);
  }
  if (status === "active") {
    where.push("u.disabled_at IS NULL");
  } else if (status === "disabled") {
    where.push("u.disabled_at IS NOT NULL");
  }
  if (provider !== "all" && VALID_PROVIDERS.has(provider)) {
    where.push(
      "EXISTS (SELECT 1 FROM oauth_identities oi WHERE oi.user_id = u.id AND lower(oi.provider) = ?)",
    );
    params.push(provider);
  }

  const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
  const countRow = await db
    .prepare(`SELECT COUNT(*) AS total FROM users u ${whereSql}`)
    .bind(...params)
    .first();
  const total = Number(countRow?.total ?? 0);
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const safePage = Math.min(page, totalPages);
  const offset = (safePage - 1) * pageSize;

  const usersRes = await db
    .prepare(
      `SELECT u.id, u.display_name, u.avatar_url, u.email, u.tier, u.disabled_at, u.admin_note, u.created_at, u.updated_at
       FROM users u
       ${whereSql}
       ORDER BY u.created_at DESC, u.id ASC
       LIMIT ? OFFSET ?`,
    )
    .bind(...params, pageSize, offset)
    .all();

  const userRows = Array.isArray(usersRes?.results) ? usersRes.results : [];
  if (userRows.length === 0) {
    return adminJson(200, { items: [], total, page: safePage, pageSize, totalPages });
  }

  const ids = userRows.map((r) => r.id);
  const placeholders = ids.map(() => "?").join(", ");
  const onlineCutoffMs = nowMs - ACCOUNT_DEVICE_ONLINE_MS;

  const [providersRes, devicesRes, sessionsRes, syncRes] = await Promise.all([
    db
      .prepare(
        `SELECT user_id, provider FROM oauth_identities
         WHERE user_id IN (${placeholders})
         ORDER BY created_at ASC`,
      )
      .bind(...ids)
      .all(),
    db
      .prepare(
        `SELECT user_id,
                COUNT(*) AS device_count,
                SUM(CASE WHEN last_seen_at >= ? THEN 1 ELSE 0 END) AS online_count,
                MAX(last_seen_at) AS max_seen_at
         FROM account_devices
         WHERE user_id IN (${placeholders})
         GROUP BY user_id`,
      )
      .bind(onlineCutoffMs, ...ids)
      .all(),
    db
      .prepare(
        `SELECT user_id,
                COUNT(*) AS session_count,
                MAX(last_used_at) AS max_used_at
         FROM refresh_sessions
         WHERE user_id IN (${placeholders}) AND revoked_at IS NULL AND expires_at > ?
         GROUP BY user_id`,
      )
      .bind(...ids, nowMs)
      .all(),
    db
      .prepare(
        `SELECT user_id,
                COUNT(*) AS object_count,
                COALESCE(SUM(size_bytes), 0) AS total_bytes,
                MAX(updated_at) AS max_sync_at
         FROM sync_metadata
         WHERE user_id IN (${placeholders})
         GROUP BY user_id`,
      )
      .bind(...ids)
      .all(),
  ]);

  const providersByUser = new Map();
  for (const row of providersRes?.results || []) {
    const arr = providersByUser.get(row.user_id) || [];
    arr.push(row.provider);
    providersByUser.set(row.user_id, arr);
  }
  const devicesByUser = new Map((devicesRes?.results || []).map((r) => [r.user_id, r]));
  const sessionsByUser = new Map((sessionsRes?.results || []).map((r) => [r.user_id, r]));
  const syncByUser = new Map((syncRes?.results || []).map((r) => [r.user_id, r]));

  const items = userRows.map((u) => {
    const dev = devicesByUser.get(u.id);
    const ses = sessionsByUser.get(u.id);
    const syn = syncByUser.get(u.id);
    const lastActiveAt = Math.max(
      Number(u.updated_at ?? 0),
      Number(dev?.max_seen_at ?? 0),
      Number(ses?.max_used_at ?? 0),
      Number(syn?.max_sync_at ?? 0),
    );
    return {
      id: u.id,
      displayName: u.display_name,
      avatarUrl: u.avatar_url ?? null,
      email: u.email ?? null,
      tier: u.tier || "free",
      disabledAt:
        u.disabled_at !== null && u.disabled_at !== undefined ? Number(u.disabled_at) : null,
      adminNote: u.admin_note ?? null,
      createdAt: Number(u.created_at ?? 0),
      updatedAt: Number(u.updated_at ?? 0),
      providers: providersByUser.get(u.id) || [],
      deviceCount: Number(dev?.device_count ?? 0),
      onlineDeviceCount: Number(dev?.online_count ?? 0),
      activeSessionCount: Number(ses?.session_count ?? 0),
      syncObjectCount: Number(syn?.object_count ?? 0),
      syncBytes: Number(syn?.total_bytes ?? 0),
      lastActiveAt,
    };
  });

  return adminJson(200, { items, total, page: safePage, pageSize, totalPages });
}

async function handleGetUserDetail({ db, userId, nowMs }) {
  const userRow = await db
    .prepare(
      `SELECT id, display_name, avatar_url, email, tier, disabled_at, admin_note, created_at, updated_at
       FROM users WHERE id = ?`,
    )
    .bind(userId)
    .first();
  if (!userRow) {
    return adminJson(404, { ok: false, error: "user_not_found" });
  }

  const [providersRes, devicesRes, sessionsRes, syncRes] = await Promise.all([
    db
      .prepare(
        "SELECT provider, email, created_at FROM oauth_identities WHERE user_id = ? ORDER BY created_at ASC",
      )
      .bind(userId)
      .all(),
    db
      .prepare(
        `SELECT device_id, name, platform, app_version, reachability, shareable, session_id, last_seen_at, updated_at
         FROM account_devices
         WHERE user_id = ?
         ORDER BY last_seen_at DESC, device_id ASC`,
      )
      .bind(userId)
      .all(),
    db
      .prepare(
        `SELECT id, client_kind, client_name, created_at, last_used_at, expires_at
         FROM refresh_sessions
         WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ?
         ORDER BY last_used_at DESC, id ASC`,
      )
      .bind(userId, nowMs)
      .all(),
    db
      .prepare(
        `SELECT object_key, etag, size_bytes, updated_at
         FROM sync_metadata
         WHERE user_id = ?
         ORDER BY updated_at DESC, object_key ASC`,
      )
      .bind(userId)
      .all(),
  ]);

  const devices = (devicesRes?.results || []).map((d) => {
    const lastSeenAt = Number(d.last_seen_at ?? 0);
    return {
      deviceId: d.device_id,
      name: d.name,
      platform: d.platform,
      appVersion: d.app_version ?? null,
      reachability: d.reachability ?? null,
      shareable: Boolean(d.shareable),
      sessionId: d.session_id ?? null,
      lastSeenAt,
      updatedAt: Number(d.updated_at ?? 0),
      online: nowMs - lastSeenAt <= ACCOUNT_DEVICE_ONLINE_MS,
    };
  });

  const sessions = (sessionsRes?.results || []).map((s) => ({
    id: s.id,
    clientKind: s.client_kind,
    clientName: s.client_name,
    createdAt: Number(s.created_at ?? 0),
    lastUsedAt: Number(s.last_used_at ?? 0),
    expiresAt: Number(s.expires_at ?? 0),
  }));

  let syncTotalBytes = 0;
  const syncObjects = (syncRes?.results || []).map((o) => {
    const sizeBytes = Number(o.size_bytes ?? 0);
    syncTotalBytes += sizeBytes;
    return {
      key: o.object_key,
      etag: o.etag,
      sizeBytes,
      updatedAt: Number(o.updated_at ?? 0),
    };
  });

  return adminJson(200, {
    user: {
      id: userRow.id,
      displayName: userRow.display_name,
      avatarUrl: userRow.avatar_url ?? null,
      email: userRow.email ?? null,
      tier: userRow.tier || "free",
      disabledAt:
        userRow.disabled_at !== null && userRow.disabled_at !== undefined
          ? Number(userRow.disabled_at)
          : null,
      adminNote: userRow.admin_note ?? null,
      createdAt: Number(userRow.created_at ?? 0),
      updatedAt: Number(userRow.updated_at ?? 0),
      providers: (providersRes?.results || []).map((p) => p.provider),
    },
    devices,
    sessions,
    syncObjects,
    syncTotalBytes,
  });
}

async function handlePatchUser({ request, db, userId, nowMs }) {
  const existing = await db
    .prepare("SELECT id, tier, admin_note FROM users WHERE id = ?")
    .bind(userId)
    .first();
  if (!existing) {
    return adminJson(404, { ok: false, error: "user_not_found" });
  }
  const body = await readJsonBody(request);
  if (body.errorStatus) {
    return adminJson(body.errorStatus, { ok: false, error: body.error });
  }

  let nextTier = existing.tier || "free";
  if (body.data.tier !== undefined) {
    const rawTier = typeof body.data.tier === "string" ? body.data.tier.trim().toLowerCase() : "";
    if (!VALID_TIERS.has(rawTier)) {
      return adminJson(400, { ok: false, error: "invalid_tier" });
    }
    nextTier = rawTier;
  }

  let nextNote = existing.admin_note ?? null;
  if (body.data.adminNote !== undefined) {
    if (body.data.adminNote === null) {
      nextNote = null;
    } else if (typeof body.data.adminNote === "string") {
      const trimmed = body.data.adminNote.trim();
      if (trimmed.length > 1000) {
        return adminJson(400, { ok: false, error: "admin_note_too_long" });
      }
      nextNote = trimmed || null;
    } else {
      return adminJson(400, { ok: false, error: "invalid_admin_note" });
    }
  }

  await db
    .prepare("UPDATE users SET tier = ?, admin_note = ?, updated_at = ? WHERE id = ?")
    .bind(nextTier, nextNote, nowMs, userId)
    .run();

  return adminJson(200, {
    ok: true,
    id: userId,
    tier: nextTier,
    adminNote: nextNote,
    updatedAt: nowMs,
  });
}

function resolveRelayAdminUrl(env) {
  const raw = typeof env?.RELAY_ADMIN_URL === "string" ? env.RELAY_ADMIN_URL.trim() : "";
  if (!raw || !/^https:\/\/[^\s"'<>]+$/i.test(raw)) return "";
  return raw;
}

export async function handleAdminRoute({
  request,
  url,
  pathname,
  env,
  db,
  bucket,
  keyInfo,
  fetchImpl = (input, init) => fetch(input, init),
  cfUsageMonitor = createAdminCfUsageMonitor(),
  nowMs,
}) {
  const isAdminPath = pathname === "/admin" || pathname.startsWith("/v1/admin/");
  if (!isAdminPath) return null;

  const isHttps = url.protocol === "https:";
  const isWrite =
    request.method === "POST" ||
    request.method === "PUT" ||
    request.method === "PATCH" ||
    request.method === "DELETE";

  // Token login endpoint (only active when ADMIN_TOKEN is configured)
  if (pathname === "/v1/admin/auth") {
    const configuredToken = getConfiguredAdminToken(env);
    if (!configuredToken) {
      return adminJson(404, { ok: false, error: "not_found" });
    }
    if (request.method !== "POST") {
      return adminJson(405, { ok: false, error: "method_not_allowed" }, { allow: "POST" });
    }
    if (!verifySameOrigin(request, url)) {
      return adminJson(403, { ok: false, error: "csrf_failed" });
    }
    if (!keyInfo) {
      return adminJson(503, { ok: false, error: "signing_key_not_configured" });
    }
    const body = await readJsonBody(request);
    if (body.errorStatus) {
      return adminJson(body.errorStatus, { ok: false, error: body.error });
    }
    const token = typeof body.data.token === "string" ? body.data.token.trim() : "";
    if (!token || !constantTimeEqual(token, configuredToken)) {
      return adminJson(401, { ok: false, error: "invalid_token" });
    }
    const { cookieHeader, csrfToken } = await createAdminTokenCookie(configuredToken, {
      env,
      keyInfo,
      nowMs,
      isHttps,
    });
    return adminJson(
      200,
      { ok: true, csrfToken, relayAdminUrl: resolveRelayAdminUrl(env) },
      { "set-cookie": cookieHeader },
    );
  }

  const auth = await resolveAdminAuth(request, { env, db, keyInfo, nowMs });

  if (pathname === "/admin") {
    if (request.method !== "GET") {
      return adminJson(405, { ok: false, error: "method_not_allowed" }, { allow: "GET" });
    }
    if (!auth.ok) {
      if (!auth.tokenConfigured) {
        return adminJson(404, { ok: false, error: "not_found" });
      }
      return adminHtmlResponse(
        200,
        renderAdminHtml({
          authenticated: false,
          hasUserAdminList: Boolean(
            (env?.ADMIN_USER_IDS && env.ADMIN_USER_IDS.trim()) ||
            (env?.ADMIN_EMAILS && env.ADMIN_EMAILS.trim()),
          ),
          csrfToken: "",
          adminUser: null,
        }),
      );
    }
    return adminHtmlResponse(
      200,
      renderAdminHtml({
        authenticated: true,
        hasUserAdminList: auth.via === "user",
        csrfToken: auth.csrfToken,
        relayAdminUrl: resolveRelayAdminUrl(env),
        adminUser: auth.user
          ? {
              id: auth.user.id,
              displayName: auth.user.displayName,
              email: auth.user.email,
              avatarUrl: auth.user.avatarUrl,
            }
          : null,
      }),
    );
  }

  // All /v1/admin/* endpoints below require authentication
  if (!auth.ok) {
    if (!auth.tokenConfigured) {
      return adminJson(404, { ok: false, error: "not_found" });
    }
    return adminJson(401, { ok: false, error: "unauthorized" });
  }

  if (isWrite) {
    if (!verifySameOrigin(request, url)) {
      return adminJson(403, { ok: false, error: "csrf_failed" });
    }
    const headerCsrf = request.headers.get("x-csrf-token") || "";
    if (!constantTimeEqual(headerCsrf, auth.csrfToken)) {
      return adminJson(403, { ok: false, error: "csrf_failed" });
    }
  }

  if (pathname === "/v1/admin/logout") {
    if (request.method !== "POST") {
      return adminJson(405, { ok: false, error: "method_not_allowed" }, { allow: "POST" });
    }
    const res = adminJson(200, { ok: true });
    res.headers.append("set-cookie", clearAdminCookieHeader(isHttps));
    if (auth.via === "user") {
      res.headers.append("set-cookie", clearSessionCookieHeader(isHttps));
    }
    return res;
  }

  if (pathname === "/v1/admin/overview") {
    if (request.method !== "GET") {
      return adminJson(405, { ok: false, error: "method_not_allowed" }, { allow: "GET" });
    }
    return handleOverview({ db, nowMs });
  }

  const artifactsProxyRes = await handleAdminArtifactsProxy({
    request,
    url,
    pathname,
    env,
    db,
    keyInfo,
    auth,
    fetchImpl,
    cfUsageMonitor,
    nowMs,
  });
  if (artifactsProxyRes) return artifactsProxyRes;

  if (pathname === "/v1/admin/users") {
    if (request.method !== "GET") {
      return adminJson(405, { ok: false, error: "method_not_allowed" }, { allow: "GET" });
    }
    return handleListUsers({ url, db, nowMs });
  }

  const deviceRevokeMatch = /^\/v1\/admin\/users\/([^/]+)\/devices\/([^/]+)\/revoke$/.exec(
    pathname,
  );
  if (deviceRevokeMatch) {
    if (request.method !== "POST") {
      return adminJson(405, { ok: false, error: "method_not_allowed" }, { allow: "POST" });
    }
    const userId = decodePathParam(deviceRevokeMatch[1]);
    const deviceId = decodePathParam(deviceRevokeMatch[2]);
    if (!userId || !deviceId) {
      return adminJson(400, { ok: false, error: "invalid_parameters" });
    }
    const res = await revokeUserDeviceOrSession(db, { userId, deviceId, nowMs });
    if (!res.ok) {
      return adminJson(404, { ok: false, error: res.reason });
    }
    return adminJson(200, { ok: true, revokedSession: res.revokedSession });
  }

  const sessionRevokeMatch = /^\/v1\/admin\/users\/([^/]+)\/sessions\/([^/]+)\/revoke$/.exec(
    pathname,
  );
  if (sessionRevokeMatch) {
    if (request.method !== "POST") {
      return adminJson(405, { ok: false, error: "method_not_allowed" }, { allow: "POST" });
    }
    const userId = decodePathParam(sessionRevokeMatch[1]);
    const sessionId = decodePathParam(sessionRevokeMatch[2]);
    if (!userId || !sessionId) {
      return adminJson(400, { ok: false, error: "invalid_parameters" });
    }
    const res = await revokeUserDeviceOrSession(db, { userId, sessionId, nowMs });
    if (!res.ok) {
      return adminJson(404, { ok: false, error: res.reason });
    }
    return adminJson(200, { ok: true });
  }

  const userActionMatch =
    /^\/v1\/admin\/users\/([^/]+)\/(disable|enable|revoke-all|sync\/clear)$/.exec(pathname);
  if (userActionMatch) {
    if (request.method !== "POST") {
      return adminJson(405, { ok: false, error: "method_not_allowed" }, { allow: "POST" });
    }
    const userId = decodePathParam(userActionMatch[1]);
    const action = userActionMatch[2];
    if (!userId) {
      return adminJson(400, { ok: false, error: "invalid_user_id" });
    }
    const targetUser = await getUserWithProviders(db, userId);
    if (!targetUser) {
      return adminJson(404, { ok: false, error: "user_not_found" });
    }

    if (action === "disable") {
      if (auth.userId && auth.userId === userId) {
        return adminJson(400, { ok: false, error: "cannot_disable_self" });
      }
      await db.batch([
        db
          .prepare(
            "UPDATE users SET disabled_at = COALESCE(disabled_at, ?), updated_at = ? WHERE id = ?",
          )
          .bind(nowMs, nowMs, userId),
        db
          .prepare(
            "UPDATE refresh_sessions SET revoked_at = COALESCE(revoked_at, ?) WHERE user_id = ?",
          )
          .bind(nowMs, userId),
        db
          .prepare(
            `UPDATE device_pair_requests
             SET status = 'rejected', responder_ciphertext = NULL, initiator_ciphertext = NULL, updated_at = ?
             WHERE user_id = ? AND status IN ('pending', 'verifying', 'approved')`,
          )
          .bind(nowMs, userId),
      ]);
      return adminJson(200, { ok: true, disabledAt: targetUser.disabledAt ?? nowMs });
    }

    if (action === "enable") {
      await db
        .prepare("UPDATE users SET disabled_at = NULL, updated_at = ? WHERE id = ?")
        .bind(nowMs, userId)
        .run();
      return adminJson(200, { ok: true, disabledAt: null });
    }

    if (action === "revoke-all") {
      await revokeAllUserSessions(db, userId, nowMs);
      return adminJson(200, { ok: true });
    }

    const cleared = await clearUserSyncData(db, bucket, userId);
    return adminJson(200, { ok: true, deletedObjects: cleared.deletedObjects });
  }

  const userIdMatch = /^\/v1\/admin\/users\/([^/]+)$/.exec(pathname);
  if (userIdMatch) {
    const userId = decodePathParam(userIdMatch[1]);
    if (!userId) {
      return adminJson(400, { ok: false, error: "invalid_user_id" });
    }
    if (request.method === "GET") {
      return handleGetUserDetail({ db, userId, nowMs });
    }
    if (request.method === "PATCH") {
      return handlePatchUser({ request, db, userId, nowMs });
    }
    if (request.method === "DELETE") {
      if (auth.userId && auth.userId === userId) {
        return adminJson(400, { ok: false, error: "cannot_delete_self" });
      }
      const targetUser = await getUserWithProviders(db, userId);
      if (!targetUser) {
        return adminJson(404, { ok: false, error: "user_not_found" });
      }
      const body = await readJsonBody(request);
      if (body.errorStatus) {
        return adminJson(body.errorStatus, { ok: false, error: body.error });
      }
      const confirm = typeof body.data.confirm === "string" ? body.data.confirm.trim() : "";
      const matchesId = confirm === targetUser.id;
      const matchesEmail = Boolean(
        targetUser.email && confirm.toLowerCase() === targetUser.email.trim().toLowerCase(),
      );
      if (!matchesId && !matchesEmail) {
        return adminJson(400, { ok: false, error: "confirm_mismatch" });
      }
      await deleteUserCascade(db, bucket, userId);
      return adminJson(200, { ok: true, deleted: true });
    }
    return adminJson(
      405,
      { ok: false, error: "method_not_allowed" },
      { allow: "GET, PATCH, DELETE" },
    );
  }

  return adminJson(404, { ok: false, error: "not_found" });
}
