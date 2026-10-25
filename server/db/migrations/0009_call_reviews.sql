-- 0009_call_reviews.sql
--
-- COACHING 1.0 — revue des appels par un administrateur.
--
-- ADDITIF : une seule nouvelle table. Aucune colonne existante n'est modifiée,
-- aucune donnée n'est supprimée. La revue référence l'appel (`calls`) et non
-- le contraire : supprimer un appel supprime sa revue (CASCADE), tandis que la
-- suppression d'un compte ne doit jamais effacer l'historique de coaching
-- (SET NULL sur agent/reviewer).
--
-- IDEMPOTENT : CREATE TABLE/INDEX IF NOT EXISTS et contraintes ajoutées sous
-- garde `pg_constraint`. Le runner applique ce fichier dans UNE transaction.
-- `call_id` est UNIQUE : une seule revue par appel, ce qui rend l'upsert
-- (POST /api/coaching/reviews) sûr même sous double clic.

CREATE TABLE IF NOT EXISTS call_reviews (
  id SERIAL PRIMARY KEY,
  -- Un appel = au plus une revue. La contrainte est aussi la cible de
  -- l'ON CONFLICT de l'upsert applicatif.
  call_id INTEGER NOT NULL UNIQUE REFERENCES calls(id) ON DELETE CASCADE,
  -- Agent évalué : recopié du `calls.user_id` à l'enregistrement. SET NULL
  -- conserve la revue si le compte est purgé (l'historique de coaching reste
  -- consultable, comme pour les autres traces nominatives).
  agent_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  -- Administrateur auteur de la revue.
  reviewer_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  score INTEGER NOT NULL,
  strengths TEXT,
  improvements TEXT,
  tags TEXT[] NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'draft',
  published_at TIMESTAMP,
  created_at TIMESTAMP NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMP NOT NULL DEFAULT NOW()
);

ALTER TABLE IF EXISTS call_reviews ADD COLUMN IF NOT EXISTS call_id INTEGER;
ALTER TABLE IF EXISTS call_reviews ADD COLUMN IF NOT EXISTS agent_id INTEGER REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE IF EXISTS call_reviews ADD COLUMN IF NOT EXISTS reviewer_id INTEGER REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE IF EXISTS call_reviews ADD COLUMN IF NOT EXISTS score INTEGER;
ALTER TABLE IF EXISTS call_reviews ADD COLUMN IF NOT EXISTS strengths TEXT;
ALTER TABLE IF EXISTS call_reviews ADD COLUMN IF NOT EXISTS improvements TEXT;
ALTER TABLE IF EXISTS call_reviews ADD COLUMN IF NOT EXISTS tags TEXT[] NOT NULL DEFAULT '{}';
ALTER TABLE IF EXISTS call_reviews ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'draft';
ALTER TABLE IF EXISTS call_reviews ADD COLUMN IF NOT EXISTS published_at TIMESTAMP;
ALTER TABLE IF EXISTS call_reviews ADD COLUMN IF NOT EXISTS created_at TIMESTAMP NOT NULL DEFAULT NOW();
ALTER TABLE IF EXISTS call_reviews ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP NOT NULL DEFAULT NOW();

-- Lecture agent : ses revues publiées, les plus récentes d'abord.
CREATE INDEX IF NOT EXISTS idx_call_reviews_agent_status_created
  ON call_reviews (agent_id, status, created_at DESC);

-- Lecture admin : les revues qu'il a écrites, les plus récentes d'abord.
CREATE INDEX IF NOT EXISTS idx_call_reviews_reviewer_created
  ON call_reviews (reviewer_id, created_at DESC);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'call_reviews'::regclass AND conname = 'call_reviews_score_check'
  ) THEN
    ALTER TABLE call_reviews
      ADD CONSTRAINT call_reviews_score_check
      CHECK (score BETWEEN 1 AND 5)
      NOT VALID;
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'call_reviews'::regclass AND conname = 'call_reviews_status_check'
  ) THEN
    ALTER TABLE call_reviews
      ADD CONSTRAINT call_reviews_status_check
      CHECK (status IN ('draft', 'published'))
      NOT VALID;
  END IF;
END $$;
