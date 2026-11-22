-- ===========================================================================
-- 0060 — PRISE EN MAIN DE L'OUTIL (ONBOARDING)
-- ===========================================================================
-- Deux tables additives :
--
--   1. `onboarding_runs` : une ligne par agent, l'étape courante et le statut.
--   2. `onboarding_progress` : une ligne par étape franchie, avec sa source
--      (clic, événement serveur, quiz) et son horodatage.
--
-- La progression est côté serveur pour survivre au changement d'appareil et
-- être lisible par le manager et l'admin. Aucune donnée métier n'est modifiée.

CREATE TABLE IF NOT EXISTS onboarding_runs (
  user_id      INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  current_step TEXT NOT NULL,
  status       TEXT NOT NULL DEFAULT 'active',
  started_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS onboarding_runs_status_idx
  ON onboarding_runs (status);

CREATE TABLE IF NOT EXISTS onboarding_progress (
  id           SERIAL PRIMARY KEY,
  user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  step_key     TEXT NOT NULL,
  status       TEXT NOT NULL DEFAULT 'pending',
  source       TEXT,
  started_at   TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  attempts     INTEGER NOT NULL DEFAULT 0,
  metadata     JSONB
);

CREATE UNIQUE INDEX IF NOT EXISTS onboarding_progress_user_step_uq
  ON onboarding_progress (user_id, step_key);

CREATE INDEX IF NOT EXISTS onboarding_progress_user_idx
  ON onboarding_progress (user_id);
