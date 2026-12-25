-- Refresh token rotation grace window for concurrent/retried refreshes

ALTER TABLE refresh_sessions ADD COLUMN prev_token_hash TEXT;
ALTER TABLE refresh_sessions ADD COLUMN rotated_at INTEGER;
