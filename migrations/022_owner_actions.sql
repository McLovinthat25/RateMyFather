-- Migration 022: owner page simplification (Dec 8, 2026).
-- Every owner decision card gets a working control. Actions the
-- owner takes from /owner are recorded here with their full
-- before-state so each one can be undone from the page, and
-- standing owner decisions (parked items, duplicate holds,
-- do-not-merge rulings, site choices) persist in owner_decisions.
-- Owner-approved changes mint an affiliation fact with evidence
-- class 'owner_approved': it records provenance honestly and can
-- never support a verified-current claim (vf cache reads only
-- assignment_current facts).
CREATE TABLE IF NOT EXISTS owner_action_log (
  id SERIAL PRIMARY KEY,
  action TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id INTEGER,
  summary TEXT NOT NULL,
  before_state JSONB,
  after_state JSONB,
  undone_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS owner_action_log_created_idx ON owner_action_log (created_at DESC);

CREATE TABLE IF NOT EXISTS owner_decisions (
  key TEXT PRIMARY KEY,
  value JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

DO $$
DECLARE cname TEXT;
BEGIN
  SELECT conname INTO cname FROM pg_constraint
   WHERE conrelid = 'verification_facts'::regclass AND contype = 'c'
     AND pg_get_constraintdef(oid) LIKE '%evidence_class%';
  IF cname IS NOT NULL THEN
    EXECUTE format('ALTER TABLE verification_facts DROP CONSTRAINT %I', cname);
  END IF;
  ALTER TABLE verification_facts ADD CONSTRAINT verification_facts_evidence_class_check
    CHECK (evidence_class IN ('diocesan_announcement','diocesan_directory','parish_staff_page',
      'diocesan_newspaper_list','jubilarian_list','birthday_list','prayer_calendar','obituary',
      'directory_2017','sweep_other','legacy_unspecified','owner_approved'));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
