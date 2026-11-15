-- 0057 — MOTIFS DE LIBÉRATION POUR L'ARCHIVAGE ET LA FUSION
--
-- L'archivage (unitaire/groupé) et la fusion d'un prospect sortent ses fiches
-- de la file : les claims actifs sont libérés DANS la transaction avec un motif
-- système stable. `queue_claims.release_reason` était une liste fermée (0005,
-- élargie par 0012 pour `anonymized`) : sans migration, l'archivage échouait
-- sur la contrainte CHECK et aucune fiche ne pouvait être nettoyée.
--
-- On ÉLARGIT sans jamais retirer une valeur existante : aucune ligne actuelle
-- ne peut être invalidée. Le DROP/ADD est idempotent.
--
-- ATTENTION : ne pas toucher à `queue_claims_check`, qui porte l'invariant
-- `expires_at > claimed_at` de 0005. Seule la contrainte de colonne
-- `queue_claims_release_reason_check` est remplacée.
ALTER TABLE queue_claims DROP CONSTRAINT IF EXISTS queue_claims_release_reason_check;
ALTER TABLE queue_claims ADD CONSTRAINT queue_claims_release_reason_check
  CHECK (
    release_reason IS NULL
    OR release_reason IN (
      'completed',
      'released',
      'skipped',
      'expired',
      'reassigned',
      'anonymized',
      'archived',
      'merged'
    )
  );
