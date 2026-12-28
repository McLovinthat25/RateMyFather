-- Security audit Dec 28, 2026: per-request failed-attempt count for
-- the six-character removal code, so distributed guessing against one
-- request number exhausts a fixed budget (10) across all sources and
-- deploys, not just per IP. Idempotent; runs on boot. While Neon is
-- quota-capped this simply retries on the next boot after Jan 1.
ALTER TABLE removal_requests ADD COLUMN IF NOT EXISTS code_attempts INTEGER NOT NULL DEFAULT 0;
