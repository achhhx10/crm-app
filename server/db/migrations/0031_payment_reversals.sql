-- 0031_payment_reversals
--
-- Un encaissement vérifié ne se modifie pas : une correction est une ligne
-- négative vérifiée (contre-passation), liée à l'affaire et auditée. La
-- contrainte historique `amount > 0` empêchait cette écriture ; on autorise
-- donc les montants négatifs, mais jamais zéro.
--
-- Aucune ligne existante n'est modifiée : la contrainte est remplacée.

ALTER TABLE payments DROP CONSTRAINT IF EXISTS payments_amount_check;

ALTER TABLE payments
  ADD CONSTRAINT payments_amount_check CHECK (amount <> 0);
