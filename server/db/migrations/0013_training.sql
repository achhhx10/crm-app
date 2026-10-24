-- 0013_training
--
-- ACADÉMIE DE FORMATION — domaine « formation » (parcours obligatoire N1).
--
-- Cette migration est ADDITIVE et idempotente :
--   * elle ne réécrit aucune table existante ;
--   * elle ne supprime aucune ligne ;
--   * elle ne prend aucun verrou long sur `users` (une seule lecture, puis
--     insertion des lignes de certification legacy) ;
--   * elle peut être rejouée telle quelle sans effet de bord.
--
-- RÈGLE DE BACKFILL — CERTIFICATIONS LEGACY (à lire avant de modifier)
-- --------------------------------------------------------------------
-- Au moment de l'application de cette migration, les comptes qui EXISTENT
-- déjà sont des agents en activité : ils phonaient avant l'existence de
-- l'académie. Les bloquer serait une régression métier.
--
--   => TOUS les comptes présents dans `users` au moment de la migration
--      reçoivent une certification `level = 'N1'`, `source = 'legacy'`,
--      `status = 'active'`, `expires_at = NULL` (PAS D'EXPIRATION),
--      `score = NULL` (aucune note n'a été mesurée), `granted_by = NULL`
--      (aucun administrateur n'a signé la ligne).
--
--   => Les comptes CRÉÉS APRÈS la migration n'ont AUCUNE certification :
--      ce sont exactement eux que le gate de phoning doit bloquer tant que
--      le parcours N1 n'est pas terminé.
--
-- Cette règle est appliquée par la seule insertion ci-dessous, protégée par
-- `WHERE NOT EXISTS` ET par une FRONTIÈRE DE DATE (l'instant de la première
-- application) : rejouer la migration ne crée pas de doublon, et ne certifie
-- jamais un compte né après la migration. Elle n'est volontairement PAS
-- reproduite par le service de contenu (`server/services/trainingContent.ts`) :
-- celui-ci ne génère JAMAIS de certification, il ne publie que des modules,
-- leçons, quiz et questions.
--
-- Le contenu pédagogique lui-même (7 modules, leçons, quiz, questions) n'est
-- PAS dans cette migration : il vit dans `server/services/trainingContent.ts`
-- et est appliqué par UPSERT sur la clé métier à chaque démarrage. C'est
-- volontaire — les migrations sont immuables (checksum vérifié par le runner),
-- le contenu, lui, doit pouvoir évoluer sans DDL.
--
-- Vocabulaires fermés (source unique : `server/db/schema/training.ts`) :
--   training_modules.language         IN ('fr','de')
--   training_lessons.kind             IN ('lesson','exercise','checklist')
--   training_*_progress.status        IN ('not_started','in_progress','completed')
--   training_certifications.level     IN ('N1','N2')
--   training_certifications.source    IN ('legacy','assessment','admin_override')
--   training_certifications.status    IN ('active','revoked','expired')
--   training_roleplays.status         IN ('draft','submitted','published')

-- ---------------------------------------------------------------------------
-- 1) Contenu du parcours
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS training_modules (
  id SERIAL PRIMARY KEY,
  key TEXT NOT NULL,
  title TEXT NOT NULL,
  objective TEXT NOT NULL,
  description TEXT,
  order_index INTEGER NOT NULL DEFAULT 0,
  duration_minutes INTEGER NOT NULL DEFAULT 0,
  language TEXT NOT NULL DEFAULT 'fr',
  content_version TEXT NOT NULL DEFAULT 'fr-v1',
  is_required BOOLEAN NOT NULL DEFAULT TRUE,
  is_published BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMP NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMP NOT NULL DEFAULT NOW(),
  CONSTRAINT training_modules_key_uq UNIQUE (key),
  CONSTRAINT training_modules_language_check CHECK (language IN ('fr', 'de')),
  CONSTRAINT training_modules_order_check CHECK (order_index >= 0),
  CONSTRAINT training_modules_duration_check CHECK (duration_minutes >= 0)
);

CREATE TABLE IF NOT EXISTS training_lessons (
  id SERIAL PRIMARY KEY,
  module_id INTEGER NOT NULL REFERENCES training_modules (id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'lesson',
  order_index INTEGER NOT NULL DEFAULT 0,
  duration_minutes INTEGER NOT NULL DEFAULT 0,
  is_published BOOLEAN NOT NULL DEFAULT TRUE,
  CONSTRAINT training_lessons_key_uq UNIQUE (key),
  CONSTRAINT training_lessons_kind_check CHECK (kind IN ('lesson', 'exercise', 'checklist')),
  CONSTRAINT training_lessons_order_check CHECK (order_index >= 0),
  CONSTRAINT training_lessons_duration_check CHECK (duration_minutes >= 0)
);

CREATE TABLE IF NOT EXISTS training_quizzes (
  id SERIAL PRIMARY KEY,
  module_id INTEGER NOT NULL REFERENCES training_modules (id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  title TEXT NOT NULL,
  passing_score INTEGER NOT NULL DEFAULT 80,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  is_published BOOLEAN NOT NULL DEFAULT TRUE,
  CONSTRAINT training_quizzes_key_uq UNIQUE (key),
  -- UN SEUL quiz par module : le parcours N1 compte 7 modules = 7 quiz.
  CONSTRAINT training_quizzes_module_uq UNIQUE (module_id),
  CONSTRAINT training_quizzes_passing_score_check CHECK (passing_score BETWEEN 0 AND 100),
  CONSTRAINT training_quizzes_max_attempts_check CHECK (max_attempts >= 0)
);

CREATE TABLE IF NOT EXISTS training_questions (
  id SERIAL PRIMARY KEY,
  quiz_id INTEGER NOT NULL REFERENCES training_quizzes (id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  prompt TEXT NOT NULL,
  options JSONB NOT NULL DEFAULT '[]'::jsonb,
  correct_index INTEGER NOT NULL DEFAULT 0,
  explanation TEXT NOT NULL,
  order_index INTEGER NOT NULL DEFAULT 0,
  CONSTRAINT training_questions_key_uq UNIQUE (key),
  CONSTRAINT training_questions_options_check CHECK (jsonb_typeof(options) = 'array'),
  CONSTRAINT training_questions_correct_index_check CHECK (correct_index >= 0),
  CONSTRAINT training_questions_order_check CHECK (order_index >= 0)
);

-- ---------------------------------------------------------------------------
-- 2) Parcours de l'agent
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS training_lesson_progress (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  lesson_id INTEGER NOT NULL REFERENCES training_lessons (id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'not_started',
  completed_at TIMESTAMP,
  last_seen_at TIMESTAMP NOT NULL DEFAULT NOW(),
  CONSTRAINT training_lesson_progress_user_lesson_uq UNIQUE (user_id, lesson_id),
  CONSTRAINT training_lesson_progress_status_check CHECK (
    status IN ('not_started', 'in_progress', 'completed')
  )
);

CREATE TABLE IF NOT EXISTS training_module_progress (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  module_id INTEGER NOT NULL REFERENCES training_modules (id) ON DELETE CASCADE,
  percent INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'not_started',
  completed_at TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT NOW(),
  CONSTRAINT training_module_progress_user_module_uq UNIQUE (user_id, module_id),
  CONSTRAINT training_module_progress_status_check CHECK (
    status IN ('not_started', 'in_progress', 'completed')
  ),
  CONSTRAINT training_module_progress_percent_check CHECK (percent BETWEEN 0 AND 100)
);

CREATE TABLE IF NOT EXISTS training_attempts (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  quiz_id INTEGER NOT NULL REFERENCES training_quizzes (id) ON DELETE CASCADE,
  score INTEGER NOT NULL,
  passed BOOLEAN NOT NULL,
  answers JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMP NOT NULL DEFAULT NOW(),
  CONSTRAINT training_attempts_score_check CHECK (score BETWEEN 0 AND 100),
  CONSTRAINT training_attempts_answers_check CHECK (jsonb_typeof(answers) = 'array')
);

CREATE TABLE IF NOT EXISTS training_roleplays (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  module_id INTEGER NOT NULL REFERENCES training_modules (id) ON DELETE CASCADE,
  scenario TEXT NOT NULL,
  script TEXT,
  status TEXT NOT NULL DEFAULT 'draft',
  score INTEGER,
  reviewer_user_id INTEGER REFERENCES users (id) ON DELETE SET NULL,
  feedback TEXT,
  created_at TIMESTAMP NOT NULL DEFAULT NOW(),
  reviewed_at TIMESTAMP,
  CONSTRAINT training_roleplays_status_check CHECK (status IN ('draft', 'submitted', 'published')),
  CONSTRAINT training_roleplays_score_check CHECK (score IS NULL OR score BETWEEN 0 AND 100)
);

-- ---------------------------------------------------------------------------
-- 3) Preuve : la certification
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS training_certifications (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  level TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'assessment',
  status TEXT NOT NULL DEFAULT 'active',
  score INTEGER,
  issued_at TIMESTAMP NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMP,
  granted_by INTEGER REFERENCES users (id) ON DELETE SET NULL,
  revoked_at TIMESTAMP,
  revoke_reason TEXT,
  content_version TEXT,
  CONSTRAINT training_certifications_level_check CHECK (level IN ('N1', 'N2')),
  CONSTRAINT training_certifications_source_check CHECK (
    source IN ('legacy', 'assessment', 'admin_override')
  ),
  CONSTRAINT training_certifications_status_check CHECK (status IN ('active', 'revoked', 'expired')),
  CONSTRAINT training_certifications_score_check CHECK (score IS NULL OR score BETWEEN 0 AND 100),
  -- Une révocation est TOUJOURS datée (traçabilité) — cf. règle du header.
  CONSTRAINT training_certifications_revoked_at_check CHECK (
    status <> 'revoked' OR revoked_at IS NOT NULL
  ),
  CONSTRAINT training_certifications_expiry_check CHECK (
    expires_at IS NULL OR issued_at IS NULL OR expires_at > issued_at
  )
);

-- ---------------------------------------------------------------------------
-- 4) Index de lecture
--
-- Les contraintes UNIQUE ci-dessus créent déjà leur index. On ajoute les
-- index de parcours (tableau de bord agent, console admin, gate).
-- ---------------------------------------------------------------------------

CREATE INDEX IF NOT EXISTS idx_training_modules_catalogue
  ON training_modules (language, is_published, order_index);

CREATE INDEX IF NOT EXISTS idx_training_lessons_module_order
  ON training_lessons (module_id, order_index);

CREATE INDEX IF NOT EXISTS idx_training_questions_quiz_order
  ON training_questions (quiz_id, order_index);

CREATE INDEX IF NOT EXISTS idx_training_lesson_progress_user_status
  ON training_lesson_progress (user_id, status);

CREATE INDEX IF NOT EXISTS idx_training_module_progress_user_status
  ON training_module_progress (user_id, status);

CREATE INDEX IF NOT EXISTS idx_training_attempts_user_quiz
  ON training_attempts (user_id, quiz_id, created_at);

CREATE INDEX IF NOT EXISTS idx_training_attempts_quiz
  ON training_attempts (quiz_id);

CREATE INDEX IF NOT EXISTS idx_training_roleplays_user_created
  ON training_roleplays (user_id, created_at);

CREATE INDEX IF NOT EXISTS idx_training_roleplays_module
  ON training_roleplays (module_id);

CREATE INDEX IF NOT EXISTS idx_training_roleplays_status
  ON training_roleplays (status);

CREATE INDEX IF NOT EXISTS idx_training_certifications_user_status
  ON training_certifications (user_id, status);

CREATE INDEX IF NOT EXISTS idx_training_certifications_level_status
  ON training_certifications (level, status);

CREATE INDEX IF NOT EXISTS idx_training_certifications_expiry
  ON training_certifications (expires_at);

-- ---------------------------------------------------------------------------
-- 5) BACKFILL — certifications LEGACY des comptes déjà existants
--
-- Voir la règle complète dans l'en-tête du fichier. En résumé :
--   * les comptes EXISTANTS au moment de la migration sont certifiés N1
--     (source 'legacy', status 'active', sans expiration, sans note) ;
--   * les comptes créés APRÈS la migration n'ont aucune certification et
--     restent donc bloqués par le gate jusqu'à la fin du parcours.
--
-- `WHERE NOT EXISTS` rend l'insertion idempotente : rejouer la migration ne
-- crée pas de seconde certification pour le même compte.
--
-- DEUXIÈME GARDIEN — LA FRONTIÈRE (`boundary`) :
--   elle vaut l'instant de la PREMIÈRE application de la migration,
--   reconstitué depuis `issued_at` des certifications legacy déjà présentes
--   (et NOW() s'il n'y en a pas encore). Seuls les comptes dont
--   `users.created_at` est antérieur à cette frontière sont certifiés.
--   Conséquence : même si le fichier est ré-exécuté manuellement plus tard,
--   un agent créé APRÈS la migration n'est JAMAIS certifié legacy — il reste
--   bloqué par le gate, exactement comme la règle l'exige.
-- ---------------------------------------------------------------------------

INSERT INTO training_certifications (
  user_id, level, source, status, score, issued_at, expires_at, content_version
)
WITH boundary AS (
  SELECT COALESCE(MIN(issued_at), NOW()) AS ts
  FROM training_certifications
  WHERE level = 'N1' AND source = 'legacy'
)
SELECT
  u.id,
  'N1',
  'legacy',
  'active',
  NULL,
  b.ts,
  NULL,
  'legacy-n1-v1'
FROM users u
CROSS JOIN boundary b
WHERE COALESCE(u.created_at, b.ts) <= b.ts
  AND NOT EXISTS (
    SELECT 1
    FROM training_certifications c
    WHERE c.user_id = u.id
      AND c.level = 'N1'
      AND c.source = 'legacy'
  );
