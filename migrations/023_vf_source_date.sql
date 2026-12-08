-- Round 3 A2 (Dec 8, 2026): source date of the current
-- assignment_current fact, cached on priests so every surface can
-- apply the 12-month verified-badge rule without a join. Maintained
-- by trigger on verification_facts; backfilled here. Idempotent.
ALTER TABLE priests ADD COLUMN IF NOT EXISTS vf_source_date DATE;
UPDATE priests p SET vf_source_date = (
  SELECT MAX(f.source_date) FROM verification_facts f
  WHERE f.priest_id = p.id AND f.fact_type = 'assignment_current' AND f.status = 'current'
);
CREATE OR REPLACE FUNCTION refresh_vf_source_date() RETURNS trigger AS $$
BEGIN
  UPDATE priests p SET vf_source_date = (
    SELECT MAX(f.source_date) FROM verification_facts f
    WHERE f.priest_id = p.id AND f.fact_type = 'assignment_current' AND f.status = 'current'
  ) WHERE p.id = COALESCE(NEW.priest_id, OLD.priest_id);
  RETURN COALESCE(NEW, OLD);
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS trg_refresh_vf_source_date ON verification_facts;
CREATE TRIGGER trg_refresh_vf_source_date
AFTER INSERT OR UPDATE OR DELETE ON verification_facts
FOR EACH ROW EXECUTE FUNCTION refresh_vf_source_date();
