-- 0012_contact_anonymization
--
-- RGPD — anonymisation irréversible d'un prospect.
--
-- 1) Colonne d'état, additive et nullable. Aucune donnée existante n'est
--    déplacée ni supprimée par cette migration ; l'effacement est une ACTION
--    applicative (server/services/compliance.ts), journalisée dans audit_log et
--    exécutée en une transaction. `anonymized_at` est le verrou d'idempotence :
--    non NULL = prospect déjà anonymisé, une seconde demande répond 200.
ALTER TABLE contacts ADD COLUMN IF NOT EXISTS anonymized_at TIMESTAMP;

-- 2) Marqueur d'anonymisation sur les sessions d'appel. Les contraintes de 0006
--    imposent une suite commerciale (`next_step`) pour `interesse`, `rdv_obtenu`
--    et `a_rappeler`, ainsi qu'une date pour `a_rappeler`. L'effacement RGPD
--    supprime précisément ce texte libre : sans marqueur, la base refuserait
--    l'anonymisation d'une session « intéressé ». Le marqueur permet de relaxer
--    la contrainte UNIQUEMENT pour les lignes effacées, sans affaiblir la règle
--    pour les écritures normales.
ALTER TABLE call_sessions ADD COLUMN IF NOT EXISTS anonymized_at TIMESTAMP;

ALTER TABLE call_sessions DROP CONSTRAINT IF EXISTS call_sessions_check2;
ALTER TABLE call_sessions DROP CONSTRAINT IF EXISTS call_sessions_check3;
ALTER TABLE call_sessions DROP CONSTRAINT IF EXISTS call_sessions_next_step_required_check;
ALTER TABLE call_sessions DROP CONSTRAINT IF EXISTS call_sessions_retry_date_required_check;

ALTER TABLE call_sessions ADD CONSTRAINT call_sessions_next_step_required_check
  CHECK (
    disposition IS NULL
    OR disposition NOT IN ('interesse', 'rdv_obtenu', 'a_rappeler')
    OR (next_step IS NOT NULL AND btrim(next_step) <> '')
    OR anonymized_at IS NOT NULL
  );

ALTER TABLE call_sessions ADD CONSTRAINT call_sessions_retry_date_required_check
  CHECK (
    disposition IS DISTINCT FROM 'a_rappeler'
    OR next_step_at IS NOT NULL
    OR anonymized_at IS NOT NULL
  );

-- 3) `queue_claims.release_reason` était une liste fermée (0005). L'anonymisation
--    libère les claims actifs avec un motif propre, `anonymized`, pour qu'un
--    audit de file distingue une libération RGPD d'un simple abandon. On ÉLARGIT
--    la contrainte, sans jamais retirer une valeur existante : aucune ligne
--    actuelle ne peut être invalidée. Le DROP/ADD est idempotent.
--
--    ATTENTION : ne jamais toucher à `queue_claims_check`, qui porte l'invariant
--    `expires_at > claimed_at` de 0005 (contrainte de table auto-nommée). Seule
--    la contrainte de colonne `queue_claims_release_reason_check` est remplacée.
ALTER TABLE queue_claims DROP CONSTRAINT IF EXISTS queue_claims_release_reason_check;
ALTER TABLE queue_claims ADD CONSTRAINT queue_claims_release_reason_check
  CHECK (
    release_reason IS NULL
    OR release_reason IN ('completed', 'released', 'skipped', 'expired', 'reassigned', 'anonymized')
  );
