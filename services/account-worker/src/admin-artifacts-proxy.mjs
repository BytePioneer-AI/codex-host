import { signEd25519Jwt } from "./crypto.mjs";
import { jsonResponse, readJsonBody } from "./http.mjs";

export const SHARE_ADMIN_TOKEN_AUD = "codexhost-artifacts-share-admin";
const SHARE_ADMIN_TOKEN_TTL_SEC = 120;
const DEFAULT_ARTIFACTS_SHARE_API_URL = "https://share-api.chost.dev";

function adminJson(status, payload, extraHeaders = undefined) {
  return jsonResponse(status, payload, {
    "x-robots-tag": "noindex, nofollow",
    "cache-control": "no-store",
    ...extraHeaders,
  });
}

function getIssuer(env) {
  return (
    (typeof env?.ACCOUNT_ISSUER === "string" && env.ACCOUNT_ISSUER.trim()) ||
    "https://account.chost.dev"
  );
}

function getArtifactsApiBaseUrl(env) {
  const configured =
    typeof env?.ARTIFACTS_SHARE_API_URL === "string" ? env.ARTIFACTS_SHARE_API_URL.trim() : "";
  return (configured || DEFAULT_ARTIFACTS_SHARE_API_URL).replace(/\/+$/, "");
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

async function signShareAdminJwt({ auth, env, keyInfo, nowMs }) {
  const iat = Math.floor(nowMs / 1000);
  return signEd25519Jwt(
    {
      iss: getIssuer(env),
      aud: SHARE_ADMIN_TOKEN_AUD,
      sub: auth.userId ?? "admin-token",
      role: "admin",
      iat,
      exp: iat + SHARE_ADMIN_TOKEN_TTL_SEC,
    },
    keyInfo,
  );
}

async function fetchUserMetaMap(db, userIds) {
  const unique = Array.from(
    new Set(userIds.filter((id) => typeof id === "string" && id.length > 0)),
  );
  const map = new Map();
  if (unique.length === 0) return map;

  const chunkSize = 80;
  for (let i = 0; i < unique.length; i += chunkSize) {
    const chunk = unique.slice(i, i + chunkSize);
    const placeholders = chunk.map(() => "?").join(", ");
    const res = await db
      .prepare(`SELECT id, email, display_name FROM users WHERE id IN (${placeholders})`)
      .bind(...chunk)
      .all();
    for (const row of res?.results || []) {
      map.set(String(row.id), {
        userEmail: row.email ?? null,
        userDisplayName: row.display_name ?? null,
      });
    }
  }
  return map;
}

async function findMatchingUserIdsByQuery(db, q) {
  const trimmed = typeof q === "string" ? q.trim() : "";
  if (!trimmed) return [];
  const pattern = `%${escapeSqlLike(trimmed.toLowerCase())}%`;
  const res = await db
    .prepare(
      `SELECT id FROM users
       WHERE lower(COALESCE(email, '')) LIKE ? ESCAPE '\\'
          OR lower(COALESCE(display_name, '')) LIKE ? ESCAPE '\\'
       LIMIT 50`,
    )
    .bind(pattern, pattern)
    .all();
  return (res?.results || []).map((row) => String(row.id));
}

function enrichRecordsWithUserMeta(records, metaMap) {
  if (!Array.isArray(records)) return [];
  return records.map((item) => {
    const meta = metaMap.get(item?.userId);
    return {
      ...item,
      userEmail: meta?.userEmail ?? null,
      userDisplayName: meta?.userDisplayName ?? null,
    };
  });
}

async function callArtifactsAdmin({ env, fetchImpl, path, method = "GET", body, adminJwt }) {
  const targetUrl = `${getArtifactsApiBaseUrl(env)}${path}`;
  const headers = new Headers({
    authorization: `Bearer ${adminJwt}`,
    accept: "application/json",
  });
  let encodedBody;
  if (body !== undefined) {
    headers.set("content-type", "application/json");
    encodedBody = JSON.stringify(body);
  }
  const req = new Request(targetUrl, {
    method,
    headers,
    body: encodedBody,
  });

  let res;
  try {
    if (env?.ARTIFACTS_SHARE_SERVICE && typeof env.ARTIFACTS_SHARE_SERVICE.fetch === "function") {
      res = await env.ARTIFACTS_SHARE_SERVICE.fetch(req);
    } else {
      res = await fetchImpl(req);
    }
  } catch (err) {
    return {
      ok: false,
      status: 502,
      data: {
        ok: false,
        error: "artifacts_upstream_unreachable",
        message: String(err?.message || err || "upstream_error").slice(0, 200),
      },
    };
  }

  let data = null;
  try {
    data = await res.json();
  } catch {
    data = { ok: false, error: "artifacts_upstream_invalid_json" };
  }

  // Never forward upstream 401/403 as 401 to the admin browser, which interprets 401 as
  // browser session expiry and forces logout.
  if (res.status === 401 || res.status === 403) {
    return {
      ok: false,
      status: 502,
      data: {
        ok: false,
        error: "artifacts_upstream_auth_failed",
        upstreamStatus: res.status,
      },
    };
  }

  return {
    ok: res.ok,
    status: res.status,
    data,
  };
}

export async function handleAdminArtifactsProxy({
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
}) {
  if (pathname === "/v1/admin/cloudflare/usage") {
    if (request.method !== "GET") {
      return adminJson(405, { ok: false, error: "method_not_allowed" }, { allow: "GET" });
    }
    const result = await cfUsageMonitor.fetchUsage({ env, url, fetchImpl, nowMs });
    return adminJson(result.status, result.payload);
  }

  const isArtifactsRoute =
    pathname === "/v1/admin/artifacts/overview" ||
    pathname === "/v1/admin/artifacts/shares" ||
    pathname.startsWith("/v1/admin/artifacts/shares/") ||
    pathname === "/v1/admin/artifacts/subdomains" ||
    pathname.startsWith("/v1/admin/artifacts/subdomains/") ||
    pathname === "/v1/admin/artifacts/quotas" ||
    pathname.startsWith("/v1/admin/artifacts/quotas/") ||
    /^\/v1\/admin\/users\/[^/]+\/artifacts$/.test(pathname);

  if (!isArtifactsRoute) {
    return null;
  }

  if (!keyInfo) {
    return adminJson(503, { ok: false, error: "signing_key_not_configured" });
  }

  // GET /v1/admin/artifacts/overview
  if (pathname === "/v1/admin/artifacts/overview") {
    if (request.method !== "GET") {
      return adminJson(405, { ok: false, error: "method_not_allowed" }, { allow: "GET" });
    }
    const adminJwt = await signShareAdminJwt({ auth, env, keyInfo, nowMs });
    const upstream = await callArtifactsAdmin({
      env,
      fetchImpl,
      path: "/v1/admin/overview",
      adminJwt,
    });
    if (!upstream.ok) {
      return adminJson(upstream.status, upstream.data);
    }
    const topUsers = Array.isArray(upstream.data?.topUsers) ? upstream.data.topUsers : [];
    const metaMap = await fetchUserMetaMap(
      db,
      topUsers.map((u) => u.userId),
    );
    return adminJson(200, {
      ...upstream.data,
      topUsers: enrichRecordsWithUserMeta(topUsers, metaMap),
    });
  }

  // GET /v1/admin/artifacts/shares
  if (pathname === "/v1/admin/artifacts/shares") {
    if (request.method !== "GET") {
      return adminJson(405, { ok: false, error: "method_not_allowed" }, { allow: "GET" });
    }
    const qs = new URLSearchParams();
    for (const key of [
      "q",
      "status",
      "accessMode",
      "userId",
      "subdomain",
      "sort",
      "limit",
      "offset",
    ]) {
      const val = url.searchParams.get(key);
      if (val !== null && val !== "") qs.set(key, val);
    }
    const q = url.searchParams.get("q") || "";
    if (q.trim()) {
      const matchedIds = await findMatchingUserIdsByQuery(db, q);
      if (matchedIds.length > 0) {
        qs.set("matchedUserIds", matchedIds.join(","));
      }
    }
    const adminJwt = await signShareAdminJwt({ auth, env, keyInfo, nowMs });
    const querySuffix = qs.toString() ? `?${qs.toString()}` : "";
    const upstream = await callArtifactsAdmin({
      env,
      fetchImpl,
      path: `/v1/admin/shares${querySuffix}`,
      adminJwt,
    });
    if (!upstream.ok) {
      return adminJson(upstream.status, upstream.data);
    }
    const items = Array.isArray(upstream.data?.items) ? upstream.data.items : [];
    const metaMap = await fetchUserMetaMap(
      db,
      items.map((item) => item.userId),
    );
    return adminJson(200, {
      ...upstream.data,
      items: enrichRecordsWithUserMeta(items, metaMap),
    });
  }

  // POST /v1/admin/artifacts/shares/:slug/revoke
  const revokeMatch = /^\/v1\/admin\/artifacts\/shares\/([^/]+)\/revoke$/.exec(pathname);
  if (revokeMatch) {
    if (request.method !== "POST") {
      return adminJson(405, { ok: false, error: "method_not_allowed" }, { allow: "POST" });
    }
    const slug = decodePathParam(revokeMatch[1]);
    if (!slug) {
      return adminJson(400, { ok: false, error: "invalid_slug" });
    }
    const adminJwt = await signShareAdminJwt({ auth, env, keyInfo, nowMs });
    const upstream = await callArtifactsAdmin({
      env,
      fetchImpl,
      path: `/v1/admin/shares/${encodeURIComponent(slug)}/revoke`,
      method: "POST",
      adminJwt,
    });
    return adminJson(upstream.status, upstream.data);
  }

  // GET /v1/admin/artifacts/subdomains
  if (pathname === "/v1/admin/artifacts/subdomains") {
    if (request.method !== "GET") {
      return adminJson(405, { ok: false, error: "method_not_allowed" }, { allow: "GET" });
    }
    const qs = new URLSearchParams();
    for (const key of ["q", "userId", "limit", "offset"]) {
      const val = url.searchParams.get(key);
      if (val !== null && val !== "") qs.set(key, val);
    }
    const q = url.searchParams.get("q") || "";
    if (q.trim()) {
      const matchedIds = await findMatchingUserIdsByQuery(db, q);
      if (matchedIds.length > 0) {
        qs.set("matchedUserIds", matchedIds.join(","));
      }
    }
    const adminJwt = await signShareAdminJwt({ auth, env, keyInfo, nowMs });
    const querySuffix = qs.toString() ? `?${qs.toString()}` : "";
    const upstream = await callArtifactsAdmin({
      env,
      fetchImpl,
      path: `/v1/admin/subdomains${querySuffix}`,
      adminJwt,
    });
    if (!upstream.ok) {
      return adminJson(upstream.status, upstream.data);
    }
    const items = Array.isArray(upstream.data?.items) ? upstream.data.items : [];
    const metaMap = await fetchUserMetaMap(
      db,
      items.map((item) => item.userId),
    );
    return adminJson(200, {
      ...upstream.data,
      items: enrichRecordsWithUserMeta(items, metaMap),
    });
  }

  // DELETE /v1/admin/artifacts/subdomains/:subdomain
  const subMatch = /^\/v1\/admin\/artifacts\/subdomains\/([^/]+)$/.exec(pathname);
  if (subMatch) {
    if (request.method !== "DELETE") {
      return adminJson(405, { ok: false, error: "method_not_allowed" }, { allow: "DELETE" });
    }
    const subdomain = decodePathParam(subMatch[1]);
    if (!subdomain) {
      return adminJson(400, { ok: false, error: "invalid_subdomain" });
    }
    let force = url.searchParams.get("force") === "1" || url.searchParams.get("force") === "true";
    if (!force && request.body) {
      const body = await readJsonBody(request);
      if (!body.errorStatus && body.data?.force === true) {
        force = true;
      }
    }
    const adminJwt = await signShareAdminJwt({ auth, env, keyInfo, nowMs });
    const upstream = await callArtifactsAdmin({
      env,
      fetchImpl,
      path: `/v1/admin/subdomains/${encodeURIComponent(subdomain.toLowerCase())}${force ? "?force=1" : ""}`,
      method: "DELETE",
      adminJwt,
    });
    return adminJson(upstream.status, upstream.data);
  }

  // GET /v1/admin/artifacts/quotas
  if (pathname === "/v1/admin/artifacts/quotas") {
    if (request.method !== "GET") {
      return adminJson(405, { ok: false, error: "method_not_allowed" }, { allow: "GET" });
    }
    const adminJwt = await signShareAdminJwt({ auth, env, keyInfo, nowMs });
    const upstream = await callArtifactsAdmin({
      env,
      fetchImpl,
      path: "/v1/admin/quotas",
      adminJwt,
    });
    if (!upstream.ok) {
      return adminJson(upstream.status, upstream.data);
    }
    const overrides = Array.isArray(upstream.data?.overrides) ? upstream.data.overrides : [];
    const metaMap = await fetchUserMetaMap(
      db,
      overrides.map((item) => item.userId),
    );
    return adminJson(200, {
      ...upstream.data,
      overrides: enrichRecordsWithUserMeta(overrides, metaMap),
    });
  }

  // PUT /v1/admin/artifacts/quotas/global
  if (pathname === "/v1/admin/artifacts/quotas/global") {
    if (request.method !== "PUT") {
      return adminJson(405, { ok: false, error: "method_not_allowed" }, { allow: "PUT" });
    }
    const body = await readJsonBody(request);
    if (body.errorStatus) {
      return adminJson(body.errorStatus, { ok: false, error: body.error });
    }
    const adminJwt = await signShareAdminJwt({ auth, env, keyInfo, nowMs });
    const upstream = await callArtifactsAdmin({
      env,
      fetchImpl,
      path: "/v1/admin/quotas/global",
      method: "PUT",
      body: body.data,
      adminJwt,
    });
    return adminJson(upstream.status, upstream.data);
  }

  // PUT / DELETE /v1/admin/artifacts/quotas/users/:userId
  const userQuotaMatch = /^\/v1\/admin\/artifacts\/quotas\/users\/([^/]+)$/.exec(pathname);
  if (userQuotaMatch) {
    const userId = decodePathParam(userQuotaMatch[1]);
    if (!userId) {
      return adminJson(400, { ok: false, error: "invalid_user_id" });
    }
    if (request.method === "PUT") {
      const body = await readJsonBody(request);
      if (body.errorStatus) {
        return adminJson(body.errorStatus, { ok: false, error: body.error });
      }
      const adminJwt = await signShareAdminJwt({ auth, env, keyInfo, nowMs });
      const upstream = await callArtifactsAdmin({
        env,
        fetchImpl,
        path: `/v1/admin/quotas/users/${encodeURIComponent(userId)}`,
        method: "PUT",
        body: body.data,
        adminJwt,
      });
      return adminJson(upstream.status, upstream.data);
    }
    if (request.method === "DELETE") {
      const adminJwt = await signShareAdminJwt({ auth, env, keyInfo, nowMs });
      const upstream = await callArtifactsAdmin({
        env,
        fetchImpl,
        path: `/v1/admin/quotas/users/${encodeURIComponent(userId)}`,
        method: "DELETE",
        adminJwt,
      });
      return adminJson(upstream.status, upstream.data);
    }
    return adminJson(405, { ok: false, error: "method_not_allowed" }, { allow: "PUT, DELETE" });
  }

  // GET /v1/admin/users/:userId/artifacts
  const userArtifactsMatch = /^\/v1\/admin\/users\/([^/]+)\/artifacts$/.exec(pathname);
  if (userArtifactsMatch) {
    if (request.method !== "GET") {
      return adminJson(405, { ok: false, error: "method_not_allowed" }, { allow: "GET" });
    }
    const userId = decodePathParam(userArtifactsMatch[1]);
    if (!userId) {
      return adminJson(400, { ok: false, error: "invalid_user_id" });
    }
    const adminJwt = await signShareAdminJwt({ auth, env, keyInfo, nowMs });
    const [upstream, metaMap] = await Promise.all([
      callArtifactsAdmin({
        env,
        fetchImpl,
        path: `/v1/admin/users/${encodeURIComponent(userId)}`,
        adminJwt,
      }),
      fetchUserMetaMap(db, [userId]),
    ]);
    if (!upstream.ok) {
      return adminJson(upstream.status, upstream.data);
    }
    const meta = metaMap.get(userId);
    return adminJson(200, {
      ...upstream.data,
      userEmail: meta?.userEmail ?? null,
      userDisplayName: meta?.userDisplayName ?? null,
    });
  }

  return adminJson(404, { ok: false, error: "not_found" });
}
