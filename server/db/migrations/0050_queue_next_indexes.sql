-- 0050_queue_next_indexes.sql
--
-- P1 — accélérer la sélection de `GET /api/queue/next`.
--
-- Migration STRICTEMENT additive et idempotente :
--   * aucun DROP, aucun DELETE, aucune colonne modifiée ;
--   * CREATE INDEX IF NOT EXISTS uniquement, donc rejouable sans effet ;
--   * pas de CONCURRENTLY : le runner exécute chaque fichier dans une
--     transaction, où CONCURRENTLY est interdit. La table fait ~33 k lignes
--     au pilote, le verrou d'écriture reste de l'ordre de quelques dizaines
--     de millisecondes.
--
-- POURQUOI CES DEUX INDEX.
--
-- La requête historique de `services/queue.ts` trie tous les items `pending`
-- de la campagne avant de poser `LIMIT 1`. Les index ci-dessous servent le
-- PRÉCHARGEMENT du fast-path : lire les N premiers items dans l'ordre exact
-- de la file sans tri ni filtre contact. La requête historique reste utilisée
-- pour valider les filtres métier et poser le verrou `FOR UPDATE SKIP LOCKED`.
--
-- Les clés suivent l'ordre de sélection :
--   K1  assigned_to ASC NULLS LAST  (item réservé à l'agent d'abord)
--   K5  priority_score DESC         (uniquement stratégie `scoring`)
--   K6  position ASC
--   K7  due_at ASC NULLS LAST
--   K8  id ASC
-- `campaign_id` et `status` sont des égalités en tête.
--
-- Deux index plutôt qu'un : pour `round_robin` (cas par défaut, sans ligne
-- `assignment_rules`), trier par `priority_score` serait un tri inutile ;
-- pour `scoring`, `position` seule ne suffit pas. Les deux sont utilisés par
-- le plan de préchargement (Index Only Scan), pas par une autre requête.
--
-- VÉRIFIÉ SUR LA BASE DE PRODUCTION (EXPLAIN ANALYZE, proxy TCP temporaire) :
--   * avant : Seq Scan queue_items (33 771 lignes) + 4 index scans par ligne,
--     ~110 ms sans verrou / ~155 ms avec `FOR UPDATE` ;
--   * préchargement avec idx_queue_items_next_rr : 0,09 ms pour 200 candidats.
-- Les index proposés dans le ticket qui ne sont PAS ajoutés :
--   * `queue_claims(queue_item_id) WHERE released_at IS NULL` existe déjà
--     sous le nom `queue_claims_one_active` (index unique partiel) ;
--   * `contacts(assigned_to, archived_at)` n'est pas utilisé par le claim :
--     le contact est lu par clé primaire (`contacts_pkey`), et les index
--     simples `idx_contacts_assigned` / `idx_contacts_archived` couvrent les
--     autres écrans ;
--   * `calls(user_id, created_at)` : la colonne est `date` et
--     `idx_calls_user_date (user_id, date DESC)` couvre déjà les compteurs
--     de quota ; la table est vide au pilote.

CREATE INDEX IF NOT EXISTS idx_queue_items_next_rr
  ON queue_items (campaign_id, status, assigned_to, position, due_at, id);

CREATE INDEX IF NOT EXISTS idx_queue_items_next_score
  ON queue_items (campaign_id, status, assigned_to, priority_score DESC, position, due_at, id);
