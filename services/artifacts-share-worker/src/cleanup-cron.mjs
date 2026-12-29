const R2_DELETE_BATCH_SIZE = 500;
const TOMBSTONE_RETENTION_MS = 7 * 86_400_000;

async function deleteR2Keys(bucket, keys) {
  let deleted = 0;
  const unique = [...new Set(keys.filter((k) => typeof k === "string" && k.length > 0))];
  for (let i = 0; i < unique.length; i += R2_DELETE_BATCH_SIZE) {
    const slice = unique.slice(i, i + R2_DELETE_BATCH_SIZE);
    await bucket.delete(slice);
    deleted += slice.length;
  }
  return deleted;
}

async function listR2PrefixKeys(bucket, prefix) {
  if (typeof bucket?.list !== "function") return [];
  const keys = [];
  let cursor;
  while (true) {
    const page = await bucket.list({ prefix, ...(cursor ? { cursor } : {}) });
    for (const obj of page?.objects || []) {
      if (obj?.key) keys.push(obj.key);
    }
    if (!page?.truncated || !page?.cursor) break;
    cursor = page.cursor;
  }
  return keys;
}

function extractRevFromR2Key(slug, key) {
  const prefix = `shares/${slug}/r`;
  if (!key.startsWith(prefix)) return null;
  const rest = key.slice(prefix.length);
  const match = /^(\d+)(?:-[^/]+)?\//.exec(rest);
  return match ? Number(match[1]) : null;
}

/**
 * Deletes R2 objects and share_files rows belonging to:
 * 1. Revoked or expired shares (plus prunes tombstones older than tombstoneRetentionMs).
 * 2. Superseded revisions (rev < current_rev) of active shares.
 */
export async function runCleanupCron({
  db,
  bucket,
  nowMs = Date.now(),
  tombstoneRetentionMs = TOMBSTONE_RETENTION_MS,
}) {
  let deletedObjects = 0;
  let cleanedShares = 0;
  let cleanedOldRevisions = 0;

  // 1. Clean revoked or expired shares
  const staleSharesRes = await db
    .prepare(
      `SELECT slug, current_rev, revoked_at, expires_at
       FROM published_shares
       WHERE revoked_at IS NOT NULL OR (expires_at IS NOT NULL AND expires_at <= ?)`,
    )
    .bind(nowMs)
    .all();

  for (const share of staleSharesRes.results || []) {
    const claimedRev = Number(share.current_rev);
    const isRevoked = share.revoked_at !== null;
    const fileRows = await db
      .prepare("SELECT r2_key FROM share_files WHERE slug = ? AND rev <= ?")
      .bind(share.slug, claimedRev)
      .all();
    const dbKeys = (fileRows.results || []).map((r) => r.r2_key);

    // Atomically claim & delete share_files only if the share is still revoked or still expired
    // at the claimed revision. A concurrent PUT renewal updates expires_at (and/or current_rev),
    // causing this DELETE to match 0 rows and preventing R2 deletion of renewed content.
    let claimedDbRows = 0;
    if (dbKeys.length > 0) {
      const delRes = await db
        .prepare(
          `DELETE FROM share_files
           WHERE slug = ? AND rev <= ?
             AND EXISTS (
               SELECT 1 FROM published_shares
               WHERE slug = ?
                 AND (revoked_at IS NOT NULL OR (expires_at IS NOT NULL AND expires_at <= ? AND current_rev = ?))
             )`,
        )
        .bind(share.slug, claimedRev, share.slug, nowMs, claimedRev)
        .run();
      claimedDbRows = Number(delRes?.meta?.changes ?? 0);
      if (claimedDbRows === 0) {
        continue;
      }
    } else if (!isRevoked) {
      const stillStale = await db
        .prepare(
          `SELECT 1 FROM published_shares
           WHERE slug = ?
             AND (revoked_at IS NOT NULL OR (expires_at IS NOT NULL AND expires_at <= ? AND current_rev = ?))`,
        )
        .bind(share.slug, nowMs, claimedRev)
        .first();
      if (!stillStale) continue;
    }

    const r2Keys = await listR2PrefixKeys(bucket, `shares/${share.slug}/`);
    const safeR2Keys = isRevoked
      ? r2Keys
      : r2Keys.filter((key) => {
          const rev = extractRevFromR2Key(share.slug, key);
          return rev !== null && rev <= claimedRev;
        });
    const combined = [...(claimedDbRows > 0 ? dbKeys : []), ...safeR2Keys];

    if (combined.length > 0) {
      deletedObjects += await deleteR2Keys(bucket, combined);
    }
    if (combined.length > 0 || claimedDbRows > 0) {
      cleanedShares += 1;
    }

    const terminalAt = Math.min(
      share.revoked_at != null ? Number(share.revoked_at) : Number.POSITIVE_INFINITY,
      share.expires_at != null ? Number(share.expires_at) : Number.POSITIVE_INFINITY,
    );
    if (Number.isFinite(terminalAt) && nowMs - terminalAt >= tombstoneRetentionMs) {
      await db
        .prepare(
          `DELETE FROM published_shares
           WHERE slug = ?
             AND (revoked_at IS NOT NULL OR (expires_at IS NOT NULL AND expires_at <= ? AND current_rev = ?))
             AND NOT EXISTS (SELECT 1 FROM share_files WHERE slug = ?)`,
        )
        .bind(share.slug, nowMs, claimedRev, share.slug)
        .run();
    }
  }

  // 2. Clean superseded revisions of active shares
  const oldFilesRes = await db
    .prepare(
      `SELECT sf.slug, sf.rev, sf.rel_path, sf.r2_key
       FROM share_files sf
       INNER JOIN published_shares ps ON ps.slug = sf.slug
       WHERE ps.revoked_at IS NULL
         AND (ps.expires_at IS NULL OR ps.expires_at > ?)
         AND sf.rev < ps.current_rev`,
    )
    .bind(nowMs)
    .all();

  const oldRows = oldFilesRes.results || [];
  if (oldRows.length > 0) {
    deletedObjects += await deleteR2Keys(
      bucket,
      oldRows.map((r) => r.r2_key),
    );
    const affectedPairs = new Set();
    for (const row of oldRows) {
      const pairKey = `${row.slug}\0${row.rev}`;
      if (affectedPairs.has(pairKey)) continue;
      affectedPairs.add(pairKey);
      await db
        .prepare("DELETE FROM share_files WHERE slug = ? AND rev = ?")
        .bind(row.slug, row.rev)
        .run();
      cleanedOldRevisions += 1;
    }
  }

  return { deletedObjects, cleanedShares, cleanedOldRevisions };
}
