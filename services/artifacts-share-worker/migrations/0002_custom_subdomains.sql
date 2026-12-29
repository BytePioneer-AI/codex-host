-- Custom subdomains and custom paths for official Artifacts sharing

CREATE TABLE IF NOT EXISTS account_subdomains (
  subdomain TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_account_subdomains_user
  ON account_subdomains (user_id, created_at ASC);

ALTER TABLE published_shares ADD COLUMN custom_subdomain TEXT;
ALTER TABLE published_shares ADD COLUMN custom_path TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_published_shares_custom_route
  ON published_shares (custom_subdomain, custom_path)
  WHERE custom_subdomain IS NOT NULL AND revoked_at IS NULL;
