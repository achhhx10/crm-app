-- 0029_training_v2_seed_legacy
--
-- FORMATION V2 — programme LEGACY + remplacement des contraintes d'unicité.
--
-- POURQUOI CETTE MIGRATION EST SÉPARÉE DE 0028
-- --------------------------------------------
-- 0028 ajoute les colonnes `program_id` NULLABLES et les tables neuves : elle
-- est purement additive et ne casse rien. Cette migration-ci :
--   1. crée le programme `crm-n1` (locale `fr`, version `fr-v1`, publié) ;
--   2. rattache TOUTES les lignes de contenu existantes à ce programme ;
--   3. rend `program_id` NOT NULL (le backfill est terminé) ;
--   4. remplace les unicité GLOBALES des clés par des unicité PAR PROGRAMME.
--
-- L'ordre est essentiel : on ne supprime l'ancienne contrainte `UNIQUE (key)`
-- qu'APRÈS avoir rempli `program_id`. Aucune ligne n'est supprimée, aucune
-- table n'est supprimée.
--
-- IDEMPOTENCE
-- -----------
--   * `INSERT ... ON CONFLICT (key, locale) DO NOTHING` : rejouer ne crée pas
--     un second programme legacy et ne réécrit pas sa date de création ;
--   * les UPDATE sont filtrés par `program_id IS NULL` ;
--   * `ALTER COLUMN ... SET NOT NULL` est sans effet s'il l'est déjà ;
--   * `DROP CONSTRAINT IF EXISTS` précède chaque `ADD CONSTRAINT` ;
--   * les index partiels sont créés avec `IF NOT EXISTS`.
--
-- Invariant : à la fin, tout module, leçon, quiz et question appartient à un
-- programme. Un contenu qui n'a pas pu être rattaché fait ÉCHOUER la migration
-- (NOT NULL) plutôt que de rester orphelin en silence.

-- ---------------------------------------------------------------------------
-- 1) Programme historique
-- ---------------------------------------------------------------------------
--
-- `market = NULL` est volontaire : le programme historique n'a jamais été
-- approuvé marché par marché. Inventer 'CH' ici créerait une preuve fausse.
-- `source_manifest = '{}'` : le contenu legacy n'a pas de manifeste éditorial.

INSERT INTO training_programs (key, title, version, locale, market, status, source_manifest)
VALUES (
  'crm-n1',
  'CRM N1 — programme historique',
  'fr-v1',
  'fr',
  NULL,
  'published',
  '{}'::jsonb
)
ON CONFLICT (key, locale) DO NOTHING;

-- ---------------------------------------------------------------------------
-- 2) Backfill du rattachement
-- ---------------------------------------------------------------------------

UPDATE training_modules
   SET program_id = (
         SELECT id FROM training_programs WHERE key = 'crm-n1' AND locale = 'fr'
       )
 WHERE program_id IS NULL;

UPDATE training_lessons l
   SET program_id = m.program_id
  FROM training_modules m
 WHERE l.module_id = m.id
   AND l.program_id IS NULL;

UPDATE training_quizzes q
   SET program_id = m.program_id
  FROM training_modules m
 WHERE q.module_id = m.id
   AND q.program_id IS NULL;

UPDATE training_questions qu
   SET program_id = q.program_id
  FROM training_quizzes q
 WHERE qu.quiz_id = q.id
   AND qu.program_id IS NULL;

-- Une tentative historique est un QCM de module : `assessment_type = 'quiz'`
-- est posé par le `ADD COLUMN ... NOT NULL DEFAULT 'quiz'` de 0028, qui
-- remplit aussi les lignes déjà présentes. Aucun UPDATE destructif nécessaire.

-- ---------------------------------------------------------------------------
-- 3) Verrouillage : plus aucun contenu orphelin
-- ---------------------------------------------------------------------------

ALTER TABLE training_modules ALTER COLUMN program_id SET NOT NULL;
ALTER TABLE training_lessons ALTER COLUMN program_id SET NOT NULL;
ALTER TABLE training_quizzes ALTER COLUMN program_id SET NOT NULL;
ALTER TABLE training_questions ALTER COLUMN program_id SET NOT NULL;

-- ---------------------------------------------------------------------------
-- 4) Unicité PAR PROGRAMME (remplace l'unicité globale de 0013)
-- ---------------------------------------------------------------------------
--
-- La clé métier `m1-preparation` doit pouvoir coexister en fr-FR, fr-CH et
-- de-DE : l'unicité globale rendait le multi-locale impossible.
-- ---------------------------------------------------------------------------

ALTER TABLE training_modules DROP CONSTRAINT IF EXISTS training_modules_key_uq;
ALTER TABLE training_modules DROP CONSTRAINT IF EXISTS training_modules_program_key_uq;
ALTER TABLE training_modules
  ADD CONSTRAINT training_modules_program_key_uq UNIQUE (program_id, key);

ALTER TABLE training_lessons DROP CONSTRAINT IF EXISTS training_lessons_key_uq;
ALTER TABLE training_lessons DROP CONSTRAINT IF EXISTS training_lessons_program_key_uq;
ALTER TABLE training_lessons
  ADD CONSTRAINT training_lessons_program_key_uq UNIQUE (program_id, key);

ALTER TABLE training_questions DROP CONSTRAINT IF EXISTS training_questions_key_uq;
ALTER TABLE training_questions DROP CONSTRAINT IF EXISTS training_questions_program_key_uq;
ALTER TABLE training_questions
  ADD CONSTRAINT training_questions_program_key_uq UNIQUE (program_id, key);

-- Quiz : unicité par programme, ET une seule évaluation par module. La
-- contrainte `UNIQUE (module_id)` de 0013 ne peut pas rester telle quelle :
-- les examens finaux ont `module_id = NULL`. Un index PARTIEL conserve
-- exactement l'invariant « un quiz de module par module ».
ALTER TABLE training_quizzes DROP CONSTRAINT IF EXISTS training_quizzes_key_uq;
ALTER TABLE training_quizzes DROP CONSTRAINT IF EXISTS training_quizzes_module_uq;
ALTER TABLE training_quizzes DROP CONSTRAINT IF EXISTS training_quizzes_program_key_uq;
ALTER TABLE training_quizzes
  ADD CONSTRAINT training_quizzes_program_key_uq UNIQUE (program_id, key);

CREATE UNIQUE INDEX IF NOT EXISTS training_quizzes_program_module_uq
  ON training_quizzes (program_id, module_id)
  WHERE module_id IS NOT NULL;

-- Un seul FINAL-A et un seul FINAL-B par programme (`training_exam_variants`
-- porte déjà cette règle pour le catalogue ; l'index la répète au niveau du
-- quiz pour qu'aucune API ne puisse insérer un second examen du même variant).
CREATE UNIQUE INDEX IF NOT EXISTS training_quizzes_program_final_variant_uq
  ON training_quizzes (program_id, variant)
  WHERE kind = 'final' AND variant IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_training_quizzes_program_kind
  ON training_quizzes (program_id, kind);
