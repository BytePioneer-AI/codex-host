import {
  generateAccessCode,
  generateShareSlug,
  hashAccessCode,
  parseBearerToken,
} from "./auth.mjs";
import {
  checkCustomRouteConflict,
  checkSubdomainClaimEligibility,
  handleClaimSubdomain,
  handleReleaseSubdomain,
  isUniqueConstraintError,
  listUserSubdomains,
  parseCreateCustomRoute,
  parseUpdateCustomRoute,
  resolveAccountMaxSubdomains,
} from "./custom-domains.mjs";

export {
  CUSTOM_PATH_MAX_CHARS,
  CUSTOM_PATH_MAX_SEGMENTS,
  CUSTOM_PATH_SEGMENT_PATTERN,
  CUSTOM_SUBDOMAIN_PATTERN,
  DEFAULT_ACCOUNT_MAX_SUBDOMAINS,
  RESERVED_SUBDOMAINS,
  normalizeCustomPath,
  normalizeCustomSubdomain,
} from "./custom-domains.mjs";

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true });

export const MAX_BUNDLE_BYTES = 10 * 1024 * 1024; // 10 MiB
export const MAX_BUNDLE_FILES = 128;
export const MAX_JSON_BODY_BYTES = 16 * 1024 * 1024; // Accommodates base64 expansion of 10 MiB bundle
export const DEFAULT_ACCOUNT_QUOTA_BYTES = 100 * 1024 * 1024; // 100 MiB
export const DEFAULT_ACCOUNT_MAX_SHARES = 50;
export const DEFAULT_TTL_DAYS = 30;
export const ALLOWED_TTL_DAYS = new Set([7, 30, 90]);
const MAX_TITLE_CHARS = 120;
const MAX_PATH_CHARS = 256;
const MAX_SMALL_JSON_BYTES = 16 * 1024;
const MS_PER_DAY = 86_400_000;

export function jsonResponse(status, payload, extraHeaders = undefined) {
  const headers = new Headers({
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      headers.set(k, v);
    }
  }
  return new Response(JSON.stringify(payload), { status, headers });
}

export function normalizeShareRelPath(rawPath) {
  if (typeof rawPath !== "string" || rawPath.length === 0 || rawPath.length > MAX_PATH_CHARS) {
    return null;
  }
  if (rawPath.includes("\\") || rawPath.includes(":") || rawPath.includes("\0")) {
    return null;
  }
  for (let i = 0; i < rawPath.length; i += 1) {
    const code = rawPath.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return null;
  }
  if (rawPath.startsWith("/") || rawPath.endsWith("/")) return null;
  const segments = rawPath.split("/");
  for (const segment of segments) {
    if (segment.length === 0 || segment === "." || segment === ".." || segment.startsWith(".")) {
      return null;
    }
  }
  return segments.join("/");
}

function decodeBase64ToBytes(raw) {
  const stripped = raw.replace(/\s+/g, "");
  const binary = atob(stripped);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

async function readBoundedJson(request, maxBytes) {
  const declared = request.headers.get("content-length");
  if (declared !== null) {
    const parsed = Number.parseInt(declared, 10);
    if (Number.isFinite(parsed) && parsed > maxBytes) {
      return { errorStatus: 413, error: "bundle_too_large" };
    }
  }
  if (!request.body) {
    return { data: {} };
  }
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return { errorStatus: 413, error: "bundle_too_large" };
      }
      chunks.push(value);
    }
  } catch {
    return { errorStatus: 400, error: "invalid_body" };
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  let text;
  try {
    text = textDecoder.decode(merged);
  } catch {
    return { errorStatus: 400, error: "invalid_utf8" };
  }
  if (!text.trim()) return { data: {} };
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { errorStatus: 400, error: "invalid_json" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { errorStatus: 400, error: "invalid_json" };
  }
  return { data: parsed };
}

function parseBundleFiles(rawFiles) {
  if (!Array.isArray(rawFiles) || rawFiles.length === 0) {
    return { errorStatus: 400, error: "files_required" };
  }
  if (rawFiles.length > MAX_BUNDLE_FILES) {
    return { errorStatus: 413, error: "too_many_files" };
  }

  const seenPaths = new Set();
  const files = [];
  let totalBytes = 0;

  for (const raw of rawFiles) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return { errorStatus: 400, error: "invalid_file_entry" };
    }
    const relPath = normalizeShareRelPath(raw.path);
    if (!relPath) {
      return { errorStatus: 400, error: "invalid_file_path" };
    }
    if (seenPaths.has(relPath)) {
      return { errorStatus: 400, error: "duplicate_file_path" };
    }
    seenPaths.add(relPath);

    const mediaType =
      typeof raw.mediaType === "string" && raw.mediaType.trim().length > 0
        ? raw.mediaType.trim().slice(0, 128)
        : "application/octet-stream";

    let bytes;
    if (Array.isArray(raw.bytes)) {
      bytes = Uint8Array.from(raw.bytes);
    } else if (typeof raw.contentBase64 === "string") {
      try {
        bytes = decodeBase64ToBytes(raw.contentBase64);
      } catch {
        return { errorStatus: 400, error: "invalid_file_base64" };
      }
    } else if (typeof raw.content === "string") {
      const encoding = raw.encoding === "utf8" ? "utf8" : "base64";
      if (encoding === "utf8") {
        bytes = textEncoder.encode(raw.content);
      } else {
        try {
          bytes = decodeBase64ToBytes(raw.content);
        } catch {
          return { errorStatus: 400, error: "invalid_file_base64" };
        }
      }
    } else {
      return { errorStatus: 400, error: "invalid_file_content" };
    }

    totalBytes += bytes.byteLength;
    if (totalBytes > MAX_BUNDLE_BYTES) {
      return { errorStatus: 413, error: "bundle_too_large" };
    }
    files.push({ path: relPath, mediaType, bytes });
  }

  return { files, totalBytes };
}

function getBaseDomain(env) {
  return (
    (typeof env?.SHARE_BASE_DOMAIN === "string" && env.SHARE_BASE_DOMAIN.trim().toLowerCase()) ||
    "chost.page"
  );
}

function buildShareUrl(target, env) {
  const baseDomain = getBaseDomain(env);
  if (typeof target === "string") {
    return `https://${target}.${baseDomain}/`;
  }
  const customSubdomain = target?.customSubdomain ?? target?.custom_subdomain ?? null;
  const customPath = target?.customPath ?? target?.custom_path ?? "";
  if (customSubdomain) {
    return customPath
      ? `https://${customSubdomain}.${baseDomain}/${customPath}/`
      : `https://${customSubdomain}.${baseDomain}/`;
  }
  return `https://${target.slug}.${baseDomain}/`;
}

function resolveAccountQuotaBytes(env) {
  const parsed = Number.parseInt(String(env?.SHARE_ACCOUNT_QUOTA_BYTES ?? ""), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_ACCOUNT_QUOTA_BYTES;
}

function resolveAccountMaxShares(env) {
  const parsed = Number.parseInt(String(env?.SHARE_ACCOUNT_MAX_SHARES ?? ""), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_ACCOUNT_MAX_SHARES;
}

function parseTtlDays(raw, { required = false } = {}) {
  if (raw === undefined || raw === null) {
    return required ? { days: DEFAULT_TTL_DAYS } : { days: undefined };
  }
  if (typeof raw !== "number" || !Number.isInteger(raw) || !ALLOWED_TTL_DAYS.has(raw)) {
    return { errorStatus: 400, error: "invalid_ttl_days" };
  }
  return { days: raw };
}

function parseAccessMode(raw, fallback) {
  if (raw === undefined || raw === null) return { accessMode: fallback };
  if (raw !== "public" && raw !== "code") {
    return { errorStatus: 400, error: "invalid_access_mode" };
  }
  return { accessMode: raw };
}

async function getUserActiveUsage(db, userId, nowMs) {
  const row = await db
    .prepare(
      `SELECT COUNT(*) AS share_count, COALESCE(SUM(total_bytes), 0) AS total_bytes
       FROM published_shares
       WHERE user_id = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)`,
    )
    .bind(userId, nowMs)
    .first();
  return {
    shareCount: Number(row?.share_count ?? 0),
    totalBytes: Number(row?.total_bytes ?? 0),
  };
}

async function allocateUniqueSlug(db) {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const slug = generateShareSlug();
    const existing = await db
      .prepare("SELECT slug FROM published_shares WHERE slug = ?")
      .bind(slug)
      .first();
    if (existing) continue;
    const existingSub = await db
      .prepare("SELECT subdomain FROM account_subdomains WHERE subdomain = ?")
      .bind(slug)
      .first();
    if (!existingSub) return slug;
  }
  throw new Error("Failed to allocate unique share slug");
}

function formatShareSummary(row, env) {
  const customSubdomain = row.custom_subdomain ?? null;
  const customPath = customSubdomain ? (row.custom_path ?? "") : null;
  return {
    slug: row.slug,
    shareUrl: buildShareUrl(row, env),
    customSubdomain,
    customPath,
    title: row.title,
    revision: Number(row.current_rev),
    accessMode: row.access_mode,
    totalBytes: Number(row.total_bytes),
    fileCount: Number(row.file_count),
    expiresAt: row.expires_at != null ? new Date(Number(row.expires_at)).toISOString() : null,
    createdAt: new Date(Number(row.created_at)).toISOString(),
    updatedAt: new Date(Number(row.updated_at)).toISOString(),
  };
}

export async function handleApiRequest({
  request,
  pathname,
  env,
  db,
  bucket,
  verifyShareJwt,
  nowMs,
}) {
  const token = parseBearerToken(request);
  if (!token) {
    return jsonResponse(401, { ok: false, error: "unauthorized" });
  }
  const auth = await verifyShareJwt(token, { env, nowMs });
  if (!auth) {
    return jsonResponse(401, { ok: false, error: "unauthorized" });
  }
  const userId = auth.userId;

  // Profile route: GET /v1/profile
  if (pathname === "/v1/profile") {
    if (request.method !== "GET") {
      return jsonResponse(405, { ok: false, error: "method_not_allowed" }, { allow: "GET" });
    }
    const [subdomains, usage] = await Promise.all([
      listUserSubdomains(db, userId),
      getUserActiveUsage(db, userId, nowMs),
    ]);
    return jsonResponse(200, {
      ok: true,
      subdomains,
      maxSubdomains: resolveAccountMaxSubdomains(env),
      activeShares: usage.shareCount,
      maxShares: resolveAccountMaxShares(env),
      usedBytes: usage.totalBytes,
      quotaBytes: resolveAccountQuotaBytes(env),
      baseDomain: getBaseDomain(env),
    });
  }

  // Subdomain collection route: POST /v1/subdomains
  if (pathname === "/v1/subdomains") {
    return handleClaimSubdomain({
      request,
      env,
      db,
      userId,
      nowMs,
      readSmallJson: (req) => readBoundedJson(req, MAX_SMALL_JSON_BYTES),
      jsonResponse,
    });
  }

  // Subdomain item route: DELETE /v1/subdomains/:subdomain
  const subdomainMatch = /^\/v1\/subdomains\/([^/]+)$/.exec(pathname);
  if (subdomainMatch) {
    return handleReleaseSubdomain({
      request,
      rawParam: subdomainMatch[1],
      db,
      userId,
      nowMs,
      jsonResponse,
    });
  }

  // Collection routes: GET /v1/shares, POST /v1/shares
  if (pathname === "/v1/shares") {
    if (request.method === "GET") {
      const result = await db
        .prepare(
          `SELECT slug, title, current_rev, access_mode, total_bytes, file_count,
                  expires_at, created_at, updated_at, custom_subdomain, custom_path
           FROM published_shares
           WHERE user_id = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)
           ORDER BY updated_at DESC`,
        )
        .bind(userId, nowMs)
        .all();
      const shares = (result.results || []).map((row) => formatShareSummary(row, env));
      return jsonResponse(200, { ok: true, shares });
    }

    if (request.method === "POST") {
      const body = await readBoundedJson(request, MAX_JSON_BODY_BYTES);
      if (body.errorStatus) {
        return jsonResponse(body.errorStatus, { ok: false, error: body.error });
      }
      const title =
        typeof body.data.title === "string" && body.data.title.trim().length > 0
          ? body.data.title.trim().slice(0, MAX_TITLE_CHARS)
          : "Shared Artifact";
      const parsedMode = parseAccessMode(body.data.accessMode, "public");
      if (parsedMode.errorStatus) {
        return jsonResponse(parsedMode.errorStatus, { ok: false, error: parsedMode.error });
      }
      const parsedTtl = parseTtlDays(body.data.ttlDays, { required: true });
      if (parsedTtl.errorStatus) {
        return jsonResponse(parsedTtl.errorStatus, { ok: false, error: parsedTtl.error });
      }
      const parsedRoute = parseCreateCustomRoute(body.data);
      if (parsedRoute.errorStatus) {
        return jsonResponse(parsedRoute.errorStatus, { ok: false, error: parsedRoute.error });
      }
      const parsedBundle = parseBundleFiles(body.data.files);
      if (parsedBundle.errorStatus) {
        return jsonResponse(parsedBundle.errorStatus, { ok: false, error: parsedBundle.error });
      }

      const usage = await getUserActiveUsage(db, userId, nowMs);
      if (usage.shareCount >= resolveAccountMaxShares(env)) {
        return jsonResponse(429, { ok: false, error: "too_many_shares" });
      }
      if (usage.totalBytes + parsedBundle.totalBytes > resolveAccountQuotaBytes(env)) {
        return jsonResponse(413, { ok: false, error: "quota_exceeded" });
      }

      let needsSubdomainClaim = false;
      let expiredConflictSlug = null;
      if (parsedRoute.customSubdomain) {
        const subCheck = await checkSubdomainClaimEligibility({
          db,
          env,
          userId,
          subdomain: parsedRoute.customSubdomain,
          nowMs,
        });
        if (subCheck.errorStatus) {
          return jsonResponse(subCheck.errorStatus, { ok: false, error: subCheck.error });
        }
        needsSubdomainClaim = subCheck.needsClaim;

        const routeCheck = await checkCustomRouteConflict({
          db,
          customSubdomain: parsedRoute.customSubdomain,
          customPath: parsedRoute.customPath,
          excludeSlug: null,
          nowMs,
        });
        if (routeCheck.errorStatus) {
          return jsonResponse(routeCheck.errorStatus, { ok: false, error: routeCheck.error });
        }
        expiredConflictSlug = routeCheck.expiredConflictSlug;
      }

      const slug = await allocateUniqueSlug(db);
      const rev = 1;
      const expiresAtMs = nowMs + parsedTtl.days * MS_PER_DAY;
      let accessCode;
      let codeSalt = null;
      let codeHash = null;
      if (parsedMode.accessMode === "code") {
        accessCode = generateAccessCode();
        const hashed = await hashAccessCode(accessCode);
        codeSalt = hashed.saltHex;
        codeHash = hashed.hashHex;
      }

      const uploadedKeys = [];
      try {
        for (const file of parsedBundle.files) {
          const r2Key = `shares/${slug}/r${rev}/${file.path}`;
          await bucket.put(r2Key, file.bytes, {
            httpMetadata: { contentType: file.mediaType },
          });
          uploadedKeys.push(r2Key);
        }

        const statements = [
          ...(needsSubdomainClaim
            ? [
                db
                  .prepare(
                    "INSERT INTO account_subdomains (subdomain, user_id, created_at) VALUES (?, ?, ?)",
                  )
                  .bind(parsedRoute.customSubdomain, userId, nowMs),
              ]
            : []),
          ...(expiredConflictSlug
            ? [
                db
                  .prepare(
                    `UPDATE published_shares
                     SET custom_subdomain = NULL, custom_path = NULL
                     WHERE slug = ? AND revoked_at IS NULL AND expires_at IS NOT NULL AND expires_at <= ?`,
                  )
                  .bind(expiredConflictSlug, nowMs),
              ]
            : []),
          db
            .prepare(
              `INSERT INTO published_shares
               (slug, user_id, title, current_rev, access_mode, code_salt, code_hash,
                auth_epoch, total_bytes, file_count, expires_at, revoked_at, created_at, updated_at,
                custom_subdomain, custom_path)
               VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, NULL, ?, ?, ?, ?)`,
            )
            .bind(
              slug,
              userId,
              title,
              rev,
              parsedMode.accessMode,
              codeSalt,
              codeHash,
              parsedBundle.totalBytes,
              parsedBundle.files.length,
              expiresAtMs,
              nowMs,
              nowMs,
              parsedRoute.customSubdomain,
              parsedRoute.customPath,
            ),
          ...parsedBundle.files.map((file) =>
            db
              .prepare(
                `INSERT INTO share_files (slug, rev, rel_path, r2_key, media_type, byte_length)
                 VALUES (?, ?, ?, ?, ?, ?)`,
              )
              .bind(
                slug,
                rev,
                file.path,
                `shares/${slug}/r${rev}/${file.path}`,
                file.mediaType,
                file.bytes.byteLength,
              ),
          ),
        ];
        await db.batch(statements);
      } catch (err) {
        if (uploadedKeys.length > 0) {
          await bucket.delete(uploadedKeys).catch(() => {});
        }
        if (parsedRoute.customSubdomain && isUniqueConstraintError(err)) {
          const owner = await db
            .prepare("SELECT user_id FROM account_subdomains WHERE subdomain = ?")
            .bind(parsedRoute.customSubdomain)
            .first();
          if (owner && owner.user_id !== userId) {
            return jsonResponse(409, { ok: false, error: "subdomain_taken" });
          }
          return jsonResponse(409, { ok: false, error: "custom_path_taken" });
        }
        throw err;
      }

      return jsonResponse(201, {
        ok: true,
        slug,
        shareUrl: buildShareUrl(
          {
            slug,
            customSubdomain: parsedRoute.customSubdomain,
            customPath: parsedRoute.customPath,
          },
          env,
        ),
        customSubdomain: parsedRoute.customSubdomain,
        customPath: parsedRoute.customPath,
        revision: rev,
        accessMode: parsedMode.accessMode,
        expiresAt: new Date(expiresAtMs).toISOString(),
        ...(accessCode ? { accessCode } : {}),
      });
    }

    return jsonResponse(405, { ok: false, error: "method_not_allowed" }, { allow: "GET, POST" });
  }

  // Item routes: PUT /v1/shares/:slug, DELETE /v1/shares/:slug
  const itemMatch = /^\/v1\/shares\/([a-z0-9]{6,32})$/.exec(pathname);
  if (!itemMatch) {
    return jsonResponse(404, { ok: false, error: "not_found" });
  }
  const slug = itemMatch[1];

  if (request.method === "PUT") {
    const existing = await db
      .prepare(
        `SELECT slug, user_id, title, current_rev, access_mode, code_salt, code_hash,
                auth_epoch, total_bytes, file_count, expires_at, revoked_at,
                custom_subdomain, custom_path
         FROM published_shares
         WHERE slug = ? AND user_id = ?`,
      )
      .bind(slug, userId)
      .first();
    if (!existing || existing.revoked_at !== null) {
      return jsonResponse(404, { ok: false, error: "share_not_found" });
    }

    const body = await readBoundedJson(request, MAX_JSON_BODY_BYTES);
    if (body.errorStatus) {
      return jsonResponse(body.errorStatus, { ok: false, error: body.error });
    }

    const nextTitle =
      typeof body.data.title === "string" && body.data.title.trim().length > 0
        ? body.data.title.trim().slice(0, MAX_TITLE_CHARS)
        : existing.title;

    const parsedMode = parseAccessMode(body.data.accessMode, existing.access_mode);
    if (parsedMode.errorStatus) {
      return jsonResponse(parsedMode.errorStatus, { ok: false, error: parsedMode.error });
    }
    const parsedTtl = parseTtlDays(body.data.ttlDays, { required: false });
    if (parsedTtl.errorStatus) {
      return jsonResponse(parsedTtl.errorStatus, { ok: false, error: parsedTtl.error });
    }
    const parsedRoute = parseUpdateCustomRoute(body.data, existing);
    if (parsedRoute.errorStatus) {
      return jsonResponse(parsedRoute.errorStatus, { ok: false, error: parsedRoute.error });
    }

    const hasFiles = body.data.files !== undefined;
    let parsedBundle = null;
    if (hasFiles) {
      parsedBundle = parseBundleFiles(body.data.files);
      if (parsedBundle.errorStatus) {
        return jsonResponse(parsedBundle.errorStatus, { ok: false, error: parsedBundle.error });
      }
      const usage = await getUserActiveUsage(db, userId, nowMs);
      const isCurrentlyActive = existing.expires_at === null || Number(existing.expires_at) > nowMs;
      const effectiveUsed =
        usage.totalBytes - (isCurrentlyActive ? Number(existing.total_bytes) : 0);
      if (effectiveUsed + parsedBundle.totalBytes > resolveAccountQuotaBytes(env)) {
        return jsonResponse(413, { ok: false, error: "quota_exceeded" });
      }
    }

    let needsSubdomainClaim = false;
    let expiredConflictSlug = null;
    if (parsedRoute.customSubdomain && parsedRoute.routeChanged) {
      if (parsedRoute.customSubdomain !== existing.custom_subdomain) {
        const subCheck = await checkSubdomainClaimEligibility({
          db,
          env,
          userId,
          subdomain: parsedRoute.customSubdomain,
          nowMs,
        });
        if (subCheck.errorStatus) {
          return jsonResponse(subCheck.errorStatus, { ok: false, error: subCheck.error });
        }
        needsSubdomainClaim = subCheck.needsClaim;
      }

      const routeCheck = await checkCustomRouteConflict({
        db,
        customSubdomain: parsedRoute.customSubdomain,
        customPath: parsedRoute.customPath,
        excludeSlug: slug,
        nowMs,
      });
      if (routeCheck.errorStatus) {
        return jsonResponse(routeCheck.errorStatus, { ok: false, error: routeCheck.error });
      }
      expiredConflictSlug = routeCheck.expiredConflictSlug;
    }

    const nextRev = hasFiles ? Number(existing.current_rev) + 1 : Number(existing.current_rev);
    const nextTotalBytes = hasFiles ? parsedBundle.totalBytes : Number(existing.total_bytes);
    const nextFileCount = hasFiles ? parsedBundle.files.length : Number(existing.file_count);
    const nextExpiresAtMs =
      parsedTtl.days !== undefined
        ? nowMs + parsedTtl.days * MS_PER_DAY
        : existing.expires_at != null
          ? Number(existing.expires_at)
          : null;

    const nextAccessMode = parsedMode.accessMode;
    const resetAccessCode = body.data.resetAccessCode === true;
    let nextCodeSalt = existing.code_salt;
    let nextCodeHash = existing.code_hash;
    let nextAuthEpoch = Number(existing.auth_epoch);
    let accessCode;

    if (nextAccessMode === "code") {
      if (existing.access_mode !== "code" || resetAccessCode || !existing.code_hash) {
        accessCode = generateAccessCode();
        const hashed = await hashAccessCode(accessCode);
        nextCodeSalt = hashed.saltHex;
        nextCodeHash = hashed.hashHex;
        nextAuthEpoch += 1;
      }
    } else if (existing.access_mode !== "public") {
      nextCodeSalt = null;
      nextCodeHash = null;
      nextAuthEpoch += 1;
    }

    const uploadedKeys = [];
    try {
      if (hasFiles) {
        for (const file of parsedBundle.files) {
          const r2Key = `shares/${slug}/r${nextRev}/${file.path}`;
          await bucket.put(r2Key, file.bytes, {
            httpMetadata: { contentType: file.mediaType },
          });
          uploadedKeys.push(r2Key);
        }
      }

      const statements = [
        ...(needsSubdomainClaim
          ? [
              db
                .prepare(
                  "INSERT INTO account_subdomains (subdomain, user_id, created_at) VALUES (?, ?, ?)",
                )
                .bind(parsedRoute.customSubdomain, userId, nowMs),
            ]
          : []),
        ...(expiredConflictSlug
          ? [
              db
                .prepare(
                  `UPDATE published_shares
                   SET custom_subdomain = NULL, custom_path = NULL
                   WHERE slug = ? AND revoked_at IS NULL AND expires_at IS NOT NULL AND expires_at <= ?`,
                )
                .bind(expiredConflictSlug, nowMs),
            ]
          : []),
        db
          .prepare(
            `UPDATE published_shares
             SET title = ?, current_rev = ?, access_mode = ?, code_salt = ?, code_hash = ?,
                 auth_epoch = ?, total_bytes = ?, file_count = ?, expires_at = ?, updated_at = ?,
                 custom_subdomain = ?, custom_path = ?
             WHERE slug = ? AND user_id = ? AND revoked_at IS NULL`,
          )
          .bind(
            nextTitle,
            nextRev,
            nextAccessMode,
            nextCodeSalt,
            nextCodeHash,
            nextAuthEpoch,
            nextTotalBytes,
            nextFileCount,
            nextExpiresAtMs,
            nowMs,
            parsedRoute.customSubdomain,
            parsedRoute.customPath,
            slug,
            userId,
          ),
        ...(hasFiles
          ? parsedBundle.files.map((file) =>
              db
                .prepare(
                  `INSERT INTO share_files (slug, rev, rel_path, r2_key, media_type, byte_length)
                   VALUES (?, ?, ?, ?, ?, ?)`,
                )
                .bind(
                  slug,
                  nextRev,
                  file.path,
                  `shares/${slug}/r${nextRev}/${file.path}`,
                  file.mediaType,
                  file.bytes.byteLength,
                ),
            )
          : []),
      ];
      await db.batch(statements);
    } catch (err) {
      if (uploadedKeys.length > 0) {
        await bucket.delete(uploadedKeys).catch(() => {});
      }
      if (parsedRoute.customSubdomain && isUniqueConstraintError(err)) {
        const owner = await db
          .prepare("SELECT user_id FROM account_subdomains WHERE subdomain = ?")
          .bind(parsedRoute.customSubdomain)
          .first();
        if (owner && owner.user_id !== userId) {
          return jsonResponse(409, { ok: false, error: "subdomain_taken" });
        }
        return jsonResponse(409, { ok: false, error: "custom_path_taken" });
      }
      throw err;
    }

    return jsonResponse(200, {
      ok: true,
      slug,
      shareUrl: buildShareUrl(
        {
          slug,
          customSubdomain: parsedRoute.customSubdomain,
          customPath: parsedRoute.customPath,
        },
        env,
      ),
      customSubdomain: parsedRoute.customSubdomain,
      customPath: parsedRoute.customPath,
      revision: nextRev,
      accessMode: nextAccessMode,
      expiresAt: nextExpiresAtMs !== null ? new Date(nextExpiresAtMs).toISOString() : null,
      ...(accessCode ? { accessCode } : {}),
    });
  }

  if (request.method === "DELETE") {
    const updateRes = await db
      .prepare(
        `UPDATE published_shares
         SET revoked_at = ?, auth_epoch = auth_epoch + 1, updated_at = ?
         WHERE slug = ? AND user_id = ? AND revoked_at IS NULL`,
      )
      .bind(nowMs, nowMs, slug, userId)
      .run();

    if (!updateRes?.meta?.changes) {
      const owned = await db
        .prepare("SELECT revoked_at FROM published_shares WHERE slug = ? AND user_id = ?")
        .bind(slug, userId)
        .first();
      if (!owned) {
        return jsonResponse(404, { ok: false, error: "share_not_found" });
      }
    }

    return jsonResponse(200, { ok: true, slug, revoked: true });
  }

  return jsonResponse(405, { ok: false, error: "method_not_allowed" }, { allow: "PUT, DELETE" });
}
