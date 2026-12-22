-- Round 8 H-12 (Dec 22, 2026): search speed. Browse and suggest match
-- words with ILIKE against the normalized name, parish and city
-- expressions built by searchNormField() in server.js. Without an
-- index every search sequentially scans the directory and evaluates
-- translate() plus nine regexp_replace() calls per field per row.
-- Trigram GIN indexes on the exact same expressions make those
-- ILIKE matches index scans. The expressions below must stay
-- byte-identical to searchNormField(); if that function changes,
-- add a new migration with matching indexes.
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE INDEX IF NOT EXISTS priests_search_name_trgm_idx
  ON priests USING gin ((regexp_replace(regexp_replace(regexp_replace(regexp_replace(regexp_replace(regexp_replace(regexp_replace(regexp_replace(regexp_replace(translate(COALESCE(name,''),'áàâäãåéèêëíìîïóòôöõúùûüýÿñçÁÀÂÄÃÅÉÈÊËÍÌÎÏÓÒÔÖÕÚÙÛÜÝÑÇ','aaaaaaeeeeiiiiooooouuuuyyncAAAAAAEEEEIIIIOOOOOUUUUYNC'), '\ySt\.', 'Saint', 'gi'), '\ySte\.', 'Saint', 'gi'), '\ySt\y', 'Saint', 'gi'), '\ySte\y', 'Saint', 'gi'), '\ySainte\y', 'Saint', 'gi'), '\yMt\.', 'Mount', 'gi'), '\yMt\y', 'Mount', 'gi'), '\yFt\.', 'Fort', 'gi'), '\yFt\y', 'Fort', 'gi')) gin_trgm_ops)
  WHERE status = 'approved';
CREATE INDEX IF NOT EXISTS priests_search_parish_trgm_idx
  ON priests USING gin ((regexp_replace(regexp_replace(regexp_replace(regexp_replace(regexp_replace(regexp_replace(regexp_replace(regexp_replace(regexp_replace(translate(COALESCE(parish,''),'áàâäãåéèêëíìîïóòôöõúùûüýÿñçÁÀÂÄÃÅÉÈÊËÍÌÎÏÓÒÔÖÕÚÙÛÜÝÑÇ','aaaaaaeeeeiiiiooooouuuuyyncAAAAAAEEEEIIIIOOOOOUUUUYNC'), '\ySt\.', 'Saint', 'gi'), '\ySte\.', 'Saint', 'gi'), '\ySt\y', 'Saint', 'gi'), '\ySte\y', 'Saint', 'gi'), '\ySainte\y', 'Saint', 'gi'), '\yMt\.', 'Mount', 'gi'), '\yMt\y', 'Mount', 'gi'), '\yFt\.', 'Fort', 'gi'), '\yFt\y', 'Fort', 'gi')) gin_trgm_ops)
  WHERE status = 'approved';
CREATE INDEX IF NOT EXISTS priests_search_city_trgm_idx
  ON priests USING gin ((regexp_replace(regexp_replace(regexp_replace(regexp_replace(regexp_replace(regexp_replace(regexp_replace(regexp_replace(regexp_replace(translate(COALESCE(city,''),'áàâäãåéèêëíìîïóòôöõúùûüýÿñçÁÀÂÄÃÅÉÈÊËÍÌÎÏÓÒÔÖÕÚÙÛÜÝÑÇ','aaaaaaeeeeiiiiooooouuuuyyncAAAAAAEEEEIIIIOOOOOUUUUYNC'), '\ySt\.', 'Saint', 'gi'), '\ySte\.', 'Saint', 'gi'), '\ySt\y', 'Saint', 'gi'), '\ySte\y', 'Saint', 'gi'), '\ySainte\y', 'Saint', 'gi'), '\yMt\.', 'Mount', 'gi'), '\yMt\y', 'Mount', 'gi'), '\yFt\.', 'Fort', 'gi'), '\yFt\y', 'Fort', 'gi')) gin_trgm_ops)
  WHERE status = 'approved';
-- Homepage From the pews (G-8) and most-recent sorts read approved
-- written reviews newest first.
CREATE INDEX IF NOT EXISTS reviews_approved_created_idx
  ON reviews (created_at DESC, id DESC)
  WHERE status = 'approved';
