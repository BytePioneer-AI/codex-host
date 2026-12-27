-- CodexHost: Direct account device connect entry metadata (non-sensitive public entrypoints)

ALTER TABLE account_devices ADD COLUMN relay_url TEXT;
ALTER TABLE account_devices ADD COLUMN relay_pin TEXT;
ALTER TABLE account_devices ADD COLUMN direct_origin TEXT;
ALTER TABLE account_devices ADD COLUMN host_public_key TEXT;
