-- ===========================================================================
-- 0055 — MACHINE À ÉTATS DU PROSPECT
-- ===========================================================================
--
-- La machine `server/domain/contact.machine.ts` rend explicites les règles qui
-- étaient jusqu'ici dispersées dans les routes :
--
--   * les cinq étapes ouvertes sont librement atteignables (avant/arrière) ;
--   * `signe` et `perdu` sont terminales pour une action manuelle, et seule la
--     machine de vente peut les poser (`system: true`) ;
--   * un contact fusionné (`merged_into`) ou anonymisé (`anonymized_at`) refuse
--     tout changement d'étape en 409 ;
--   * `archived_at` reste orthogonal : archiver ne fige pas l'étape.
--
-- PROPRIÉTÉS
--   * ADDITIF : aucune colonne, aucun index, aucune ligne n'est supprimé ;
--   * IDEMPOTENT : toutes les créations sont conditionnelles ;
--   * aucune réécriture de données métier ; la seule écriture est l'ajout de
--     colonnes nullables/défaut sur `contact_stage_history` ;
--   * les CHECK sont posés NOT VALID puis validés : si une base historique
--     contient un reliquat hors vocabulaire, le déploiement n'échoue pas et un
--     WARNING nomme la contrainte à valider après nettoyage.
-- ===========================================================================

-- ---------------------------------------------------------------------------
-- 1. Vocabulaire de contacts.stage — filet de sécurité de la machine
-- ---------------------------------------------------------------------------
-- 0004 pose déjà `contacts_stage_check`. On ne recrée pas une seconde
-- contrainte : on garantit seulement qu'elle existe (base baselinée sans DDL
-- complet), avec EXACTEMENT les sept valeurs du domaine.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'contacts'::regclass
       AND conname = 'contacts_stage_check'
  ) THEN
    ALTER TABLE contacts
      ADD CONSTRAINT contacts_stage_check
      CHECK (stage IN (
        'identifie', 'contacte', 'interesse', 'rdv_programme',
        'proposition_envoyee', 'signe', 'perdu'
      ))
      NOT VALID;
  END IF;
END $$;

DO $$
BEGIN
  ALTER TABLE contacts VALIDATE CONSTRAINT contacts_stage_check;
EXCEPTION
  WHEN check_violation THEN
    RAISE WARNING '0055: contacts.stage contient des valeurs hors pipeline connu. Contrainte laissée NOT VALID : les nouvelles écritures sont contrôlées.';
  WHEN undefined_object THEN
    NULL;
END $$;

-- ---------------------------------------------------------------------------
-- 2. Anonymisation et fusion sont incompatibles
-- ---------------------------------------------------------------------------
-- Une fiche anonymisée est effacée : la rattacher à un survivant n'aurait plus
-- de sens et permettrait à une annulation de fusion de « ressusciter » des
-- coordonnées qui n'existent plus. La machine et les routes refusent déjà les
-- deux états ; la base le rend invariant.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'contacts'::regclass
       AND conname = 'contacts_anonymized_not_merged_check'
  ) THEN
    ALTER TABLE contacts
      ADD CONSTRAINT contacts_anonymized_not_merged_check
      CHECK (anonymized_at IS NULL OR merged_into IS NULL)
      NOT VALID;
  END IF;
END $$;

DO $$
BEGIN
  ALTER TABLE contacts VALIDATE CONSTRAINT contacts_anonymized_not_merged_check;
EXCEPTION
  WHEN check_violation THEN
    RAISE WARNING '0055: une fiche est à la fois anonymisée et fusionnée. Contrainte laissée NOT VALID : les nouvelles écritures sont contrôlées, corrigez les lignes historiques puis VALIDATE CONSTRAINT.';
  WHEN undefined_object THEN
    NULL;
END $$;

-- ---------------------------------------------------------------------------
-- 3. Journal d'étapes : motif, origine système, idempotence
-- ---------------------------------------------------------------------------
-- `contact_stage_history` était déjà le journal append-only des mouvements.
-- Ces colonnes le rendent auto-suffisant comme preuve :
--   * `reason`          : pourquoi l'étape a changé (facultatif) ;
--   * `system`          : true = posée par la machine de vente, false = manuel ;
--   * `idempotency_key` : un rejeu de requête ne crée pas une seconde ligne.
ALTER TABLE contact_stage_history
  ADD COLUMN IF NOT EXISTS reason TEXT;

ALTER TABLE contact_stage_history
  ADD COLUMN IF NOT EXISTS system BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE contact_stage_history
  ADD COLUMN IF NOT EXISTS idempotency_key TEXT;

-- Un rejeu de la même clé ne peut pas produire une seconde transition.
-- L'index partiel laisse cohabiter toutes les lignes sans clé.
CREATE UNIQUE INDEX IF NOT EXISTS contact_stage_history_idempotency_uq
  ON contact_stage_history (idempotency_key)
  WHERE idempotency_key IS NOT NULL;

-- Lecture naturelle de la fiche : historique du plus récent au plus ancien.
CREATE INDEX IF NOT EXISTS idx_stage_history_contact_created
  ON contact_stage_history (contact_id, created_at DESC, id DESC);

-- ---------------------------------------------------------------------------
-- 4. Index de lecture du pipeline actif
-- ---------------------------------------------------------------------------
-- La liste et le pipeline filtrent sur l'étape en excluant archivés/fusionnés.
-- L'index partiel évite de parcourir les 39k fiches inactives pour compter une
-- colonne. Additif : l'index général `idx_contacts_stage` (0000) reste en place.
CREATE INDEX IF NOT EXISTS idx_contacts_stage_active
  ON contacts (stage)
  WHERE archived_at IS NULL AND merged_into IS NULL;
