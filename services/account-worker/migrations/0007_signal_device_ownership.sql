-- CodexHost Phase 2: persistent monotonic device-to-session ownership high-water mark.
-- Kept separate from the deletable `account_devices` display directory so device revocation
-- never erases session ordering history or lets superseded older sessions reclaim a device.

CREATE TABLE IF NOT EXISTS signal_device_ownership (
  user_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  owner_session_id TEXT NOT NULL,
  owner_created_at INTEGER NOT NULL,
  owner_rowid INTEGER NOT NULL,
  revoked_at INTEGER,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, device_id),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_signal_device_ownership_user
  ON signal_device_ownership(user_id, owner_session_id);
