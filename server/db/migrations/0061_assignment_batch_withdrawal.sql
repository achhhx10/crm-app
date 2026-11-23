-- ===========================================================================
-- 0061 — UN RETRAIT MANUEL EST UN LOT À PART ENTIÈRE
-- ===========================================================================
--
-- Contexte : `contact_assignment_batches.kind` n'autorisait que
-- `assignment` (mouvement historique) et `batch` (lot de portefeuille daté).
-- Un retrait manuel — rendre des fiches à la file partagée — était donc
-- journalisé comme une attribution, avec `target_user_id` NULL et aucun
-- moyen de le distinguer d'un simple mouvement.
--
-- Depuis que le retrait exige un motif, il doit être lisible dans
-- l'historique : `withdrawal`. La contrainte est élargie, jamais rétrécie :
-- les lignes existantes (`assignment`, `batch`) restent valides.
--
-- Idempotent : DROP ... IF EXISTS puis ADD, dans la transaction du runner.

ALTER TABLE contact_assignment_batches
  DROP CONSTRAINT IF EXISTS contact_assignment_batches_kind_check;

ALTER TABLE contact_assignment_batches
  ADD CONSTRAINT contact_assignment_batches_kind_check
  CHECK (kind IN ('assignment', 'batch', 'withdrawal'));
