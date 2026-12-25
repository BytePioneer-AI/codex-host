-- CodexHost Phase 3: device share fingerprint, reachability, session binding & revocation

ALTER TABLE account_devices ADD COLUMN share_fingerprint TEXT;
ALTER TABLE account_devices ADD COLUMN reachability TEXT;
ALTER TABLE account_devices ADD COLUMN session_id TEXT;
ALTER TABLE refresh_sessions ADD COLUMN revoked_at INTEGER;
