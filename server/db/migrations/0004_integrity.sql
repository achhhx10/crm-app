-- 0004_integrity.sql
--
-- F0.3 — intégrité des données et ownership unifié (contact = source de vérité).
--
-- ADDITIVE ET IDEMPOTENTE : aucune table, colonne ni ligne existante n'est
-- supprimée ou renommée. Le fichier peut être rejoué sur une base déjà migrée
-- sans erreur ni doublon (voir le test tests/integrity/migration.test.ts).
--
-- SÉCURITÉ PRODUCTION : les contraintes CHECK et les clés étrangères sont
-- ajoutées en `NOT VALID`. PostgreSQL les applique immédiatement aux NOUVELLES
-- écritures, mais ne scanne pas les lignes historiques ; la validation est
-- ensuite tentée dans un bloc qui capture l'échec. Une base contenant une
-- valeur héritée garde donc sa contrainte `NOT VALID` (les nouvelles écritures
-- restent contrôlées) au lieu de faire échouer le déploiement. Le message
-- WARNING nomme la contrainte et la marche à suivre.
--
-- VALEURS HÉRITÉES DOCUMENTÉES :
--   • users.role : `demarcheur` est l'ancien nom de `agent`. La 0003 a converti
--     les lignes existantes, et l'API normalise toute entrée en `admin`/`agent`.
--     Le CHECK accepte néanmoins `demarcheur` car server/seed.ts et plusieurs
--     scripts de vérification l'écrivent encore directement en SQL (hors API).
--     Sans cet alias, un seed de développement casserait ; l'autorité reste la
--     couche de politiques (middleware/policy.ts).
--   • calls.result : le web écrit 5 valeurs (pas_decroche, messagerie,
--     pas_interesse, interesse, rdv_obtenu) et le mobile 3 de plus (decroche,
--     refus, a_rappeler). Les 8 sont donc légitimes et acceptées ; il n'y a
--     pas de valeur « inconnue » à convertir, seulement deux vocabulaires.
--   • deals.status : en_cours, signe, perdu. Aucune valeur héritée observée
--     dans le code (les variantes `convertie`/`perdue` concernent referrals).
--   • contacts.stage : les 7 étapes du pipeline, aucune valeur héritée connue.
--
-- INDEX UNIQUES : un index unique ne peut pas être `NOT VALID`. Pour ne jamais
-- bloquer une production qui contiendrait déjà des doublons, la création est
-- conditionnée à une vérification : si des doublons existent, l'index n'est PAS
-- créé et un WARNING explique comment les résoudre. L'import normalise désormais
-- téléphone et e-mail (server/routes/import.ts), donc les nouvelles lignes sont
-- cohérentes. Les contacts ARCHIVÉS sont exclus de l'unicité : la fusion de
-- doublons archive le doublon en conservant ses liens et son téléphone/e-mail,
-- et l'inclure rendrait l'index impossible à créer sur la base réelle.

-- ---------------------------------------------------------------------------
-- 1. Historique d'assignation (la table qui rend l'ownership auditable)
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS contact_assignments (
  id SERIAL PRIMARY KEY,
  contact_id INTEGER NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  -- Ancien propriétaire. NULL = le prospect n'avait pas de propriétaire.
  from_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  -- Nouveau propriétaire. NULL = retour à la file partagée.
  to_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  -- Auteur de l'opération (NULL pour un backfill automatique).
  assigned_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  assigned_at TIMESTAMP NOT NULL DEFAULT NOW(),
  -- 'single_update' | 'bulk_assign' | 'portfolio_reset' | 'backfill' | 'merge'
  reason TEXT
);

CREATE INDEX IF NOT EXISTS idx_contact_assignments_contact
  ON contact_assignments (contact_id, assigned_at DESC);
CREATE INDEX IF NOT EXISTS idx_contact_assignments_to
  ON contact_assignments (to_user_id, assigned_at DESC);

-- ---------------------------------------------------------------------------
-- 2. Backfill de l'historique existant
-- ---------------------------------------------------------------------------
-- Une seule ligne par prospect actuellement assigné et SANS historique. On ne
-- prétend pas connaître la date réelle de l'assignation : `updated_at` est la
-- meilleure borne disponible (elle est mise à jour à chaque édition, donc la
-- date est approximative — c'est documenté ici). `from_user_id` reste NULL :
-- l'antériorité n'est pas connue.
--
-- IDEMPOTENT : le NOT EXISTS empêche toute seconde insertion sur rejeu.

INSERT INTO contact_assignments (contact_id, from_user_id, to_user_id, assigned_by, assigned_at, reason)
SELECT c.id, NULL, c.assigned_to, NULL, COALESCE(c.updated_at, NOW()), 'backfill'
FROM contacts c
WHERE c.assigned_to IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM contact_assignments ca WHERE ca.contact_id = c.id
  );

-- ---------------------------------------------------------------------------
-- 3. Réconciliation des deals dont le propriétaire diverge du contact
-- ---------------------------------------------------------------------------
-- Règle : le contact est la source de vérité, donc le deal suit le propriétaire
-- du contact. On ne touche PAS aux deals des contacts non assignés : les mettre
-- à NULL effacerait l'attribution du chiffre d'affaires historique lors d'une
-- remise à zéro de portefeuille. Les deals déjà cohérents ne sont pas réécrits
-- (IS DISTINCT FROM), ce qui rend l'opération idempotente et sans churn.

UPDATE deals d
SET assigned_to = c.assigned_to
FROM contacts c
WHERE d.contact_id = c.id
  AND c.assigned_to IS NOT NULL
  AND d.assigned_to IS DISTINCT FROM c.assigned_to;

-- ---------------------------------------------------------------------------
-- 4. Contraintes CHECK sur les énumérations
-- ---------------------------------------------------------------------------

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'users'::regclass AND conname = 'users_role_check'
  ) THEN
    ALTER TABLE users
      ADD CONSTRAINT users_role_check
      CHECK (role IN ('admin', 'agent', 'demarcheur'))
      NOT VALID;
  END IF;
END $$;

DO $$
BEGIN
  ALTER TABLE users VALIDATE CONSTRAINT users_role_check;
EXCEPTION
  WHEN check_violation THEN
    RAISE WARNING '0004: users.role contient des valeurs hors admin/agent/demarcheur. Contrainte laissée NOT VALID : les nouvelles écritures sont contrôlées, corrigez les lignes historiques puis VALIDATE CONSTRAINT users_role_check.';
  WHEN undefined_object THEN
    NULL;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'contacts'::regclass AND conname = 'contacts_stage_check'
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
    RAISE WARNING '0004: contacts.stage contient des valeurs hors pipeline connu. Contrainte laissée NOT VALID : les nouvelles écritures sont contrôlées.';
  WHEN undefined_object THEN
    NULL;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'deals'::regclass AND conname = 'deals_status_check'
  ) THEN
    ALTER TABLE deals
      ADD CONSTRAINT deals_status_check
      CHECK (status IN ('en_cours', 'signe', 'perdu'))
      NOT VALID;
  END IF;
END $$;

DO $$
BEGIN
  ALTER TABLE deals VALIDATE CONSTRAINT deals_status_check;
EXCEPTION
  WHEN check_violation THEN
    RAISE WARNING '0004: deals.status contient des valeurs hors en_cours/signe/perdu. Contrainte laissée NOT VALID : les nouvelles écritures sont contrôlées.';
  WHEN undefined_object THEN
    NULL;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'calls'::regclass AND conname = 'calls_result_check'
  ) THEN
    ALTER TABLE calls
      ADD CONSTRAINT calls_result_check
      CHECK (result IN (
        'pas_decroche', 'messagerie', 'pas_interesse', 'interesse',
        'rdv_obtenu', 'decroche', 'refus', 'a_rappeler'
      ))
      NOT VALID;
  END IF;
END $$;

DO $$
BEGIN
  ALTER TABLE calls VALIDATE CONSTRAINT calls_result_check;
EXCEPTION
  WHEN check_violation THEN
    RAISE WARNING '0004: calls.result contient des valeurs hors vocabulaires web/mobile. Contrainte laissée NOT VALID : les nouvelles écritures sont contrôlées.';
  WHEN undefined_object THEN
    NULL;
END $$;

-- ---------------------------------------------------------------------------
-- 5. Clés étrangères manquantes
-- ---------------------------------------------------------------------------
-- Chaque FK est ajoutée `NOT VALID` : les lignes orphelines existantes ne
-- bloquent pas le déploiement, mais toute nouvelle référence est contrôlée.
-- La validation est tentée juste après ; en cas d'orphelins, la contrainte
-- reste NOT VALID et un WARNING le dit.

-- contacts.merged_into → contacts.id (auto-référence : le doublon fusionné
-- pointe vers le survivant). ON DELETE SET NULL : supprimer un survivant ne
-- doit jamais supprimer la ligne qui le référence.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'contacts'::regclass
      AND contype = 'f'
      AND pg_get_constraintdef(oid) LIKE 'FOREIGN KEY (merged_into)%'
  ) THEN
    ALTER TABLE contacts
      ADD CONSTRAINT contacts_merged_into_fkey
      FOREIGN KEY (merged_into) REFERENCES contacts(id)
      ON DELETE SET NULL
      NOT VALID;
  END IF;
END $$;

DO $$
BEGIN
  ALTER TABLE contacts VALIDATE CONSTRAINT contacts_merged_into_fkey;
EXCEPTION
  WHEN foreign_key_violation THEN
    RAISE WARNING '0004: contacts.merged_into contient des références orphelines. Contrainte laissée NOT VALID : les nouvelles écritures sont contrôlées.';
  WHEN undefined_object THEN
    NULL;
END $$;

-- quote_links.deal_id → deals.id
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'quote_links'::regclass
      AND contype = 'f'
      AND pg_get_constraintdef(oid) LIKE 'FOREIGN KEY (deal_id)%'
  ) THEN
    ALTER TABLE quote_links
      ADD CONSTRAINT quote_links_deal_id_fkey
      FOREIGN KEY (deal_id) REFERENCES deals(id)
      ON DELETE CASCADE
      NOT VALID;
  END IF;
END $$;

DO $$
BEGIN
  ALTER TABLE quote_links VALIDATE CONSTRAINT quote_links_deal_id_fkey;
EXCEPTION
  WHEN foreign_key_violation THEN
    RAISE WARNING '0004: quote_links.deal_id contient des références orphelines. Contrainte laissée NOT VALID.';
  WHEN undefined_object THEN
    NULL;
END $$;

-- quote_links.contact_id → contacts.id
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'quote_links'::regclass
      AND contype = 'f'
      AND pg_get_constraintdef(oid) LIKE 'FOREIGN KEY (contact_id)%'
  ) THEN
    ALTER TABLE quote_links
      ADD CONSTRAINT quote_links_contact_id_fkey
      FOREIGN KEY (contact_id) REFERENCES contacts(id)
      ON DELETE CASCADE
      NOT VALID;
  END IF;
END $$;

DO $$
BEGIN
  ALTER TABLE quote_links VALIDATE CONSTRAINT quote_links_contact_id_fkey;
EXCEPTION
  WHEN foreign_key_violation THEN
    RAISE WARNING '0004: quote_links.contact_id contient des références orphelines. Contrainte laissée NOT VALID.';
  WHEN undefined_object THEN
    NULL;
END $$;

-- quote_links.created_by → users.id (l'auteur du lien survit à la suppression
-- du compte : la ligne de devis reste, seul le nom d'auteur est perdu).
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'quote_links'::regclass
      AND contype = 'f'
      AND pg_get_constraintdef(oid) LIKE 'FOREIGN KEY (created_by)%'
  ) THEN
    ALTER TABLE quote_links
      ADD CONSTRAINT quote_links_created_by_fkey
      FOREIGN KEY (created_by) REFERENCES users(id)
      ON DELETE SET NULL
      NOT VALID;
  END IF;
END $$;

DO $$
BEGIN
  ALTER TABLE quote_links VALIDATE CONSTRAINT quote_links_created_by_fkey;
EXCEPTION
  WHEN foreign_key_violation THEN
    RAISE WARNING '0004: quote_links.created_by contient des références orphelines. Contrainte laissée NOT VALID.';
  WHEN undefined_object THEN
    NULL;
END $$;

-- quote_views.quote_id → quote_links.id (supprimer un lien supprime ses vues).
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'quote_views'::regclass
      AND contype = 'f'
      AND pg_get_constraintdef(oid) LIKE 'FOREIGN KEY (quote_id)%'
  ) THEN
    ALTER TABLE quote_views
      ADD CONSTRAINT quote_views_quote_id_fkey
      FOREIGN KEY (quote_id) REFERENCES quote_links(id)
      ON DELETE CASCADE
      NOT VALID;
  END IF;
END $$;

DO $$
BEGIN
  ALTER TABLE quote_views VALIDATE CONSTRAINT quote_views_quote_id_fkey;
EXCEPTION
  WHEN foreign_key_violation THEN
    RAISE WARNING '0004: quote_views.quote_id contient des références orphelines. Contrainte laissée NOT VALID.';
  WHEN undefined_object THEN
    NULL;
END $$;

-- ---------------------------------------------------------------------------
-- 6. Unicité téléphone / e-mail (normalisée, hors lignes vides et archivées)
-- ---------------------------------------------------------------------------

DO $$
BEGIN
  IF to_regclass('public.uq_contacts_phone_digits') IS NULL THEN
    IF EXISTS (
      SELECT 1
      FROM contacts
      WHERE archived_at IS NULL
        AND phone IS NOT NULL
        AND btrim(phone) <> ''
        AND regexp_replace(phone, '[^0-9]', '', 'g') <> ''
      GROUP BY regexp_replace(phone, '[^0-9]', '', 'g')
      HAVING count(*) > 1
    ) THEN
      RAISE WARNING '0004: doublons de téléphone parmi les prospects actifs — index unique uq_contacts_phone_digits NON créé. Fusionnez/archivez les doublons puis créez l''index manuellement (voir docs/migrations.md).';
    ELSE
      CREATE UNIQUE INDEX uq_contacts_phone_digits
        ON contacts ((regexp_replace(phone, '[^0-9]', '', 'g')))
        WHERE archived_at IS NULL
          AND phone IS NOT NULL
          AND btrim(phone) <> ''
          AND regexp_replace(phone, '[^0-9]', '', 'g') <> '';
    END IF;
  END IF;
END $$;

DO $$
BEGIN
  IF to_regclass('public.uq_contacts_email_normalized') IS NULL THEN
    IF EXISTS (
      SELECT 1
      FROM contacts
      WHERE archived_at IS NULL
        AND email IS NOT NULL
        AND btrim(email) <> ''
      GROUP BY lower(btrim(email))
      HAVING count(*) > 1
    ) THEN
      RAISE WARNING '0004: doublons d''e-mail parmi les prospects actifs — index unique uq_contacts_email_normalized NON créé. Fusionnez/archivez les doublons puis créez l''index manuellement.';
    ELSE
      CREATE UNIQUE INDEX uq_contacts_email_normalized
        ON contacts ((lower(btrim(email))))
        WHERE archived_at IS NULL
          AND email IS NOT NULL
          AND btrim(email) <> '';
    END IF;
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 7. Unicité d'un objectif par commercial et par période complète
-- ---------------------------------------------------------------------------
-- La baseline possède déjà UNIQUE (user_id, period_start). La contrainte
-- demandée couvre la période ENTIÈRE : elle rend explicite l'invariant
-- « un seul objectif pour ce commercial sur ces dates » et protège les bases
-- où la contrainte historique aurait été absente.

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'rep_targets'::regclass
      AND conname = 'rep_targets_user_period_unique'
  ) THEN
    BEGIN
      ALTER TABLE rep_targets
        ADD CONSTRAINT rep_targets_user_period_unique
        UNIQUE (user_id, period_start, period_end);
    EXCEPTION
      WHEN unique_violation THEN
        RAISE WARNING '0004: rep_targets contient des doublons (user_id, period_start, period_end). Contrainte NON ajoutée ; dédupliquez puis rejouez cette section.';
    END;
  END IF;
END $$;
