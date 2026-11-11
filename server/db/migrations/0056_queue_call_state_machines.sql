-- ===========================================================================
-- 0056 — MACHINES À ÉTATS DE LA FILE ET DES SESSIONS D'APPEL
-- ===========================================================================
--
-- Deux agregats, deux cycles fermés :
--
--   queue_items.status
--     pending --claim--> claimed --start--> in_progress
--        ^                  |                   |
--        +--- release ------+-------------------+
--        +--- expire -------+-------------------+   (système)
--        |                  +--- complete ------> done     (terminal)
--        |                  +--- skip ----------> skipped  (terminal)
--
--   call_sessions.state
--     dialing --connect--> in_call --end------> ended (compte rendu)
--        +-------- end ----------------------> ended
--        +-------- cancel -------------------> ended (sans compte rendu)
--        +-------- expire -------------------> ended (système)
--
-- PROPRIÉTÉS
--   * ADDITIF : les colonnes/index/tables sont créés, jamais supprimés (sauf
--     deux index remplacés par une version PLUS STRICTE) ;
--   * IDEMPOTENT : CREATE IF NOT EXISTS / ADD COLUMN IF NOT EXISTS, et toutes
--     les contraintes sont conditionnelles ;
--   * les CHECK sont NOT VALID puis validés. Si une base historique contient
--     `idle`/`wrap_up` (jamais écrits par le serveur), le déploiement continue
--     et un WARNING nomme la contrainte à nettoyer ;
--   * `done`/`skipped` sont terminaux : l'index unique (campagne, contact) ne
--     porte plus que sur les états ACTIFS, ce qui permet à la cadence de créer
--     un NOUVEL item de relance au lieu de rouvrir un item terminé ;
--   * une seule session active par agent et par item de file, en plus de la
--     garantie existante par prospect.
-- ===========================================================================

-- ---------------------------------------------------------------------------
-- 1. Vocabulaire de queue_items.status
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'queue_items'::regclass
       AND conname = 'queue_items_status_check'
  ) THEN
    ALTER TABLE queue_items
      ADD CONSTRAINT queue_items_status_check
      CHECK (status IN ('pending', 'claimed', 'in_progress', 'done', 'skipped'))
      NOT VALID;
  END IF;
END $$;

DO $$
BEGIN
  ALTER TABLE queue_items VALIDATE CONSTRAINT queue_items_status_check;
EXCEPTION
  WHEN check_violation THEN
    RAISE WARNING '0056: queue_items.status contient des valeurs hors vocabulaire. Contrainte laissée NOT VALID : les nouvelles écritures sont contrôlées.';
  WHEN undefined_object THEN
    NULL;
END $$;

-- Un prospect peut avoir plusieurs items dans la même campagne AU COURS DU
-- TEMPS, mais un seul ACTIF (pending/claimed/in_progress). Les états terminaux
-- restent en historique et n'empêchent pas la création d'un item de relance.
DROP INDEX IF EXISTS queue_items_campaign_contact_uq;
CREATE UNIQUE INDEX IF NOT EXISTS queue_items_campaign_contact_uq
  ON queue_items (campaign_id, contact_id)
  WHERE status IN ('pending', 'claimed', 'in_progress');

-- ---------------------------------------------------------------------------
-- 2. Vocabulaire de call_sessions.state — seuls les états RÉELLEMENT écrits
-- ---------------------------------------------------------------------------
-- L'ancienne contrainte acceptait `idle` et `wrap_up`. Aucun service ne les
-- écrit : `wrap_up` est un panneau local du poste, la session serveur reste
-- `in_call`. On resserre le vocabulaire pour que la base ne puisse plus
-- héberger un état mort.
ALTER TABLE call_sessions
  ALTER COLUMN state SET DEFAULT 'dialing';

ALTER TABLE call_sessions
  DROP CONSTRAINT IF EXISTS call_sessions_state_check;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'call_sessions'::regclass
       AND conname = 'call_sessions_state_check'
  ) THEN
    ALTER TABLE call_sessions
      ADD CONSTRAINT call_sessions_state_check
      CHECK (state IN ('dialing', 'in_call', 'ended'))
      NOT VALID;
  END IF;
END $$;

DO $$
BEGIN
  ALTER TABLE call_sessions VALIDATE CONSTRAINT call_sessions_state_check;
EXCEPTION
  WHEN check_violation THEN
    RAISE WARNING '0056: call_sessions.state contient idle/wrap_up ou une valeur inconnue. Contrainte laissée NOT VALID : les nouvelles écritures sont contrôlées, nettoyez les sessions historiques puis VALIDATE CONSTRAINT.';
  WHEN undefined_object THEN
    NULL;
END $$;

-- ---------------------------------------------------------------------------
-- 3. Échéance et motif de fin de session
-- ---------------------------------------------------------------------------
ALTER TABLE call_sessions
  ADD COLUMN IF NOT EXISTS expires_at TIMESTAMP;

ALTER TABLE call_sessions
  ADD COLUMN IF NOT EXISTS ended_reason TEXT;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'call_sessions'::regclass
       AND conname = 'call_sessions_ended_reason_check'
  ) THEN
    ALTER TABLE call_sessions
      ADD CONSTRAINT call_sessions_ended_reason_check
      CHECK (ended_reason IS NULL OR ended_reason IN ('completed', 'cancelled', 'expired'))
      NOT VALID;
  END IF;
END $$;

DO $$
BEGIN
  ALTER TABLE call_sessions VALIDATE CONSTRAINT call_sessions_ended_reason_check;
EXCEPTION
  WHEN check_violation THEN
    RAISE WARNING '0056: call_sessions.ended_reason contient une valeur inconnue. Contrainte laissée NOT VALID.';
  WHEN undefined_object THEN
    NULL;
END $$;

-- Les sessions encore actives au moment du déploiement reçoivent une échéance.
-- Aucune session terminée n'est touchée : leur historique reste intact.
UPDATE call_sessions
   SET expires_at = started_at + INTERVAL '2 hours'
 WHERE expires_at IS NULL
   AND started_at IS NOT NULL
   AND state IN ('dialing', 'in_call');

-- ---------------------------------------------------------------------------
-- 4. Une session active par prospect / agent / item de file
-- ---------------------------------------------------------------------------
-- Remplace l'index 0006 (qui mentionnait `wrap_up`) par la version exacte du
-- vocabulaire serveur. La création est protégée : si la base historique
-- contient des doublons actifs, on n'empêche pas le déploiement ; un WARNING
-- indique le nettoyage à faire.
DROP INDEX IF EXISTS call_sessions_one_active_per_contact;
CREATE UNIQUE INDEX IF NOT EXISTS call_sessions_one_active_per_contact
  ON call_sessions (contact_id)
  WHERE state IN ('dialing', 'in_call');

DO $$
BEGIN
  CREATE UNIQUE INDEX IF NOT EXISTS call_sessions_one_active_per_agent
    ON call_sessions (user_id)
    WHERE user_id IS NOT NULL AND state IN ('dialing', 'in_call');
EXCEPTION
  WHEN unique_violation THEN
    RAISE WARNING '0056: plusieurs sessions actives pour un même agent. Index call_sessions_one_active_per_agent NON créé : terminez les doublons puis créez-le.';
END $$;

DO $$
BEGIN
  CREATE UNIQUE INDEX IF NOT EXISTS call_sessions_one_active_per_item
    ON call_sessions (queue_item_id)
    WHERE queue_item_id IS NOT NULL AND state IN ('dialing', 'in_call');
EXCEPTION
  WHEN unique_violation THEN
    RAISE WARNING '0056: plusieurs sessions actives sur un même item de file. Index call_sessions_one_active_per_item NON créé : terminez les doublons puis créez-le.';
END $$;

-- ---------------------------------------------------------------------------
-- 5. Journaux append-only — une ligne par transition réelle
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS queue_item_transitions (
  id SERIAL PRIMARY KEY,
  queue_item_id INTEGER NOT NULL REFERENCES queue_items(id) ON DELETE CASCADE,
  from_status TEXT NOT NULL,
  to_status TEXT NOT NULL,
  event TEXT NOT NULL,
  actor_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  claim_id INTEGER REFERENCES queue_claims(id) ON DELETE SET NULL,
  reason TEXT,
  idempotency_key TEXT,
  created_at TIMESTAMP NOT NULL DEFAULT NOW()
);

ALTER TABLE queue_item_transitions DROP CONSTRAINT IF EXISTS queue_item_transitions_from_status_check;
ALTER TABLE queue_item_transitions
  ADD CONSTRAINT queue_item_transitions_from_status_check
  CHECK (from_status IN ('pending', 'claimed', 'in_progress', 'done', 'skipped'));

ALTER TABLE queue_item_transitions DROP CONSTRAINT IF EXISTS queue_item_transitions_to_status_check;
ALTER TABLE queue_item_transitions
  ADD CONSTRAINT queue_item_transitions_to_status_check
  CHECK (to_status IN ('pending', 'claimed', 'in_progress', 'done', 'skipped'));

ALTER TABLE queue_item_transitions DROP CONSTRAINT IF EXISTS queue_item_transitions_event_check;
ALTER TABLE queue_item_transitions
  ADD CONSTRAINT queue_item_transitions_event_check
  CHECK (event IN ('claim', 'start', 'release', 'expire', 'complete', 'skip'));

ALTER TABLE queue_item_transitions DROP CONSTRAINT IF EXISTS queue_item_transitions_distinct_states_check;
ALTER TABLE queue_item_transitions
  ADD CONSTRAINT queue_item_transitions_distinct_states_check
  CHECK (from_status <> to_status);

CREATE UNIQUE INDEX IF NOT EXISTS queue_item_transitions_idempotency_uq
  ON queue_item_transitions (idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_queue_item_transitions_item
  ON queue_item_transitions (queue_item_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_queue_item_transitions_actor
  ON queue_item_transitions (actor_user_id, created_at DESC)
  WHERE actor_user_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS call_session_transitions (
  id SERIAL PRIMARY KEY,
  call_session_id INTEGER NOT NULL REFERENCES call_sessions(id) ON DELETE CASCADE,
  from_state TEXT NOT NULL,
  to_state TEXT NOT NULL,
  event TEXT NOT NULL,
  actor_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  reason TEXT,
  idempotency_key TEXT,
  created_at TIMESTAMP NOT NULL DEFAULT NOW()
);

ALTER TABLE call_session_transitions DROP CONSTRAINT IF EXISTS call_session_transitions_from_state_check;
ALTER TABLE call_session_transitions
  ADD CONSTRAINT call_session_transitions_from_state_check
  CHECK (from_state IN ('dialing', 'in_call', 'ended'));

ALTER TABLE call_session_transitions DROP CONSTRAINT IF EXISTS call_session_transitions_to_state_check;
ALTER TABLE call_session_transitions
  ADD CONSTRAINT call_session_transitions_to_state_check
  CHECK (to_state IN ('dialing', 'in_call', 'ended'));

ALTER TABLE call_session_transitions DROP CONSTRAINT IF EXISTS call_session_transitions_event_check;
ALTER TABLE call_session_transitions
  ADD CONSTRAINT call_session_transitions_event_check
  CHECK (event IN ('connect', 'end', 'cancel', 'expire'));

ALTER TABLE call_session_transitions DROP CONSTRAINT IF EXISTS call_session_transitions_distinct_states_check;
ALTER TABLE call_session_transitions
  ADD CONSTRAINT call_session_transitions_distinct_states_check
  CHECK (from_state <> to_state);

CREATE UNIQUE INDEX IF NOT EXISTS call_session_transitions_idempotency_uq
  ON call_session_transitions (idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_call_session_transitions_session
  ON call_session_transitions (call_session_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_call_session_transitions_actor
  ON call_session_transitions (actor_user_id, created_at DESC)
  WHERE actor_user_id IS NOT NULL;

-- ---------------------------------------------------------------------------
-- 6. Index de balayage d'expiration
-- ---------------------------------------------------------------------------
-- Le worker expire les claims et les sessions dans le même tick. Sans index
-- partiel, chaque passage balaierait tout l'historique.
CREATE INDEX IF NOT EXISTS idx_queue_claims_expiry
  ON queue_claims (expires_at)
  WHERE released_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_call_sessions_expiry
  ON call_sessions (expires_at)
  WHERE state IN ('dialing', 'in_call') AND expires_at IS NOT NULL;
