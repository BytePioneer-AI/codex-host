export const DEFAULT_ACCOUNT_MAX_SUBDOMAINS = 1;
export const CUSTOM_SUBDOMAIN_PATTERN = /^[a-z0-9](?:[a-z0-9-]{1,30}[a-z0-9])$/;
export const CUSTOM_PATH_SEGMENT_PATTERN = /^[a-z0-9][a-z0-9._-]{0,31}$/;
export const CUSTOM_PATH_MAX_CHARS = 64;
export const CUSTOM_PATH_MAX_SEGMENTS = 3;

export const RESERVED_SUBDOMAINS = new Set([
  "www",
  "api",
  "app",
  "admin",
  "account",
  "accounts",
  "auth",
  "login",
  "oauth",
  "share",
  "shares",
  "share-api",
  "static",
  "assets",
  "cdn",
  "docs",
  "help",
  "support",
  "status",
  "mail",
  "smtp",
  "imap",
  "ftp",
  "ns1",
  "ns2",
  "chost",
  "codexhost",
  "bytepioneer",
  "system",
  "root",
  "localhost",
  "test",
  "staging",
  "dev",
  "preview",
  "blog",
  "home",
  "portal",
  "dashboard",
  "billing",
  "relay",
  "sync",
  "ws",
  "wss",
]);

export function normalizeCustomSubdomain(raw) {
  if (typeof raw !== "string") return null;
  const normalized = raw.trim().toLowerCase();
  if (!CUSTOM_SUBDOMAIN_PATTERN.test(normalized)) return null;
  if (normalized.startsWith("xn--")) return null;
  if (RESERVED_SUBDOMAINS.has(normalized)) return null;
  return normalized;
}

export function normalizeCustomPath(raw) {
  if (raw === undefined || raw === null) return "";
  if (typeof raw !== "string") return null;
  const trimmed = raw
    .trim()
    .toLowerCase()
    .replace(/^\/+|\/+$/g, "");
  if (trimmed.length === 0) return "";
  if (trimmed.length > CUSTOM_PATH_MAX_CHARS) return null;
  if (trimmed.includes("\\") || trimmed.includes(":") || trimmed.includes("\0")) return null;
  const segments = trimmed.split("/");
  if (segments.length > CUSTOM_PATH_MAX_SEGMENTS) return null;
  for (const segment of segments) {
    if (
      segment.length === 0 ||
      segment === "." ||
      segment === ".." ||
      segment.startsWith(".") ||
      segment === "__chost_unlock" ||
      !CUSTOM_PATH_SEGMENT_PATTERN.test(segment)
    ) {
      return null;
    }
  }
  return segments.join("/");
}

export function resolveAccountMaxSubdomains(env) {
  const parsed = Number.parseInt(String(env?.SHARE_ACCOUNT_MAX_SUBDOMAINS ?? ""), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_ACCOUNT_MAX_SUBDOMAINS;
}

export function isUniqueConstraintError(err) {
  const msg = String(err?.message ?? "").toLowerCase();
  return msg.includes("unique") || msg.includes("constraint failed");
}

export async function listUserSubdomains(db, userId) {
  const res = await db
    .prepare("SELECT subdomain FROM account_subdomains WHERE user_id = ? ORDER BY created_at ASC")
    .bind(userId)
    .all();
  return (res.results || []).map((row) => String(row.subdomain));
}

export function buildAtomicClaimSubdomainStatement(
  db,
  { subdomain, userId, nowMs, maxSubdomains },
) {
  return db
    .prepare(
      `INSERT INTO account_subdomains (subdomain, user_id, created_at)
       SELECT ?, ?, ?
       WHERE NOT EXISTS (SELECT 1 FROM account_subdomains WHERE subdomain = ?)
         AND (SELECT COUNT(*) FROM account_subdomains WHERE user_id = ?) < ?
         AND NOT EXISTS (
           SELECT 1 FROM published_shares
           WHERE slug = ? AND custom_subdomain IS NULL AND user_id != ?
             AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)
         )`,
    )
    .bind(subdomain, userId, nowMs, subdomain, userId, maxSubdomains, subdomain, userId, nowMs);
}

export async function classifySubdomainClaimFailure(
  db,
  { subdomain, userId, nowMs, maxSubdomains },
) {
  const existing = await db
    .prepare("SELECT user_id FROM account_subdomains WHERE subdomain = ?")
    .bind(subdomain)
    .first();
  if (existing) {
    if (existing.user_id === userId) {
      return { status: "already_owned" };
    }
    return { errorStatus: 409, error: "subdomain_taken" };
  }

  const conflictingSlug = await db
    .prepare(
      `SELECT slug FROM published_shares
       WHERE slug = ? AND custom_subdomain IS NULL AND user_id != ?
         AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)
       LIMIT 1`,
    )
    .bind(subdomain, userId, nowMs)
    .first();
  if (conflictingSlug) {
    return { errorStatus: 409, error: "subdomain_taken" };
  }

  const owned = await listUserSubdomains(db, userId);
  if (owned.length >= maxSubdomains) {
    return { errorStatus: 429, error: "too_many_subdomains" };
  }

  return { errorStatus: 409, error: "subdomain_taken" };
}

export async function checkSubdomainClaimEligibility({
  db,
  env,
  userId,
  subdomain,
  nowMs,
  maxSubdomains,
}) {
  const existing = await db
    .prepare("SELECT subdomain, user_id FROM account_subdomains WHERE subdomain = ?")
    .bind(subdomain)
    .first();
  if (existing) {
    if (existing.user_id === userId) {
      return { status: "already_owned", needsClaim: false };
    }
    return { errorStatus: 409, error: "subdomain_taken" };
  }

  const conflictingSlug = await db
    .prepare(
      `SELECT slug FROM published_shares
       WHERE slug = ? AND custom_subdomain IS NULL AND user_id != ?
         AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)
       LIMIT 1`,
    )
    .bind(subdomain, userId, nowMs)
    .first();
  if (conflictingSlug) {
    return { errorStatus: 409, error: "subdomain_taken" };
  }

  const owned = await listUserSubdomains(db, userId);
  const limit =
    Number.isInteger(maxSubdomains) && maxSubdomains > 0
      ? maxSubdomains
      : resolveAccountMaxSubdomains(env);
  if (owned.length >= limit) {
    return { errorStatus: 429, error: "too_many_subdomains" };
  }

  return { status: "claimable", needsClaim: true };
}

export async function checkCustomRouteConflict({
  db,
  customSubdomain,
  customPath,
  excludeSlug,
  nowMs,
}) {
  const existing = await db
    .prepare(
      `SELECT slug, expires_at FROM published_shares
       WHERE custom_subdomain = ? AND custom_path = ? AND revoked_at IS NULL
       LIMIT 1`,
    )
    .bind(customSubdomain, customPath)
    .first();
  if (!existing || (excludeSlug && existing.slug === excludeSlug)) {
    return { expiredConflictSlug: null };
  }
  if (existing.expires_at !== null && Number(existing.expires_at) <= nowMs) {
    return { expiredConflictSlug: String(existing.slug) };
  }
  return { errorStatus: 409, error: "custom_path_taken" };
}

export function parseCreateCustomRoute(data) {
  const rawSub = data.customSubdomain;
  const rawPath = data.customPath;

  const hasSub =
    rawSub !== undefined &&
    rawSub !== null &&
    !(typeof rawSub === "string" && rawSub.trim().length === 0);

  if (!hasSub) {
    if (rawSub !== undefined && rawSub !== null && typeof rawSub !== "string") {
      return { errorStatus: 400, error: "invalid_subdomain" };
    }
    if (rawPath !== undefined && rawPath !== null) {
      if (typeof rawPath !== "string") {
        return { errorStatus: 400, error: "invalid_custom_path" };
      }
      const trimmedPath = rawPath.trim().replace(/^\/+|\/+$/g, "");
      if (trimmedPath.length > 0) {
        return { errorStatus: 400, error: "custom_subdomain_required" };
      }
    }
    return { customSubdomain: null, customPath: null };
  }

  const customSubdomain = normalizeCustomSubdomain(rawSub);
  if (!customSubdomain) {
    return { errorStatus: 400, error: "invalid_subdomain" };
  }
  const customPath = normalizeCustomPath(rawPath);
  if (customPath === null) {
    return { errorStatus: 400, error: "invalid_custom_path" };
  }
  return { customSubdomain, customPath };
}

export function parseUpdateCustomRoute(data, existing) {
  const hasSubKey = data.customSubdomain !== undefined;
  const hasPathKey = data.customPath !== undefined;

  if (!hasSubKey && !hasPathKey) {
    const existingSub = existing.custom_subdomain ?? null;
    return {
      customSubdomain: existingSub,
      customPath: existingSub ? (existing.custom_path ?? "") : null,
      routeChanged: false,
    };
  }

  let nextSubdomain;
  if (!hasSubKey) {
    nextSubdomain = existing.custom_subdomain ?? null;
  } else if (
    data.customSubdomain === null ||
    (typeof data.customSubdomain === "string" && data.customSubdomain.trim().length === 0)
  ) {
    nextSubdomain = null;
  } else {
    const normalizedSub = normalizeCustomSubdomain(data.customSubdomain);
    if (!normalizedSub) {
      return { errorStatus: 400, error: "invalid_subdomain" };
    }
    nextSubdomain = normalizedSub;
  }

  if (nextSubdomain === null) {
    if (hasPathKey && data.customPath !== null) {
      if (typeof data.customPath !== "string") {
        return { errorStatus: 400, error: "invalid_custom_path" };
      }
      if (data.customPath.trim().replace(/^\/+|\/+$/g, "").length > 0) {
        return { errorStatus: 400, error: "custom_subdomain_required" };
      }
    }
    return {
      customSubdomain: null,
      customPath: null,
      routeChanged: existing.custom_subdomain !== null && existing.custom_subdomain !== undefined,
    };
  }

  let nextPath;
  if (hasPathKey) {
    const normalizedPath = normalizeCustomPath(data.customPath);
    if (normalizedPath === null) {
      return { errorStatus: 400, error: "invalid_custom_path" };
    }
    nextPath = normalizedPath;
  } else if (nextSubdomain === existing.custom_subdomain) {
    nextPath = existing.custom_path ?? "";
  } else {
    nextPath = "";
  }

  const routeChanged =
    nextSubdomain !== (existing.custom_subdomain ?? null) ||
    nextPath !== (existing.custom_subdomain ? (existing.custom_path ?? "") : null);

  return {
    customSubdomain: nextSubdomain,
    customPath: nextPath,
    routeChanged,
  };
}

export async function handleClaimSubdomain({
  request,
  env,
  db,
  userId,
  nowMs,
  maxSubdomains,
  readSmallJson,
  jsonResponse,
}) {
  if (request.method !== "POST") {
    return jsonResponse(405, { ok: false, error: "method_not_allowed" }, { allow: "POST" });
  }
  const body = await readSmallJson(request);
  if (body.errorStatus) {
    return jsonResponse(body.errorStatus, { ok: false, error: body.error });
  }
  const subdomain = normalizeCustomSubdomain(body.data.subdomain);
  if (!subdomain) {
    return jsonResponse(400, { ok: false, error: "invalid_subdomain" });
  }
  const limit =
    Number.isInteger(maxSubdomains) && maxSubdomains > 0
      ? maxSubdomains
      : resolveAccountMaxSubdomains(env);
  let created = false;
  try {
    const insertRes = await buildAtomicClaimSubdomainStatement(db, {
      subdomain,
      userId,
      nowMs,
      maxSubdomains: limit,
    }).run();
    if (Number(insertRes?.meta?.changes ?? 0) > 0) {
      created = true;
    } else {
      const classified = await classifySubdomainClaimFailure(db, {
        subdomain,
        userId,
        nowMs,
        maxSubdomains: limit,
      });
      if (classified.errorStatus) {
        return jsonResponse(classified.errorStatus, { ok: false, error: classified.error });
      }
    }
  } catch (err) {
    if (!isUniqueConstraintError(err)) throw err;
    const raced = await db
      .prepare("SELECT user_id FROM account_subdomains WHERE subdomain = ?")
      .bind(subdomain)
      .first();
    if (!raced || raced.user_id !== userId) {
      return jsonResponse(409, { ok: false, error: "subdomain_taken" });
    }
  }
  const subdomains = await listUserSubdomains(db, userId);
  return jsonResponse(created ? 201 : 200, { ok: true, subdomain, subdomains });
}

export async function handleReleaseSubdomain({
  request,
  rawParam,
  db,
  userId,
  nowMs,
  jsonResponse,
}) {
  if (request.method !== "DELETE") {
    return jsonResponse(405, { ok: false, error: "method_not_allowed" }, { allow: "DELETE" });
  }
  let rawSubdomain;
  try {
    rawSubdomain = decodeURIComponent(rawParam).trim().toLowerCase();
  } catch {
    return jsonResponse(404, { ok: false, error: "subdomain_not_found" });
  }
  const owned = await db
    .prepare("SELECT subdomain FROM account_subdomains WHERE subdomain = ? AND user_id = ?")
    .bind(rawSubdomain, userId)
    .first();
  if (!owned) {
    return jsonResponse(404, { ok: false, error: "subdomain_not_found" });
  }
  const activeShare = await db
    .prepare(
      `SELECT slug FROM published_shares
       WHERE custom_subdomain = ? AND revoked_at IS NULL
         AND (expires_at IS NULL OR expires_at > ?)
       LIMIT 1`,
    )
    .bind(rawSubdomain, nowMs)
    .first();
  if (activeShare) {
    return jsonResponse(409, { ok: false, error: "subdomain_in_use" });
  }
  const batchResults = await db.batch([
    db
      .prepare(
        `UPDATE published_shares
         SET custom_subdomain = NULL, custom_path = NULL
         WHERE custom_subdomain = ? AND user_id = ?
           AND (revoked_at IS NOT NULL OR (expires_at IS NOT NULL AND expires_at <= ?))`,
      )
      .bind(rawSubdomain, userId, nowMs),
    db
      .prepare(
        `DELETE FROM account_subdomains
         WHERE subdomain = ? AND user_id = ?
           AND NOT EXISTS (
             SELECT 1 FROM published_shares
             WHERE custom_subdomain = ? AND revoked_at IS NULL
               AND (expires_at IS NULL OR expires_at > ?)
           )`,
      )
      .bind(rawSubdomain, userId, rawSubdomain, nowMs),
  ]);
  if (Number(batchResults[1]?.meta?.changes ?? 0) === 0) {
    const stillOwned = await db
      .prepare("SELECT subdomain FROM account_subdomains WHERE subdomain = ? AND user_id = ?")
      .bind(rawSubdomain, userId)
      .first();
    if (stillOwned) {
      return jsonResponse(409, { ok: false, error: "subdomain_in_use" });
    }
    return jsonResponse(404, { ok: false, error: "subdomain_not_found" });
  }
  const subdomains = await listUserSubdomains(db, userId);
  return jsonResponse(200, { ok: true, subdomain: rawSubdomain, subdomains });
}
