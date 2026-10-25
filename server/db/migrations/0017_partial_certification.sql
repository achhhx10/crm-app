-- 0017_partial_certification
--
-- CERTIFICATION PARTIELLE + DROIT DE CONCLURE (V2.3, décisions D08/D09).
--
-- Deux colonnes additives, aucune table réécrite, aucune donnée effacée :
--
--   * `users.can_close` : flag administratif, FALSE par défaut. Il ne suffit
--     pas à conclure : la certification doit aussi couvrir `close_deal`.
--   * `training_certifications.capabilities` : liste JSON des capacités
--     couvertes (`call`, `book_meeting`, `close_deal`, `view_amounts`).
--
-- COMPATIBILITÉ
-- -------------
-- Les certifications déjà délivrées avant cette migration couvraient toute la
-- N1 : le DEFAULT est donc la liste COMPLÈTE, pas une liste vide. Une ligne
-- insérée sans capabilities (helpers de test, scripts de reprise) conserve le
-- comportement historique. Une certification partielle est explicite.
--
-- Aucun backfill de `can_close` : FALSE est le choix sûr. Un administrateur
-- l'accorde nommément, avec audit.

-- ---------------------------------------------------------------------------
-- 1. Droit de conclure (flag administratif)
-- ---------------------------------------------------------------------------

ALTER TABLE IF EXISTS users
  ADD COLUMN IF NOT EXISTS can_close BOOLEAN NOT NULL DEFAULT FALSE;

-- ---------------------------------------------------------------------------
-- 2. Capacités de certification
-- ---------------------------------------------------------------------------

ALTER TABLE IF EXISTS training_certifications
  ADD COLUMN IF NOT EXISTS capabilities JSONB;

-- Les lignes créées avant 0017 n'ont pas la colonne : elles valent N1
-- complète. On ne devine rien d'autre.
UPDATE training_certifications
   SET capabilities = '["call","book_meeting","close_deal","view_amounts"]'::jsonb
 WHERE capabilities IS NULL;

ALTER TABLE training_certifications
  ALTER COLUMN capabilities SET DEFAULT '["call","book_meeting","close_deal","view_amounts"]'::jsonb;

ALTER TABLE training_certifications
  ALTER COLUMN capabilities SET NOT NULL;

-- Le contrat est un TABLEAU de chaînes, jamais un objet ni un scalaire.
ALTER TABLE training_certifications
  DROP CONSTRAINT IF EXISTS training_certifications_capabilities_array_check;
ALTER TABLE training_certifications
  ADD CONSTRAINT training_certifications_capabilities_array_check
  CHECK (jsonb_typeof(capabilities) = 'array');

-- ---------------------------------------------------------------------------
-- 3. Index de lecture
-- ---------------------------------------------------------------------------
--
-- Le droit de conclure est lu avec la certification active à chaque
-- transition de deal. L'index existant (user_id, level, status) suffit pour
-- la certification ; aucun index supplémentaire n'est justifié pour un
-- booléen porté par `users`.

CREATE INDEX IF NOT EXISTS idx_users_can_close
  ON users (can_close)
  WHERE can_close = TRUE;
