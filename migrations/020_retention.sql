-- Phase 3 (Dec 8, 2026): retention periods published on /privacy are
-- enforced by the daily job in server.js (T-10). resolved_at records
-- when a request was resolved so the clock runs from resolution.
-- Rows resolved before this migration are stamped at first boot, so
-- their contact details are kept a full period from the stamp.
ALTER TABLE reports ADD COLUMN IF NOT EXISTS resolved_at TIMESTAMPTZ;
ALTER TABLE corrections ADD COLUMN IF NOT EXISTS resolved_at TIMESTAMPTZ;
ALTER TABLE legal_notices ADD COLUMN IF NOT EXISTS resolved_at TIMESTAMPTZ;
UPDATE reports SET resolved_at = NOW() WHERE status = 'resolved' AND resolved_at IS NULL;
UPDATE corrections SET resolved_at = NOW() WHERE status = 'resolved' AND resolved_at IS NULL;
UPDATE legal_notices SET resolved_at = NOW() WHERE status = 'resolved' AND resolved_at IS NULL;
CREATE TABLE IF NOT EXISTS retention_runs (
  id SERIAL PRIMARY KEY,
  ran_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  summary TEXT NOT NULL
);
