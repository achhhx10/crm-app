-- ===========================================================================
-- 0058 — DEMANDES DE DÉMO + CONTEXTE DES DEMANDES REP → ADMIN
-- ===========================================================================
--
-- Deux ajouts ADDITIFS :
--
--   1. `admin_requests.context` : contexte technique d'un signalement (page,
--      rôle, version de l'app, user-agent, prospect, session d'appel). JSONB
--      nullable : les demandes historiques n'en ont pas et restent lisibles.
--      Aucune contrainte de forme n'est posée en base — le schéma évolue plus
--      vite qu'une migration, et le serveur borne déjà chaque champ.
--
--   2. `demo_requests` : une demande de démonstration pour un prospect.
--
--      requested --start--> preparing --ready--> ready --done--> done
--          |                    |                 |
--          +--------------------+-----------------+--cancel--> cancelled
--
--      `done` et `cancelled` sont TERMINAUX. Un prospect ne peut avoir qu'UNE
--      demande ACTIVE à la fois (index unique partiel) : rejouer la création
--      renvoie la demande existante au lieu d'empiler des doublons. L'index
--      porte seulement sur les états actifs, donc l'historique reste complet.
--
-- PROPRIÉTÉS
--   * REJOUABLE : CREATE TABLE / INDEX IF NOT EXISTS, ADD COLUMN IF NOT
--     EXISTS, contrainte recréée proprement (DROP IF EXISTS puis ADD) ;
--   * ADDITIF : aucune colonne, table ni index existant n'est supprimé ;
--   * les horodatages sont TIMESTAMPTZ : contrairement aux tables historiques
--     en TIMESTAMP, la démo est un flux temps réel et doit rester comparable
--     entre le serveur (UTC) et le navigateur.
-- ===========================================================================

-- ---------------------------------------------------------------------------
-- 1. Contexte des demandes rep → admin (bug reports)
-- ---------------------------------------------------------------------------
ALTER TABLE admin_requests
  ADD COLUMN IF NOT EXISTS context JSONB;

-- ---------------------------------------------------------------------------
-- 2. Demandes de démonstration
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS demo_requests (
  id SERIAL PRIMARY KEY,
  contact_id INTEGER NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  requested_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  call_session_id INTEGER REFERENCES call_sessions(id) ON DELETE SET NULL,
  note TEXT,
  status TEXT NOT NULL DEFAULT 'requested',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  started_at TIMESTAMPTZ,
  ready_at TIMESTAMPTZ,
  done_at TIMESTAMPTZ,
  cancelled_at TIMESTAMPTZ,
  handled_by INTEGER REFERENCES users(id) ON DELETE SET NULL
);

-- Vocabulaire fermé — l'état est écrit par `server/services/demos.ts` et par
-- lui seul. Le DROP/ADD rend la migration rejouable sans accumuler de
-- contraintes jumelles.
ALTER TABLE demo_requests
  DROP CONSTRAINT IF EXISTS demo_requests_status_check;

ALTER TABLE demo_requests
  ADD CONSTRAINT demo_requests_status_check
  CHECK (status IN ('requested', 'preparing', 'ready', 'done', 'cancelled'));

-- UNE seule demande ACTIVE par prospect. Les états terminaux restent en
-- historique et n'empêchent pas une nouvelle demande plus tard.
CREATE UNIQUE INDEX IF NOT EXISTS demo_requests_active_contact_uq
  ON demo_requests (contact_id)
  WHERE status IN ('requested', 'preparing', 'ready');

-- File admin : les demandes actives triées par ancienneté.
CREATE INDEX IF NOT EXISTS demo_requests_status_created_idx
  ON demo_requests (status, created_at);

-- Fiche prospect : historique de ses demandes, le plus récent d'abord.
CREATE INDEX IF NOT EXISTS demo_requests_contact_created_idx
  ON demo_requests (contact_id, created_at DESC);
