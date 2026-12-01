-- Migration 013: priest_responses (audit item 14, Nov 30, 2026).
--
-- Published responses from the priest or parish, shown on the profile
-- in a clearly labelled block. A response reaches this table ONLY when
-- the owner publishes it from the moderation queue: a visitor submits
-- a right-of-reply through the existing correction form (corrections
-- rows with type 'reply'), and the owner's "Publish response" action
-- copies the text here and resolves the correction. Nothing is ever
-- auto-published.
--
-- Idempotent: safe to re-run.
CREATE TABLE IF NOT EXISTS priest_responses (
  id SERIAL PRIMARY KEY,
  priest_id INTEGER NOT NULL REFERENCES priests(id),
  body TEXT NOT NULL,
  correction_id INTEGER REFERENCES corrections(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS priest_responses_priest_idx ON priest_responses (priest_id);
