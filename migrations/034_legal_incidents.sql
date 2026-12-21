ALTER TABLE legal_notices ADD COLUMN IF NOT EXISTS category TEXT;
ALTER TABLE legal_notices ADD COLUMN IF NOT EXISTS target_url TEXT;
ALTER TABLE legal_notices ADD COLUMN IF NOT EXISTS target_priest_id INTEGER;
ALTER TABLE legal_notices ADD COLUMN IF NOT EXISTS target_review_id INTEGER;
ALTER TABLE legal_notices ADD COLUMN IF NOT EXISTS severity TEXT DEFAULT 'normal';
ALTER TABLE legal_notices ADD COLUMN IF NOT EXISTS legal_hold BOOLEAN DEFAULT false;
ALTER TABLE legal_notices ADD COLUMN IF NOT EXISTS acknowledged_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS legal_notices_pending_idx ON legal_notices(status, created_at);
