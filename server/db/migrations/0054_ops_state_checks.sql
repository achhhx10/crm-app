-- ===========================================================================
-- 0054 — ÉTATS OPS FERMÉS + LEASE DE L'OUTBOX E-MAIL
-- ===========================================================================
--
-- OBJECTIF
--   Fermer les vocabulaires d'état qui n'existaient que dans le code, et
--   donner à `email_outbox` de quoi être drainé par plusieurs instances sans
--   double envoi (claim atomique + bail + retry_after).
--
-- PROPRIÉTÉS
--   * ADDITIVE : aucune table recréée, aucune colonne supprimée, aucune ligne
--     métier supprimée. La seule écriture de données est la normalisation des
--     libellés historiques de `referrals` (déjà faite par 0001, rejouée ici
--     pour les bases qui auraient reçu des écritures legacy depuis).
--   * IDEMPOTENTE : colonnes/index en `IF NOT EXISTS`, contraintes ajoutées
--     seulement si absentes (catalogue `pg_constraint`). Rejouer le fichier ne
--     fait rien.
--   * NON BLOQUANTE sur un reliquat : les CHECK sont posés `NOT VALID` puis
--     validés. Une valeur historique inattendue laisse la contrainte NOT VALID
--     (les NOUVELLES écritures restent contrôlées) et un WARNING nomme le cas,
--     au lieu de faire échouer le déploiement.
--
-- VOCABULAIRES (vérifiés dans le code)
--   meetings.status       planifie | honore | annule | manque
--                         (server/routes/me.ts, src/pages/TodayPage.tsx)
--   admin_requests.status open | answered | closed
--                         (server/routes/loop.ts)
--   referrals.status      contacte | en_attente | signe | perdu
--                         (server/routes/referrals.ts ; `convertie`/`perdue`
--                          sont les anciens libellés, normalisés en 0001 puis
--                          de nouveau ci-dessous)
--   alerts                pas de vocabulaire fermé : `closed` est utilisé par
--                         l'anonymisation RGPD (services/compliance.ts). Seule
--                         la cohérence ack est contrainte.
-- ===========================================================================

-- ---------------------------------------------------------------------------
-- 1. Réparation additive des libellés de parrainage historiques
-- ---------------------------------------------------------------------------
-- Un CHECK sur le vocabulaire canonique refuserait ces deux valeurs. Les
-- mapper ne perd aucune information : c'est exactement la traduction que le
-- routeur applique déjà à l'écriture (`LEGACY_STATUS_MAP`).

UPDATE referrals SET status = 'signe' WHERE status = 'convertie';
UPDATE referrals SET status = 'perdu' WHERE status = 'perdue';

-- ---------------------------------------------------------------------------
-- 2. meetings.status — états terminaux non réouvrables côté base
-- ---------------------------------------------------------------------------

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'meetings'::regclass
       AND conname = 'meetings_status_check'
  ) THEN
    ALTER TABLE meetings
      ADD CONSTRAINT meetings_status_check
      CHECK (status IN ('planifie', 'honore', 'annule', 'manque'))
      NOT VALID;
  END IF;
END $$;

DO $$
BEGIN
  ALTER TABLE meetings VALIDATE CONSTRAINT meetings_status_check;
EXCEPTION
  WHEN check_violation THEN
    RAISE WARNING '0054: meetings.status contient encore des valeurs hors vocabulaire. Contrainte laissée NOT VALID : les nouvelles écritures sont contrôlées.';
  WHEN undefined_object THEN
    NULL;
END $$;

-- ---------------------------------------------------------------------------
-- 3. admin_requests.status — open -> answered -> closed
-- ---------------------------------------------------------------------------

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'admin_requests'::regclass
       AND conname = 'admin_requests_status_check'
  ) THEN
    ALTER TABLE admin_requests
      ADD CONSTRAINT admin_requests_status_check
      CHECK (status IN ('open', 'answered', 'closed'))
      NOT VALID;
  END IF;
END $$;

DO $$
BEGIN
  ALTER TABLE admin_requests VALIDATE CONSTRAINT admin_requests_status_check;
EXCEPTION
  WHEN check_violation THEN
    RAISE WARNING '0054: admin_requests.status contient encore des valeurs hors vocabulaire. Contrainte laissée NOT VALID : les nouvelles écritures sont contrôlées.';
  WHEN undefined_object THEN
    NULL;
END $$;

-- ---------------------------------------------------------------------------
-- 4. referrals.status — vocabulaire canonique (legacy normalisé ci-dessus)
-- ---------------------------------------------------------------------------

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'referrals'::regclass
       AND conname = 'referrals_status_check'
  ) THEN
    ALTER TABLE referrals
      ADD CONSTRAINT referrals_status_check
      CHECK (status IN ('contacte', 'en_attente', 'signe', 'perdu'))
      NOT VALID;
  END IF;
END $$;

DO $$
BEGIN
  ALTER TABLE referrals VALIDATE CONSTRAINT referrals_status_check;
EXCEPTION
  WHEN check_violation THEN
    RAISE WARNING '0054: referrals.status contient encore des valeurs hors vocabulaire. Contrainte laissée NOT VALID : les nouvelles écritures sont contrôlées.';
  WHEN undefined_object THEN
    NULL;
END $$;

-- ---------------------------------------------------------------------------
-- 5. alerts — un acquittement a toujours un auteur
-- ---------------------------------------------------------------------------
-- `acked_at` sans `acked_by` produirait un écran « traitée par personne » et
-- masquerait une écriture partielle. Les deux colonnes existent depuis la
-- baseline ; le test d'existence évite d'échouer sur une base exotique qui
-- n'aurait que l'une des deux.

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'public'
       AND table_name = 'alerts'
       AND column_name = 'acked_at'
  ) AND EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'public'
       AND table_name = 'alerts'
       AND column_name = 'acked_by'
  ) AND NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'alerts'::regclass
       AND conname = 'alerts_ack_requires_actor_check'
  ) THEN
    ALTER TABLE alerts
      ADD CONSTRAINT alerts_ack_requires_actor_check
      CHECK (acked_at IS NULL OR acked_by IS NOT NULL)
      NOT VALID;
  END IF;
END $$;

DO $$
BEGIN
  ALTER TABLE alerts VALIDATE CONSTRAINT alerts_ack_requires_actor_check;
EXCEPTION
  WHEN check_violation THEN
    RAISE WARNING '0054: alerts a des acquittements sans auteur. Contrainte laissée NOT VALID : les nouvelles écritures sont contrôlées.';
  WHEN undefined_object THEN
    NULL;
END $$;

-- ---------------------------------------------------------------------------
-- 6. email_outbox — bail de claim multi-instance
-- ---------------------------------------------------------------------------
-- `claimed_at` : instant du claim (le bail expire après OUTBOX_LEASE_SECONDS).
-- `locked_by`  : identité de l'instance qui envoie (hostname:pid).
-- `retry_after`: prochain instant où la ligne redevient candidate ; NULL = tout
--                de suite. Le backoff applicatif (1/2/4/8 min) l'écrit.
-- L'index épouse exactement le prédicat du claim :
--   status = 'pending' AND (retry_after IS NULL OR retry_after <= now())

ALTER TABLE email_outbox ADD COLUMN IF NOT EXISTS claimed_at TIMESTAMPTZ;
ALTER TABLE email_outbox ADD COLUMN IF NOT EXISTS locked_by TEXT;
ALTER TABLE email_outbox ADD COLUMN IF NOT EXISTS retry_after TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_email_outbox_claim_due
  ON email_outbox (status, retry_after, created_at);
