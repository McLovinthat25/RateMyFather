-- Migration 030 (Dec 17, 2026): priest official website.
-- Additive and idempotent; safe to re-run on boot and safe under the
-- previous code, which never reads these columns. Owner-curated only:
-- no public submission path writes them. https only, enforced here
-- and again at render/write time by safeHttpsUrl.
ALTER TABLE priests ADD COLUMN IF NOT EXISTS website_url TEXT;
ALTER TABLE priests ADD COLUMN IF NOT EXISTS website_label TEXT;
ALTER TABLE priests ADD COLUMN IF NOT EXISTS website_checked_at DATE;
DO $$
BEGIN
  ALTER TABLE priests ADD CONSTRAINT priests_website_https_check
    CHECK (website_url IS NULL OR website_url ~ '^https://[^[:space:]@]+$');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
