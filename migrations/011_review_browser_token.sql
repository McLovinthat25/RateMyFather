-- One review per priest per browser: store a hash of the review guard
-- cookie (__Host-rmf_src) with each review so the duplicate check can
-- refuse a repeat review from the same browser even when the visitor's
-- IP address or user agent has changed.
ALTER TABLE reviews ADD COLUMN IF NOT EXISTS browser_token_hash TEXT;
CREATE INDEX IF NOT EXISTS reviews_priest_browser_token_idx ON reviews (priest_id, browser_token_hash);
