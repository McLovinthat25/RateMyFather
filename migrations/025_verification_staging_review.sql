-- Migration 025 (Dec 8, 2026): owner review state for
-- verification_staging. Unpublished review rows (everything except
-- bare not_found rows, which carry no evidence) are wired into the
-- /owner Action required queue; approve/reject/park must persist on
-- the staging row itself so a settled row never reappears and a
-- double submit is refused. review_status: pending (in queue),
-- parked (owner deferred, unparkable), rejected (owner ruled no),
-- published (owner approved and applied). Rows the pilot already
-- published are backfilled to 'published'. Idempotent: safe to
-- re-run on boot; the backfill only touches published rows still
-- marked pending, so an undone publish (published=false,
-- review_status='pending') is never flipped back.
ALTER TABLE verification_staging ADD COLUMN IF NOT EXISTS review_status TEXT NOT NULL DEFAULT 'pending';
ALTER TABLE verification_staging ADD COLUMN IF NOT EXISTS reviewed_at TIMESTAMPTZ;
DO $$
BEGIN
  ALTER TABLE verification_staging ADD CONSTRAINT verification_staging_review_status_check
    CHECK (review_status IN ('pending', 'parked', 'rejected', 'published'));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
UPDATE verification_staging SET review_status = 'published'
 WHERE published = TRUE AND review_status = 'pending';
CREATE INDEX IF NOT EXISTS idx_verification_staging_review
  ON verification_staging (review_status, published, decision);
