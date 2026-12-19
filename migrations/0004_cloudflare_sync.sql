ALTER TABLE hostname_whitelist
  ADD COLUMN sync_cloudflare INTEGER NOT NULL DEFAULT 0 CHECK (sync_cloudflare IN (0, 1));

ALTER TABLE hostname_whitelist
  ADD COLUMN cloudflare_ttl INTEGER NOT NULL DEFAULT 1 CHECK (cloudflare_ttl >= 1);

INSERT OR IGNORE INTO system_config (key, value) VALUES
  ('cloudflare_api_token', ''),
  ('cloudflare_zone_id', '');
