-- Round 8 Part I (Dec 22, 2026): data-quality infrastructure.
-- Additive and idempotent; safe to re-run on boot and safe under the
-- previous code, which never reads these tables.
--
-- I-8 freshness: one row per diocesan/official source URL that a
-- current assignment fact rests on, with its last fetch, content
-- hash and next due date (90 days, or the August full re-check,
-- whichever is sooner; lib/data-quality.js nextSourceDue). Every
-- fetch attempt is logged, success or failure, so the run log can
-- show a fetch for every source inside 90 days and a failure is a
-- visible fallback state, never a silent skip. A changed hash marks
-- the source needs_recheck: the priests resting on it re-queue for
-- re-verification, and the badge still drops by itself at 12 months
-- through the existing isFreshDate gate.
CREATE TABLE IF NOT EXISTS diocesan_sources (
  id SERIAL PRIMARY KEY,
  source_url TEXT NOT NULL UNIQUE,
  diocese_codes TEXT[] NOT NULL DEFAULT '{}',
  priest_count INT NOT NULL DEFAULT 0,
  last_fetched_at DATE,
  last_status TEXT,
  last_http_status INT,
  content_hash TEXT,
  changed_at TIMESTAMPTZ,
  needs_recheck BOOLEAN NOT NULL DEFAULT FALSE,
  consecutive_failures INT NOT NULL DEFAULT 0,
  next_due DATE NOT NULL DEFAULT DATE '1970-01-01',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS diocesan_sources_due_idx ON diocesan_sources (next_due);
CREATE TABLE IF NOT EXISTS source_fetch_log (
  id SERIAL PRIMARY KEY,
  source_id INT REFERENCES diocesan_sources(id) ON DELETE CASCADE,
  source_url TEXT NOT NULL,
  fetched_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  status TEXT NOT NULL,
  http_status INT,
  content_hash TEXT,
  changed BOOLEAN NOT NULL DEFAULT FALSE,
  detail TEXT
);
CREATE INDEX IF NOT EXISTS source_fetch_log_source_idx ON source_fetch_log (source_id, fetched_at DESC);
CREATE INDEX IF NOT EXISTS source_fetch_log_time_idx ON source_fetch_log (fetched_at DESC);

-- I-6: a pastor of three parishes is listed at all three. The priest
-- row keeps the primary assignment; secondary assignments live here
-- and parish pages include them. Source and batch ride along so the
-- repair batch undo removes exactly its own rows.
CREATE TABLE IF NOT EXISTS priest_assignments (
  id SERIAL PRIMARY KEY,
  priest_id INT NOT NULL REFERENCES priests(id) ON DELETE CASCADE,
  parish TEXT NOT NULL,
  city TEXT,
  state TEXT,
  role TEXT,
  is_primary BOOLEAN NOT NULL DEFAULT FALSE,
  source TEXT,
  batch_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (priest_id, parish, city, state)
);
CREATE INDEX IF NOT EXISTS priest_assignments_place_idx ON priest_assignments (state, city, parish);
CREATE INDEX IF NOT EXISTS priest_assignments_priest_idx ON priest_assignments (priest_id);

-- Repair-batch backup/audit/undo (scripts/round8-part-i.js): the
-- full before-state of every row a batch touches, one JSON row per
-- record, so --undo restores exactly and the batch is auditable
-- after the fact. Nothing here is public.
CREATE TABLE IF NOT EXISTS data_repair_batches (
  batch_id TEXT PRIMARY KEY,
  summary TEXT,
  counts JSONB NOT NULL DEFAULT '{}'::jsonb,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  undone_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS data_repair_backup (
  id SERIAL PRIMARY KEY,
  batch_id TEXT NOT NULL REFERENCES data_repair_batches(batch_id) ON DELETE CASCADE,
  table_name TEXT NOT NULL,
  row_id TEXT NOT NULL,
  before_state JSONB,
  after_state JSONB,
  note TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS data_repair_backup_batch_idx ON data_repair_backup (batch_id, table_name);
