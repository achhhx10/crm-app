-- 0051_contact_lifecycle_checks.sql
--
-- INVARIANT DE CYCLE DE VIE D'UN PROSPECT : fusionné ou anonymisé ⇒ archivé.
--
-- Pourquoi la base doit le dire :
--   * `POST /api/contacts/:id/restore` ne vérifiait que `archived_at`. Un doublon
--     fusionné (`merged_into` non NULL) ou une fiche anonymisée (`anonymized_at`
--     non NULL) pouvait donc être « restauré » et réapparaître, ce qui annulait
--     la déduplication ou réaffichait une fiche vidée par l'effacement RGPD.
--     La route refuse désormais ces deux cas (409 `contact_merged` /
--     `contact_anonymized`) ; ces CHECK sont le filet de sécurité en base, y
--     compris pour un UPDATE SQL direct ou un futur code applicatif.
--   * Une fusion archive TOUJOURS le doublon (quality.ts) et une anonymisation
--     archive TOUJOURS la fiche (compliance.ts). Le prédicat est donc déjà vrai
--     pour les écritures de l'application ; il devient un invariant explicite.
--
-- ADDITIF ET IDEMPOTENT :
--   * aucune colonne, aucun index, aucune ligne supprimée ;
--   * la seule écriture de données est une RÉPARATION d'archives manquantes sur
--     des lignes héritées (voir étape 1) ; les lignes déjà archivées ne sont
--     jamais modifiées ;
--   * les contraintes sont créées avec `IF NOT EXISTS` logique (catalogue
--     pg_constraint) et validées ensuite ; rejouer le fichier ne fait rien.
--
-- Pourquoi réparer avant de contraindre : les deux prédicats ne peuvent être
-- violés que par `archived_at IS NULL`. Renseigner cette date avec le meilleur
-- horodatage connu de l'événement (fusion / anonymisation) rétablit la
-- cohérence sans inventer d'état : la ligne était déjà logiquement archivée,
-- seul le marqueur manquait. `archived_by` reste NULL — aucun acteur ne peut
-- être prouvé pour ces lignes historiques.

-- ---------------------------------------------------------------------------
-- 1. Diagnostic + réparation additive des lignes héritées
-- ---------------------------------------------------------------------------

DO $$
DECLARE
  merged_without_archive BIGINT;
  anonymized_without_archive BIGINT;
BEGIN
  SELECT count(*) INTO merged_without_archive
    FROM contacts
   WHERE merged_into IS NOT NULL AND archived_at IS NULL;

  SELECT count(*) INTO anonymized_without_archive
    FROM contacts
   WHERE anonymized_at IS NOT NULL AND archived_at IS NULL;

  IF merged_without_archive > 0 OR anonymized_without_archive > 0 THEN
    RAISE NOTICE
      '0051: % fusion(s) et % anonymisation(s) sans archived_at — réparation additive avant pose des contraintes.',
      merged_without_archive,
      anonymized_without_archive;
  END IF;
END $$;

-- Doublon fusionné : la fusion a eu lieu au plus tard à `updated_at`.
UPDATE contacts
   SET archived_at = COALESCE(updated_at, created_at, now())
 WHERE merged_into IS NOT NULL
   AND archived_at IS NULL;

-- Fiche anonymisée : l'effacement est l'événement qui l'a rendue invisible.
UPDATE contacts
   SET archived_at = COALESCE(anonymized_at, updated_at, created_at, now())
 WHERE anonymized_at IS NOT NULL
   AND archived_at IS NULL;

-- ---------------------------------------------------------------------------
-- 2. Contraintes — d'abord NOT VALID, puis VALIDATE si les données le permettent
-- ---------------------------------------------------------------------------
-- `NOT VALID` garantit que TOUTE nouvelle écriture est contrôlée immédiatement,
-- sans bloquer sur un éventuel reliquat. Après la réparation ci-dessus, la
-- validation doit réussir ; si un cas non prévu subsistait, la contrainte reste
-- NOT VALID et un WARNING le signale au lieu de faire échouer le déploiement.

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'contacts'::regclass
       AND conname = 'contacts_merged_requires_archive_check'
  ) THEN
    ALTER TABLE contacts
      ADD CONSTRAINT contacts_merged_requires_archive_check
      CHECK (merged_into IS NULL OR archived_at IS NOT NULL)
      NOT VALID;
  END IF;
END $$;

DO $$
BEGIN
  ALTER TABLE contacts VALIDATE CONSTRAINT contacts_merged_requires_archive_check;
EXCEPTION
  WHEN check_violation THEN
    RAISE WARNING '0051: contacts.merged_requires_archive contient encore des violations. Contrainte laissée NOT VALID : les nouvelles écritures sont contrôlées.';
  WHEN undefined_object THEN
    NULL;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'contacts'::regclass
       AND conname = 'contacts_anonymized_requires_archive_check'
  ) THEN
    ALTER TABLE contacts
      ADD CONSTRAINT contacts_anonymized_requires_archive_check
      CHECK (anonymized_at IS NULL OR archived_at IS NOT NULL)
      NOT VALID;
  END IF;
END $$;

DO $$
BEGIN
  ALTER TABLE contacts VALIDATE CONSTRAINT contacts_anonymized_requires_archive_check;
EXCEPTION
  WHEN check_violation THEN
    RAISE WARNING '0051: contacts.anonymized_requires_archive contient encore des violations. Contrainte laissée NOT VALID : les nouvelles écritures sont contrôlées.';
  WHEN undefined_object THEN
    NULL;
END $$;
