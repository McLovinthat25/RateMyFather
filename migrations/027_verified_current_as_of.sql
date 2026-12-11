-- Migration 027 (Dec 11, 2026): verified-current evidence date.
-- current_as_of is the date as of which an assignment fact proves the
-- assignment current: the observation date for a current official
-- listing (regardless of tenure or any date printed on the page), or
-- the source date for dated evidence. NULL for future, unknown,
-- 2017/legacy and non-assignment evidence. evidence_basis records
-- which; current_as_of_label carries an honest display label where
-- the exact observation day was not recorded (e.g. 'Nov-Dec 2026',
-- with current_as_of the conservative window start) or only a year
-- is known. source_date is never overwritten. Schema + trigger only:
-- the audited provenance backfill is a one-off script, not boot SQL.
-- Idempotent.
ALTER TABLE verification_facts ADD COLUMN IF NOT EXISTS current_as_of DATE;
ALTER TABLE verification_facts ADD COLUMN IF NOT EXISTS evidence_basis TEXT;
ALTER TABLE verification_facts ADD COLUMN IF NOT EXISTS current_as_of_label TEXT;
ALTER TABLE priests ADD COLUMN IF NOT EXISTS vf_current_as_of DATE;
ALTER TABLE priests ADD COLUMN IF NOT EXISTS vf_evidence_basis TEXT;
ALTER TABLE priests ADD COLUMN IF NOT EXISTS vf_current_label TEXT;
CREATE OR REPLACE FUNCTION refresh_vf_current_as_of() RETURNS trigger AS $$
BEGIN
  UPDATE priests p SET
    vf_current_as_of = f.current_as_of,
    vf_evidence_basis = f.evidence_basis,
    vf_current_label = f.current_as_of_label
  FROM (SELECT current_as_of, evidence_basis, current_as_of_label
        FROM verification_facts
        WHERE priest_id = COALESCE(NEW.priest_id, OLD.priest_id)
          AND fact_type = 'assignment_current' AND status = 'current'
        ORDER BY current_as_of DESC NULLS LAST, id DESC LIMIT 1) f
  WHERE p.id = COALESCE(NEW.priest_id, OLD.priest_id);
  IF NOT FOUND THEN
    UPDATE priests SET vf_current_as_of = NULL, vf_evidence_basis = NULL, vf_current_label = NULL
    WHERE id = COALESCE(NEW.priest_id, OLD.priest_id);
  END IF;
  RETURN COALESCE(NEW, OLD);
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS trg_refresh_vf_current_as_of ON verification_facts;
CREATE TRIGGER trg_refresh_vf_current_as_of
AFTER INSERT OR UPDATE OR DELETE ON verification_facts
FOR EACH ROW EXECUTE FUNCTION refresh_vf_current_as_of();
