-- Migration 029 (Dec 16, 2026): persistent location redirects (R6).
-- Additive and idempotent; safe to re-run on boot and safe under the
-- previous code, which never reads this table. A parish/location URL
-- whose priest group is renamed or merged away keeps a 301 to its
-- successor (or a 410 where there is none), written by the approved
-- repair batch that moved it, under that batch's id so the batch undo
-- can remove exactly its own rows. No rows are inserted here.
CREATE TABLE IF NOT EXISTS location_redirects (
  from_path TEXT PRIMARY KEY,
  to_path TEXT,
  status_code INT NOT NULL DEFAULT 301,
  reason TEXT,
  batch_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
DO $$
BEGIN
  ALTER TABLE location_redirects ADD CONSTRAINT location_redirects_paths_check
    CHECK (
      from_path ~ '^/(parish|location)/[a-z0-9][a-z0-9-]*/[a-z0-9][a-z0-9-]*/[a-z0-9][a-z0-9-]*$'
      AND status_code IN (301, 410)
      AND ((status_code = 410 AND to_path IS NULL)
        OR (status_code = 301
          AND to_path ~ '^/(parish|location)/[a-z0-9][a-z0-9-]*/[a-z0-9][a-z0-9-]*/[a-z0-9][a-z0-9-]*$'
          AND to_path <> from_path))
    );
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
CREATE INDEX IF NOT EXISTS location_redirects_batch_idx ON location_redirects (batch_id);
