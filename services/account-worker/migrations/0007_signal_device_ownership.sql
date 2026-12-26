-- Formal Phase 2 migration for authoritative device-session ownership used by UserSignalDO.
-- Decoupled from the deletable `account_devices` display directory so revoking/deleting a device
-- never erases the monotonic (owner_created_at, owner_rowid) high-water mark.
--
-- Rebuilds the table idempotently so environments that previously ran the Phase 1 lazy
-- `ensureSignalOwnershipTable` DDL (without `ON DELETE CASCADE`) are upgraded cleanly to
-- enforce cascading cleanup on `DELETE FROM users` while removing any pre-existing orphan rows.

CREATE TABLE IF NOT EXISTS signal_device_ownership (
  user_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  owner_session_id TEXT NOT NULL,
  owner_created_at INTEGER NOT NULL,
  owner_rowid INTEGER NOT NULL DEFAULT 0,
  revoked_at INTEGER,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, device_id)
);

DROP TABLE IF EXISTS signal_device_ownership_v2;

CREATE TABLE signal_device_ownership_v2 (
  user_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  owner_session_id TEXT NOT NULL,
  owner_created_at INTEGER NOT NULL,
  owner_rowid INTEGER NOT NULL DEFAULT 0,
  revoked_at INTEGER,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, device_id),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

INSERT OR REPLACE INTO signal_device_ownership_v2 (
  user_id,
  device_id,
  owner_session_id,
  owner_created_at,
  owner_rowid,
  revoked_at,
  updated_at
)
SELECT
  s.user_id,
  s.device_id,
  s.owner_session_id,
  s.owner_created_at,
  s.owner_rowid,
  s.revoked_at,
  s.updated_at
FROM signal_device_ownership AS s
INNER JOIN users AS u ON u.id = s.user_id;

DROP TABLE signal_device_ownership;
ALTER TABLE signal_device_ownership_v2 RENAME TO signal_device_ownership;

CREATE INDEX IF NOT EXISTS idx_signal_device_ownership_user
  ON signal_device_ownership(user_id, owner_session_id);
