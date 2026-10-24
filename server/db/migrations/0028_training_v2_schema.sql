-- 0028_training_v2_schema
--
-- FORMATION V2 — socle multi-locale (fr-FR, fr-CH, de-DE).
--
-- OBJECTIF
-- --------
-- L'académie historique (0013) suppose UNE seule langue et UN seul programme :
--   * `training_modules.key` / `training_lessons.key` / `training_quizzes.key`
--     / `training_questions.key` sont uniques GLOBALEMENT ;
--   * `training_quizzes.module_id` est NOT NULL et UNIQUE (un quiz par module) ;
--   * `training_attempts.quiz_id` est NOT NULL (seuls des QCM sont évalués) ;
--   * il n'existe aucun modèle pour les réponses ouvertes, les cas décisionnels,
--     les simulations, les examens FINAL-A/FINAL-B, la file de revue, les
--     approbations marché/agent/langue ni les publications.
--
-- Cette migration AJOUTE le socle manquant. Elle ne supprime AUCUNE table,
-- AUCUNE colonne, AUCUNE ligne. Les contraintes historiques qui doivent être
-- remplacées (unicité globale des clés, unicité du quiz par module) sont
-- traitées par `0029_training_v2_seed_legacy.sql`, APRÈS le backfill du
-- programme legacy : c'est ce qui garantit qu'aucune ligne existante ne se
-- retrouve sans programme ni sans clé.
--
-- IDEMPOTENCE
-- -----------
--   * `CREATE TABLE IF NOT EXISTS`, `ADD COLUMN IF NOT EXISTS`,
--   * `DROP CONSTRAINT IF EXISTS` + `ADD CONSTRAINT` pour les CHECK,
--   * `CREATE INDEX IF NOT EXISTS`.
-- Le fichier peut donc être rejoué sans effet de bord (les tests le vérifient).
--
-- SERVER-ONLY
-- -----------
-- `training_scoring_keys` contient les CORRIGÉS (bonne option, barème). Il ne
-- doit JAMAIS être sélectionné par une route destinée à l'agent : seules les
-- vues publiques (énoncés, options) sortent de l'API. Voir
-- `docs/training-v2-schema.md`.
--
-- VOCABULAIRES FERMÉS (source de vérité applicative :
-- `server/db/schema/training.ts`)
--   training_programs.locale             IN ('fr','fr-FR','fr-CH','de-DE')
--   training_programs.market             IN ('CH','FR','DE') ou NULL
--   training_programs.status             IN ('draft','review','published','archived')
--   training_modules.locale              IN ('fr','fr-FR','fr-CH','de-DE')
--   training_quizzes.kind                IN ('module','final')
--   training_quizzes.variant             IN ('A','B') ou NULL
--   training_attempts.assessment_type    IN ('quiz','open','decision','simulation','final')
--   training_review_queue.status         IN ('pending','approved','rejected')
--   training_market_approvals.status     IN ('needs_review','approved','rejected')
--   training_language_qualifications.status IN ('pending','qualified','revoked')
--   training_competency_map.capability   IN ('call','book_meeting','close_deal','view_amounts')

-- ---------------------------------------------------------------------------
-- 1) PROGRAMME — l'unité de publication (une locale = un programme)
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS training_programs (
  id SERIAL PRIMARY KEY,
  -- Clé métier éditoriale (`crm-n1`), stable entre versions.
  key TEXT NOT NULL,
  title TEXT NOT NULL,
  -- Version de contenu (`fr-v1`, `fr-FR-v2`…) portée par le programme.
  version TEXT NOT NULL,
  -- Locale BCP-47 simplifiée. `fr` est conservé pour le programme legacy.
  locale TEXT NOT NULL,
  -- Marché commercial visé. NULL = non décidé (programme legacy).
  market TEXT,
  status TEXT NOT NULL DEFAULT 'draft',
  -- Manifeste de la source éditoriale (chemins, checksums, version d'outil).
  source_manifest JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMP NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMP NOT NULL DEFAULT NOW(),
  CONSTRAINT training_programs_key_locale_uq UNIQUE (key, locale),
  CONSTRAINT training_programs_status_check CHECK (
    status IN ('draft', 'review', 'published', 'archived')
  ),
  CONSTRAINT training_programs_locale_check CHECK (
    locale IN ('fr', 'fr-FR', 'fr-CH', 'de-DE')
  ),
  CONSTRAINT training_programs_market_check CHECK (
    market IS NULL OR market IN ('CH', 'FR', 'DE')
  ),
  CONSTRAINT training_programs_manifest_object_check CHECK (
    jsonb_typeof(source_manifest) = 'object'
  )
);

-- ---------------------------------------------------------------------------
-- 2) MODULES — rattachement au programme + métadonnées de contenu
-- ---------------------------------------------------------------------------

ALTER TABLE training_modules
  ADD COLUMN IF NOT EXISTS program_id INTEGER REFERENCES training_programs (id) ON DELETE CASCADE;
ALTER TABLE training_modules
  ADD COLUMN IF NOT EXISTS locale TEXT NOT NULL DEFAULT 'fr';
ALTER TABLE training_modules
  ADD COLUMN IF NOT EXISTS competencies JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE training_modules
  ADD COLUMN IF NOT EXISTS source_path TEXT;
ALTER TABLE training_modules
  ADD COLUMN IF NOT EXISTS checksum TEXT;
ALTER TABLE training_modules
  ADD COLUMN IF NOT EXISTS is_archived BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE training_modules DROP CONSTRAINT IF EXISTS training_modules_locale_check;
ALTER TABLE training_modules
  ADD CONSTRAINT training_modules_locale_check CHECK (
    locale IN ('fr', 'fr-FR', 'fr-CH', 'de-DE')
  );

ALTER TABLE training_modules DROP CONSTRAINT IF EXISTS training_modules_competencies_check;
ALTER TABLE training_modules
  ADD CONSTRAINT training_modules_competencies_check CHECK (
    jsonb_typeof(competencies) = 'array'
  );

-- `language` reste volontairement IN ('fr','de') : c'est la LANGUE du texte,
-- pas la locale commerciale. Le distingo fr-FR / fr-CH se porte par `locale`.

-- ---------------------------------------------------------------------------
-- 3) LEÇONS — `program_id` dénormalisé pour l'unicité par programme
-- ---------------------------------------------------------------------------

ALTER TABLE training_lessons
  ADD COLUMN IF NOT EXISTS program_id INTEGER REFERENCES training_programs (id) ON DELETE CASCADE;
ALTER TABLE training_lessons ADD COLUMN IF NOT EXISTS source_path TEXT;
ALTER TABLE training_lessons ADD COLUMN IF NOT EXISTS checksum TEXT;

-- ---------------------------------------------------------------------------
-- 4) QUIZ — quiz de module OU examen final (A/B), tirage et durée
-- ---------------------------------------------------------------------------

ALTER TABLE training_quizzes
  ADD COLUMN IF NOT EXISTS program_id INTEGER REFERENCES training_programs (id) ON DELETE CASCADE;
ALTER TABLE training_quizzes
  ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'module';
ALTER TABLE training_quizzes ADD COLUMN IF NOT EXISTS variant TEXT;
ALTER TABLE training_quizzes
  ADD COLUMN IF NOT EXISTS draw_count INTEGER NOT NULL DEFAULT 5;
ALTER TABLE training_quizzes
  ADD COLUMN IF NOT EXISTS duration_minutes INTEGER NOT NULL DEFAULT 0;

-- Les examens finaux n'appartiennent à aucun module : la colonne doit être
-- nullable (la contrainte d'unicité par module est remplacée en 0029).
ALTER TABLE training_quizzes ALTER COLUMN module_id DROP NOT NULL;

ALTER TABLE training_quizzes DROP CONSTRAINT IF EXISTS training_quizzes_kind_check;
ALTER TABLE training_quizzes
  ADD CONSTRAINT training_quizzes_kind_check CHECK (kind IN ('module', 'final'));

ALTER TABLE training_quizzes DROP CONSTRAINT IF EXISTS training_quizzes_variant_check;
ALTER TABLE training_quizzes
  ADD CONSTRAINT training_quizzes_variant_check CHECK (
    variant IS NULL OR variant IN ('A', 'B')
  );

ALTER TABLE training_quizzes DROP CONSTRAINT IF EXISTS training_quizzes_shape_check;
ALTER TABLE training_quizzes
  ADD CONSTRAINT training_quizzes_shape_check CHECK (
    (kind = 'module' AND module_id IS NOT NULL AND variant IS NULL)
    OR (kind = 'final' AND module_id IS NULL AND variant IS NOT NULL)
  );

ALTER TABLE training_quizzes DROP CONSTRAINT IF EXISTS training_quizzes_draw_count_check;
ALTER TABLE training_quizzes
  ADD CONSTRAINT training_quizzes_draw_count_check CHECK (draw_count >= 0);

ALTER TABLE training_quizzes DROP CONSTRAINT IF EXISTS training_quizzes_duration_check;
ALTER TABLE training_quizzes
  ADD CONSTRAINT training_quizzes_duration_check CHECK (duration_minutes >= 0);

-- ---------------------------------------------------------------------------
-- 5) QUESTIONS — `program_id` pour l'unicité par programme
-- ---------------------------------------------------------------------------

ALTER TABLE training_questions
  ADD COLUMN IF NOT EXISTS program_id INTEGER REFERENCES training_programs (id) ON DELETE CASCADE;

-- ---------------------------------------------------------------------------
-- 6) TENTATIVES — polymorphisme d'évaluation + revue humaine
-- ---------------------------------------------------------------------------

-- Une tentative peut porter sur une réponse ouverte, un cas décisionnel, une
-- simulation ou un examen final : `quiz_id` ne peut plus être obligatoire.
ALTER TABLE training_attempts ALTER COLUMN quiz_id DROP NOT NULL;

ALTER TABLE training_attempts
  ADD COLUMN IF NOT EXISTS assessment_type TEXT NOT NULL DEFAULT 'quiz';
ALTER TABLE training_attempts ADD COLUMN IF NOT EXISTS assessment_id INTEGER;
ALTER TABLE training_attempts ADD COLUMN IF NOT EXISTS variant TEXT;
ALTER TABLE training_attempts
  ADD COLUMN IF NOT EXISTS reviewer_id INTEGER REFERENCES users (id) ON DELETE SET NULL;
ALTER TABLE training_attempts ADD COLUMN IF NOT EXISTS reviewed_at TIMESTAMP;
ALTER TABLE training_attempts
  ADD COLUMN IF NOT EXISTS rubric_scores JSONB NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE training_attempts DROP CONSTRAINT IF EXISTS training_attempts_assessment_type_check;
ALTER TABLE training_attempts
  ADD CONSTRAINT training_attempts_assessment_type_check CHECK (
    assessment_type IN ('quiz', 'open', 'decision', 'simulation', 'final')
  );

-- Toute tentative référence au moins un support : le quiz (QCM / examen) ou
-- l'identifiant de l'élément évalué (réponse ouverte, cas, simulation).
ALTER TABLE training_attempts DROP CONSTRAINT IF EXISTS training_attempts_assessment_ref_check;
ALTER TABLE training_attempts
  ADD CONSTRAINT training_attempts_assessment_ref_check CHECK (
    quiz_id IS NOT NULL OR assessment_id IS NOT NULL
  );

ALTER TABLE training_attempts DROP CONSTRAINT IF EXISTS training_attempts_variant_check;
ALTER TABLE training_attempts
  ADD CONSTRAINT training_attempts_variant_check CHECK (
    variant IS NULL OR variant IN ('A', 'B')
  );

ALTER TABLE training_attempts DROP CONSTRAINT IF EXISTS training_attempts_rubric_object_check;
ALTER TABLE training_attempts
  ADD CONSTRAINT training_attempts_rubric_object_check CHECK (
    jsonb_typeof(rubric_scores) = 'object'
  );

-- ---------------------------------------------------------------------------
-- 7) RÉPONSES OUVERTES (30 par locale)
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS training_open_answers (
  id SERIAL PRIMARY KEY,
  module_id INTEGER NOT NULL REFERENCES training_modules (id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  prompt TEXT NOT NULL,
  max_score INTEGER NOT NULL DEFAULT 10,
  order_index INTEGER NOT NULL DEFAULT 0,
  is_published BOOLEAN NOT NULL DEFAULT TRUE,
  CONSTRAINT training_open_answers_module_key_uq UNIQUE (module_id, key),
  CONSTRAINT training_open_answers_max_score_check CHECK (max_score >= 0),
  CONSTRAINT training_open_answers_order_check CHECK (order_index >= 0)
);

-- ---------------------------------------------------------------------------
-- 8) CAS DÉCISIONNELS (24 par locale)
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS training_decision_cases (
  id SERIAL PRIMARY KEY,
  module_id INTEGER NOT NULL REFERENCES training_modules (id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  context TEXT NOT NULL,
  options JSONB NOT NULL DEFAULT '[]'::jsonb,
  correct_index INTEGER NOT NULL DEFAULT 0,
  rationale TEXT NOT NULL,
  order_index INTEGER NOT NULL DEFAULT 0,
  is_published BOOLEAN NOT NULL DEFAULT TRUE,
  CONSTRAINT training_decision_cases_module_key_uq UNIQUE (module_id, key),
  CONSTRAINT training_decision_cases_options_check CHECK (jsonb_typeof(options) = 'array'),
  CONSTRAINT training_decision_cases_correct_index_check CHECK (correct_index >= 0),
  CONSTRAINT training_decision_cases_order_check CHECK (order_index >= 0)
);

-- ---------------------------------------------------------------------------
-- 9) SIMULATIONS (12 par locale)
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS training_simulations (
  id SERIAL PRIMARY KEY,
  module_id INTEGER NOT NULL REFERENCES training_modules (id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  title TEXT NOT NULL,
  scenario TEXT NOT NULL,
  max_score INTEGER NOT NULL DEFAULT 20,
  order_index INTEGER NOT NULL DEFAULT 0,
  is_published BOOLEAN NOT NULL DEFAULT TRUE,
  CONSTRAINT training_simulations_module_key_uq UNIQUE (module_id, key),
  CONSTRAINT training_simulations_max_score_check CHECK (max_score >= 0),
  CONSTRAINT training_simulations_order_check CHECK (order_index >= 0)
);

-- ---------------------------------------------------------------------------
-- 10) VARIANTES D'EXAMEN FINAL — FINAL-A / FINAL-B
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS training_exam_variants (
  id SERIAL PRIMARY KEY,
  program_id INTEGER NOT NULL REFERENCES training_programs (id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  variant TEXT NOT NULL,
  title TEXT NOT NULL,
  passing_score INTEGER NOT NULL DEFAULT 80,
  -- Composition : tirage (draw_count), pondérations, ids de questions…
  composition JSONB NOT NULL DEFAULT '{}'::jsonb,
  is_published BOOLEAN NOT NULL DEFAULT TRUE,
  CONSTRAINT training_exam_variants_program_key_uq UNIQUE (program_id, key),
  -- Un seul FINAL-A et un seul FINAL-B par programme.
  CONSTRAINT training_exam_variants_program_variant_uq UNIQUE (program_id, variant),
  CONSTRAINT training_exam_variants_variant_check CHECK (variant IN ('A', 'B')),
  CONSTRAINT training_exam_variants_passing_score_check CHECK (passing_score BETWEEN 0 AND 100),
  CONSTRAINT training_exam_variants_composition_object_check CHECK (
    jsonb_typeof(composition) = 'object'
  )
);

-- ---------------------------------------------------------------------------
-- 11) CLÉS DE CORRECTION — SERVER-ONLY, jamais exposées au client
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS training_scoring_keys (
  id SERIAL PRIMARY KEY,
  assessment_type TEXT NOT NULL,
  assessment_id INTEGER NOT NULL,
  -- Corrigé complet : bonne option, barème, tolérances, réponses attendues.
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMP NOT NULL DEFAULT NOW(),
  CONSTRAINT training_scoring_keys_assessment_uq UNIQUE (assessment_type, assessment_id),
  CONSTRAINT training_scoring_keys_assessment_type_check CHECK (
    assessment_type IN ('quiz', 'open', 'decision', 'simulation', 'final')
  ),
  CONSTRAINT training_scoring_keys_payload_object_check CHECK (
    jsonb_typeof(payload) = 'object'
  )
);

-- ---------------------------------------------------------------------------
-- 12) FILE DE REVUE HUMAINE
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS training_review_queue (
  id SERIAL PRIMARY KEY,
  program_id INTEGER NOT NULL REFERENCES training_programs (id) ON DELETE CASCADE,
  item_type TEXT NOT NULL,
  -- Référence souple : clé métier (`m1-open-01`) ou identifiant numérique.
  item_ref TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  reviewer_id INTEGER REFERENCES users (id) ON DELETE SET NULL,
  decision_notes TEXT,
  created_at TIMESTAMP NOT NULL DEFAULT NOW(),
  decided_at TIMESTAMP,
  CONSTRAINT training_review_queue_status_check CHECK (
    status IN ('pending', 'approved', 'rejected')
  ),
  CONSTRAINT training_review_queue_item_type_check CHECK (
    item_type IN ('quiz', 'open', 'decision', 'simulation', 'final')
  ),
  -- Une décision est TOUJOURS datée (traçabilité, comme la révocation 0013).
  CONSTRAINT training_review_queue_decided_at_check CHECK (
    status = 'pending' OR decided_at IS NOT NULL
  )
);

-- ---------------------------------------------------------------------------
-- 13) APPROBATIONS MARCHÉ / AGENT / LANGUE
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS training_market_approvals (
  id SERIAL PRIMARY KEY,
  market TEXT NOT NULL,
  locale TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'needs_review',
  approved_by INTEGER REFERENCES users (id) ON DELETE SET NULL,
  approved_at TIMESTAMP,
  evidence TEXT,
  notes TEXT,
  created_at TIMESTAMP NOT NULL DEFAULT NOW(),
  CONSTRAINT training_market_approvals_market_locale_uq UNIQUE (market, locale),
  CONSTRAINT training_market_approvals_market_check CHECK (market IN ('CH', 'FR', 'DE')),
  CONSTRAINT training_market_approvals_locale_check CHECK (
    locale IN ('fr', 'fr-FR', 'fr-CH', 'de-DE')
  ),
  CONSTRAINT training_market_approvals_status_check CHECK (
    status IN ('needs_review', 'approved', 'rejected')
  ),
  CONSTRAINT training_market_approvals_approved_at_check CHECK (
    status <> 'approved' OR approved_at IS NOT NULL
  )
);

CREATE TABLE IF NOT EXISTS training_agent_approvals (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  program_id INTEGER NOT NULL REFERENCES training_programs (id) ON DELETE CASCADE,
  approved_by INTEGER REFERENCES users (id) ON DELETE SET NULL,
  approved_at TIMESTAMP NOT NULL DEFAULT NOW(),
  notes TEXT,
  CONSTRAINT training_agent_approvals_user_program_uq UNIQUE (user_id, program_id)
);

CREATE TABLE IF NOT EXISTS training_language_qualifications (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  locale TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  qualified_by INTEGER REFERENCES users (id) ON DELETE SET NULL,
  qualified_at TIMESTAMP,
  CONSTRAINT training_language_qualifications_user_locale_uq UNIQUE (user_id, locale),
  CONSTRAINT training_language_qualifications_locale_check CHECK (
    locale IN ('fr', 'fr-FR', 'fr-CH', 'de-DE')
  ),
  CONSTRAINT training_language_qualifications_status_check CHECK (
    status IN ('pending', 'qualified', 'revoked')
  ),
  CONSTRAINT training_language_qualifications_qualified_at_check CHECK (
    status <> 'qualified' OR qualified_at IS NOT NULL
  )
);

-- ---------------------------------------------------------------------------
-- 14) COMPÉTENCES → CAPACITÉS CRM
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS training_competency_map (
  competency_key TEXT NOT NULL,
  capability TEXT NOT NULL,
  is_critical BOOLEAN NOT NULL DEFAULT FALSE,
  PRIMARY KEY (competency_key, capability),
  CONSTRAINT training_competency_map_capability_check CHECK (
    capability IN ('call', 'book_meeting', 'close_deal', 'view_amounts')
  )
);

-- ---------------------------------------------------------------------------
-- 15) PUBLICATIONS — instantané de ce qui a été publié, où et quand
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS training_publications (
  id SERIAL PRIMARY KEY,
  program_id INTEGER NOT NULL REFERENCES training_programs (id) ON DELETE CASCADE,
  locale TEXT NOT NULL,
  version TEXT NOT NULL,
  -- État par marché au moment de la publication : {"CH":"approved",...}
  market_status JSONB NOT NULL DEFAULT '{}'::jsonb,
  published_by INTEGER REFERENCES users (id) ON DELETE SET NULL,
  published_at TIMESTAMP NOT NULL DEFAULT NOW(),
  notes TEXT,
  CONSTRAINT training_publications_program_locale_version_uq UNIQUE (program_id, locale, version),
  CONSTRAINT training_publications_locale_check CHECK (
    locale IN ('fr', 'fr-FR', 'fr-CH', 'de-DE')
  ),
  CONSTRAINT training_publications_market_status_object_check CHECK (
    jsonb_typeof(market_status) = 'object'
  )
);

-- ---------------------------------------------------------------------------
-- 16) INDEX DE LECTURE
-- ---------------------------------------------------------------------------

CREATE INDEX IF NOT EXISTS idx_training_programs_locale_status
  ON training_programs (locale, status);

CREATE INDEX IF NOT EXISTS idx_training_modules_program_order
  ON training_modules (program_id, order_index);

CREATE INDEX IF NOT EXISTS idx_training_lessons_program_order
  ON training_lessons (program_id, order_index);

CREATE INDEX IF NOT EXISTS idx_training_questions_program_order
  ON training_questions (program_id, order_index);

-- Tentatives par type : console de revue et tableau de bord agent.
CREATE INDEX IF NOT EXISTS idx_training_attempts_user_type_created
  ON training_attempts (user_id, assessment_type, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_training_attempts_type_assessment
  ON training_attempts (assessment_type, assessment_id);

CREATE INDEX IF NOT EXISTS idx_training_open_answers_module_order
  ON training_open_answers (module_id, order_index);

CREATE INDEX IF NOT EXISTS idx_training_decision_cases_module_order
  ON training_decision_cases (module_id, order_index);

CREATE INDEX IF NOT EXISTS idx_training_simulations_module_order
  ON training_simulations (module_id, order_index);

CREATE INDEX IF NOT EXISTS idx_training_exam_variants_program
  ON training_exam_variants (program_id, variant, is_published);

CREATE INDEX IF NOT EXISTS idx_training_review_queue_program_status
  ON training_review_queue (program_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_training_review_queue_status_created
  ON training_review_queue (status, created_at);

CREATE INDEX IF NOT EXISTS idx_training_scoring_keys_type
  ON training_scoring_keys (assessment_type);

CREATE INDEX IF NOT EXISTS idx_training_market_approvals_status
  ON training_market_approvals (status);

CREATE INDEX IF NOT EXISTS idx_training_agent_approvals_program
  ON training_agent_approvals (program_id);

CREATE INDEX IF NOT EXISTS idx_training_language_qualifications_locale_status
  ON training_language_qualifications (locale, status);

CREATE INDEX IF NOT EXISTS idx_training_publications_program_locale
  ON training_publications (program_id, locale, published_at DESC);
