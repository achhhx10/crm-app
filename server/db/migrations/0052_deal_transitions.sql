-- ===========================================================================
-- 0052 — JOURNAL DES TRANSITIONS DE VENTE
-- ===========================================================================
--
-- `deals.status` ne suffit pas à prouver QUI a signé/perdu quoi, QUAND, ni
-- depuis quel état. Cette table append-only conserve chaque transition
-- appliquée par la machine `server/domain/deal.machine.ts` :
--
--   en_cours --sign--> signe   (terminal)
--   en_cours --lose--> perdu   (terminal)
--
-- PROPRIÉTÉS
--   * additive uniquement : aucune donnée existante n'est lue ni réécrite ;
--   * `from_status`/`to_status`/`event` sont contrôlés par CHECK (vocabulaire
--     fermé identique à `deals.status`) ;
--   * `from_status <> to_status` : une « transition » identité n'est pas une
--     transition et masquerait un double-clic ;
--   * `idempotency_key` est UNIQUE mais NULLABLE : les transitions historiques
--     ou déclenchées sans clé restent valides, tandis qu'un rejeu de requête
--     avec la même clé ne peut pas produire une seconde ligne ;
--   * `actor_id` est SET NULL à la suppression d'un compte : la transition
--     reste prouvable, l'identité nominative vit dans `audit_log` ;
--   * `reason` est un texte libre facultatif (motif de perte, contexte).
--
-- La table est idempotente (`IF NOT EXISTS`) : la rejouer sur une base déjà
-- migrée ne recrée rien et ne touche aucune ligne.
-- ===========================================================================

CREATE TABLE IF NOT EXISTS deal_transitions (
  id SERIAL PRIMARY KEY,
  deal_id INTEGER NOT NULL REFERENCES deals(id) ON DELETE CASCADE,
  from_status TEXT NOT NULL,
  to_status TEXT NOT NULL,
  event TEXT NOT NULL,
  actor_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  reason TEXT,
  idempotency_key TEXT,
  created_at TIMESTAMP NOT NULL DEFAULT NOW()
);

-- Vocabulaire fermé : la base refuse une transition inventée par un client.
ALTER TABLE deal_transitions DROP CONSTRAINT IF EXISTS deal_transitions_from_status_check;
ALTER TABLE deal_transitions
  ADD CONSTRAINT deal_transitions_from_status_check
  CHECK (from_status IN ('en_cours', 'signe', 'perdu'));

ALTER TABLE deal_transitions DROP CONSTRAINT IF EXISTS deal_transitions_to_status_check;
ALTER TABLE deal_transitions
  ADD CONSTRAINT deal_transitions_to_status_check
  CHECK (to_status IN ('en_cours', 'signe', 'perdu'));

ALTER TABLE deal_transitions DROP CONSTRAINT IF EXISTS deal_transitions_event_check;
ALTER TABLE deal_transitions
  ADD CONSTRAINT deal_transitions_event_check
  CHECK (event IN ('sign', 'lose'));

ALTER TABLE deal_transitions DROP CONSTRAINT IF EXISTS deal_transitions_distinct_states_check;
ALTER TABLE deal_transitions
  ADD CONSTRAINT deal_transitions_distinct_states_check
  CHECK (from_status <> to_status);

-- Idempotence : une clé donnée ne peut désigner qu'une seule transition.
-- L'index partiel laisse cohabiter autant de lignes sans clé que nécessaire.
CREATE UNIQUE INDEX IF NOT EXISTS deal_transitions_idempotency_uq
  ON deal_transitions (idempotency_key)
  WHERE idempotency_key IS NOT NULL;

-- Lecture naturelle : l'historique d'une affaire, du plus récent au plus ancien.
CREATE INDEX IF NOT EXISTS idx_deal_transitions_deal_created
  ON deal_transitions (deal_id, created_at DESC, id DESC);

-- Lecture d'audit transversale : transitions d'un acteur sur une période.
CREATE INDEX IF NOT EXISTS idx_deal_transitions_actor_created
  ON deal_transitions (actor_id, created_at DESC)
  WHERE actor_id IS NOT NULL;
