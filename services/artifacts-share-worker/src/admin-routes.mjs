import { buildShareUrl, getBaseDomain, jsonResponse, readBoundedJson } from "./api-routes.mjs";
import { parseBearerToken } from "./auth.mjs";
import {
  countUserQuotaOverrides,
  deleteUserQuotaOverride,
  getGlobalQuotaSettings,
  listUserQuotaOverrides,
  resolveEffectiveAccountQuotas,
  upsertGlobalQuotaSettings,
  upsertUserQuotaOverride,
} from "./quotas.mjs";

const MAX_ADMIN_JSON_BYTES = 32 * 1024;
const MS_PER_DAY = 86_400_000;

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

function parseLimit(raw, fallback = 25, max = 100) {
  const parsed = Number.parseInt(String(raw ?? ""), 10);
  if (!Number.isFinite(parsed) || parsed < 1) return fallback;
  return Math.min(max, parsed);
}

function parseOffset(raw) {
  const parsed = Number.parseInt(String(raw ?? ""), 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}

function parseMatchedUserIds(url) {
  const raw = url.searchParams.get("matchedUserIds");
  if (!raw) return [];
  const out = [];
  const seen = new Set();
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (!trimmed || trimmed.length > 128 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= 50) break;
  }
  return out;
}

function deriveShareStatus(row, nowMs) {
  if (row.revoked_at !== null && row.revoked_at !== undefined) return "revoked";
  if (row.expires_at !== null && row.expires_at !== undefined && Number(row.expires_at) <= nowMs) {
    return "expired";
  }
  return "active";
}

function formatAdminShareRow(row, env, nowMs) {
  const customSubdomain = row.custom_subdomain ?? null;
  const customPath = customSubdomain ? (row.custom_path ?? "") : null;
  return {
    slug: String(row.slug),
    userId: String(row.user_id),
    title: String(row.title),
    shareUrl: buildShareUrl(row, env),
    customSubdomain,
    customPath,
    revision: Number(row.current_rev ?? 1),
    accessMode: String(row.access_mode || "public"),
    totalBytes: Number(row.total_bytes ?? 0),
    fileCount: Number(row.file_count ?? 0),
    status: deriveShareStatus(row, nowMs),
    expiresAt: row.expires_at != null ? new Date(Number(row.expires_at)).toISOString() : null,
    revokedAt: row.revoked_at != null ? new Date(Number(row.revoked_at)).toISOString() : null,
    createdAt: new Date(Number(row.created_at)).toISOString(),
    updatedAt: new Date(Number(row.updated_at)).toISOString(),
  };
}

async function handleOverview({ db, env, nowMs }) {
  const last24hMs = nowMs - MS_PER_DAY;
  const [shareStats, subStats, topRows, quotas, overriddenAccounts] = await Promise.all([
    db
      .prepare(
        `SELECT
           COUNT(*) AS total_shares,
           SUM(CASE WHEN revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?) THEN 1 ELSE 0 END) AS active_shares,
           SUM(CASE WHEN revoked_at IS NULL AND expires_at IS NOT NULL AND expires_at <= ? THEN 1 ELSE 0 END) AS expired_shares,
           SUM(CASE WHEN revoked_at IS NOT NULL THEN 1 ELSE 0 END) AS revoked_shares,
           COALESCE(SUM(CASE WHEN revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?) THEN total_bytes ELSE 0 END), 0) AS active_bytes,
           COALESCE(SUM(CASE WHEN revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?) THEN file_count ELSE 0 END), 0) AS active_files,
           COUNT(DISTINCT CASE WHEN revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?) THEN user_id END) AS active_creators,
           SUM(CASE WHEN created_at >= ? THEN 1 ELSE 0 END) AS created_last_24h
         FROM published_shares`,
      )
      .bind(nowMs, nowMs, nowMs, nowMs, nowMs, last24hMs)
      .first(),
    db.prepare("SELECT COUNT(*) AS claimed_subdomains FROM account_subdomains").first(),
    db
      .prepare(
        `SELECT user_id,
                COUNT(*) AS active_shares,
                COALESCE(SUM(total_bytes), 0) AS active_bytes,
                COALESCE(SUM(file_count), 0) AS active_files
         FROM published_shares
         WHERE revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)
         GROUP BY user_id
         ORDER BY active_bytes DESC, active_shares DESC, user_id ASC
         LIMIT 10`,
      )
      .bind(nowMs)
      .all(),
    getGlobalQuotaSettings(db, env),
    countUserQuotaOverrides(db),
  ]);

  const rawTop = Array.isArray(topRows?.results) ? topRows.results : [];
  const subdomainsByUser = new Map();
  if (rawTop.length > 0) {
    const ids = rawTop.map((r) => String(r.user_id));
    const placeholders = ids.map(() => "?").join(", ");
    const subRes = await db
      .prepare(
        `SELECT user_id, subdomain
         FROM account_subdomains
         WHERE user_id IN (${placeholders})
         ORDER BY created_at ASC`,
      )
      .bind(...ids)
      .all();
    for (const row of subRes?.results || []) {
      const list = subdomainsByUser.get(row.user_id) || [];
      list.push(String(row.subdomain));
      subdomainsByUser.set(row.user_id, list);
    }
  }

  const topUsers = rawTop.map((row) => ({
    userId: String(row.user_id),
    activeShares: Number(row.active_shares ?? 0),
    activeBytes: Number(row.active_bytes ?? 0),
    activeFiles: Number(row.active_files ?? 0),
    subdomains: subdomainsByUser.get(row.user_id) || [],
  }));

  return jsonResponse(200, {
    ok: true,
    activeShares: Number(shareStats?.active_shares ?? 0),
    expiredShares: Number(shareStats?.expired_shares ?? 0),
    revokedShares: Number(shareStats?.revoked_shares ?? 0),
    totalShares: Number(shareStats?.total_shares ?? 0),
    activeBytes: Number(shareStats?.active_bytes ?? 0),
    activeFiles: Number(shareStats?.active_files ?? 0),
    claimedSubdomains: Number(subStats?.claimed_subdomains ?? 0),
    activeCreators: Number(shareStats?.active_creators ?? 0),
    createdLast24h: Number(shareStats?.created_last_24h ?? 0),
    overriddenAccounts,
    baseDomain: getBaseDomain(env),
    quotas,
    topUsers,
  });
}

async function handleListShares({ url, db, env, nowMs }) {
  const q = (url.searchParams.get("q") || "").trim().slice(0, 120);
  const status = (url.searchParams.get("status") || "all").trim().toLowerCase();
  const accessMode = (url.searchParams.get("accessMode") || "all").trim().toLowerCase();
  const userId = (url.searchParams.get("userId") || "").trim();
  const subdomain = (url.searchParams.get("subdomain") || "").trim().toLowerCase();
  const sort = (url.searchParams.get("sort") || "updated").trim().toLowerCase();
  const limit = parseLimit(url.searchParams.get("limit"), 25, 100);
  const offset = parseOffset(url.searchParams.get("offset"));
  const matchedUserIds = parseMatchedUserIds(url);

  const where = [];
  const params = [];

  if (q) {
    const pattern = `%${escapeSqlLike(q.toLowerCase())}%`;
    const orParts = [
      "lower(slug) LIKE ? ESCAPE '\\'",
      "lower(title) LIKE ? ESCAPE '\\'",
      "lower(user_id) LIKE ? ESCAPE '\\'",
      "lower(COALESCE(custom_subdomain, '')) LIKE ? ESCAPE '\\'",
      "lower(COALESCE(custom_path, '')) LIKE ? ESCAPE '\\'",
    ];
    params.push(pattern, pattern, pattern, pattern, pattern);
    if (matchedUserIds.length > 0) {
      orParts.push(`user_id IN (${matchedUserIds.map(() => "?").join(", ")})`);
      params.push(...matchedUserIds);
    }
    where.push(`(${orParts.join(" OR ")})`);
  }

  if (status === "active") {
    where.push("revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)");
    params.push(nowMs);
  } else if (status === "expired") {
    where.push("revoked_at IS NULL AND expires_at IS NOT NULL AND expires_at <= ?");
    params.push(nowMs);
  } else if (status === "revoked") {
    where.push("revoked_at IS NOT NULL");
  }

  if (accessMode === "public" || accessMode === "code") {
    where.push("access_mode = ?");
    params.push(accessMode);
  }

  if (userId) {
    where.push("user_id = ?");
    params.push(userId);
  }

  if (subdomain) {
    where.push("custom_subdomain = ?");
    params.push(subdomain);
  }

  let orderBy = "updated_at DESC, slug ASC";
  if (sort === "size") {
    orderBy = "total_bytes DESC, updated_at DESC, slug ASC";
  } else if (sort === "expires") {
    orderBy = "CASE WHEN expires_at IS NULL THEN 1 ELSE 0 END ASC, expires_at ASC, updated_at DESC";
  } else if (sort === "created") {
    orderBy = "created_at DESC, slug ASC";
  }

  const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
  const [countRow, listRes] = await Promise.all([
    db
      .prepare(`SELECT COUNT(*) AS total FROM published_shares ${whereSql}`)
      .bind(...params)
      .first(),
    db
      .prepare(
        `SELECT slug, user_id, title, current_rev, access_mode, total_bytes, file_count,
                expires_at, revoked_at, created_at, updated_at, custom_subdomain, custom_path
         FROM published_shares
         ${whereSql}
         ORDER BY ${orderBy}
         LIMIT ? OFFSET ?`,
      )
      .bind(...params, limit, offset)
      .all(),
  ]);

  const items = (listRes?.results || []).map((row) => formatAdminShareRow(row, env, nowMs));
  return jsonResponse(200, {
    ok: true,
    items,
    total: Number(countRow?.total ?? 0),
    limit,
    offset,
  });
}

async function handleRevokeShare({ db, slug, nowMs }) {
  const updateRes = await db
    .prepare(
      `UPDATE published_shares
       SET revoked_at = ?,
           auth_epoch = auth_epoch + 1,
           custom_subdomain = NULL,
           custom_path = NULL,
           updated_at = ?
       WHERE slug = ? AND revoked_at IS NULL`,
    )
    .bind(nowMs, nowMs, slug)
    .run();

  if (Number(updateRes?.meta?.changes ?? 0) > 0) {
    return jsonResponse(200, { ok: true, slug, revoked: true, alreadyRevoked: false });
  }

  const existing = await db
    .prepare("SELECT slug, revoked_at FROM published_shares WHERE slug = ?")
    .bind(slug)
    .first();
  if (!existing) {
    return jsonResponse(404, { ok: false, error: "share_not_found" });
  }
  return jsonResponse(200, { ok: true, slug, revoked: true, alreadyRevoked: true });
}

async function handleListSubdomains({ url, db, env, nowMs }) {
  const q = (url.searchParams.get("q") || "").trim().slice(0, 120);
  const userId = (url.searchParams.get("userId") || "").trim();
  const limit = parseLimit(url.searchParams.get("limit"), 50, 100);
  const offset = parseOffset(url.searchParams.get("offset"));
  const matchedUserIds = parseMatchedUserIds(url);

  const where = [];
  const params = [];

  if (q) {
    const pattern = `%${escapeSqlLike(q.toLowerCase())}%`;
    const orParts = [
      "lower(s.subdomain) LIKE ? ESCAPE '\\'",
      "lower(s.user_id) LIKE ? ESCAPE '\\'",
    ];
    params.push(pattern, pattern);
    if (matchedUserIds.length > 0) {
      orParts.push(`s.user_id IN (${matchedUserIds.map(() => "?").join(", ")})`);
      params.push(...matchedUserIds);
    }
    where.push(`(${orParts.join(" OR ")})`);
  }

  if (userId) {
    where.push("s.user_id = ?");
    params.push(userId);
  }

  const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
  const baseDomain = getBaseDomain(env);

  const [countRow, listRes] = await Promise.all([
    db
      .prepare(`SELECT COUNT(*) AS total FROM account_subdomains s ${whereSql}`)
      .bind(...params)
      .first(),
    db
      .prepare(
        `SELECT s.subdomain, s.user_id, s.created_at,
                COUNT(p.slug) AS active_shares,
                COALESCE(SUM(p.total_bytes), 0) AS active_bytes
         FROM account_subdomains s
         LEFT JOIN published_shares p
           ON p.custom_subdomain = s.subdomain
          AND p.revoked_at IS NULL
          AND (p.expires_at IS NULL OR p.expires_at > ?)
         ${whereSql}
         GROUP BY s.subdomain, s.user_id, s.created_at
         ORDER BY s.created_at DESC, s.subdomain ASC
         LIMIT ? OFFSET ?`,
      )
      .bind(nowMs, ...params, limit, offset)
      .all(),
  ]);

  const items = (listRes?.results || []).map((row) => ({
    subdomain: String(row.subdomain),
    domain: `${row.subdomain}.${baseDomain}`,
    userId: String(row.user_id),
    createdAt: new Date(Number(row.created_at)).toISOString(),
    activeShares: Number(row.active_shares ?? 0),
    activeBytes: Number(row.active_bytes ?? 0),
  }));

  return jsonResponse(200, {
    ok: true,
    items,
    total: Number(countRow?.total ?? 0),
    limit,
    offset,
    baseDomain,
  });
}

async function handleReclaimSubdomain({ request, url, db, subdomain, nowMs }) {
  let force = url.searchParams.get("force") === "1" || url.searchParams.get("force") === "true";
  if (!force && request.body) {
    const body = await readBoundedJson(request, MAX_ADMIN_JSON_BYTES);
    if (!body.errorStatus && body.data?.force === true) {
      force = true;
    }
  }

  const existing = await db
    .prepare("SELECT subdomain, user_id FROM account_subdomains WHERE subdomain = ?")
    .bind(subdomain)
    .first();
  if (!existing) {
    return jsonResponse(404, { ok: false, error: "subdomain_not_found" });
  }

  if (force) {
    const batchResults = await db.batch([
      db
        .prepare(
          `UPDATE published_shares
           SET revoked_at = ?,
               auth_epoch = auth_epoch + 1,
               custom_subdomain = NULL,
               custom_path = NULL,
               updated_at = ?
           WHERE custom_subdomain = ? AND revoked_at IS NULL
             AND (expires_at IS NULL OR expires_at > ?)`,
        )
        .bind(nowMs, nowMs, subdomain, nowMs),
      db
        .prepare(
          `UPDATE published_shares
           SET custom_subdomain = NULL, custom_path = NULL
           WHERE custom_subdomain = ?`,
        )
        .bind(subdomain),
      db.prepare("DELETE FROM account_subdomains WHERE subdomain = ?").bind(subdomain),
    ]);
    return jsonResponse(200, {
      ok: true,
      subdomain,
      userId: String(existing.user_id),
      reclaimed: true,
      revokedShares: Number(batchResults[0]?.meta?.changes ?? 0),
    });
  }

  const activeRow = await db
    .prepare(
      `SELECT COUNT(*) AS cnt FROM published_shares
       WHERE custom_subdomain = ? AND revoked_at IS NULL
         AND (expires_at IS NULL OR expires_at > ?)`,
    )
    .bind(subdomain, nowMs)
    .first();
  const activeCount = Number(activeRow?.cnt ?? 0);
  if (activeCount > 0) {
    return jsonResponse(409, {
      ok: false,
      error: "subdomain_in_use",
      activeShares: activeCount,
    });
  }

  const batchResults = await db.batch([
    db
      .prepare(
        `UPDATE published_shares
         SET custom_subdomain = NULL, custom_path = NULL
         WHERE custom_subdomain = ?
           AND (revoked_at IS NOT NULL OR (expires_at IS NOT NULL AND expires_at <= ?))`,
      )
      .bind(subdomain, nowMs),
    db
      .prepare(
        `DELETE FROM account_subdomains
         WHERE subdomain = ?
           AND NOT EXISTS (
             SELECT 1 FROM published_shares
             WHERE custom_subdomain = ? AND revoked_at IS NULL
               AND (expires_at IS NULL OR expires_at > ?)
           )`,
      )
      .bind(subdomain, subdomain, nowMs),
  ]);

  if (Number(batchResults[1]?.meta?.changes ?? 0) === 0) {
    const stillExists = await db
      .prepare("SELECT subdomain FROM account_subdomains WHERE subdomain = ?")
      .bind(subdomain)
      .first();
    if (stillExists) {
      return jsonResponse(409, { ok: false, error: "subdomain_in_use" });
    }
    return jsonResponse(404, { ok: false, error: "subdomain_not_found" });
  }

  return jsonResponse(200, {
    ok: true,
    subdomain,
    userId: String(existing.user_id),
    reclaimed: true,
    revokedShares: 0,
  });
}

async function handleGetUserArtifacts({ db, env, userId, nowMs }) {
  const baseDomain = getBaseDomain(env);
  const [quotas, usageRow, subdomainsRes, sharesRes] = await Promise.all([
    resolveEffectiveAccountQuotas(db, env, userId),
    db
      .prepare(
        `SELECT
           COUNT(*) AS total_shares,
           SUM(CASE WHEN revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?) THEN 1 ELSE 0 END) AS active_shares,
           COALESCE(SUM(CASE WHEN revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?) THEN total_bytes ELSE 0 END), 0) AS active_bytes,
           COALESCE(SUM(CASE WHEN revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?) THEN file_count ELSE 0 END), 0) AS active_files
         FROM published_shares
         WHERE user_id = ?`,
      )
      .bind(nowMs, nowMs, nowMs, userId)
      .first(),
    db
      .prepare(
        `SELECT s.subdomain, s.created_at,
                COUNT(p.slug) AS active_shares,
                COALESCE(SUM(p.total_bytes), 0) AS active_bytes
         FROM account_subdomains s
         LEFT JOIN published_shares p
           ON p.custom_subdomain = s.subdomain
          AND p.revoked_at IS NULL
          AND (p.expires_at IS NULL OR p.expires_at > ?)
         WHERE s.user_id = ?
         GROUP BY s.subdomain, s.created_at
         ORDER BY s.created_at ASC`,
      )
      .bind(nowMs, userId)
      .all(),
    db
      .prepare(
        `SELECT slug, user_id, title, current_rev, access_mode, total_bytes, file_count,
                expires_at, revoked_at, created_at, updated_at, custom_subdomain, custom_path
         FROM published_shares
         WHERE user_id = ?
         ORDER BY updated_at DESC, slug ASC
         LIMIT 50`,
      )
      .bind(userId)
      .all(),
  ]);

  return jsonResponse(200, {
    ok: true,
    userId,
    baseDomain,
    usage: {
      totalShares: Number(usageRow?.total_shares ?? 0),
      activeShares: Number(usageRow?.active_shares ?? 0),
      activeBytes: Number(usageRow?.active_bytes ?? 0),
      activeFiles: Number(usageRow?.active_files ?? 0),
    },
    quotas,
    subdomains: (subdomainsRes?.results || []).map((row) => ({
      subdomain: String(row.subdomain),
      domain: `${row.subdomain}.${baseDomain}`,
      createdAt: new Date(Number(row.created_at)).toISOString(),
      activeShares: Number(row.active_shares ?? 0),
      activeBytes: Number(row.active_bytes ?? 0),
    })),
    shares: (sharesRes?.results || []).map((row) => formatAdminShareRow(row, env, nowMs)),
  });
}

export async function handleAdminApiRequest({
  request,
  url,
  pathname,
  env,
  db,
  verifyAdminJwt,
  nowMs,
}) {
  const token = parseBearerToken(request);
  if (!token) {
    return jsonResponse(401, { ok: false, error: "unauthorized" });
  }
  const auth = await verifyAdminJwt(token, { env, nowMs });
  if (!auth) {
    return jsonResponse(401, { ok: false, error: "unauthorized" });
  }
  const adminActor = auth.userId || "admin";

  if (pathname === "/v1/admin/overview") {
    if (request.method !== "GET") {
      return jsonResponse(405, { ok: false, error: "method_not_allowed" }, { allow: "GET" });
    }
    return handleOverview({ db, env, nowMs });
  }

  if (pathname === "/v1/admin/shares") {
    if (request.method !== "GET") {
      return jsonResponse(405, { ok: false, error: "method_not_allowed" }, { allow: "GET" });
    }
    return handleListShares({ url, db, env, nowMs });
  }

  const revokeMatch = /^\/v1\/admin\/shares\/([^/]+)\/revoke$/.exec(pathname);
  if (revokeMatch) {
    if (request.method !== "POST") {
      return jsonResponse(405, { ok: false, error: "method_not_allowed" }, { allow: "POST" });
    }
    const slug = decodePathParam(revokeMatch[1]);
    if (!slug) {
      return jsonResponse(400, { ok: false, error: "invalid_slug" });
    }
    return handleRevokeShare({ db, slug, nowMs });
  }

  if (pathname === "/v1/admin/subdomains") {
    if (request.method !== "GET") {
      return jsonResponse(405, { ok: false, error: "method_not_allowed" }, { allow: "GET" });
    }
    return handleListSubdomains({ url, db, env, nowMs });
  }

  const subMatch = /^\/v1\/admin\/subdomains\/([^/]+)$/.exec(pathname);
  if (subMatch) {
    if (request.method !== "DELETE") {
      return jsonResponse(405, { ok: false, error: "method_not_allowed" }, { allow: "DELETE" });
    }
    const rawSub = decodePathParam(subMatch[1]);
    const subdomain = rawSub ? rawSub.toLowerCase() : null;
    if (!subdomain) {
      return jsonResponse(400, { ok: false, error: "invalid_subdomain" });
    }
    return handleReclaimSubdomain({ request, url, db, subdomain, nowMs });
  }

  if (pathname === "/v1/admin/quotas") {
    if (request.method !== "GET") {
      return jsonResponse(405, { ok: false, error: "method_not_allowed" }, { allow: "GET" });
    }
    const [global, overrides] = await Promise.all([
      getGlobalQuotaSettings(db, env),
      listUserQuotaOverrides(db),
    ]);
    return jsonResponse(200, { ok: true, global, overrides });
  }

  if (pathname === "/v1/admin/quotas/global") {
    if (request.method !== "PUT") {
      return jsonResponse(405, { ok: false, error: "method_not_allowed" }, { allow: "PUT" });
    }
    const body = await readBoundedJson(request, MAX_ADMIN_JSON_BYTES);
    if (body.errorStatus) {
      return jsonResponse(body.errorStatus, { ok: false, error: body.error });
    }
    const res = await upsertGlobalQuotaSettings(db, env, body.data, {
      updatedBy: adminActor,
      nowMs,
    });
    if (res.errorStatus) {
      return jsonResponse(res.errorStatus, {
        ok: false,
        error: res.error,
        ...(res.field ? { field: res.field } : {}),
      });
    }
    return jsonResponse(200, { ok: true, global: res.global });
  }

  const userQuotaMatch = /^\/v1\/admin\/quotas\/users\/([^/]+)$/.exec(pathname);
  if (userQuotaMatch) {
    const userId = decodePathParam(userQuotaMatch[1]);
    if (!userId) {
      return jsonResponse(400, { ok: false, error: "invalid_user_id" });
    }
    if (request.method === "PUT") {
      const body = await readBoundedJson(request, MAX_ADMIN_JSON_BYTES);
      if (body.errorStatus) {
        return jsonResponse(body.errorStatus, { ok: false, error: body.error });
      }
      const res = await upsertUserQuotaOverride(db, {
        userId,
        input: body.data,
        updatedBy: adminActor,
        nowMs,
      });
      if (res.errorStatus) {
        return jsonResponse(res.errorStatus, {
          ok: false,
          error: res.error,
          ...(res.field ? { field: res.field } : {}),
        });
      }
      const effective = await resolveEffectiveAccountQuotas(db, env, userId);
      return jsonResponse(200, {
        ok: true,
        userId,
        deleted: res.deleted,
        override: res.override,
        effective,
      });
    }
    if (request.method === "DELETE") {
      const res = await deleteUserQuotaOverride(db, userId);
      if (res.errorStatus) {
        return jsonResponse(res.errorStatus, { ok: false, error: res.error });
      }
      const effective = await resolveEffectiveAccountQuotas(db, env, userId);
      return jsonResponse(200, { ok: true, userId, deleted: true, effective });
    }
    return jsonResponse(405, { ok: false, error: "method_not_allowed" }, { allow: "PUT, DELETE" });
  }

  const userArtifactsMatch = /^\/v1\/admin\/users\/([^/]+)$/.exec(pathname);
  if (userArtifactsMatch) {
    if (request.method !== "GET") {
      return jsonResponse(405, { ok: false, error: "method_not_allowed" }, { allow: "GET" });
    }
    const userId = decodePathParam(userArtifactsMatch[1]);
    if (!userId) {
      return jsonResponse(400, { ok: false, error: "invalid_user_id" });
    }
    return handleGetUserArtifacts({ db, env, userId, nowMs });
  }

  return jsonResponse(404, { ok: false, error: "not_found" });
}
