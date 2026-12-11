-- Migration 026 (Dec 11, 2026): typed assignment locations.
-- A specific monastery, abbey, religious house, diocesan office,
-- seminary, hospital or chaplaincy is a real assignment location;
-- it is not a parish. The type is stored explicitly on the staging
-- row that proposed it, the verification fact that established it,
-- and a priest cache column the public surfaces read. NULL means a
-- legacy listing whose kind is still derived from its name.
-- Idempotent: safe to re-run on boot.
ALTER TABLE verification_staging ADD COLUMN IF NOT EXISTS new_location_type TEXT;
ALTER TABLE verification_facts ADD COLUMN IF NOT EXISTS location_type TEXT;
ALTER TABLE priests ADD COLUMN IF NOT EXISTS assignment_location_type TEXT;
DO $$
BEGIN
  ALTER TABLE verification_staging ADD CONSTRAINT verification_staging_location_type_check
    CHECK (new_location_type IS NULL OR new_location_type IN ('parish','monastery','abbey','religious_house','office','seminary','education','chaplaincy','healthcare'));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
DO $$
BEGIN
  ALTER TABLE verification_facts ADD CONSTRAINT verification_facts_location_type_check
    CHECK (location_type IS NULL OR location_type IN ('parish','monastery','abbey','religious_house','office','seminary','education','chaplaincy','healthcare'));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
DO $$
BEGIN
  ALTER TABLE priests ADD CONSTRAINT priests_assignment_location_type_check
    CHECK (assignment_location_type IS NULL OR assignment_location_type IN ('parish','monastery','abbey','religious_house','office','seminary','education','chaplaincy','healthcare'));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
