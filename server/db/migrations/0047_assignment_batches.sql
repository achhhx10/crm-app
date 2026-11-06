-- 0047_assignment_batches
--
-- ATTRIBUTION PAR FILTRES — journal des lots.
--
-- Une ligne par opération d'affectation par filtres. Elle porte :
--   * le périmètre demandé (`filters`, JSONB : la forme des filtres évolue
--     sans DDL, comme `contact_saved_views.filters`) ;
--   * le nombre de prospects qui correspondaient aux filtres (`matched`) et
--     le nombre de prospects dont le propriétaire a réellement changé
--     (`changed`) ;
--   * la cible (`target_user_id`, NULL = retour à la file partagée) et
--     l'auteur (`created_by`) ;
--   * les marqueurs d'annulation (`undone_at`, `undone_by`), renseignés par
--     la route d'annulation d'un lot (cellule suivante).
--
-- `contact_assignments.batch_id` relie chaque mouvement d'ownership à son lot :
-- c'est cette colonne qui rend une annulation exacte possible sans rejouer une
-- requête de filtres (qui, entre-temps, ne désignerait plus le même ensemble).
--
-- ADDITIF ET IDEMPOTENT : `CREATE TABLE/INDEX IF NOT EXISTS`, `ALTER TABLE …
-- ADD COLUMN IF NOT EXISTS`. Aucune ligne existante n'est réécrite ni
-- supprimée, pas de CONCURRENTLY (le runner exécute le fichier dans une
-- transaction).
--
-- UUID SANS `pgcrypto` : l'identifiant est généré par l'application
-- (`crypto.randomUUID()`) et fourni à l'INSERT. Le type `UUID` est natif en
-- PostgreSQL : aucune extension n'est requise, contrairement à
-- `gen_random_uuid()` qui n'est intégré au cœur qu'à partir de PostgreSQL 13.
-- On n'ajoute donc AUCUN `CREATE EXTENSION` ici.

CREATE TABLE IF NOT EXISTS contact_assignment_batches (
  id UUID PRIMARY KEY,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  target_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  filters JSONB NOT NULL,
  matched INTEGER NOT NULL,
  changed INTEGER NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  undone_at TIMESTAMPTZ,
  undone_by INTEGER REFERENCES users(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_contact_assignment_batches_created
  ON contact_assignment_batches (created_at);
CREATE INDEX IF NOT EXISTS idx_contact_assignment_batches_target
  ON contact_assignment_batches (target_user_id, created_at);

ALTER TABLE contact_assignments
  ADD COLUMN IF NOT EXISTS batch_id UUID
    REFERENCES contact_assignment_batches(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_contact_assignments_batch
  ON contact_assignments (batch_id);
