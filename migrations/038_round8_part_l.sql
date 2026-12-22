-- Round 8 Part L (Dec 22, 2026): inbound-email removal
-- confirmation (L-1), owner TOTP self-enrolment (L-2),
-- duplicate-score counting (L-4), hidden test profile (L-5).
-- Additive and idempotent; safe to re-run on boot and safe
-- under the previous code, which never reads these columns.

-- L-4: one of two same-score reviews within 7 days counts
-- toward the score; both stay on file. Recomputed by
-- recomputeDuplicateCounting() in server.js on boot and on
-- every review insert/decision.
ALTER TABLE reviews ADD COLUMN IF NOT EXISTS counts_toward_score BOOLEAN NOT NULL DEFAULT TRUE;
CREATE INDEX IF NOT EXISTS reviews_counted_idx ON reviews (priest_id, status, counts_toward_score);

-- L-1: chosen outcome up front, private status page token,
-- encrypted six-character code (shown on the status page),
-- and the inbound-email record (R7-15 fields plus the last
-- inbound attempt, so a non-matching email is visible on the
-- status page and in the owner queue).
ALTER TABLE removal_requests ADD COLUMN IF NOT EXISTS chosen_outcome TEXT;
ALTER TABLE removal_requests ADD COLUMN IF NOT EXISTS status_token_hash TEXT;
ALTER TABLE removal_requests ADD COLUMN IF NOT EXISTS code_encrypted TEXT;
ALTER TABLE removal_requests ADD COLUMN IF NOT EXISTS last_inbound_at TIMESTAMPTZ;
ALTER TABLE removal_requests ADD COLUMN IF NOT EXISTS last_inbound_from TEXT;
ALTER TABLE removal_requests ADD COLUMN IF NOT EXISTS last_inbound_result TEXT;
CREATE INDEX IF NOT EXISTS removal_requests_code_idx ON removal_requests (code_hash, status);
CREATE INDEX IF NOT EXISTS removal_requests_status_token_idx ON removal_requests (status_token_hash);

-- L-1 step 4 registry: contact addresses published on a
-- parish's or diocese's own website, filled during crawls
-- (scripts/collect-published-emails.js). A sender whose full
-- address is in here for that priest matches even on a
-- free-mail domain, which is how many small parishes publish.
CREATE TABLE IF NOT EXISTS published_contact_emails (
  id SERIAL PRIMARY KEY,
  priest_id INT REFERENCES priests(id) ON DELETE CASCADE,
  parish_id INT REFERENCES parishes(id) ON DELETE CASCADE,
  diocese_code TEXT,
  email TEXT NOT NULL,
  source_url TEXT NOT NULL,
  checked_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (email, source_url)
);
CREATE INDEX IF NOT EXISTS published_contact_emails_priest_idx ON published_contact_emails (priest_id);
CREATE INDEX IF NOT EXISTS published_contact_emails_diocese_idx ON published_contact_emails (diocese_code);

-- L-1 handler log: one row per inbound message the handler
-- processed, keyed by provider message id so a retried
-- delivery cannot apply an outcome twice. Minimal fields.
CREATE TABLE IF NOT EXISTS inbound_email_log (
  id SERIAL PRIMARY KEY,
  message_id TEXT UNIQUE,
  from_address TEXT,
  removal_request_id INT REFERENCES removal_requests(id) ON DELETE SET NULL,
  result TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- L-2: owner TOTP enrolment. One row. The secret is stored
-- encrypted; pending enrolment expires and never replaces an
-- enrolled secret until a correct code confirms it, so the
-- owner cannot be locked out by starting enrolment.
CREATE TABLE IF NOT EXISTS owner_totp (
  id INT PRIMARY KEY CHECK (id = 1),
  secret_encrypted TEXT,
  enrolled_at TIMESTAMPTZ,
  pending_secret_encrypted TEXT,
  pending_expires_at TIMESTAMPTZ,
  last_counter BIGINT
);
CREATE TABLE IF NOT EXISTS owner_recovery_codes (
  id SERIAL PRIMARY KEY,
  code_hash TEXT NOT NULL UNIQUE,
  used_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- L-5: hidden test profile status. Public queries filter on
-- status='approved', so a hidden_test row is never listed, in
-- search, or in the sitemap; it is reachable only when the
-- local RMF_ALLOW_HIDDEN_TEST gate is set, and is deleted
-- after the test.
ALTER TABLE priests DROP CONSTRAINT IF EXISTS priests_status_check;
ALTER TABLE priests ADD CONSTRAINT priests_status_check
  CHECK (status IN ('pending', 'approved', 'rejected', 'hidden_test'));
