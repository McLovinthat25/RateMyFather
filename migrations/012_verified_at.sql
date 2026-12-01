-- Prospective verification date (owner-approved design, Nov 30, 2026).
-- Adds a nullable verified_at date to priests: the date a named source
-- was actually consulted for that specific priest and the verification
-- outcome recorded. Written ONLY by (1) a verification sweep at the
-- moment it sets or confirms verification_status='verified', and (2) the
-- owner priest-verify action. Re-verification overwrites the date (the
-- field means LAST verified). NULL means no verification date is known;
-- profiles show a date only when this column is populated.
-- NEVER backfill from created_at, generic update timestamps, source
-- publication dates, or life-event dates: none of those is the date the
-- source was consulted for this priest.
-- Idempotent: safe to re-run (ADD COLUMN ... IF NOT EXISTS).
-- STATUS: approved by the owner Nov 30, 2026 as part of the audit-fix
-- bundle (item 15). Applied to the production database Nov 30, 2026 and
-- deployed with the application changes the same day. No backfill was
-- performed: every pre-existing row starts NULL, honestly.

ALTER TABLE priests ADD COLUMN IF NOT EXISTS verified_at DATE;
