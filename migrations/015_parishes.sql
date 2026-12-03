-- Migration 015: the parish entity (Mass schedules proposal, Phase 0,
-- Dec 3, 2026).
--
-- Until now a "parish" on this site was not a thing in the database:
-- parish pages were derived at request time by grouping priest rows
-- on (parish, city, state), and no parish address, website, or phone
-- existed anywhere. This migration creates the entity the schedule
-- proposal is built on. Phase 0 stores IDENTITY ONLY: no Mass times,
-- no schedules, nothing copied from MassTimes (the November 24, 2026
-- link-out rule is unchanged; the MassTimes box renders exactly as
-- before, with a diocesan finder link added beside it where one is
-- known).
--
-- parishes: one row per distinct parish listing in the directory.
--   match_key is the normalized (parish|city|state) composite the
--   derivation groups on, so priest rows join deterministically and
--   the derivation is re-runnable. name/city/state keep the stored
--   directory forms. Identity fields (address_line, website_url,
--   phone, zip) are populated ONLY from official public sources
--   (diocesan parish pages, official parish websites) by the
--   derivation script, with provenance in identity_source /
--   identity_source_url / identity_checked_at; unmatched parishes
--   stay identity-only with those fields NULL rather than guessed.
--   diocese_finder_url is the parish's own page on its diocese's
--   official parish finder, when one exists and was verified.
--
-- worship_sites: where Mass is actually celebrated. Phase 0 creates
-- exactly one primary site per parish, carrying the same identity
-- address; mission and secondary churches become their own sites in
-- a later phase. Coordinates are deliberately absent from Phase 0
-- population (no authorized bulk source was used; the columns exist
-- for OSM/LocalMass-sourced or manual values later). Timezone is set
-- only for states that lie entirely in one IANA zone.
--
-- priests.parish_id: the link from a priest row to its parish
-- entity. NULL for listings that are not parishes (directory
-- sections, orders, offices, schools, hospitals, chaplaincies) and
-- for rows without a full parish/city/state triple. Populating it
-- changes no existing priest field or verification datum.
--
-- Idempotent: safe to re-run.
CREATE TABLE IF NOT EXISTS parishes (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  city TEXT NOT NULL,
  state TEXT NOT NULL,
  zip TEXT,
  diocese_code TEXT,
  address_line TEXT,
  website_url TEXT,
  phone TEXT,
  diocese_finder_url TEXT,
  match_key TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'merged', 'closed', 'suppressed')),
  identity_source TEXT,
  identity_source_url TEXT,
  identity_checked_at DATE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS parishes_place_idx ON parishes (state, city);
CREATE INDEX IF NOT EXISTS parishes_diocese_idx ON parishes (diocese_code);

CREATE TABLE IF NOT EXISTS worship_sites (
  id SERIAL PRIMARY KEY,
  parish_id INTEGER NOT NULL REFERENCES parishes(id) ON DELETE CASCADE,
  name TEXT,
  address_line TEXT,
  city TEXT,
  state TEXT,
  zip TEXT,
  latitude DOUBLE PRECISION,
  longitude DOUBLE PRECISION,
  timezone TEXT,
  is_primary BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS worship_sites_parish_idx ON worship_sites (parish_id);

ALTER TABLE priests ADD COLUMN IF NOT EXISTS parish_id INTEGER REFERENCES parishes(id);
CREATE INDEX IF NOT EXISTS priests_parish_id_idx ON priests (parish_id);
