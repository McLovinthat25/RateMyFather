-- Migration 018: auto-verification of visitor change requests
-- (Dec 6, 2026). When a correction / removal / add-a-priest request
-- arrives, a server-side pipeline searches official sources (diocesan
-- announcements first, then the parish's own site and bulletins, then
-- reputable Catholic directories and news) and classifies the request
-- VERIFIED / CONTRADICTED / UNRESOLVED. Only VERIFIED requests in the
-- auto-appliable classes are applied, under the same fact discipline
-- as a hand-worked correction (facts minted and superseded, never
-- silently edited; moderation_audit rows for every action). Every
-- auto-action stores its full before-state in auto_verification_log
-- so the owner can undo it from /owner. The pipeline only runs when
-- the AUTO_VERIFY env var enables it ('research' = findings only,
-- 'on' = findings + auto-apply) and the owner has not paused it in
-- app_settings; with the flag absent the queue behaves exactly as
-- before (owner-only).
--
-- Idempotent: safe to re-run on boot.
ALTER TABLE corrections ADD COLUMN IF NOT EXISTS av_status TEXT;
ALTER TABLE corrections ADD COLUMN IF NOT EXISTS av_findings JSONB;
ALTER TABLE corrections ADD COLUMN IF NOT EXISTS av_checked_at TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS auto_verification_log (
  id SERIAL PRIMARY KEY,
  -- 'correction' | 'removal' | 'add_priest'
  kind TEXT NOT NULL,
  correction_id INTEGER,
  priest_id INTEGER,
  priest_name TEXT,
  -- 'verified' | 'verified_no_change' | 'contradicted' |
  -- 'unresolved' | 'out_of_scope' | 'verified_blocked'
  classification TEXT NOT NULL,
  -- sources checked, confirming / contradicting evidence, notes
  evidence JSONB,
  -- full before-state of every row the action touched (priest row,
  -- verification_facts, corrections rows), for owner undo
  before_state JSONB,
  -- what was changed: minted / superseded fact ids, field changes
  applied JSONB,
  -- 'researched' | 'applied' | 'undone' | 'failed'
  status TEXT NOT NULL DEFAULT 'researched',
  process TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  undone_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS auto_verification_log_priest_idx ON auto_verification_log (priest_id, kind, created_at DESC);
CREATE INDEX IF NOT EXISTS auto_verification_log_corr_idx ON auto_verification_log (correction_id);

-- Owner-controlled key/value settings (the auto-verification pause
-- toggle lives here: key 'auto_verify_paused', value '1' = paused).
CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY,
  value TEXT
);
