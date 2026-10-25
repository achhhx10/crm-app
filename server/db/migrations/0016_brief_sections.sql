-- 0016_brief_sections
--
-- BRIEFS 2.0 — RUBRIQUES STRUCTURÉES, PRIORITÉ ET EXPIRATION (V2 Lot 4).
--
-- Migration ADDITIVE ET IDEMPOTENTE :
--   * trois colonnes ajoutées à `briefs`, aucune ligne réécrite ;
--   * `body` est CONSERVÉ : les briefs historiques (texte libre) restent
--     lisibles par les anciens consommateurs, et le serveur y dérive un corps
--     lisible quand l'admin publie des rubriques ;
--   * `sections` est NULLABLE : NULL = brief historique, le serveur retombe
--     alors sur `parseBriefSections(body)` (aucun backfill, aucune invention) ;
--   * `priority` a un DEFAULT 'normal' : PostgreSQL 11+ ajoute la colonne sans
--     réécrire la table, et les briefs existants deviennent « normaux » ;
--   * `expires_at` est NULLABLE : NULL = pas d'expiration, comportement
--     historique inchangé ;
--   * aucun DELETE, aucun DROP TABLE, aucun DROP COLUMN, aucune donnée effacée.
--
-- POURQUOI `sections` EST DU JSONB
-- --------------------------------
-- Les cinq rubriques (objectif, quoi faire, quand, qui, action attendue) et la
-- note complémentaire forment un document, pas cinq colonnes à maintenir. La
-- forme évolue sans DDL, et la contrainte ci-dessous garantit qu'on ne stocke
-- jamais autre chose qu'un objet JSON. Le parseur historique reste la source de
-- vérité pour les lignes dont `sections` est NULL.
--
-- EXPIRATION ET NON-LECTURE
-- -------------------------
-- Un brief expiré reste dans l'HISTORIQUE (donc visible, marqué « expiré ») et
-- reste acquittable, mais il ne compte plus dans le badge « à lire » ni dans
-- `?pending=1`. L'index sur `expires_at` sert exactement à ce filtre.

-- ---------------------------------------------------------------------------
-- 1. Colonnes additives
-- ---------------------------------------------------------------------------

ALTER TABLE IF EXISTS briefs
  ADD COLUMN IF NOT EXISTS sections JSONB;

ALTER TABLE IF EXISTS briefs
  ADD COLUMN IF NOT EXISTS priority TEXT NOT NULL DEFAULT 'normal';

ALTER TABLE IF EXISTS briefs
  ADD COLUMN IF NOT EXISTS expires_at TIMESTAMP;

-- ---------------------------------------------------------------------------
-- 2. Vocabulaire fermé de la priorité
-- ---------------------------------------------------------------------------
--
-- DROP/ADD idempotent : rejouer la migration remplace la contrainte par la
-- même définition. Aucune valeur existante ne peut être invalidée puisque
-- toutes les lignes reçoivent 'normal' (ou une valeur déjà contrôlée).

ALTER TABLE briefs DROP CONSTRAINT IF EXISTS briefs_priority_check;
ALTER TABLE briefs ADD CONSTRAINT briefs_priority_check
  CHECK (priority IN ('normal', 'important', 'urgent'));

-- `sections` doit être un objet JSON (les cinq rubriques + note), jamais un
-- tableau ni un scalaire. NULL reste autorisé : c'est le marqueur « legacy ».
ALTER TABLE briefs DROP CONSTRAINT IF EXISTS briefs_sections_object_check;
ALTER TABLE briefs ADD CONSTRAINT briefs_sections_object_check
  CHECK (sections IS NULL OR jsonb_typeof(sections) = 'object');

-- ---------------------------------------------------------------------------
-- 3. Index de l'expiration
-- ---------------------------------------------------------------------------
--
-- Le compteur « non lus » ignore les briefs expirés : l'index rend ce filtre
-- (`expires_at IS NULL OR expires_at > now()`) utile même quand l'historique
-- grandit. Pas de CONCURRENTLY : le runner exécute chaque fichier dans une
-- transaction, où CONCURRENTLY est interdit.

CREATE INDEX IF NOT EXISTS idx_briefs_expires_at
  ON briefs (expires_at);
