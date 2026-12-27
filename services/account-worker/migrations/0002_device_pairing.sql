-- CodexHost Phase 3: Same-account device discovery & zero-trust E2EE pairing relay

CREATE TABLE IF NOT EXISTS account_devices (
  user_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  name TEXT NOT NULL,
  platform TEXT NOT NULL,
  app_version TEXT,
  relay_host_id TEXT,
  shareable INTEGER NOT NULL DEFAULT 1,
  last_seen_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, device_id),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_account_devices_user_seen
  ON account_devices(user_id, last_seen_at DESC);

CREATE TABLE IF NOT EXISTS device_pair_requests (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  from_device_id TEXT NOT NULL,
  from_name TEXT NOT NULL,
  from_platform TEXT NOT NULL,
  to_device_id TEXT NOT NULL,
  status TEXT NOT NULL,
  initiator_pub_key TEXT NOT NULL,
  responder_pub_key TEXT,
  responder_ciphertext TEXT,
  initiator_ciphertext TEXT,
  initiator_share_unavailable INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_device_pair_requests_target
  ON device_pair_requests(user_id, to_device_id, status, expires_at);

CREATE INDEX IF NOT EXISTS idx_device_pair_requests_expires
  ON device_pair_requests(expires_at);
