-- 0002_search_indexes.sql
--
-- Recherche tolérante aux fautes de frappe (« boulangerie » trouve
-- « Boulangerie Marten »). L'extension pg_trgm n'est pas disponible partout
-- (PGlite de test, Postgres restreint) : son absence ne doit JAMAIS faire
-- échouer la migration ni le démarrage — la recherche retombe sur ILIKE.
--
-- Le bloc DO attrape l'échec et n'indexe que si l'extension est réellement là.

DO $do$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_trgm') THEN
    BEGIN
      EXECUTE 'CREATE EXTENSION IF NOT EXISTS pg_trgm';
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'pg_trgm indisponible (%) — repli sur ILIKE', SQLERRM;
    END;
  END IF;
END
$do$;

DO $do$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_trgm') THEN
    EXECUTE 'CREATE INDEX IF NOT EXISTS idx_contacts_business_name_trgm ON contacts USING gin (business_name gin_trgm_ops)';
    EXECUTE 'CREATE INDEX IF NOT EXISTS idx_contacts_contact_name_trgm ON contacts USING gin (contact_name gin_trgm_ops)';
    EXECUTE 'CREATE INDEX IF NOT EXISTS idx_contacts_city_trgm ON contacts USING gin (city gin_trgm_ops)';
    EXECUTE 'CREATE INDEX IF NOT EXISTS idx_contacts_activity_trgm ON contacts USING gin (activity gin_trgm_ops)';
  END IF;
END
$do$;
