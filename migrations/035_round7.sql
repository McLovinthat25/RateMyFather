ALTER TABLE priests ADD COLUMN IF NOT EXISTS ratings_off BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE reviews ADD COLUMN IF NOT EXISTS visit_timing TEXT;
CREATE TABLE IF NOT EXISTS removal_requests (
  id SERIAL PRIMARY KEY,
  priest_id INTEGER REFERENCES priests(id),
  priest_ids INTEGER[] NOT NULL DEFAULT '{}',
  requester_email TEXT NOT NULL,
  requester_role TEXT NOT NULL,
  route TEXT NOT NULL DEFAULT 'lookup',
  status TEXT NOT NULL DEFAULT 'received',
  official_email TEXT,
  official_source_url TEXT,
  token_hash TEXT,
  code_hash TEXT,
  outcome TEXT,
  source_token_hash TEXT,
  diocese_code TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  link_sent_at TIMESTAMPTZ,
  reminder_sent_at TIMESTAMPTZ,
  expires_at TIMESTAMPTZ,
  confirmed_at TIMESTAMPTZ,
  closed_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS removal_requests_status_idx ON removal_requests(status, created_at);
CREATE INDEX IF NOT EXISTS removal_requests_priest_idx ON removal_requests(priest_id, status);
CREATE TABLE IF NOT EXISTS parish_beauty_ratings (
  id SERIAL PRIMARY KEY,
  parish TEXT NOT NULL, city TEXT NOT NULL, state TEXT NOT NULL,
  beauty INTEGER NOT NULL CHECK (beauty BETWEEN 1 AND 5),
  source_token_hash TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
