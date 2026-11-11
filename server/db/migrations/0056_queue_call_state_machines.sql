-- ===========================================================================
-- 0056 — MACHINES À ÉTATS DE LA FILE ET DES SESSIONS D'APPEL
-- ===========================================================================
--
-- Deux agrégats, deux cycles fermés :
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
--   * ADDITIF : les colonnes/tables sont créées, jamais supprimées ; seuls des
--     index sont remplacés par une version PLUS STRICTE ;
--   * REJOUABLE sur une base déjà conforme : CREATE IF NOT EXISTS / ADD COLUMN
--     IF NOT EXISTS, contraintes recréées proprement. Les index uniques de
--     garantie sont volontairement recréés SANS `IF NOT EXISTS` pour échouer
--     si la réparation n'a pas suffi ;
--   * RÉPARATION DÉTERMINISTE des données historiques AVANT validation :
--       - `idle`/`wrap_up` -> `ended` / `legacy_state_normalized` ;
--       - `started_at` NULL -> `created_at` (borné par `ended_at`) ;
--       - sessions actives sans `expires_at` -> `started_at + 2 h` ;
--       - doublons de sessions actives -> la plus récente est conservée, les
--         autres sont terminées (`duplicate_active_session`) ;
--       - doublons de claims actifs -> le plus récent est conservé, les autres
--         sont libérés (`reassigned`) ;
--       - items en travail sans `claim_expires_at` -> échéance du claim actif
--         ou `claimed_at + 15 min` ;
--   * les CHECK sont ensuite VALIDÉS SANS FILET : une valeur réellement
--     inconnue fait échouer la migration au lieu de laisser une contrainte
--     NOT VALID silencieusement contournée ;
--   * les index uniques de session active sont créés INCONDITIONNELLEMENT :
--     si un doublon subsiste, la migration échoue (elle ne « saute » plus
--     l'index en laissant la base sans garantie) ;
--   * `done`/`skipped` sont terminaux : l'index unique (campagne, contact) ne
--     porte plus que sur les états ACTIFS, ce qui permet à la cadence de créer
--     un NOUVEL item de relance au lieu de rouvrir un item terminé ;
--   * une seule session active par agent, par item de file et par prospect.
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
-- 2. Colonnes de session : échéance, motif de fin, claim propriétaire
-- ---------------------------------------------------------------------------
ALTER TABLE call_sessions
  ALTER COLUMN state SET DEFAULT 'dialing';

ALTER TABLE call_sessions
  ADD COLUMN IF NOT EXISTS expires_at TIMESTAMP;

ALTER TABLE call_sessions
  ADD COLUMN IF NOT EXISTS ended_reason TEXT;

-- `claim_id` est la pièce manquante du raisonnement d'expiration : une session
-- ne peut libérer QUE le claim qui l'a créée. Sans cette colonne, une session
-- ancienne pouvait expirer le claim d'un nouvel agent après réaffectation.
ALTER TABLE call_sessions
  ADD COLUMN IF NOT EXISTS claim_id INTEGER REFERENCES queue_claims(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_call_sessions_claim
  ON call_sessions (claim_id)
  WHERE claim_id IS NOT NULL;

-- ---------------------------------------------------------------------------
-- 3. RÉPARATION DES DONNÉES HISTORIQUES (avant toute validation de contrainte)
-- ---------------------------------------------------------------------------
-- 3a. `started_at` absent : on utilise `created_at`, sans jamais dépasser
-- `ended_at` (la contrainte `ended_at >= started_at` doit rester vraie).
UPDATE call_sessions
   SET started_at = CASE
         WHEN ended_at IS NOT NULL AND COALESCE(created_at, NOW()) > ended_at
           THEN ended_at
         ELSE COALESCE(created_at, NOW())
       END
 WHERE started_at IS NULL;

-- 3b. États morts `idle`/`wrap_up` : terminés avec une date de fin et un motif
-- explicite. La durée est recalculée quand l'heure de connexion est connue.
UPDATE call_sessions
   SET state = 'ended',
       ended_at = COALESCE(ended_at, NOW()),
       duration_seconds = CASE
         WHEN connected_at IS NOT NULL THEN
           GREATEST(
             0,
             FLOOR(EXTRACT(EPOCH FROM (COALESCE(ended_at, NOW()) - connected_at)))::int
           )
         ELSE duration_seconds
       END,
       ended_reason = 'legacy_state_normalized',
       updated_at = NOW()
 WHERE state IN ('idle', 'wrap_up');

-- 3c. Sessions actives sans échéance : TTL serveur de 2 h.
UPDATE call_sessions
   SET expires_at = COALESCE(started_at, created_at, NOW()) + INTERVAL '2 hours'
 WHERE expires_at IS NULL
   AND state IN ('dialing', 'in_call');

-- 3d. Doublons de sessions actives : on GARDE la plus récente et on termine
-- les autres. Trois partitions, exactement celles des index uniques ci-dessous.
WITH ranked AS (
  SELECT id,
         ROW_NUMBER() OVER (
           PARTITION BY contact_id
           ORDER BY COALESCE(started_at, created_at) DESC, id DESC
         ) AS rn
    FROM call_sessions
   WHERE state IN ('dialing', 'in_call')
)
UPDATE call_sessions cs
   SET state = 'ended',
       ended_at = NOW(),
       ended_reason = 'duplicate_active_session',
       duration_seconds = CASE
         WHEN cs.connected_at IS NOT NULL THEN
           GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (NOW() - cs.connected_at)))::int)
         ELSE cs.duration_seconds
       END,
       updated_at = NOW()
  FROM ranked r
 WHERE cs.id = r.id AND r.rn > 1;

WITH ranked AS (
  SELECT id,
         ROW_NUMBER() OVER (
           PARTITION BY user_id
           ORDER BY COALESCE(started_at, created_at) DESC, id DESC
         ) AS rn
    FROM call_sessions
   WHERE state IN ('dialing', 'in_call') AND user_id IS NOT NULL
)
UPDATE call_sessions cs
   SET state = 'ended',
       ended_at = NOW(),
       ended_reason = 'duplicate_active_session',
       duration_seconds = CASE
         WHEN cs.connected_at IS NOT NULL THEN
           GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (NOW() - cs.connected_at)))::int)
         ELSE cs.duration_seconds
       END,
       updated_at = NOW()
  FROM ranked r
 WHERE cs.id = r.id AND r.rn > 1;

WITH ranked AS (
  SELECT id,
         ROW_NUMBER() OVER (
           PARTITION BY queue_item_id
           ORDER BY COALESCE(started_at, created_at) DESC, id DESC
         ) AS rn
    FROM call_sessions
   WHERE state IN ('dialing', 'in_call') AND queue_item_id IS NOT NULL
)
UPDATE call_sessions cs
   SET state = 'ended',
       ended_at = NOW(),
       ended_reason = 'duplicate_active_session',
       duration_seconds = CASE
         WHEN cs.connected_at IS NOT NULL THEN
           GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (NOW() - cs.connected_at)))::int)
         ELSE cs.duration_seconds
       END,
       updated_at = NOW()
  FROM ranked r
 WHERE cs.id = r.id AND r.rn > 1;

-- 3e. Doublons de claims actifs : le plus récent gagne, les autres sont
-- libérés. L'index unique existant (0005) rend normalement ce cas impossible ;
-- cette réparation couvre une base où il aurait été supprimé/absent.
WITH ranked AS (
  SELECT id,
         ROW_NUMBER() OVER (
           PARTITION BY queue_item_id
           ORDER BY claimed_at DESC, id DESC
         ) AS rn
    FROM queue_claims
   WHERE released_at IS NULL
)
UPDATE queue_claims qc
   SET released_at = NOW(),
       release_reason = 'reassigned'
  FROM ranked r
 WHERE qc.id = r.id AND r.rn > 1;

-- Recréé INCONDITIONNELLEMENT : la réparation ci-dessus doit garantir
-- l'unicité, pas la contourner par un `IF NOT EXISTS` sur un index absent.
DROP INDEX IF EXISTS queue_claims_one_active;
CREATE UNIQUE INDEX queue_claims_one_active
  ON queue_claims (queue_item_id)
  WHERE released_at IS NULL;

-- 3f. Items en travail orphelins d'échéance : recopier l'échéance du claim
-- actif, sinon retomber sur `claimed_at + 15 min` (le TTL historique).
UPDATE queue_items qi
   SET claim_expires_at = COALESCE(
         (
           SELECT qc.expires_at
             FROM queue_claims qc
            WHERE qc.queue_item_id = qi.id AND qc.released_at IS NULL
            ORDER BY qc.id DESC
            LIMIT 1
         ),
         COALESCE(qi.claimed_at, qi.updated_at, qi.created_at, NOW()) + INTERVAL '15 minutes'
       )
 WHERE qi.claim_expires_at IS NULL
   AND qi.status IN ('claimed', 'in_progress');

-- 3g. Claims historiques sans échéance : une réservation sans `expires_at`
-- n'expire jamais et bloque la fiche pour toujours. On la répare AVANT de
-- recréer l'index partiel sur les claims actifs.
UPDATE queue_claims
   SET expires_at = COALESCE(claimed_at, NOW()) + INTERVAL '15 minutes'
 WHERE expires_at IS NULL;

-- 3h. `call_sessions.claim_id` : recopier le claim actif unique qui correspond
-- à l'item ET à l'agent de la session. Sans ce backfill, une session historique
-- ne peut plus libérer son claim (ni être reconnue par `/end` comme
-- propriétaire), et le balayage la traite comme une session étrangère.
UPDATE call_sessions cs
   SET claim_id = qc.id
  FROM queue_claims qc
 WHERE cs.claim_id IS NULL
   AND cs.queue_item_id IS NOT NULL
   AND cs.user_id IS NOT NULL
   AND cs.queue_item_id = qc.queue_item_id
   AND cs.user_id = qc.user_id
   AND qc.released_at IS NULL;

-- ---------------------------------------------------------------------------
-- 4. Vocabulaire de call_sessions.state — seuls les états RÉELLEMENT écrits
-- ---------------------------------------------------------------------------
-- L'ancienne contrainte acceptait `idle` et `wrap_up`. Les lignes historiques
-- ont été réparées ci-dessus : la validation qui suit est donc stricte.
ALTER TABLE call_sessions
  DROP CONSTRAINT IF EXISTS call_sessions_state_check;

ALTER TABLE call_sessions
  ADD CONSTRAINT call_sessions_state_check
  CHECK (state IN ('dialing', 'in_call', 'ended'))
  NOT VALID;

ALTER TABLE call_sessions VALIDATE CONSTRAINT call_sessions_state_check;

ALTER TABLE call_sessions
  DROP CONSTRAINT IF EXISTS call_sessions_ended_reason_check;

ALTER TABLE call_sessions
  ADD CONSTRAINT call_sessions_ended_reason_check
  CHECK (
    ended_reason IS NULL
    OR ended_reason IN (
      'completed',
      'cancelled',
      'expired',
      'duplicate_active_session',
      'legacy_state_normalized',
      'reassigned'
    )
  )
  NOT VALID;

ALTER TABLE call_sessions VALIDATE CONSTRAINT call_sessions_ended_reason_check;

-- ---------------------------------------------------------------------------
-- 5. Une session active par prospect / agent / item de file
-- ---------------------------------------------------------------------------
-- Remplace l'index 0006 (qui mentionnait `wrap_up`) par la version exacte du
-- vocabulaire serveur. Les doublons ont été réparés ci-dessus : la création est
-- INCONDITIONNELLE, une violation fait échouer le déploiement.
DROP INDEX IF EXISTS call_sessions_one_active_per_contact;
CREATE UNIQUE INDEX call_sessions_one_active_per_contact
  ON call_sessions (contact_id)
  WHERE state IN ('dialing', 'in_call');

DROP INDEX IF EXISTS call_sessions_one_active_per_agent;
CREATE UNIQUE INDEX call_sessions_one_active_per_agent
  ON call_sessions (user_id)
  WHERE user_id IS NOT NULL AND state IN ('dialing', 'in_call');

DROP INDEX IF EXISTS call_sessions_one_active_per_item;
CREATE UNIQUE INDEX call_sessions_one_active_per_item
  ON call_sessions (queue_item_id)
  WHERE queue_item_id IS NOT NULL AND state IN ('dialing', 'in_call');

-- ---------------------------------------------------------------------------
-- 6. Journaux append-only — une ligne par transition réelle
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

ALTER TABLE queue_item_transitions
  ADD COLUMN IF NOT EXISTS claim_id INTEGER REFERENCES queue_claims(id) ON DELETE SET NULL;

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

-- La clé d'idempotence est SCOPÉE À L'ITEM : deux fiches peuvent légitimement
-- recevoir la même clé d'un client (UUID rejoué sur un autre travail). Une clé
-- globale transformerait ce cas normal en 409 définitif.
DROP INDEX IF EXISTS queue_item_transitions_idempotency_uq;
CREATE UNIQUE INDEX queue_item_transitions_idempotency_uq
  ON queue_item_transitions (queue_item_id, idempotency_key)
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
-- 7. Index de balayage d'expiration
-- ---------------------------------------------------------------------------
-- Le worker expire les claims et les sessions dans le même tick. Sans index
-- partiel, chaque passage balaierait tout l'historique.
CREATE INDEX IF NOT EXISTS idx_queue_claims_expiry
  ON queue_claims (expires_at)
  WHERE released_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_call_sessions_expiry
  ON call_sessions (expires_at)
  WHERE state IN ('dialing', 'in_call') AND expires_at IS NOT NULL;
