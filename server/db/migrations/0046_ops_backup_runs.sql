-- 0046_ops_backup_runs
--
-- EXPLOITATION — journal des sauvegardes et des exercices de restauration.
--
-- Une ligne par exécution. `kind` distingue la sauvegarde réelle (`database`)
-- de l'exercice de restauration (`restore_drill`) ; `status` trace le cycle
-- `running` → `success` | `failed`. `started_at` est posé par la base et
-- `finished_at` reste NULL tant que l'exécution tourne. `object_prefix`,
-- `size_bytes` et `sha256` décrivent l'artefact produit (préfixe dans le
-- stockage objet, taille, empreinte) ; `error` conserve le motif d'échec.
--
-- L'index `(kind, started_at DESC)` sert l'écran d'exploitation : dernier run
-- par type. Additif et idempotent (`CREATE TABLE/INDEX IF NOT EXISTS`),
-- aucune donnée existante touchée, pas de CONCURRENTLY.

CREATE TABLE IF NOT EXISTS ops_backup_runs (
  id SERIAL PRIMARY KEY,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  started_at TIMESTAMP NOT NULL DEFAULT NOW(),
  finished_at TIMESTAMP,
  object_prefix TEXT,
  size_bytes BIGINT,
  sha256 TEXT,
  error TEXT,
  created_at TIMESTAMP NOT NULL DEFAULT NOW(),
  CONSTRAINT ops_backup_runs_kind_check
    CHECK (kind IN ('database', 'restore_drill')),
  CONSTRAINT ops_backup_runs_status_check
    CHECK (status IN ('running', 'success', 'failed'))
);

CREATE INDEX IF NOT EXISTS idx_ops_backup_runs_kind_started
  ON ops_backup_runs (kind, started_at DESC);
