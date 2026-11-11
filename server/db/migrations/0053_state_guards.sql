-- ===========================================================================
-- 0053 — UNE SEULE CERTIFICATION ACTIVE PAR UTILISATEUR
-- ===========================================================================
--
-- `grantCertification` pouvait insérer une seconde certification `active` pour
-- un compte déjà certifié. Deux preuves actives concurrentes rendent le gate
-- ambigu (laquelle fait foi ?), et une révocation ne sait plus laquelle elle
-- retire. L'application refuse désormais la seconde (409
-- `active_certification_exists`) ; l'index partiel ci-dessous est le filet de
-- sécurité en base, y compris pour un INSERT SQL direct ou une course entre
-- deux requêtes.
--
-- PROPRIÉTÉS
--   * additif : aucune colonne, aucun index ni aucune ligne n'est supprimé ;
--   * idempotent : la déduplication ne touche que les doublons, et l'index est
--     créé avec `IF NOT EXISTS` ;
--   * réparation AVANT contrainte : si plusieurs certifications actives
--     existent déjà (état possible avant cette migration), la plus récente est
--     conservée et les précédentes passent à `expired` — jamais `revoked`, car
--     ce n'est pas un veto mais une preuve remplacée ;
--   * le prédicat est EXACTEMENT celui du service : `status = 'active' AND
--     revoked_at IS NULL`. Les lignes révoquées ou expirées ne bloquent pas une
--     nouvelle délivrance, ce qui rend la révocation préalable suffisante.
--
-- La clé est `user_id` (et non `(user_id, level)`) : la règle métier est « une
-- seule certification active par utilisateur », tous niveaux confondus.
-- ===========================================================================

-- ---------------------------------------------------------------------------
-- 1. Réparation additive des doublons actifs hérités
-- ---------------------------------------------------------------------------
-- On garde la certification la plus récente (issued_at DESC, id DESC) et on
-- expire les autres. Aucune ligne n'est supprimée, l'historique reste lisible.
WITH ranked AS (
  SELECT id,
         ROW_NUMBER() OVER (
           PARTITION BY user_id
           ORDER BY issued_at DESC, id DESC
         ) AS rank
    FROM training_certifications
   WHERE status = 'active'
     AND revoked_at IS NULL
)
UPDATE training_certifications c
   SET status = 'expired'
  FROM ranked r
 WHERE c.id = r.id
   AND r.rank > 1;

-- ---------------------------------------------------------------------------
-- 2. Invariant
-- ---------------------------------------------------------------------------
CREATE UNIQUE INDEX IF NOT EXISTS training_certifications_active_user_uq
  ON training_certifications (user_id)
  WHERE status = 'active'
    AND revoked_at IS NULL;
