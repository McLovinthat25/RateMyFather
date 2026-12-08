-- Round 3 Part B (Dec 8, 2026): directory verification campaign
-- staging. One row per record per run; nothing here is live until
-- checks pass and high-confidence rows are published by the campaign
-- tooling. Medium/low/ambiguous/human_review rows go to owner queue.
CREATE TABLE IF NOT EXISTS verification_staging (
  id SERIAL PRIMARY KEY,
  run_id TEXT NOT NULL,
  record_id INTEGER NOT NULL,
  name TEXT,
  diocese_code TEXT,
  decision TEXT NOT NULL,
  new_parish TEXT,
  new_city TEXT,
  new_state TEXT,
  new_role TEXT,
  death_date DATE,
  source_url TEXT,
  source_title TEXT,
  source_tier INTEGER,
  source_date DATE,
  accessed_date DATE,
  quote TEXT,
  match_basis TEXT,
  confidence TEXT,
  flags TEXT,
  published BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (run_id, record_id)
);
CREATE INDEX IF NOT EXISTS idx_verification_staging_run ON verification_staging (run_id, diocese_code, decision);
