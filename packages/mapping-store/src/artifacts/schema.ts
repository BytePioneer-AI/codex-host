import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import type * as NodeSqlite from "node:sqlite";
import type { DatabaseSync } from "node:sqlite";

const SQLITE_BUSY_TIMEOUT_MS = 5_000;
const requireNodeBuiltin = createRequire(import.meta.url);
let databaseSyncConstructor: typeof DatabaseSync | undefined;

function loadDatabaseSync(): typeof DatabaseSync {
  if (databaseSyncConstructor) return databaseSyncConstructor;
  const sqlite = requireNodeBuiltin("node:sqlite") as typeof NodeSqlite;
  databaseSyncConstructor = sqlite.DatabaseSync;
  return databaseSyncConstructor;
}

const ARTIFACTS_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS artifacts (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    title TEXT NOT NULL,
    excerpt TEXT NOT NULL,
    entry_path TEXT NOT NULL,
    project_path TEXT,
    workspace_root TEXT,
    origin_thread_id TEXT,
    origin_room_id TEXT,
    source_ui_card_id TEXT,
    workspace_sync_path TEXT,
    workspace_sync_sha256 TEXT,
    head_version INTEGER NOT NULL,
    file_count INTEGER NOT NULL,
    total_bytes INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    deleted_at TEXT
  );

  CREATE UNIQUE INDEX IF NOT EXISTS uq_artifacts_source_card
    ON artifacts (source_ui_card_id)
    WHERE source_ui_card_id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS idx_artifacts_deleted_updated
    ON artifacts (deleted_at, updated_at DESC, id DESC);
  CREATE INDEX IF NOT EXISTS idx_artifacts_project
    ON artifacts (project_path, deleted_at, updated_at DESC);
  CREATE INDEX IF NOT EXISTS idx_artifacts_thread
    ON artifacts (origin_thread_id, deleted_at, updated_at DESC);
  CREATE INDEX IF NOT EXISTS idx_artifacts_room
    ON artifacts (origin_room_id, deleted_at, updated_at DESC);

  CREATE TABLE IF NOT EXISTS artifact_versions (
    artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
    version INTEGER NOT NULL,
    entry_path TEXT NOT NULL,
    author_kind TEXT NOT NULL,
    author_id TEXT,
    note TEXT,
    restored_from_version INTEGER,
    file_count INTEGER NOT NULL,
    total_bytes INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (artifact_id, version)
  );

  CREATE TABLE IF NOT EXISTS artifact_version_files (
    artifact_id TEXT NOT NULL,
    version INTEGER NOT NULL,
    rel_path TEXT NOT NULL,
    sha256 TEXT NOT NULL,
    media_type TEXT NOT NULL,
    byte_length INTEGER NOT NULL,
    PRIMARY KEY (artifact_id, version, rel_path),
    FOREIGN KEY (artifact_id, version)
      REFERENCES artifact_versions(artifact_id, version)
      ON DELETE CASCADE
  );

  CREATE INDEX IF NOT EXISTS idx_artifact_version_files_sha256
    ON artifact_version_files (sha256);

  CREATE TABLE IF NOT EXISTS artifact_stream_events (
    id TEXT PRIMARY KEY,
    artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
    version INTEGER NOT NULL,
    action TEXT NOT NULL,
    scope_kind TEXT NOT NULL,
    thread_id TEXT,
    turn_id TEXT,
    anchor_after_item_id TEXT,
    room_id TEXT,
    group_seq INTEGER,
    summary TEXT,
    created_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_artifact_stream_events_thread
    ON artifact_stream_events (scope_kind, thread_id, created_at ASC, id ASC);
  CREATE INDEX IF NOT EXISTS idx_artifact_stream_events_room
    ON artifact_stream_events (scope_kind, room_id, created_at ASC, id ASC);
  CREATE INDEX IF NOT EXISTS idx_artifact_stream_events_artifact
    ON artifact_stream_events (artifact_id, version);

  CREATE TABLE IF NOT EXISTS artifact_comments (
    id TEXT PRIMARY KEY,
    artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
    anchor_version INTEGER NOT NULL,
    anchor_json TEXT NOT NULL,
    body TEXT NOT NULL,
    status TEXT NOT NULL,
    target_host_id TEXT,
    target_scope_kind TEXT,
    target_thread_id TEXT,
    target_room_id TEXT,
    sent_at TEXT,
    resolved_at TEXT,
    resolved_by TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_artifact_comments_artifact_status
    ON artifact_comments (artifact_id, status, created_at ASC, id ASC);
  CREATE INDEX IF NOT EXISTS idx_artifact_comments_scope
    ON artifact_comments (target_scope_kind, target_thread_id, target_room_id, status);

  CREATE TABLE IF NOT EXISTS artifact_comment_replies (
    id TEXT PRIMARY KEY,
    comment_id TEXT NOT NULL REFERENCES artifact_comments(id) ON DELETE CASCADE,
    author_kind TEXT NOT NULL,
    author_id TEXT,
    body TEXT NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_artifact_comment_replies_comment
    ON artifact_comment_replies (comment_id, created_at ASC, id ASC);

  -- Intentionally no foreign key / ON DELETE CASCADE to artifacts so local 30-day
  -- trash purges never drop active public share records needed for revocation.
  CREATE TABLE IF NOT EXISTS artifact_shares (
    artifact_id TEXT NOT NULL,
    provider TEXT NOT NULL,
    remote_ref TEXT NOT NULL,
    share_url TEXT NOT NULL,
    account_id TEXT,
    title_snapshot TEXT NOT NULL,
    published_version INTEGER NOT NULL,
    revision INTEGER NOT NULL,
    access_mode TEXT NOT NULL,
    expires_at TEXT,
    published_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (artifact_id, provider)
  );
`;

function ensureIncrementalMigrations(db: DatabaseSync): void {
  const columns = db.prepare("PRAGMA table_info(artifacts)").all() as unknown as Array<{
    readonly name: string;
  }>;
  if (!columns.some((col) => col.name === "workspace_root")) {
    db.exec("ALTER TABLE artifacts ADD COLUMN workspace_root TEXT;");
  }
  if (!columns.some((col) => col.name === "workspace_sync_sha256")) {
    db.exec("ALTER TABLE artifacts ADD COLUMN workspace_sync_sha256 TEXT;");
  }
}

export function openArtifactsDatabase(dbPath: string): DatabaseSync {
  mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
  const DatabaseSyncCtor = loadDatabaseSync();
  const db = new DatabaseSyncCtor(dbPath);
  try {
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS};
    `);
    db.exec(ARTIFACTS_SCHEMA_SQL);
    ensureIncrementalMigrations(db);
    return db;
  } catch (error) {
    try {
      db.close();
    } catch {
      // Ignore close errors while reporting initialization failure.
    }
    throw error;
  }
}
