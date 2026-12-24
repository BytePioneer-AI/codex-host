import { sha256Hex } from "./crypto.mjs";
import { getUserSyncUsage } from "./db.mjs";
import { jsonResponse, readBoundedBytes } from "./http.mjs";

export const DEFAULT_SYNC_QUOTA_BYTES = 20 * 1024 * 1024;

const SYNC_KEY_RE =
  /^(?:v1\/(?:roles|preferences|skills)\.json|v1\/avatars\/[0-9a-f]{64}\.(?:png|jpe?g|webp))$/;

export function resolveSyncQuotaBytes(env) {
  const raw = env?.SYNC_QUOTA_BYTES;
  if (raw !== undefined && raw !== null && String(raw).trim() !== "") {
    const parsed = Number.parseInt(String(raw), 10);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return DEFAULT_SYNC_QUOTA_BYTES;
}

export function isValidSyncKey(key) {
  return typeof key === "string" && SYNC_KEY_RE.test(key);
}

export function contentTypeForSyncKey(key) {
  if (key.endsWith(".json")) return "application/json; charset=utf-8";
  if (key.endsWith(".png")) return "image/png";
  if (key.endsWith(".webp")) return "image/webp";
  return "image/jpeg";
}

function normalizeEtagToken(tag) {
  return tag
    .trim()
    .replace(/^W\//i, "")
    .replace(/^"(.*)"$/, "$1");
}

function etagMatchesHeader(headerValue, currentEtag) {
  if (typeof headerValue !== "string" || !headerValue.trim()) return false;
  const trimmed = headerValue.trim();
  if (trimmed === "*") return true;
  const target = normalizeEtagToken(currentEtag);
  return trimmed.split(",").some((part) => normalizeEtagToken(part) === target);
}

export async function handleSyncList({ env, db, userId }) {
  const quotaBytes = resolveSyncQuotaBytes(env);
  const { results } = await db
    .prepare(
      `SELECT object_key, etag, size_bytes, updated_at
       FROM sync_metadata
       WHERE user_id = ?
       ORDER BY object_key ASC`,
    )
    .bind(userId)
    .all();

  let usedBytes = 0;
  const objects = [];
  if (Array.isArray(results)) {
    for (const row of results) {
      const sizeBytes = Number(row.size_bytes ?? 0);
      usedBytes += sizeBytes;
      objects.push({
        key: row.object_key,
        etag: row.etag,
        sizeBytes,
        updatedAt: Number(row.updated_at ?? 0),
      });
    }
  }

  return jsonResponse(200, { objects, usedBytes, quotaBytes });
}

export async function handleSyncGet({ request, url, env, db, userId }) {
  const key = url.searchParams.get("key") || "";
  if (!isValidSyncKey(key)) {
    return jsonResponse(400, { ok: false, error: "invalid_sync_key" });
  }

  const meta = await db
    .prepare(
      "SELECT etag, size_bytes, updated_at FROM sync_metadata WHERE user_id = ? AND object_key = ?",
    )
    .bind(userId, key)
    .first();

  if (!meta) {
    return jsonResponse(404, { ok: false, error: "not_found" });
  }

  const ifNoneMatch = request.headers.get("if-none-match");
  if (ifNoneMatch && etagMatchesHeader(ifNoneMatch, meta.etag)) {
    return new Response(null, {
      status: 304,
      headers: {
        etag: meta.etag,
        "cache-control": "no-store",
      },
    });
  }

  const r2Obj = await env.SYNC_BUCKET.get(`users/${userId}/${key}`);
  if (!r2Obj) {
    return jsonResponse(404, { ok: false, error: "not_found" });
  }

  const body = await r2Obj.arrayBuffer();
  return new Response(body, {
    status: 200,
    headers: {
      "content-type": r2Obj.httpMetadata?.contentType || contentTypeForSyncKey(key),
      etag: meta.etag,
      "cache-control": "no-store",
    },
  });
}

export async function handleSyncPut({ request, url, env, db, userId, nowMs }) {
  const key = url.searchParams.get("key") || "";
  if (!isValidSyncKey(key)) {
    return jsonResponse(400, { ok: false, error: "invalid_sync_key" });
  }

  const quotaBytes = resolveSyncQuotaBytes(env);
  const bodyRead = await readBoundedBytes(request, quotaBytes);
  if (bodyRead.tooLarge) {
    return jsonResponse(413, { ok: false, error: "quota_exceeded", quotaBytes });
  }
  if (bodyRead.invalid) {
    return jsonResponse(400, { ok: false, error: "invalid_body" });
  }

  const existing = await db
    .prepare("SELECT etag, size_bytes FROM sync_metadata WHERE user_id = ? AND object_key = ?")
    .bind(userId, key)
    .first();

  const ifMatch = request.headers.get("if-match");
  if (ifMatch !== null) {
    if (!existing || !etagMatchesHeader(ifMatch, existing.etag)) {
      return jsonResponse(412, { ok: false, error: "precondition_failed" });
    }
  }

  const currentUsed = await getUserSyncUsage(db, userId);
  const existingSize = Number(existing?.size_bytes ?? 0);
  const nextUsed = currentUsed - existingSize + bodyRead.bytes.byteLength;
  if (nextUsed > quotaBytes) {
    return jsonResponse(413, {
      ok: false,
      error: "quota_exceeded",
      usedBytes: currentUsed,
      quotaBytes,
    });
  }

  const contentType = contentTypeForSyncKey(key);
  const etag = `"${(await sha256Hex(bodyRead.bytes)).slice(0, 32)}"`;

  await env.SYNC_BUCKET.put(`users/${userId}/${key}`, bodyRead.bytes, {
    httpMetadata: { contentType },
  });

  await db
    .prepare(
      `INSERT INTO sync_metadata (user_id, object_key, etag, size_bytes, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (user_id, object_key) DO UPDATE SET
         etag = excluded.etag,
         size_bytes = excluded.size_bytes,
         updated_at = excluded.updated_at`,
    )
    .bind(userId, key, etag, bodyRead.bytes.byteLength, nowMs)
    .run();

  return jsonResponse(200, {
    key,
    etag,
    sizeBytes: bodyRead.bytes.byteLength,
    updatedAt: nowMs,
  });
}

export async function handleSyncDelete({ url, env, db, userId }) {
  const key = url.searchParams.get("key") || "";
  if (!isValidSyncKey(key)) {
    return jsonResponse(400, { ok: false, error: "invalid_sync_key" });
  }

  await env.SYNC_BUCKET.delete(`users/${userId}/${key}`);
  await db
    .prepare("DELETE FROM sync_metadata WHERE user_id = ? AND object_key = ?")
    .bind(userId, key)
    .run();

  return jsonResponse(200, { deleted: true });
}
