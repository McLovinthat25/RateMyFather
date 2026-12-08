-- Phase 3 P4-3 (Dec 8, 2026): indexes for the default browse query
-- (verified current assignments, name order) and hub lookups.
CREATE INDEX IF NOT EXISTS priests_browse_current_idx
  ON priests (name) WHERE status = 'approved' AND vf_assignment_current;
CREATE INDEX IF NOT EXISTS priests_state_city_parish_idx
  ON priests (state, city, parish) WHERE status = 'approved';
CREATE INDEX IF NOT EXISTS priests_diocese_name_idx
  ON priests (diocese_code, name) WHERE status = 'approved';
CREATE INDEX IF NOT EXISTS reviews_approved_priest_idx
  ON reviews (priest_id, created_at DESC) WHERE status = 'approved';
