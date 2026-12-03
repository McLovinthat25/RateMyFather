-- Migration 016: verification facts (Master Directive Part III.1,
-- Dec 3, 2026). Splits the two facts priests.verification_status used
-- to conflate -- "a current source confirms this man is living / his
-- life status" and "a current source confirms his current assignment"
-- -- into independently traceable rows.
--
-- verification_facts is the AUTHORITATIVE verification record. Each
-- row is ONE fact, established by ONE source, in ONE process pass:
--   fact_type: identity | life_status | assignment_current |
--              assignment_historical | affiliation
--   claim: what the fact establishes, in words.
--   source_name / source_url / source_date: the source as recorded.
--   verified_at: the date the source was consulted for this priest.
--     For backfilled rows whose original verified_at was never
--     recorded (priests.verified_at is NULL on most legacy rows) this
--     is the backfill date, and the process / what_it_proves text says
--     so; no original verification date is fabricated.
--   evidence_class: the kind of evidence (see CHECK below).
--   what_it_proves: free text stating what the source does and does
--     not establish. List sources (birthday / jubilarian / prayer
--     calendar) prove LIFE only; they never prove an assignment.
--   process: which sweep / pass recorded the fact.
--   status: current | superseded | withdrawn. A correction supersedes
--     or withdraws a fact; facts are never silently edited away.
--   previous_value / correction_note: for corrected facts, what the
--     record claimed before and why it changed.
--
-- DERIVED CACHE on priests (maintained by
-- scripts/backfill-verification-facts.js and, going forward, by any
-- sweep that writes facts):
--   vf_life_verified      TRUE iff a current life_status fact exists
--                         whose evidence_class is not directory_2017
--                         (i.e. life/status was independently
--                         confirmed, not merely carried in the 2017
--                         listing).
--   vf_assignment_current TRUE iff a current assignment_current fact
--                         exists. This is the ONE authoritative
--                         definition of "confirmed current
--                         assignment": an assignment_current fact
--                         exists only where the evidence class is an
--                         assignment-capable class (see
--                         lib/verification-facts.js) AND the priest's
--                         life_status is 'active' AND the stored
--                         listing is a workplace kind (parish,
--                         chaplaincy, education, healthcare).
-- priests.verification_status / verification_source / status_note /
-- verified_at remain as the legacy record the facts were derived
-- from; public claim language ("Currently at", "Assignment
-- verified") is gated on vf_assignment_current, never on
-- verification_status alone.
--
-- Idempotent: safe to re-run on boot. The backfill itself lives in
-- scripts/backfill-verification-facts.js (idempotent: it deletes and
-- rewrites only rows whose process is the backfill process).
CREATE TABLE IF NOT EXISTS verification_facts (
  id SERIAL PRIMARY KEY,
  priest_id INTEGER NOT NULL REFERENCES priests(id),
  fact_type TEXT NOT NULL CHECK (fact_type IN ('identity', 'life_status', 'assignment_current', 'assignment_historical', 'affiliation')),
  claim TEXT NOT NULL,
  source_name TEXT NOT NULL,
  source_url TEXT,
  source_date DATE,
  verified_at DATE NOT NULL,
  evidence_class TEXT NOT NULL CHECK (evidence_class IN ('diocesan_announcement', 'diocesan_directory', 'parish_staff_page', 'diocesan_newspaper_list', 'jubilarian_list', 'birthday_list', 'prayer_calendar', 'obituary', 'directory_2017', 'sweep_other', 'legacy_unspecified')),
  what_it_proves TEXT NOT NULL,
  process TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'current' CHECK (status IN ('current', 'superseded', 'withdrawn')),
  previous_value TEXT,
  correction_note TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS verification_facts_priest_idx ON verification_facts (priest_id, status);
CREATE INDEX IF NOT EXISTS verification_facts_type_idx ON verification_facts (fact_type, status);

ALTER TABLE priests ADD COLUMN IF NOT EXISTS vf_life_verified BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE priests ADD COLUMN IF NOT EXISTS vf_assignment_current BOOLEAN NOT NULL DEFAULT FALSE;
