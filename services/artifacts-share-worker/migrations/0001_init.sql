-- CodexHost Artifacts Share Worker initial schema

CREATE TABLE IF NOT EXISTS published_shares (
  slug TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  title TEXT NOT NULL,
  current_rev INTEGER NOT NULL DEFAULT 1,
  access_mode TEXT NOT NULL DEFAULT 'public' CHECK (access_mode IN ('public', 'code')),
  code_salt TEXT,
  code_hash TEXT,
  auth_epoch INTEGER NOT NULL DEFAULT 1,
  total_bytes INTEGER NOT NULL DEFAULT 0,
  file_count INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER,
  revoked_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_published_shares_user_active
  ON published_shares (user_id, revoked_at, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_published_shares_cleanup
  ON published_shares (revoked_at, expires_at);

CREATE TABLE IF NOT EXISTS share_files (
  slug TEXT NOT NULL,
  rev INTEGER NOT NULL,
  rel_path TEXT NOT NULL,
  r2_key TEXT NOT NULL,
  media_type TEXT NOT NULL,
  byte_length INTEGER NOT NULL,
  PRIMARY KEY (slug, rev, rel_path)
);

CREATE INDEX IF NOT EXISTS idx_share_files_slug_rev
  ON share_files (slug, rev);
