-- Global share quota settings and per-account quota overrides for official admin console

CREATE TABLE IF NOT EXISTS share_global_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  max_shares INTEGER,
  quota_bytes INTEGER,
  max_subdomains INTEGER,
  max_bundle_bytes INTEGER,
  max_bundle_files INTEGER,
  updated_at INTEGER NOT NULL,
  updated_by TEXT
);

CREATE TABLE IF NOT EXISTS account_quota_overrides (
  user_id TEXT PRIMARY KEY,
  max_shares INTEGER,
  quota_bytes INTEGER,
  max_subdomains INTEGER,
  note TEXT,
  updated_at INTEGER NOT NULL,
  updated_by TEXT
);
