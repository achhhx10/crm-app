/**
 * DOMAINE FORMATION — Académie interne (certification N1).
 *
 * Le parcours de formation est OBLIGATOIRE pour phoner. Il est construit sur
 * le script de coaching `Coaching_Phoning.pdf` (ouverture, cas, objections,
 * closing) complété par ce que le script ne couvre pas : préparation,
 * découverte/qualification, conformité, suivi, exercices et évaluation.
 *
 * Le domaine est découpé en trois couches, du contenu vers la preuve :
 *
 *   1. CONTENU   — training_modules / training_lessons / training_quizzes /
 *                  training_questions. Ce sont des LIGNÉES DE CONTENU, pas des
 *                  données d'utilisateur : elles sont versionnées
 *                  (`content_version`) et réappliquées par UPSERT sur une clé
 *                  métier stable (`key`), jamais réinsérées à chaque appel.
 *   2. PARCOURS  — training_lesson_progress / training_module_progress /
 *                  training_attempts / training_roleplays. Ce sont les données
 *                  PERSONNELLES de l'agent : elles suivent le compte.
 *   3. PREUVE    — training_certifications. C'est la preuve opposable : qui,
 *                  quel niveau, sur quelle version de contenu, et pourquoi a-t-
 *                  elle été révoquée.
 *
 * RÈGLE DE SUPPRESSION : le contenu suit son module en CASCADE (un module
 * supprimé ne laisse pas de leçons orphelines), mais la progression et la
 * certification d'un agent sont des données PERSONNELLES : elles disparaissent
 * avec le compte, comme `training_attempts`. Les références à un tiers
 * (`reviewer_user_id`, `granted_by`) sont en SET NULL : la trace reste lisible
 * même si l'administrateur qui a validé ou granted la ligne est purgé.
 *
 * VOCABULAIRES FERMÉS : les listes ci-dessous sont la source unique,partagées
 * entre le schéma Drizzle, les contraintes CHECK de la migration 0013 et les
 * services (API, gate). Une valeur hors liste est refusée par la base.
 */
import { sql } from 'drizzle-orm';
import {
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  serial,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import { users } from './users';

/**
 * Langues disponibles du contenu.
 *
 * V2 = FRANÇAIS UNIQUEMENT. L'allemand est listé pour que la migration
 * d'une future version DE soit une évolution du contenu (un nouveau
 * `content_version` + des lignes `language = 'de'`), pas une évolution du
 * schéma.
 */
export const TRAINING_LANGUAGES = ['fr', 'de'] as const;
export type TrainingLanguage = (typeof TRAINING_LANGUAGES)[number];

/**
 * Nature d'un bloc pédagogique.
 *
 * - `lesson`    : un contenu d'apprentissage (méthode, principes, scripts).
 * - `exercise`  : une mise en pratique chiffrée et vérifiable.
 * - `checklist` : la grille d'auto-contrôle à passer avant de décrocher.
 */
export const TRAINING_LESSON_KINDS = ['lesson', 'exercise', 'checklist'] as const;
export type TrainingLessonKind = (typeof TRAINING_LESSON_KINDS)[number];

/** Cycle de vie d'une progression (leçon ou module). */
export const TRAINING_PROGRESS_STATUSES = ['not_started', 'in_progress', 'completed'] as const;
export type TrainingProgressStatus = (typeof TRAINING_PROGRESS_STATUSES)[number];

/** Niveaux de certification. N1 = lot V2. N2 = réservé (parcours confirmé). */
export const TRAINING_CERTIFICATION_LEVELS = ['N1', 'N2'] as const;
export type TrainingCertificationLevel = (typeof TRAINING_CERTIFICATION_LEVELS)[number];

/**
 * Origine d'une certification.
 *
 * - `legacy`         : reprise des agents déjà en activité (backfill 0013).
 * - `assessment`     : obtenue par le parcours (quiz + jeux de rôle).
 * - `admin_override` : décision d'un administrateur (exception, dérogation).
 */
export const TRAINING_CERTIFICATION_SOURCES = ['legacy', 'assessment', 'admin_override'] as const;
export type TrainingCertificationSource = (typeof TRAINING_CERTIFICATION_SOURCES)[number];

/** Cycle de vie d'une certification. */
export const TRAINING_CERTIFICATION_STATUSES = ['active', 'revoked', 'expired'] as const;
export type TrainingCertificationStatus = (typeof TRAINING_CERTIFICATION_STATUSES)[number];

/** Cycle de vie d'un jeu de rôle (auto-évaluation puis relecture admin). */
export const TRAINING_ROLEPLAY_STATUSES = ['draft', 'submitted', 'published'] as const;
export type TrainingRoleplayStatus = (typeof TRAINING_ROLEPLAY_STATUSES)[number];

/* ------------------------------------------------------------------------- */
/* FORMATION V2 — vocabulaires multi-locale                                   */
/* ------------------------------------------------------------------------- */

/** Locales du pack. `fr` reste accepté pour le programme historique. */
export const TRAINING_LOCALES = ['fr', 'fr-FR', 'fr-CH', 'de-DE'] as const;
export type TrainingLocale = (typeof TRAINING_LOCALES)[number];

/** Marchés commerciaux. */
export const TRAINING_MARKETS = ['CH', 'FR', 'DE'] as const;
export type TrainingMarket = (typeof TRAINING_MARKETS)[number];

/** Cycle de vie d'un programme éditorial. */
export const TRAINING_PROGRAM_STATUSES = ['draft', 'review', 'published', 'archived'] as const;
export type TrainingProgramStatus = (typeof TRAINING_PROGRAM_STATUSES)[number];

/** Un quiz est soit l'évaluation d'un module, soit un examen final. */
export const TRAINING_QUIZ_KINDS = ['module', 'final'] as const;
export type TrainingQuizKind = (typeof TRAINING_QUIZ_KINDS)[number];

/** Variantes d'examen final. */
export const TRAINING_EXAM_VARIANTS = ['A', 'B'] as const;
export type TrainingExamVariant = (typeof TRAINING_EXAM_VARIANTS)[number];

/**
 * Nature d'une évaluation.
 *
 * `quiz` = QCM de module, `final` = examen final A/B, les trois autres sont
 * des productions humaines relues (réponse ouverte, cas décisionnel,
 * simulation).
 */
export const TRAINING_ASSESSMENT_TYPES = [
  'quiz',
  'open',
  'decision',
  'simulation',
  'final',
] as const;
export type TrainingAssessmentType = (typeof TRAINING_ASSESSMENT_TYPES)[number];

/** État d'un élément dans la file de revue humaine. */
export const TRAINING_REVIEW_STATUSES = ['pending', 'approved', 'rejected'] as const;
export type TrainingReviewStatus = (typeof TRAINING_REVIEW_STATUSES)[number];

/** État d'une approbation marché. */
export const TRAINING_MARKET_APPROVAL_STATUSES = [
  'needs_review',
  'approved',
  'rejected',
] as const;
export type TrainingMarketApprovalStatus = (typeof TRAINING_MARKET_APPROVAL_STATUSES)[number];

/** État d'une qualification linguistique d'agent. */
export const TRAINING_LANGUAGE_QUALIFICATION_STATUSES = [
  'pending',
  'qualified',
  'revoked',
] as const;
export type TrainingLanguageQualificationStatus =
  (typeof TRAINING_LANGUAGE_QUALIFICATION_STATUSES)[number];

/** Capacités CRM qu'une compétence du pack peut débloquer. */
export const TRAINING_CAPABILITIES = [
  'call',
  'book_meeting',
  'close_deal',
  'view_amounts',
] as const;
export type TrainingCapability = (typeof TRAINING_CAPABILITIES)[number];

/** Réponse d'un agent à une question de quiz. */
export interface TrainingAttemptAnswer {
  /** Clé stable de la question (`training_questions.key`). */
  questionKey: string;
  /** Index de l'option choisie dans `options`. -1 = aucune réponse. */
  selectedIndex: number;
  /** Vrai si la réponse est celle attendue. */
  correct: boolean;
}

/**
 * PROGRAMME — l'unité de publication multi-locale (Formation V2).
 *
 * Un programme porte UNE locale (`fr-FR`, `fr-CH`, `de-DE`), une version de
 * contenu et un état de publication. `UNIQUE (key, locale)` permet de faire
 * coexister la même clé éditoriale (`crm-n1`) sur plusieurs locales sans
 * dupliquer l'identité métier. Le programme historique créé par 0029 porte
 * `key = 'crm-n1'`, `locale = 'fr'`, `version = 'fr-v1'`.
 *
 * `source_manifest` est un JSONB de traçabilité (chemins de sources,
 * checksums, outil de génération) : il n'est jamais interprété par l'API.
 */
export const trainingPrograms = pgTable(
  'training_programs',
  {
    id: serial('id').primaryKey(),
    /** Clé métier éditoriale, stable entre versions. */
    key: text('key').notNull(),
    title: text('title').notNull(),
    /** Version de contenu (`fr-v1`, `fr-FR-v2`…). */
    version: text('version').notNull(),
    /** fr | fr-FR | fr-CH | de-DE */
    locale: text('locale').notNull(),
    /** CH | FR | DE | NULL (non décidé). */
    market: text('market'),
    /** draft | review | published | archived */
    status: text('status').default('draft').notNull(),
    sourceManifest: jsonb('source_manifest').$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (table) => ({
    keyLocale: uniqueIndex('training_programs_key_locale_uq').on(table.key, table.locale),
    localeStatus: index('idx_training_programs_locale_status').on(table.locale, table.status),
  }),
);

/**
 * MODULE DE FORMATION — l'unité du parcours.
 *
 * `key` est la clé MÉTIER stable (`m1-preparation`, `m2-ouverture`…) : c'est la
 * cible de l'upsert du contenu. Depuis la V2, elle est unique PAR PROGRAMME
 * (`UNIQUE (program_id, key)`) et non plus globalement : le même module doit
 * pouvoir exister en fr-FR, fr-CH et de-DE.
 *
 * `content_version` est la version du contenu (ex. `fr-v1`). Elle est
 * recopiée dans `training_certifications.content_version` : une certification
 * dit ALWAYS sur quel contenu la personne a été évaluée. Un contenu révisé
 * ne ré-open pas silencieusement une certification.
 */
export const trainingModules = pgTable(
  'training_modules',
  {
    id: serial('id').primaryKey(),
    programId: integer('program_id')
      .notNull()
      .references(() => trainingPrograms.id, { onDelete: 'cascade' }),
    /** Clé métier stable — cible de l'upsert du contenu. */
    key: text('key').notNull(),
    title: text('title').notNull(),
    /** Ce que l'agent doit être capable de faire à la fin du module. */
    objective: text('objective').notNull(),
    description: text('description'),
    /** Ordre d'affichage du parcours (1 = premier module). */
    orderIndex: integer('order_index').default(0).notNull(),
    /** Charge indicative, en minutes. */
    durationMinutes: integer('duration_minutes').default(0).notNull(),
    language: text('language').default('fr').notNull(),
    /** Locale commerciale du module (fr | fr-FR | fr-CH | de-DE). */
    locale: text('locale').default('fr').notNull(),
    contentVersion: text('content_version').default('fr-v1').notNull(),
    /** Compétences du pack couvertes par ce module (clés de competency map). */
    competencies: jsonb('competencies').$type<string[]>().notNull().default([]),
    /** Chemin de la source éditoriale (traçabilité, jamais exposé). */
    sourcePath: text('source_path'),
    /** Checksum de la source, pour détecter une dérive de contenu. */
    checksum: text('checksum'),
    /** Un module requis conditionne la certification N1. */
    isRequired: boolean('is_required').default(true).notNull(),
    isPublished: boolean('is_published').default(true).notNull(),
    /** Archivage éditorial : le module reste lisible mais sort du catalogue. */
    isArchived: boolean('is_archived').default(false).notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (table) => ({
    programKey: uniqueIndex('training_modules_program_key_uq').on(table.programId, table.key),
    catalogue: index('idx_training_modules_catalogue').on(
      table.language,
      table.isPublished,
      table.orderIndex,
    ),
    programOrder: index('idx_training_modules_program_order').on(
      table.programId,
      table.orderIndex,
    ),
  }),
);

/**
 * LEÇON / EXERCICE / CHECKLIST — le contenu d'un module.
 *
 * `key` est globale et préfixée par le module (`m2-lecon-02-cas-satisfait`) :
 * elle est stable dans le temps, ce qui permet à l'upsert de mettre à jour le
 * texte sans dupliquer la ligne, et à un agent déjà engagé de retrouver son
 * parcours même si le module est réordonné.
 *
 * `kind` distingue les trois usages : le contenu (`lesson`), la mise en
 * pratique (`exercise`) et la grille d'auto-contrôle (`checklist`).
 */
export const trainingLessons = pgTable(
  'training_lessons',
  {
    id: serial('id').primaryKey(),
    moduleId: integer('module_id')
      .notNull()
      .references(() => trainingModules.id, { onDelete: 'cascade' }),
    /**
     * Programme dénormalisé : indispensable pour que l'unicité de `key` soit
     * portée par le programme sans jointure sur `training_modules`.
     */
    programId: integer('program_id')
      .notNull()
      .references(() => trainingPrograms.id, { onDelete: 'cascade' }),
    /** Clé métier stable — cible de l'upsert du contenu. */
    key: text('key').notNull(),
    title: text('title').notNull(),
    body: text('body').notNull(),
    kind: text('kind').default('lesson').notNull(),
    orderIndex: integer('order_index').default(0).notNull(),
    durationMinutes: integer('duration_minutes').default(0).notNull(),
    isPublished: boolean('is_published').default(true).notNull(),
    /** Chemin et checksum de la source éditoriale (traçabilité). */
    sourcePath: text('source_path'),
    checksum: text('checksum'),
  },
  (table) => ({
    programKey: uniqueIndex('training_lessons_program_key_uq').on(table.programId, table.key),
    moduleOrder: index('idx_training_lessons_module_order').on(table.moduleId, table.orderIndex),
    programOrder: index('idx_training_lessons_program_order').on(
      table.programId,
      table.orderIndex,
    ),
  }),
);

/**
 * QUIZ — évaluation d'un module OU examen final.
 *
 * V2 :
 *   * `kind = 'module'` : `module_id` est NOT NULL, `variant` NULL, et un
 *     index UNIQUE PARTIEL garantit UN SEUL quiz par module et par programme ;
 *   * `kind = 'final'` : `module_id` est NULL, `variant` vaut 'A' ou 'B'.
 *
 * `draw_count` est le nombre de questions tirées à chaque passation (banque
 * de 10 → tirage de 5 par défaut). `duration_minutes` borne la passation ;
 * 0 = pas de limite.
 *
 * `passing_score` est un pourcentage (0-100) ; `max_attempts` borne le
 * nombre de tentatives avant blocage (0 = illimité).
 */
export const trainingQuizzes = pgTable(
  'training_quizzes',
  {
    id: serial('id').primaryKey(),
    /** NULL pour un examen final (FINAL-A / FINAL-B). */
    moduleId: integer('module_id').references(() => trainingModules.id, {
      onDelete: 'cascade',
    }),
    programId: integer('program_id')
      .notNull()
      .references(() => trainingPrograms.id, { onDelete: 'cascade' }),
    /** Clé métier stable — cible de l'upsert du contenu. */
    key: text('key').notNull(),
    title: text('title').notNull(),
    /** module | final */
    kind: text('kind').default('module').notNull(),
    /** A | B | NULL */
    variant: text('variant'),
    /** Score minimal (pourcentage) pour valider le quiz. */
    passingScore: integer('passing_score').default(80).notNull(),
    /** Nombre maximal de tentatives. 0 = illimité. */
    maxAttempts: integer('max_attempts').default(3).notNull(),
    /** Nombre de questions tirées dans la banque. */
    drawCount: integer('draw_count').default(5).notNull(),
    /** Durée maximale de la passation, en minutes. 0 = illimité. */
    durationMinutes: integer('duration_minutes').default(0).notNull(),
    isPublished: boolean('is_published').default(true).notNull(),
  },
  (table) => ({
    programKey: uniqueIndex('training_quizzes_program_key_uq').on(table.programId, table.key),
    // Un seul quiz de module par module (les examens finaux ont module_id NULL).
    programModule: uniqueIndex('training_quizzes_program_module_uq')
      .on(table.programId, table.moduleId)
      .where(sql`${table.moduleId} IS NOT NULL`),
    // Un seul FINAL-A et un seul FINAL-B par programme.
    programFinalVariant: uniqueIndex('training_quizzes_program_final_variant_uq')
      .on(table.programId, table.variant)
      .where(sql`${table.kind} = 'final' AND ${table.variant} IS NOT NULL`),
    programKind: index('idx_training_quizzes_program_kind').on(table.programId, table.kind),
  }),
);

/**
 * QUESTION — une question de quiz.
 *
 * `options` est un tableau JSON (liste de propositions). `correct_index` est
 * l'index de la bonne réponse DANS ce tableau : il est stocké hors du JSON
 * pour pouvoir être indexé/contrôlé par une contrainte SQL.
 *
 * `explanation` n'est JAMAIS renvoyée à l'agent pendant la passation : elle
 * sert au débriefing et à la consolidation (c'est ce qui fait la pédagogie,
 * pas la note).
 */
export const trainingQuestions = pgTable(
  'training_questions',
  {
    id: serial('id').primaryKey(),
    quizId: integer('quiz_id')
      .notNull()
      .references(() => trainingQuizzes.id, { onDelete: 'cascade' }),
    programId: integer('program_id')
      .notNull()
      .references(() => trainingPrograms.id, { onDelete: 'cascade' }),
    /** Clé métier stable — cible de l'upsert du contenu. */
    key: text('key').notNull(),
    prompt: text('prompt').notNull(),
    options: jsonb('options').$type<string[]>().notNull().default([]),
    correctIndex: integer('correct_index').default(0).notNull(),
    explanation: text('explanation').notNull(),
    orderIndex: integer('order_index').default(0).notNull(),
  },
  (table) => ({
    programKey: uniqueIndex('training_questions_program_key_uq').on(table.programId, table.key),
    quizOrder: index('idx_training_questions_quiz_order').on(table.quizId, table.orderIndex),
    programOrder: index('idx_training_questions_program_order').on(
      table.programId,
      table.orderIndex,
    ),
  }),
);

/**
 * PROGRESSION LEÇON — où en est l'agent sur une leçon précise.
 *
 * `last_seen_at` sert à la reprise de session (« reprendre où j'en étais »)
 * et au tableau de bord de l'encadrant.
 */
export const trainingLessonProgress = pgTable(
  'training_lesson_progress',
  {
    id: serial('id').primaryKey(),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    lessonId: integer('lesson_id')
      .notNull()
      .references(() => trainingLessons.id, { onDelete: 'cascade' }),
    status: text('status').default('not_started').notNull(),
    completedAt: timestamp('completed_at'),
    lastSeenAt: timestamp('last_seen_at').defaultNow().notNull(),
  },
  (table) => ({
    userLesson: uniqueIndex('training_lesson_progress_user_lesson_uq').on(
      table.userId,
      table.lessonId,
    ),
    userStatus: index('idx_training_lesson_progress_user_status').on(table.userId, table.status),
  }),
);

/**
 * PROGRESSION MODULE — avancement consolidé sur un module.
 *
 * `percent` est un pourcentage (0-100) recalculé par le service à partir des
 * leçons terminées. `updated_at` est l'horloge de reprise.
 */
export const trainingModuleProgress = pgTable(
  'training_module_progress',
  {
    id: serial('id').primaryKey(),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    moduleId: integer('module_id')
      .notNull()
      .references(() => trainingModules.id, { onDelete: 'cascade' }),
    percent: integer('percent').default(0).notNull(),
    status: text('status').default('not_started').notNull(),
    completedAt: timestamp('completed_at'),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (table) => ({
    userModule: uniqueIndex('training_module_progress_user_module_uq').on(
      table.userId,
      table.moduleId,
    ),
    userStatus: index('idx_training_module_progress_user_status').on(table.userId, table.status),
  }),
);

/**
 * TENTATIVE D'ÉVALUATION — l'historique des passations.
 *
 * V2 : une tentative ne porte plus seulement sur un QCM. `assessment_type`
 * distingue quiz de module, examen final, réponse ouverte, cas décisionnel et
 * simulation. `quiz_id` est NULL pour les trois derniers ; `assessment_id`
 * référence alors l'élément évalué (pas de FK polymorphique possible).
 *
 * `answers` conserve le détail question par question (clé, option choisie,
 * justesse) : c'est ce qui permet à l'encadrant de relire un échec au lieu
 * deviner, et à l'agent de comprendre son erreur.
 *
 * `rubric_scores` porte la notation par critère d'une production humaine ;
 * `reviewer_id` / `reviewed_at` figent qui a relu et quand.
 */
export const trainingAttempts = pgTable(
  'training_attempts',
  {
    id: serial('id').primaryKey(),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** NULL pour open / decision / simulation (cf. assessment_id). */
    quizId: integer('quiz_id').references(() => trainingQuizzes.id, { onDelete: 'cascade' }),
    /** quiz | open | decision | simulation | final */
    assessmentType: text('assessment_type').default('quiz').notNull(),
    /** Identifiant de l'élément évalué (open answer, cas, simulation). */
    assessmentId: integer('assessment_id'),
    /** A | B | NULL (examens finaux). */
    variant: text('variant'),
    /** Score obtenu, en pourcentage (0-100). */
    score: integer('score').notNull(),
    passed: boolean('passed').notNull(),
    answers: jsonb('answers').$type<TrainingAttemptAnswer[]>().notNull().default([]),
    /** Notation par critère : { "ouverture": 4, "objections": 3, ... }. */
    rubricScores: jsonb('rubric_scores').$type<Record<string, number>>().notNull().default({}),
    reviewerId: integer('reviewer_id').references(() => users.id, { onDelete: 'set null' }),
    reviewedAt: timestamp('reviewed_at'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => ({
    userQuiz: index('idx_training_attempts_user_quiz').on(table.userId, table.quizId, table.createdAt),
    quiz: index('idx_training_attempts_quiz').on(table.quizId),
    userTypeCreated: index('idx_training_attempts_user_type_created').on(
      table.userId,
      table.assessmentType,
      table.createdAt,
    ),
    typeAssessment: index('idx_training_attempts_type_assessment').on(
      table.assessmentType,
      table.assessmentId,
    ),
  }),
);

/**
 * JEU DE RÔLE — la mise en situation parlée.
 *
 * `scenario` décrit la situation (rôle, contexte, objectif) ; `script` porte
 * ce que l'agent a écrit ou dit. Le statut suit le cycle
 * draft → submitted → published : `published` signifie que la relecture a
 * été faite et le retour diffusable.
 */
export const trainingRoleplays = pgTable(
  'training_roleplays',
  {
    id: serial('id').primaryKey(),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    moduleId: integer('module_id')
      .notNull()
      .references(() => trainingModules.id, { onDelete: 'cascade' }),
    scenario: text('scenario').notNull(),
    script: text('script'),
    status: text('status').default('draft').notNull(),
    /** Note de l'évaluateur, en pourcentage (0-100). */
    score: integer('score'),
    reviewerUserId: integer('reviewer_user_id').references(() => users.id, { onDelete: 'set null' }),
    feedback: text('feedback'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    reviewedAt: timestamp('reviewed_at'),
  },
  (table) => ({
    userCreated: index('idx_training_roleplays_user_created').on(table.userId, table.createdAt),
    module: index('idx_training_roleplays_module').on(table.moduleId),
    status: index('idx_training_roleplays_status').on(table.status),
  }),
);

/**
 * CERTIFICATION — la preuve opposable.
 *
 * `source` dit COMMENT la certification a été obtenue :
 *   - `legacy`         : agent déjà en activité au moment de la migration
 *                        0013 (aucun parcours n'existait) ;
 *   - `assessment`     : parcours validé (quiz + jeu de rôle) ;
 *   - `admin_override` : décision d'un administrateur.
 *
 * `status` + `revoked_at` + `revoke_reason` forment le circuit de révocation :
 * une révocation est TOUJOURS datée et motivée (contrainte SQL). `expires_at`
 * NULL = pas d'expiration (certification legacy et N1 sans échéance en V2).
 *
 * `content_version` fige la version du contenu sur laquelle la personne a été
 * évaluée : sans elle, on ne sait pas ce qui a été validé.
 */
export const trainingCertifications = pgTable(
  'training_certifications',
  {
    id: serial('id').primaryKey(),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** Niveau certifié (N1 en V2). */
    level: text('level').notNull(),
    /** legacy | assessment | admin_override */
    source: text('source').default('assessment').notNull(),
    /** active | revoked | expired */
    status: text('status').default('active').notNull(),
    /** Score de l'évaluation, en pourcentage (0-100). NULL si non noté. */
    score: integer('score'),
    issuedAt: timestamp('issued_at').defaultNow().notNull(),
    /** NULL = pas d'expiration. */
    expiresAt: timestamp('expires_at'),
    /** Administrateur ayant accordé la certification (NULL si auto-évaluée). */
    grantedBy: integer('granted_by').references(() => users.id, { onDelete: 'set null' }),
    revokedAt: timestamp('revoked_at'),
    revokeReason: text('revoke_reason'),
    /** Version du contenu de formation sur laquelle la certification porte. */
    contentVersion: text('content_version'),
    /**
     * CAPACITÉS COUVERTES par cette certification.
     *
     * Une certification N1 n'est plus binaire : `call`, `book_meeting`,
     * `close_deal`, `view_amounts`. Une liste vide est une certification sans
     * effet ; une liste complète vaut certification complète. Les lignes
     * antérieures à la migration 0017 reçoivent la liste complète.
     */
    capabilities: jsonb('capabilities').$type<string[]>().notNull().default(['call', 'book_meeting', 'close_deal', 'view_amounts']),
  },
  (table) => ({
    userStatus: index('idx_training_certifications_user_status').on(table.userId, table.status),
    levelStatus: index('idx_training_certifications_level_status').on(table.level, table.status),
    expiry: index('idx_training_certifications_expiry').on(table.expiresAt),
  }),
);

/**
 * RÉPONSE OUVERTE — production rédigée de l'agent (30 par locale).
 *
 * Le corrigé et le barème ne vivent PAS ici : ils sont dans
 * `training_scoring_keys`, table server-only. Cette table ne porte que
 * l'énoncé publiable et la note maximale.
 *
 * La clé est unique PAR MODULE : le module est déjà rattaché à un programme,
 * ce qui suffit à garantir l'unicité multi-locale sans dénormaliser
 * `program_id` une seconde fois.
 */
export const trainingOpenAnswers = pgTable(
  'training_open_answers',
  {
    id: serial('id').primaryKey(),
    moduleId: integer('module_id')
      .notNull()
      .references(() => trainingModules.id, { onDelete: 'cascade' }),
    key: text('key').notNull(),
    prompt: text('prompt').notNull(),
    maxScore: integer('max_score').default(10).notNull(),
    orderIndex: integer('order_index').default(0).notNull(),
    isPublished: boolean('is_published').default(true).notNull(),
  },
  (table) => ({
    moduleKey: uniqueIndex('training_open_answers_module_key_uq').on(table.moduleId, table.key),
    moduleOrder: index('idx_training_open_answers_module_order').on(
      table.moduleId,
      table.orderIndex,
    ),
  }),
);

/**
 * CAS DÉCISIONNEL — situation + options + bonne décision (24 par locale).
 *
 * `correct_index` et `rationale` sont des CORRIGÉS : ils ne doivent pas être
 * exposés par les routes agent avant la réponse. L'API ne renvoie que
 * `context`, `options` et l'ordre.
 */
export const trainingDecisionCases = pgTable(
  'training_decision_cases',
  {
    id: serial('id').primaryKey(),
    moduleId: integer('module_id')
      .notNull()
      .references(() => trainingModules.id, { onDelete: 'cascade' }),
    key: text('key').notNull(),
    context: text('context').notNull(),
    options: jsonb('options').$type<string[]>().notNull().default([]),
    correctIndex: integer('correct_index').default(0).notNull(),
    rationale: text('rationale').notNull(),
    orderIndex: integer('order_index').default(0).notNull(),
    isPublished: boolean('is_published').default(true).notNull(),
  },
  (table) => ({
    moduleKey: uniqueIndex('training_decision_cases_module_key_uq').on(table.moduleId, table.key),
    moduleOrder: index('idx_training_decision_cases_module_order').on(
      table.moduleId,
      table.orderIndex,
    ),
  }),
);

/**
 * SIMULATION — mise en situation évaluée (12 par locale).
 *
 * Le scénario est publiable ; la grille de notation détaillée vit dans
 * `training_scoring_keys` (server-only).
 */
export const trainingSimulations = pgTable(
  'training_simulations',
  {
    id: serial('id').primaryKey(),
    moduleId: integer('module_id')
      .notNull()
      .references(() => trainingModules.id, { onDelete: 'cascade' }),
    key: text('key').notNull(),
    title: text('title').notNull(),
    scenario: text('scenario').notNull(),
    maxScore: integer('max_score').default(20).notNull(),
    orderIndex: integer('order_index').default(0).notNull(),
    isPublished: boolean('is_published').default(true).notNull(),
  },
  (table) => ({
    moduleKey: uniqueIndex('training_simulations_module_key_uq').on(table.moduleId, table.key),
    moduleOrder: index('idx_training_simulations_module_order').on(
      table.moduleId,
      table.orderIndex,
    ),
  }),
);

/**
 * VARIANTE D'EXAMEN FINAL — FINAL-A / FINAL-B par programme.
 *
 * `composition` décrit le tirage (nombre de questions par module, seuils,
 * pondérations). Un seul A et un seul B par programme (UNIQUE).
 */
export const trainingExamVariants = pgTable(
  'training_exam_variants',
  {
    id: serial('id').primaryKey(),
    programId: integer('program_id')
      .notNull()
      .references(() => trainingPrograms.id, { onDelete: 'cascade' }),
    key: text('key').notNull(),
    variant: text('variant').notNull(),
    title: text('title').notNull(),
    passingScore: integer('passing_score').default(80).notNull(),
    composition: jsonb('composition').$type<Record<string, unknown>>().notNull().default({}),
    isPublished: boolean('is_published').default(true).notNull(),
  },
  (table) => ({
    programKey: uniqueIndex('training_exam_variants_program_key_uq').on(
      table.programId,
      table.key,
    ),
    programVariant: uniqueIndex('training_exam_variants_program_variant_uq').on(
      table.programId,
      table.variant,
    ),
    programVariantPublished: index('idx_training_exam_variants_program').on(
      table.programId,
      table.variant,
      table.isPublished,
    ),
  }),
);

/**
 * CLÉ DE CORRECTION — SERVER-ONLY.
 *
 * `payload` contient le corrigé complet (bonne option, barème, tolérances).
 * Cette table n'est JAMAIS lue par une route agent : les services doivent
 * l'utiliser côté serveur uniquement. Aucune FK polymorphique : `assessment_id`
 * pointe vers la table indiquée par `assessment_type`.
 */
export const trainingScoringKeys = pgTable(
  'training_scoring_keys',
  {
    id: serial('id').primaryKey(),
    assessmentType: text('assessment_type').notNull(),
    assessmentId: integer('assessment_id').notNull(),
    payload: jsonb('payload').$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => ({
    assessment: uniqueIndex('training_scoring_keys_assessment_uq').on(
      table.assessmentType,
      table.assessmentId,
    ),
    assessmentType: index('idx_training_scoring_keys_type').on(table.assessmentType),
  }),
);

/**
 * FILE DE REVUE HUMAINE — ce qui attend une décision d'encadrant.
 *
 * `item_type` + `item_ref` désignent l'élément à relire (clé métier ou id).
 * `status = pending` n'exige pas de date de décision ; `approved` et
 * `rejected` l'exigent (contrainte SQL).
 */
export const trainingReviewQueue = pgTable(
  'training_review_queue',
  {
    id: serial('id').primaryKey(),
    programId: integer('program_id')
      .notNull()
      .references(() => trainingPrograms.id, { onDelete: 'cascade' }),
    itemType: text('item_type').notNull(),
    itemRef: text('item_ref').notNull(),
    status: text('status').default('pending').notNull(),
    reviewerId: integer('reviewer_id').references(() => users.id, { onDelete: 'set null' }),
    decisionNotes: text('decision_notes'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    decidedAt: timestamp('decided_at'),
  },
  (table) => ({
    programStatus: index('idx_training_review_queue_program_status').on(
      table.programId,
      table.status,
      table.createdAt,
    ),
    statusCreated: index('idx_training_review_queue_status_created').on(
      table.status,
      table.createdAt,
    ),
  }),
);

/**
 * APPROBATION MARCHÉ — preuve qu'une locale est publiable sur un marché.
 *
 * `UNIQUE (market, locale)` : une seule décision courante par couple. Les
 * décisions antérieures sont conservées dans `training_publications` et
 * l'historique d'audit, pas en dupliquant cette table.
 */
export const trainingMarketApprovals = pgTable(
  'training_market_approvals',
  {
    id: serial('id').primaryKey(),
    market: text('market').notNull(),
    locale: text('locale').notNull(),
    status: text('status').default('needs_review').notNull(),
    approvedBy: integer('approved_by').references(() => users.id, { onDelete: 'set null' }),
    approvedAt: timestamp('approved_at'),
    evidence: text('evidence'),
    notes: text('notes'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => ({
    marketLocale: uniqueIndex('training_market_approvals_market_locale_uq').on(
      table.market,
      table.locale,
    ),
    status: index('idx_training_market_approvals_status').on(table.status),
  }),
);

/**
 * APPROBATION AGENT — un agent nommément autorisé sur un programme.
 *
 * `UNIQUE (user_id, program_id)`. `approved_by` est en SET NULL : la trace
 * survit à la purge du compte administrateur.
 */
export const trainingAgentApprovals = pgTable(
  'training_agent_approvals',
  {
    id: serial('id').primaryKey(),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    programId: integer('program_id')
      .notNull()
      .references(() => trainingPrograms.id, { onDelete: 'cascade' }),
    approvedBy: integer('approved_by').references(() => users.id, { onDelete: 'set null' }),
    approvedAt: timestamp('approved_at').defaultNow().notNull(),
    notes: text('notes'),
  },
  (table) => ({
    userProgram: uniqueIndex('training_agent_approvals_user_program_uq').on(
      table.userId,
      table.programId,
    ),
    program: index('idx_training_agent_approvals_program').on(table.programId),
  }),
);

/**
 * QUALIFICATION LINGUISTIQUE — un agent est-il autorisé à former dans cette
 * locale ? `UNIQUE (user_id, locale)`.
 */
export const trainingLanguageQualifications = pgTable(
  'training_language_qualifications',
  {
    id: serial('id').primaryKey(),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    locale: text('locale').notNull(),
    status: text('status').default('pending').notNull(),
    qualifiedBy: integer('qualified_by').references(() => users.id, { onDelete: 'set null' }),
    qualifiedAt: timestamp('qualified_at'),
  },
  (table) => ({
    userLocale: uniqueIndex('training_language_qualifications_user_locale_uq').on(
      table.userId,
      table.locale,
    ),
    localeStatus: index('idx_training_language_qualifications_locale_status').on(
      table.locale,
      table.status,
    ),
  }),
);

/**
 * COMPÉTENCE → CAPACITÉ CRM.
 *
 * Table de RÉFÉRENTIEL, pas de donnée personnelle : elle dit qu'une
 * compétence du pack (`m2-objections`) débloque `close_deal`. La clé primaire
 * composite permet à une compétence de couvrir plusieurs capacités.
 *
 * `is_critical` : si la compétence est critique, la certification ne peut pas
 * être partielle sans elle.
 */
export const trainingCompetencyMap = pgTable(
  'training_competency_map',
  {
    competencyKey: text('competency_key').notNull(),
    capability: text('capability').notNull(),
    isCritical: boolean('is_critical').default(false).notNull(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.competencyKey, table.capability] }),
  }),
);

/**
 * PUBLICATION — instantané immuable de ce qui a été publié.
 *
 * `market_status` fige l'état des approbations marché au moment de la
 * publication (`{"CH":"approved","FR":"needs_review"}`). C'est la preuve
 * opposable : une approbation modifiée plus tard ne réécrit pas l'historique.
 */
export const trainingPublications = pgTable(
  'training_publications',
  {
    id: serial('id').primaryKey(),
    programId: integer('program_id')
      .notNull()
      .references(() => trainingPrograms.id, { onDelete: 'cascade' }),
    locale: text('locale').notNull(),
    version: text('version').notNull(),
    marketStatus: jsonb('market_status').$type<Record<string, string>>().notNull().default({}),
    publishedBy: integer('published_by').references(() => users.id, { onDelete: 'set null' }),
    publishedAt: timestamp('published_at').defaultNow().notNull(),
    notes: text('notes'),
  },
  (table) => ({
    programLocaleVersion: uniqueIndex('training_publications_program_locale_version_uq').on(
      table.programId,
      table.locale,
      table.version,
    ),
    programLocale: index('idx_training_publications_program_locale').on(
      table.programId,
      table.locale,
      table.publishedAt,
    ),
  }),
);

export type TrainingProgram = typeof trainingPrograms.$inferSelect;
export type TrainingModule = typeof trainingModules.$inferSelect;
export type TrainingLesson = typeof trainingLessons.$inferSelect;
export type TrainingQuiz = typeof trainingQuizzes.$inferSelect;
export type TrainingQuestion = typeof trainingQuestions.$inferSelect;
export type TrainingLessonProgress = typeof trainingLessonProgress.$inferSelect;
export type TrainingModuleProgress = typeof trainingModuleProgress.$inferSelect;
export type TrainingAttempt = typeof trainingAttempts.$inferSelect;
export type TrainingRoleplay = typeof trainingRoleplays.$inferSelect;
export type TrainingCertification = typeof trainingCertifications.$inferSelect;
export type TrainingOpenAnswer = typeof trainingOpenAnswers.$inferSelect;
export type TrainingDecisionCase = typeof trainingDecisionCases.$inferSelect;
export type TrainingSimulation = typeof trainingSimulations.$inferSelect;
export type TrainingExamVariantRecord = typeof trainingExamVariants.$inferSelect;
export type TrainingScoringKey = typeof trainingScoringKeys.$inferSelect;
export type TrainingReviewQueueItem = typeof trainingReviewQueue.$inferSelect;
export type TrainingMarketApproval = typeof trainingMarketApprovals.$inferSelect;
export type TrainingAgentApproval = typeof trainingAgentApprovals.$inferSelect;
export type TrainingLanguageQualification = typeof trainingLanguageQualifications.$inferSelect;
export type TrainingCompetencyMapEntry = typeof trainingCompetencyMap.$inferSelect;
export type TrainingPublication = typeof trainingPublications.$inferSelect;
