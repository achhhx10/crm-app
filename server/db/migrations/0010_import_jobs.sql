-- 0010_import_jobs.sql
--
-- IMPORT ASYNCHRONE (P4.1) — état durable des jobs d'import de prospects.
--
-- ADDITIF : une seule nouvelle table, aucun changement sur les tables
-- existantes. Un import ne référence que son propriétaire (`users`), et la
-- suppression d'un compte ne doit pas effacer l'historique d'import
-- (SET NULL), comme pour les autres traces de conformité.
--
-- IDEMPOTENT : CREATE TABLE/INDEX IF NOT EXISTS, colonnes ajoutées sous
-- `ADD COLUMN IF NOT EXISTS`, contraintes sous garde `pg_constraint`. Le
-- runner applique ce fichier dans UNE transaction.
--
-- POURQUOI `file_path` RESTE EN BASE : le worker doit pouvoir relire le
-- fichier après un redémarrage (reprise). La colonne n'est jamais projetée
-- dans une réponse HTTP — l'API n'expose que les champs sûrs.

CREATE TABLE IF NOT EXISTS import_jobs (
  id SERIAL PRIMARY KEY,
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  filename TEXT NOT NULL,
  file_path TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued',
  mapping JSONB NOT NULL DEFAULT '{}'::jsonb,
  total_rows INTEGER NOT NULL DEFAULT 0,
  processed_rows INTEGER NOT NULL DEFAULT 0,
  imported INTEGER NOT NULL DEFAULT 0,
  skipped INTEGER NOT NULL DEFAULT 0,
  error_count INTEGER NOT NULL DEFAULT 0,
  errors JSONB NOT NULL DEFAULT '[]'::jsonb,
  errors_truncated BOOLEAN NOT NULL DEFAULT FALSE,
  error TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  started_at TIMESTAMP,
  finished_at TIMESTAMP,
  created_at TIMESTAMP NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMP NOT NULL DEFAULT NOW()
);

-- Rétro-compatibilité si une table partielle existait déjà (défense en
-- profondeur, même convention que les migrations précédentes).
ALTER TABLE IF EXISTS import_jobs ADD COLUMN IF NOT EXISTS user_id INTEGER REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE IF EXISTS import_jobs ADD COLUMN IF NOT EXISTS filename TEXT;
ALTER TABLE IF EXISTS import_jobs ADD COLUMN IF NOT EXISTS file_path TEXT;
ALTER TABLE IF EXISTS import_jobs ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'queued';
ALTER TABLE IF EXISTS import_jobs ADD COLUMN IF NOT EXISTS mapping JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE IF EXISTS import_jobs ADD COLUMN IF NOT EXISTS total_rows INTEGER NOT NULL DEFAULT 0;
ALTER TABLE IF EXISTS import_jobs ADD COLUMN IF NOT EXISTS processed_rows INTEGER NOT NULL DEFAULT 0;
ALTER TABLE IF EXISTS import_jobs ADD COLUMN IF NOT EXISTS imported INTEGER NOT NULL DEFAULT 0;
ALTER TABLE IF EXISTS import_jobs ADD COLUMN IF NOT EXISTS skipped INTEGER NOT NULL DEFAULT 0;
ALTER TABLE IF EXISTS import_jobs ADD COLUMN IF NOT EXISTS error_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE IF EXISTS import_jobs ADD COLUMN IF NOT EXISTS errors JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE IF EXISTS import_jobs ADD COLUMN IF NOT EXISTS errors_truncated BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE IF EXISTS import_jobs ADD COLUMN IF NOT EXISTS error TEXT;
ALTER TABLE IF EXISTS import_jobs ADD COLUMN IF NOT EXISTS attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE IF EXISTS import_jobs ADD COLUMN IF NOT EXISTS started_at TIMESTAMP;
ALTER TABLE IF EXISTS import_jobs ADD COLUMN IF NOT EXISTS finished_at TIMESTAMP;
ALTER TABLE IF EXISTS import_jobs ADD COLUMN IF NOT EXISTS created_at TIMESTAMP NOT NULL DEFAULT NOW();
ALTER TABLE IF EXISTS import_jobs ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP NOT NULL DEFAULT NOW();

-- Worker : « prochain job en attente », du plus ancien au plus récent.
CREATE INDEX IF NOT EXISTS idx_import_jobs_status_created
  ON import_jobs (status, created_at);

-- Historique admin : les jobs d'un utilisateur, les plus récents d'abord.
CREATE INDEX IF NOT EXISTS idx_import_jobs_user_created
  ON import_jobs (user_id, created_at DESC);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'import_jobs'::regclass AND conname = 'import_jobs_status_check'
  ) THEN
    ALTER TABLE import_jobs
      ADD CONSTRAINT import_jobs_status_check
      CHECK (status IN ('queued', 'running', 'completed', 'failed', 'cancelled'))
      NOT VALID;
  END IF;
END $$;
