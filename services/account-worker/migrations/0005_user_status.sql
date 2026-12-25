-- CodexHost user account status (disable/ban) and operator notes

ALTER TABLE users ADD COLUMN disabled_at INTEGER;
ALTER TABLE users ADD COLUMN admin_note TEXT;
