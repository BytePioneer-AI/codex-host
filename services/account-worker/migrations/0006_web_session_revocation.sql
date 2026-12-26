-- Invalidate issued Web session cookies when logout-all revokes all sessions

ALTER TABLE users ADD COLUMN web_session_version INTEGER NOT NULL DEFAULT 0;
