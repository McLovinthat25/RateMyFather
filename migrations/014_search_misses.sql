-- Migration 014: search_misses (comprehensive project Phase 9, Dec 3, 2026).
--
-- Zero-result directory searches were only visible in GA4 (behind
-- consent). This table stores the search text alone — deliberately no
-- source token, no IP hash, nothing that ties a miss to a visitor — so
-- the owner can see which priests, parishes, or places people looked
-- for and did not find, and the Sunday usage watch can report the
-- week's misses from the database.
--
-- Idempotent: safe to re-run.
CREATE TABLE IF NOT EXISTS search_misses (
  id SERIAL PRIMARY KEY,
  term TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS search_misses_created_idx ON search_misses (created_at);
