-- Migration 017: Mass schedules, Erie pilot (Mass schedules proposal
-- Phase 1, Dec 3, 2026).
--
-- Phase 0 (migration 015) created the parish entity. This migration
-- adds the schedule layer the proposal's section 4 specifies, for the
-- Diocese of Erie pilot only. A schedule belongs to a WORSHIP SITE,
-- never to a priest: priests move, schedules stay with the building.
--
-- schedule_versions: one sourced assertion of a site's schedule.
--   A schedule is never edited in place; a correction supersedes the
--   old version (status 'superseded') and creates a new one, so the
--   audit trail survives. Exactly one version per site may be
--   'current' (partial unique index below). Provenance is required:
--   source_type, the exact source_url the times were read from,
--   captured_at (when the source was read) and checked_at (the date
--   a human verified this version against the source; stamped only
--   by a real check, mirroring priests.verified_at semantics).
--   source_type values: 'diocese_site' (the diocese's official parish
--   finder), 'official_site' (the parish's own website),
--   'parish_submitted' (a claimed parish submitter, Phase 2),
--   'owner_entered'. LocalMass data is NEVER a schedule source here:
--   it may only be compared against a stored version, with the
--   outcome recorded in crosscheck_status ('not_checked' / 'agrees' /
--   'discrepancy') as a review signal. No LocalMass times are stored
--   or displayed. MassTimes and aggregator data are excluded entirely
--   (their terms bar reuse; the November 24, 2026 link-out rule is
--   unchanged for them).
--
-- schedule_rules: the recurring weekly pattern of one version.
--   day_of_week is parish-local, 0 = Sunday .. 6 = Saturday (the JS
--   getDay convention). is_vigil marks a Saturday-evening anticipated
--   (vigil) Mass, kept distinct from an ordinary Saturday morning
--   Mass. Times are stored as local TIME plus the site's IANA
--   timezone (worship_sites.timezone), never as UTC instants: a
--   9:00am Mass is 9:00am local in every season. Holy-day patterns
--   the source publishes generically ("Holy Day: 7 a.m., 12:10 p.m.")
--   are stored as published with occasion set ('holy_day' /
--   'holy_day_vigil') and day_of_week NULL; obligation is never
--   computed (transfer/abrogation rules vary by province).
--
-- schedule_exceptions: dated overrides (a specific date's added,
--   cancelled, or changed Mass, holy days as published for a date).
--   Nothing here is derived or computed; every row traces to a
--   published source.
--
-- corrections gains a parish target: wrong-time reports are about a
--   parish and a schedule version, not a priest. priest_id stays
--   nullable (it already is), parish_id and schedule_version_id are
--   added, and schedule reports use type 'schedule'. They land in the
--   same owner queue with the same moderation and audit trail.
--
-- Idempotent: safe to re-run. Rollback (manual, if ever needed):
--   ALTER TABLE corrections DROP COLUMN schedule_version_id;
--   ALTER TABLE corrections DROP COLUMN parish_id;
--   DROP TABLE schedule_exceptions, schedule_rules, schedule_versions;
CREATE TABLE IF NOT EXISTS schedule_versions (
  id SERIAL PRIMARY KEY,
  worship_site_id INTEGER NOT NULL REFERENCES worship_sites(id) ON DELETE CASCADE,
  source_type TEXT NOT NULL CHECK (source_type IN ('diocese_site', 'official_site', 'parish_submitted', 'owner_entered')),
  source_url TEXT NOT NULL,
  source_label TEXT,
  captured_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  checked_at DATE NOT NULL DEFAULT CURRENT_DATE,
  effective_from DATE,
  effective_to DATE,
  season_label TEXT,
  status TEXT NOT NULL DEFAULT 'current' CHECK (status IN ('current', 'superseded', 'disputed', 'withdrawn')),
  notes TEXT,
  crosscheck_status TEXT NOT NULL DEFAULT 'not_checked' CHECK (crosscheck_status IN ('not_checked', 'agrees', 'discrepancy')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS schedule_versions_site_idx ON schedule_versions (worship_site_id, status);
CREATE UNIQUE INDEX IF NOT EXISTS schedule_versions_one_current_idx ON schedule_versions (worship_site_id) WHERE status = 'current';

CREATE TABLE IF NOT EXISTS schedule_rules (
  id SERIAL PRIMARY KEY,
  schedule_version_id INTEGER NOT NULL REFERENCES schedule_versions(id) ON DELETE CASCADE,
  service_type TEXT NOT NULL DEFAULT 'mass' CHECK (service_type IN ('mass', 'confession', 'adoration', 'devotion', 'office')),
  day_of_week SMALLINT CHECK (day_of_week BETWEEN 0 AND 6),
  occasion TEXT CHECK (occasion IN ('holy_day', 'holy_day_vigil')),
  is_vigil BOOLEAN NOT NULL DEFAULT FALSE,
  start_time TIME NOT NULL,
  end_time TIME,
  language TEXT,
  form TEXT,
  note TEXT,
  CHECK ((day_of_week IS NOT NULL) <> (occasion IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS schedule_rules_version_idx ON schedule_rules (schedule_version_id);

CREATE TABLE IF NOT EXISTS schedule_exceptions (
  id SERIAL PRIMARY KEY,
  worship_site_id INTEGER NOT NULL REFERENCES worship_sites(id) ON DELETE CASCADE,
  schedule_version_id INTEGER REFERENCES schedule_versions(id) ON DELETE SET NULL,
  exception_date DATE NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('added', 'cancelled', 'changed', 'holy_day', 'holy_week', 'christmas', 'easter_triduum')),
  start_time TIME,
  language TEXT,
  form TEXT,
  note TEXT,
  source_url TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS schedule_exceptions_site_idx ON schedule_exceptions (worship_site_id, exception_date);

ALTER TABLE corrections ADD COLUMN IF NOT EXISTS parish_id INTEGER REFERENCES parishes(id);
ALTER TABLE corrections ADD COLUMN IF NOT EXISTS schedule_version_id INTEGER REFERENCES schedule_versions(id);
