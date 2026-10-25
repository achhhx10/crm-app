-- 0030_payment_rejection_reason
--
-- Un rejet d'encaissement doit être motivé pour être exploitable en comptabilité.
-- Migration ADDITIVE : la colonne reste NULLABLE afin de conserver les lignes
-- historiques déjà rejetées avant l'introduction du motif. L'API impose le
-- motif pour tout NOUVEAU rejet ; aucune donnée passée n'est inventée.

ALTER TABLE payments ADD COLUMN IF NOT EXISTS rejection_reason TEXT;

COMMENT ON COLUMN payments.rejection_reason IS
  'Motif obligatoire saisi par l''admin lors d''un rejet ; NULL pour les rejets historiques.';
