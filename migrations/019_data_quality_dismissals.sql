-- Data-quality queue dismissals (Dec 6, 2026, owner data-quality queue).
-- A dismissed priest leaves the /owner/data-quality queue until the owner
-- restores it. The misleading-risk score itself is always computed live
-- from priests/reviews/verification_facts; this table records ONLY the
-- owner's dismiss/restore decisions (priest id, note, timestamp) and
-- never any priest, parish, or review data. Dismissing changes nothing
-- public: it only hides the row from the owner-only queue.
CREATE TABLE IF NOT EXISTS data_quality_dismissals (
  priest_id integer PRIMARY KEY REFERENCES priests(id),
  note text NOT NULL DEFAULT '',
  dismissed_at timestamptz NOT NULL DEFAULT NOW()
);
