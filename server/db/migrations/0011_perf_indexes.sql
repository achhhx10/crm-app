-- 0011_perf_indexes.sql
--
-- Index de performance pour les écrans d'exploitation et les lectures
-- fréquentes. Migration STRICTEMENT additive et idempotente :
--   * aucun DROP, aucun DELETE, aucune colonne modifiée ;
--   * CREATE INDEX IF NOT EXISTS uniquement, donc rejouable sans effet ;
--   * pas de CONCURRENTLY : le runner exécute chaque fichier dans une
--     transaction, où CONCURRENTLY est interdit.
--
-- Deux noms demandés par le cahier des charges existent déjà dans 0000 avec
-- une définition différente. `IF NOT EXISTS` les aurait silencieusement
-- ignorés (l'index aurait paru « créé » alors que rien n'aurait changé) :
--   * idx_calls_date existe déjà sur calls(date) ASC. Un btree se parcourt
--     aussi à l'envers, donc il sert déjà ORDER BY date DESC ; l'index DESC
--     explicite est publié sous idx_calls_date_desc.
--   * idx_contacts_dnc existe déjà sur contacts(dnc) (index complet). Le
--     prédicat partiel demandé est publié sous idx_contacts_dnc_active.
-- Les deux index d'origine restent en place : aucune suppression.

-- Historique/appels d'un commercial, du plus récent au plus ancien.
CREATE INDEX IF NOT EXISTS idx_calls_user_date
  ON calls (user_id, date DESC);

-- Lecture globale du journal d'appels par date (dashboard, exports admin).
CREATE INDEX IF NOT EXISTS idx_calls_date_desc
  ON calls (date DESC);

-- Deals d'un prospect, dernier signé d'abord (fiche prospect, conversion).
CREATE INDEX IF NOT EXISTS idx_deals_contact_signed
  ON deals (contact_id, signed_at DESC);

-- Cible « ne pas appeler » : index partiel minuscule, utile aux exports
-- opt-out et aux filtres d'import. Le prédicat tolère une colonne NULL.
CREATE INDEX IF NOT EXISTS idx_contacts_dnc_active
  ON contacts (dnc)
  WHERE COALESCE(dnc, 0) = 1;
