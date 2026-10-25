-- 0006_call_sessions.sql
--
-- P1.2 — sessions d'appel, taxonomie fermée des dispositions, suite
-- obligatoire et cadence de relance.
--
-- ADDITIVE : call_sessions est une nouvelle table. Sur `calls`, on n'ajoute que
-- des colonnes nullables (ou avec défaut) et on ÉLARGIT la contrainte de
-- résultat pour accepter `numero_invalide` ; toutes les valeurs historiques
-- (`decroche` compris, 0004) restent valides. Aucune ligne n'est réécrite.
--
-- IDEMPOTENT : CREATE TABLE/INDEX IF NOT EXISTS, ADD COLUMN IF NOT EXISTS et
-- contraintes ajoutées sous garde `pg_constraint`. Le runner applique le
-- fichier dans UNE transaction.

-- ---------------------------------------------------------------------------
-- 1. Colonnes P1.2 sur l'historique `calls`
-- ---------------------------------------------------------------------------

ALTER TABLE IF EXISTS calls
  ADD COLUMN IF NOT EXISTS queue_item_id INTEGER REFERENCES queue_items(id) ON DELETE SET NULL;
ALTER TABLE IF EXISTS calls
  ADD COLUMN IF NOT EXISTS campaign_id INTEGER REFERENCES campaigns(id) ON DELETE SET NULL;
ALTER TABLE IF EXISTS calls
  ADD COLUMN IF NOT EXISTS direction TEXT NOT NULL DEFAULT 'outbound';
ALTER TABLE IF EXISTS calls
  ADD COLUMN IF NOT EXISTS attempt_no INTEGER NOT NULL DEFAULT 1;

CREATE INDEX IF NOT EXISTS idx_calls_queue_item ON calls (queue_item_id);
CREATE INDEX IF NOT EXISTS idx_calls_campaign ON calls (campaign_id);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'calls'::regclass AND conname = 'calls_direction_check'
  ) THEN
    ALTER TABLE calls
      ADD CONSTRAINT calls_direction_check
      CHECK (direction IN ('outbound', 'inbound'))
      NOT VALID;
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'calls'::regclass AND conname = 'calls_attempt_no_check'
  ) THEN
    ALTER TABLE calls
      ADD CONSTRAINT calls_attempt_no_check
      CHECK (attempt_no >= 1)
      NOT VALID;
  END IF;
END $$;

-- `numero_invalide` est la seule addition P1.2 au vocabulaire de `calls.result`.
-- La contrainte est REMPLACÉE (pas supprimée sans remplacement) et revalidée
-- avec le même garde-fou que 0004 : une base contenant une valeur inconnue
-- conserve la contrainte NOT VALID plutôt que de refuser la migration.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'calls'::regclass AND conname = 'calls_result_check'
  ) THEN
    ALTER TABLE calls DROP CONSTRAINT calls_result_check;
  END IF;

  ALTER TABLE calls
    ADD CONSTRAINT calls_result_check
    CHECK (result IN (
      'pas_decroche', 'messagerie', 'pas_interesse', 'interesse',
      'rdv_obtenu', 'decroche', 'refus', 'a_rappeler', 'numero_invalide'
    ))
    NOT VALID;
END $$;

DO $$
BEGIN
  ALTER TABLE calls VALIDATE CONSTRAINT calls_result_check;
EXCEPTION
  WHEN check_violation THEN
    RAISE WARNING '0006: calls.result contient des valeurs hors vocabulaire. Contrainte laissée NOT VALID : les nouvelles écritures sont contrôlées.';
  WHEN undefined_object THEN
    NULL;
END $$;

-- ---------------------------------------------------------------------------
-- 2. Sessions d'appel
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS call_sessions (
  id SERIAL PRIMARY KEY,
  contact_id INTEGER NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  queue_item_id INTEGER REFERENCES queue_items(id) ON DELETE SET NULL,
  campaign_id INTEGER REFERENCES campaigns(id) ON DELETE SET NULL,
  state TEXT NOT NULL DEFAULT 'idle'
    CHECK (state IN ('idle', 'dialing', 'in_call', 'wrap_up', 'ended')),
  started_at TIMESTAMP,
  connected_at TIMESTAMP,
  ended_at TIMESTAMP,
  duration_seconds INTEGER CHECK (duration_seconds IS NULL OR duration_seconds >= 0),
  disposition TEXT CHECK (
    disposition IS NULL OR disposition IN (
      'pas_decroche', 'messagerie', 'pas_interesse', 'interesse',
      'rdv_obtenu', 'refus', 'a_rappeler', 'numero_invalide'
    )
  ),
  objection TEXT,
  notes TEXT,
  next_step TEXT,
  next_step_at TIMESTAMP,
  client_ref TEXT,
  -- Idempotence des balayages du worker de cadence (P1.2).
  retry_scheduled_at TIMESTAMP,
  sla_breached_at TIMESTAMP,
  created_at TIMESTAMP NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMP NOT NULL DEFAULT NOW(),
  -- Une session terminée a toujours une date de fin (durée calculable).
  CHECK (state <> 'ended' OR ended_at IS NOT NULL),
  -- Jamais de fin avant le début.
  CHECK (ended_at IS NULL OR started_at IS NULL OR ended_at >= started_at),
  -- Suite commerciale OBLIGATOIRE pour les trois dispositions qui engagent la
  -- relation : le code le valide aussi, la base le garantit.
  CHECK (
    disposition IS NULL
    OR disposition NOT IN ('interesse', 'rdv_obtenu', 'a_rappeler')
    OR (next_step IS NOT NULL AND btrim(next_step) <> '')
  ),
  -- `a_rappeler` sans date ne peut pas être reprogrammé : c'est une promesse
  -- vide, refusée à l'écriture.
  CHECK (disposition IS DISTINCT FROM 'a_rappeler' OR next_step_at IS NOT NULL)
);

ALTER TABLE IF EXISTS call_sessions ADD COLUMN IF NOT EXISTS user_id INTEGER REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE IF EXISTS call_sessions ADD COLUMN IF NOT EXISTS queue_item_id INTEGER REFERENCES queue_items(id) ON DELETE SET NULL;
ALTER TABLE IF EXISTS call_sessions ADD COLUMN IF NOT EXISTS campaign_id INTEGER REFERENCES campaigns(id) ON DELETE SET NULL;
ALTER TABLE IF EXISTS call_sessions ADD COLUMN IF NOT EXISTS state TEXT NOT NULL DEFAULT 'idle';
ALTER TABLE IF EXISTS call_sessions ADD COLUMN IF NOT EXISTS started_at TIMESTAMP;
ALTER TABLE IF EXISTS call_sessions ADD COLUMN IF NOT EXISTS connected_at TIMESTAMP;
ALTER TABLE IF EXISTS call_sessions ADD COLUMN IF NOT EXISTS ended_at TIMESTAMP;
ALTER TABLE IF EXISTS call_sessions ADD COLUMN IF NOT EXISTS duration_seconds INTEGER;
ALTER TABLE IF EXISTS call_sessions ADD COLUMN IF NOT EXISTS disposition TEXT;
ALTER TABLE IF EXISTS call_sessions ADD COLUMN IF NOT EXISTS objection TEXT;
ALTER TABLE IF EXISTS call_sessions ADD COLUMN IF NOT EXISTS notes TEXT;
ALTER TABLE IF EXISTS call_sessions ADD COLUMN IF NOT EXISTS next_step TEXT;
ALTER TABLE IF EXISTS call_sessions ADD COLUMN IF NOT EXISTS next_step_at TIMESTAMP;
ALTER TABLE IF EXISTS call_sessions ADD COLUMN IF NOT EXISTS client_ref TEXT;
ALTER TABLE IF EXISTS call_sessions ADD COLUMN IF NOT EXISTS retry_scheduled_at TIMESTAMP;
ALTER TABLE IF EXISTS call_sessions ADD COLUMN IF NOT EXISTS sla_breached_at TIMESTAMP;
ALTER TABLE IF EXISTS call_sessions ADD COLUMN IF NOT EXISTS created_at TIMESTAMP NOT NULL DEFAULT NOW();
ALTER TABLE IF EXISTS call_sessions ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP NOT NULL DEFAULT NOW();

-- Index de travail demandés par le modèle + index de balayage du worker.
CREATE INDEX IF NOT EXISTS idx_call_sessions_user ON call_sessions (user_id);
CREATE INDEX IF NOT EXISTS idx_call_sessions_contact ON call_sessions (contact_id);
CREATE INDEX IF NOT EXISTS idx_call_sessions_started ON call_sessions (started_at);
CREATE INDEX IF NOT EXISTS idx_call_sessions_due ON call_sessions (state, next_step_at)
  WHERE next_step_at IS NOT NULL;

-- Idempotence start/end : même mécanisme que idx_calls_client_ref. Partiel
-- pour que les sessions sans clé (saisie directe) restent possibles.
CREATE UNIQUE INDEX IF NOT EXISTS call_sessions_client_ref_uq
  ON call_sessions (client_ref)
  WHERE client_ref IS NOT NULL;

-- Un agent ne doit pas pouvoir empiler deux sessions actives sur le même
-- prospect : sans cette garantie, deux « start » concurrents produisent deux
-- comptes rendus et deux relances. La contrainte est portée par la base, pas
-- seulement par le service.
CREATE UNIQUE INDEX IF NOT EXISTS call_sessions_one_active_per_contact
  ON call_sessions (contact_id)
  WHERE state IN ('dialing', 'in_call', 'wrap_up');
