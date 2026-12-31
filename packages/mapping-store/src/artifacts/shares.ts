import type { DatabaseSync, SQLInputValue } from "node:sqlite";

import {
  artifactSharesListParamsSchema,
  artifactSharesRemoveParamsSchema,
  artifactSharesUpsertParamsSchema,
  type ArtifactShareProvider,
  type ArtifactShareRecord,
  type ArtifactSharesListParams,
  type ArtifactSharesRemoveParams,
  type ArtifactSharesUpsertParams,
} from "@codexhost/shared-contracts";

interface ArtifactShareJoinRow {
  readonly artifact_id: string;
  readonly provider: ArtifactShareProvider;
  readonly remote_ref: string;
  readonly share_url: string;
  readonly account_id: string | null;
  readonly title_snapshot: string;
  readonly published_version: number;
  readonly revision: number;
  readonly access_mode: ArtifactShareRecord["accessMode"];
  readonly expires_at: string | null;
  readonly published_at: string;
  readonly updated_at: string;
  readonly artifact_exists: number;
  readonly artifact_deleted_at: string | null;
}

export interface ArtifactSharesListResult {
  readonly shares: readonly ArtifactShareRecord[];
}

export interface ArtifactSharesRemoveResult {
  readonly removed: boolean;
  readonly artifactId: string;
  readonly provider: ArtifactShareProvider;
}

function rowToShareRecord(row: ArtifactShareJoinRow): ArtifactShareRecord {
  return {
    artifactId: row.artifact_id,
    provider: row.provider,
    remoteRef: row.remote_ref,
    shareUrl: row.share_url,
    accountId: row.account_id,
    titleSnapshot: row.title_snapshot,
    publishedVersion: row.published_version,
    revision: row.revision,
    accessMode: row.access_mode,
    expiresAt: row.expires_at,
    publishedAt: row.published_at,
    updatedAt: row.updated_at,
    localArtifactDeleted: row.artifact_deleted_at !== null || row.artifact_exists === 0,
  };
}

export function listArtifactShares(
  db: DatabaseSync,
  params: ArtifactSharesListParams = {},
): ArtifactSharesListResult {
  const parsed = artifactSharesListParamsSchema.parse(params);
  const where: string[] = [];
  const args: SQLInputValue[] = [];

  if (parsed.artifactId !== undefined) {
    where.push("s.artifact_id = ?");
    args.push(parsed.artifactId);
  }
  if (parsed.provider !== undefined) {
    where.push("s.provider = ?");
    args.push(parsed.provider);
  }

  const whereClause = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
  const rows = db
    .prepare(
      `SELECT
         s.artifact_id, s.provider, s.remote_ref, s.share_url, s.account_id,
         s.title_snapshot, s.published_version, s.revision, s.access_mode,
         s.expires_at, s.published_at, s.updated_at,
         CASE WHEN a.id IS NOT NULL THEN 1 ELSE 0 END AS artifact_exists,
         a.deleted_at AS artifact_deleted_at
       FROM artifact_shares s
       LEFT JOIN artifacts a ON a.id = s.artifact_id
       ${whereClause}
       ORDER BY s.updated_at DESC, s.artifact_id ASC, s.provider ASC`,
    )
    .all(...args) as unknown as ArtifactShareJoinRow[];

  return {
    shares: rows.map(rowToShareRecord),
  };
}

export function listArtifactSharesByIds(
  db: DatabaseSync,
  artifactIds: readonly string[],
): Map<string, ArtifactShareRecord[]> {
  const map = new Map<string, ArtifactShareRecord[]>();
  if (artifactIds.length === 0) return map;
  const uniqueIds = [...new Set(artifactIds)];
  const placeholders = uniqueIds.map(() => "?").join(", ");
  const rows = db
    .prepare(
      `SELECT
         s.artifact_id, s.provider, s.remote_ref, s.share_url, s.account_id,
         s.title_snapshot, s.published_version, s.revision, s.access_mode,
         s.expires_at, s.published_at, s.updated_at,
         CASE WHEN a.id IS NOT NULL THEN 1 ELSE 0 END AS artifact_exists,
         a.deleted_at AS artifact_deleted_at
       FROM artifact_shares s
       LEFT JOIN artifacts a ON a.id = s.artifact_id
       WHERE s.artifact_id IN (${placeholders})
       ORDER BY s.published_at ASC, s.provider ASC`,
    )
    .all(...uniqueIds) as unknown as ArtifactShareJoinRow[];

  for (const row of rows) {
    const list = map.get(row.artifact_id);
    const record = rowToShareRecord(row);
    if (list) list.push(record);
    else map.set(row.artifact_id, [record]);
  }
  return map;
}

export function upsertArtifactShare(
  db: DatabaseSync,
  params: ArtifactSharesUpsertParams,
): ArtifactShareRecord {
  const { share } = artifactSharesUpsertParamsSchema.parse(params);
  db.prepare(
    `INSERT INTO artifact_shares (
      artifact_id, provider, remote_ref, share_url, account_id,
      title_snapshot, published_version, revision, access_mode,
      expires_at, published_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(artifact_id, provider) DO UPDATE SET
      remote_ref = excluded.remote_ref,
      share_url = excluded.share_url,
      account_id = excluded.account_id,
      title_snapshot = excluded.title_snapshot,
      published_version = excluded.published_version,
      revision = excluded.revision,
      access_mode = excluded.access_mode,
      expires_at = excluded.expires_at,
      published_at = excluded.published_at,
      updated_at = excluded.updated_at`,
  ).run(
    share.artifactId,
    share.provider,
    share.remoteRef,
    share.shareUrl,
    share.accountId,
    share.titleSnapshot,
    share.publishedVersion,
    share.revision,
    share.accessMode,
    share.expiresAt,
    share.publishedAt,
    share.updatedAt,
  );

  const row = db
    .prepare(
      `SELECT
         s.artifact_id, s.provider, s.remote_ref, s.share_url, s.account_id,
         s.title_snapshot, s.published_version, s.revision, s.access_mode,
         s.expires_at, s.published_at, s.updated_at,
         CASE WHEN a.id IS NOT NULL THEN 1 ELSE 0 END AS artifact_exists,
         a.deleted_at AS artifact_deleted_at
       FROM artifact_shares s
       LEFT JOIN artifacts a ON a.id = s.artifact_id
       WHERE s.artifact_id = ? AND s.provider = ?`,
    )
    .get(share.artifactId, share.provider) as unknown as ArtifactShareJoinRow;
  return rowToShareRecord(row);
}

export function removeArtifactShare(
  db: DatabaseSync,
  params: ArtifactSharesRemoveParams,
): ArtifactSharesRemoveResult {
  const parsed = artifactSharesRemoveParamsSchema.parse(params);
  const res = db
    .prepare("DELETE FROM artifact_shares WHERE artifact_id = ? AND provider = ?")
    .run(parsed.artifactId, parsed.provider);
  return {
    removed: Number(res.changes ?? 0) > 0,
    artifactId: parsed.artifactId,
    provider: parsed.provider,
  };
}
