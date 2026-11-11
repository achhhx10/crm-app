/**
 * SERVICE FORMATION V2 — catalogue multi-locale (fr-FR, fr-CH, de-DE).
 *
 * Ce service est le SEUL endroit qui sait lire le schéma Formation V2
 * (migrations 0028/0029). Il est volontairement séparé du service legacy
 * (`server/services/training.ts`) : les routes historiques `/api/training`
 * continuent de fonctionner à l'identique, et la V2 ajoute son propre
 * contrat sous `/api/training/v2`.
 *
 * ---------------------------------------------------------------------------
 * RÈGLES QUI TIENT CE SERVICE
 * ---------------------------------------------------------------------------
 *
 *  1. UN PROGRAMME NON PUBLIÉ N'EXISTE PAS POUR UN AGENT. Toutes les lectures
 *     agent joignent `training_programs.status = 'published'`. Un module d'un
 *     programme `draft` renvoie 404, jamais 403 : on ne dit pas à l'agent
 *     qu'un contenu existe.
 *
 *  2. `training_scoring_keys` EST SERVER-ONLY. Ce fichier est le seul à la
 *     lire, et uniquement pour NOTER. Aucune réponse agent ne contient le
 *     payload brut : les corrections sont recopiées champ par champ APRÈS
 *     soumission, sous des noms d'API (`correctIndex`, `explanation`), jamais
 *     sous les noms du corrigé (`correct_index`, `rubric`, `answer_key`,
 *     `scoring_strategy`, `expected_points`, `rationale`).
 *
 *  3. LE CLIENT N'ENVOIE QUE DES CHOIX. Le score est toujours calculé ici.
 *
 *  4. UNE PRODUCTION HUMAINE (réponse ouverte, simulation) N'A PAS DE NOTE
 *     AVANT `gradeAttempt`. La ligne est créée `score = 0` (colonne NOT NULL)
 *     mais l'API renvoie `score: null` et `status: 'pending_review'` tant que
 *     `reviewed_at` est NULL.
 *
 *  5. LE MANAGER NE LIT QUE SON PÉRIMÈTRE. `getManagerScope` (service manager
 *     existant) est la seule source des agents visibles ; chaque route
 *     vérifie l'appartenance avant d'écrire.
 */

import { sql, type SQLWrapper } from 'drizzle-orm';
import { db } from '../db/index.js';
import { audit } from '../utils/audit.js';
import { getManagerScope, ManagerScopeError } from './manager.js';

/* ========================================================================= *
 * ERREURS
 * ========================================================================= */

export class TrainingV2Error extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: unknown;

  constructor(status: number, message: string, code: string, details?: unknown) {
    super(message);
    this.name = 'TrainingV2Error';
    this.status = status;
    this.code = code;
    this.details = details ?? null;
  }
}

/* ========================================================================= *
 * HELPERS
 * ========================================================================= */

type Row = Record<string, unknown>;

async function query<T = Row>(statement: SQLWrapper): Promise<T[]> {
  const result = (await db.execute(statement)) as { rows?: unknown } | null;
  const rows = result?.rows;
  return Array.isArray(rows) ? (rows as T[]) : [];
}

/**
 * Exécuteur de requêtes pour une transaction Drizzle. On ne type que ce dont
 * on a besoin (`execute`) : le type exact du `tx` varie entre node-postgres
 * et PGlite, et aucun autre membre n'est utilisé ici.
 */
interface QueryRunner {
  execute: (statement: SQLWrapper) => Promise<unknown>;
}

async function queryWith<T = Row>(runner: QueryRunner, statement: SQLWrapper): Promise<T[]> {
  const result = (await runner.execute(statement)) as { rows?: unknown } | null;
  const rows = result?.rows;
  return Array.isArray(rows) ? (rows as T[]) : [];
}

function toInt(value: unknown): number {
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function toNullableInt(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function toBool(value: unknown): boolean {
  return value === true || value === 't' || value === 'true' || value === 1;
}

function toIso(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  return String(value);
}

function asObject(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/* ========================================================================= *
 * LOCALE DE L'AGENT
 * ========================================================================= */

export const TRAINING_V2_LOCALES = ['fr-FR', 'fr-CH', 'de-DE'] as const;
export type TrainingV2Locale = (typeof TRAINING_V2_LOCALES)[number];

/** Pays du compte (`users.country`) → locale éditoriale. */
export function localeForCountry(country: string | null | undefined): TrainingV2Locale {
  switch ((country ?? '').toUpperCase()) {
    case 'FR':
      return 'fr-FR';
    case 'DE':
      return 'de-DE';
    case 'CH':
    default:
      return 'fr-CH';
  }
}

function isSupportedLocale(value: string): value is TrainingV2Locale {
  return (TRAINING_V2_LOCALES as readonly string[]).includes(value);
}

/**
 * Locale de l'agent : celle de son pays, ou une locale explicitement demandée
 * SI l'agent y est qualifié (barrière 5, `training_language_qualifications`).
 * Une locale non qualifiée ne permet pas de lire un autre catalogue : elle est
 * refusée (403) au lieu d'être silencieusement remplacée.
 */
export async function resolveAgentLocale(
  userId: number,
  requested?: string | null,
): Promise<TrainingV2Locale> {
  const [user] = await query<{ country: string | null }>(sql`
    SELECT country FROM users WHERE id = ${userId} LIMIT 1
  `);
  if (!user) throw new TrainingV2Error(404, 'Utilisateur introuvable', 'user_not_found');

  const derived = localeForCountry(user.country);
  if (!requested) return derived;
  if (!isSupportedLocale(requested)) {
    throw new TrainingV2Error(400, 'Locale inconnue', 'invalid_locale');
  }
  if (requested === derived) return requested;

  const qualified = await query<{ id: number }>(sql`
    SELECT id FROM training_language_qualifications
     WHERE user_id = ${userId} AND locale = ${requested} AND status = 'qualified'
     LIMIT 1
  `);
  if (qualified.length === 0) {
    throw new TrainingV2Error(403, 'Locale non qualifiée pour cet agent', 'locale_not_qualified');
  }
  return requested;
}

/* ========================================================================= *
 * PROGRAMME PUBLIÉ
 * ========================================================================= */

export interface TrainingV2ProgramView {
  id: number;
  key: string;
  title: string;
  version: string;
  locale: string;
  market: string | null;
  status: string;
}

interface ProgramRow {
  id: number;
  key: string;
  title: string;
  version: string;
  locale: string;
  market: string | null;
  status: string;
}

function mapProgram(row: ProgramRow): TrainingV2ProgramView {
  return {
    id: toInt(row.id),
    key: String(row.key),
    title: String(row.title),
    version: String(row.version),
    locale: String(row.locale),
    market: row.market === null ? null : String(row.market),
    status: String(row.status),
  };
}

/** Le programme PUBLIÉ d'une locale, ou null. Aucun `draft` ne sort d'ici. */
async function loadPublishedProgram(locale: string): Promise<ProgramRow | null> {
  const rows = await query<ProgramRow>(sql`
    SELECT id, key, title, version, locale, market, status
      FROM training_programs
     WHERE locale = ${locale} AND status = 'published'
     ORDER BY updated_at DESC, id DESC
     LIMIT 1
  `);
  return rows[0] ?? null;
}

async function requirePublishedProgram(locale: string): Promise<ProgramRow> {
  const program = await loadPublishedProgram(locale);
  if (!program) {
    throw new TrainingV2Error(404, 'Aucun programme publié pour cette locale', 'program_not_published');
  }
  return program;
}

/* ========================================================================= *
 * CATALOGUE AGENT
 * ========================================================================= */

export interface TrainingV2QuizSummary {
  id: number;
  key: string;
  title: string;
  passingScore: number;
  maxAttempts: number;
  drawCount: number;
  attempts: number;
  attemptsRemaining: number | null;
  bestScore: number | null;
  passed: boolean;
  lastAttemptAt: string | null;
}

export interface TrainingV2ModuleProgressView {
  percent: number;
  status: string;
  lessonsCompleted: number;
  lessonsTotal: number;
  completedAt: string | null;
  updatedAt: string | null;
}

export interface TrainingV2CatalogModule {
  id: number;
  key: string;
  title: string;
  objective: string;
  description: string | null;
  durationMinutes: number;
  orderIndex: number;
  isRequired: boolean;
  contentVersion: string;
  lessonsTotal: number;
  lessonsCompleted: number;
  percent: number;
  status: string;
  quiz: TrainingV2QuizSummary | null;
  openAnswersCount: number;
  decisionCasesCount: number;
  simulationsCount: number;
}

export interface TrainingV2Catalog {
  locale: string;
  program: TrainingV2ProgramView | null;
  modules: TrainingV2CatalogModule[];
  generatedAt: string;
}

interface ModuleRow {
  id: number;
  key: string;
  title: string;
  objective: string;
  description: string | null;
  duration_minutes: number;
  order_index: number;
  is_required: boolean;
  content_version: string;
  lessons_total: number;
  lessons_completed: number;
  open_count: number;
  decision_count: number;
  simulation_count: number;
  quiz_id: number | null;
  quiz_key: string | null;
  quiz_title: string | null;
  passing_score: number | null;
  max_attempts: number | null;
  draw_count: number | null;
  attempts: number;
  best_score: number | null;
  quiz_passed: boolean;
  last_attempt_at: unknown;
}

async function loadCatalogModules(programId: number, userId: number): Promise<ModuleRow[]> {
  return query<ModuleRow>(sql`
    SELECT m.id, m.key, m.title, m.objective, m.description,
           m.duration_minutes, m.order_index, m.is_required, m.content_version,
           (SELECT COUNT(*)::int FROM training_lessons l
             WHERE l.module_id = m.id AND l.is_published = TRUE) AS lessons_total,
           (SELECT COUNT(*)::int
              FROM training_lesson_progress lp
              JOIN training_lessons l ON l.id = lp.lesson_id
             WHERE l.module_id = m.id AND l.is_published = TRUE
               AND lp.user_id = ${userId} AND lp.status = 'completed') AS lessons_completed,
           (SELECT COUNT(*)::int FROM training_open_answers oa
             WHERE oa.module_id = m.id AND oa.is_published = TRUE) AS open_count,
           (SELECT COUNT(*)::int FROM training_decision_cases dc
             WHERE dc.module_id = m.id AND dc.is_published = TRUE) AS decision_count,
           (SELECT COUNT(*)::int FROM training_simulations s
             WHERE s.module_id = m.id AND s.is_published = TRUE) AS simulation_count,
           q.id AS quiz_id, q.key AS quiz_key, q.title AS quiz_title,
           q.passing_score, q.max_attempts, q.draw_count,
           (SELECT COUNT(*)::int FROM training_attempts a
             WHERE a.user_id = ${userId} AND a.quiz_id = q.id
               AND COALESCE(a.rubric_scores->>'draft', 'false') <> 'true') AS attempts,
           (SELECT MAX(a.score)::int FROM training_attempts a
             WHERE a.user_id = ${userId} AND a.quiz_id = q.id
               AND COALESCE(a.rubric_scores->>'draft', 'false') <> 'true') AS best_score,
           EXISTS (SELECT 1 FROM training_attempts a
                    WHERE a.user_id = ${userId} AND a.quiz_id = q.id AND a.passed = TRUE
                      AND COALESCE(a.rubric_scores->>'draft', 'false') <> 'true') AS quiz_passed,
           (SELECT MAX(a.created_at) FROM training_attempts a
             WHERE a.user_id = ${userId} AND a.quiz_id = q.id
               AND COALESCE(a.rubric_scores->>'draft', 'false') <> 'true') AS last_attempt_at
      FROM training_modules m
      LEFT JOIN training_quizzes q
        ON q.module_id = m.id AND q.kind = 'module' AND q.is_published = TRUE
     WHERE m.program_id = ${programId}
       AND m.is_archived = FALSE AND m.is_published = TRUE
     ORDER BY m.order_index, m.id
  `);
}

export async function getAgentCatalog(
  userId: number,
  options: { locale?: string | null } = {},
): Promise<TrainingV2Catalog> {
  const locale = await resolveAgentLocale(userId, options.locale);
  const program = await loadPublishedProgram(locale);
  if (!program) {
    return {
      locale,
      program: null,
      modules: [],
      generatedAt: new Date().toISOString(),
    };
  }

  const rows = await loadCatalogModules(program.id, userId);
  const modules: TrainingV2CatalogModule[] = rows.map((row) => {
    const lessonsTotal = toInt(row.lessons_total);
    const lessonsCompleted = toInt(row.lessons_completed);
    const percent = lessonsTotal > 0 ? Math.round((lessonsCompleted / lessonsTotal) * 100) : 0;
    const status = percent >= 100 ? 'completed' : percent > 0 ? 'in_progress' : 'not_started';
    const maxAttempts = row.max_attempts === null ? 3 : toInt(row.max_attempts);
    const attempts = toInt(row.attempts);
    return {
      id: toInt(row.id),
      key: String(row.key),
      title: String(row.title),
      objective: String(row.objective),
      description: row.description === null ? null : String(row.description),
      durationMinutes: toInt(row.duration_minutes),
      orderIndex: toInt(row.order_index),
      isRequired: toBool(row.is_required),
      contentVersion: String(row.content_version),
      lessonsTotal,
      lessonsCompleted,
      percent,
      status,
      quiz: row.quiz_id === null
        ? null
        : {
            id: toInt(row.quiz_id),
            key: String(row.quiz_key),
            title: String(row.quiz_title),
            passingScore: toInt(row.passing_score),
            maxAttempts,
            drawCount: toInt(row.draw_count),
            attempts,
            attemptsRemaining: maxAttempts > 0 ? Math.max(0, maxAttempts - attempts) : null,
            bestScore: row.best_score === null ? null : toInt(row.best_score),
            passed: toBool(row.quiz_passed),
            lastAttemptAt: toIso(row.last_attempt_at),
          },
      openAnswersCount: toInt(row.open_count),
      decisionCasesCount: toInt(row.decision_count),
      simulationsCount: toInt(row.simulation_count),
    };
  });

  return {
    locale,
    program: mapProgram(program),
    modules,
    generatedAt: new Date().toISOString(),
  };
}

/* ========================================================================= *
 * DÉTAIL D'UN MODULE — SANS AUCUN CORRIGÉ
 * ========================================================================= */

export interface TrainingV2LessonView {
  id: number;
  key: string;
  title: string;
  body: string;
  kind: string;
  orderIndex: number;
  durationMinutes: number;
  status: string;
  completedAt: string | null;
  lastSeenAt: string | null;
}

export interface TrainingV2QuestionView {
  id: number;
  key: string;
  prompt: string;
  options: string[];
  orderIndex: number;
}

export interface TrainingV2OpenAnswerView {
  id: number;
  key: string;
  prompt: string;
  maxScore: number;
  orderIndex: number;
}

export interface TrainingV2DecisionCaseView {
  id: number;
  key: string;
  context: string;
  options: string[];
  orderIndex: number;
}

export interface TrainingV2SimulationView {
  id: number;
  key: string;
  title: string;
  scenario: string;
  maxScore: number;
  orderIndex: number;
}

export interface TrainingV2ExamView {
  id: number;
  key: string;
  variant: string;
  title: string;
  passingScore: number;
  composition: {
    counts: { mcq: number; open: number; decision: number; simulation: number };
    estimatedMinutes: number | null;
    parts: Array<{ name: string; timeMinutes: number }>;
    criticalComplianceMustPass: boolean;
  };
  passed: boolean;
  bestScore: number | null;
  attempts: number;
}

export interface TrainingV2ModuleSummary {
  id: number;
  key: string;
  title: string;
  objective: string;
  description: string | null;
  durationMinutes: number;
  orderIndex: number;
  isRequired: boolean;
  contentVersion: string;
  lessonsTotal: number;
  lessonsCompleted: number;
  percent: number;
  status: string;
}

export interface TrainingV2ModuleDetail {
  locale: string;
  program: TrainingV2ProgramView;
  module: TrainingV2ModuleSummary;
  lessons: TrainingV2LessonView[];
  quiz: {
    id: number;
    key: string;
    title: string;
    passingScore: number;
    maxAttempts: number;
    drawCount: number;
    durationMinutes: number;
    questions: TrainingV2QuestionView[];
    attempts: number;
    attemptsRemaining: number | null;
    bestScore: number | null;
    passed: boolean;
  } | null;
  openAnswers: TrainingV2OpenAnswerView[];
  decisionCases: TrainingV2DecisionCaseView[];
  simulations: TrainingV2SimulationView[];
  exams: TrainingV2ExamView[];
  generatedAt: string;
}

/**
 * Nettoie la composition d'un examen : on ne garde QUE ce qui est publiable
 * (volumes, durée, parties). Les identifiants de questions et la politique de
 * correction restent côté serveur.
 */
function sanitizeComposition(value: unknown): TrainingV2ExamView['composition'] {
  const raw = asObject(value);
  const rawCounts = asObject(raw.counts);
  const parts = Array.isArray(raw.parts)
    ? raw.parts.map((part) => {
        const obj = asObject(part);
        return {
          name: typeof obj.name === 'string' ? obj.name : 'part',
          timeMinutes: toInt(obj.time_minutes),
        };
      })
    : [];
  return {
    counts: {
      mcq: toInt(rawCounts.mcq),
      open: toInt(rawCounts.open),
      decision: toInt(rawCounts.decision),
      simulation: toInt(rawCounts.simulation),
    },
    estimatedMinutes: raw.estimated_minutes === undefined ? null : toInt(raw.estimated_minutes),
    parts,
    criticalComplianceMustPass: raw.critical_compliance_must_pass === true,
  };
}

export async function getAgentModule(
  userId: number,
  moduleKey: string,
  options: { locale?: string | null } = {},
): Promise<TrainingV2ModuleDetail> {
  const locale = await resolveAgentLocale(userId, options.locale);
  const program = await requirePublishedProgram(locale);

  const [module] = await query<ModuleRow>(sql`
    SELECT m.id, m.key, m.title, m.objective, m.description,
           m.duration_minutes, m.order_index, m.is_required, m.content_version,
           (SELECT COUNT(*)::int FROM training_lessons l
             WHERE l.module_id = m.id AND l.is_published = TRUE) AS lessons_total,
           (SELECT COUNT(*)::int
              FROM training_lesson_progress lp
              JOIN training_lessons l ON l.id = lp.lesson_id
             WHERE l.module_id = m.id AND l.is_published = TRUE
               AND lp.user_id = ${userId} AND lp.status = 'completed') AS lessons_completed,
           (SELECT COUNT(*)::int FROM training_open_answers oa
             WHERE oa.module_id = m.id AND oa.is_published = TRUE) AS open_count,
           (SELECT COUNT(*)::int FROM training_decision_cases dc
             WHERE dc.module_id = m.id AND dc.is_published = TRUE) AS decision_count,
           (SELECT COUNT(*)::int FROM training_simulations s
             WHERE s.module_id = m.id AND s.is_published = TRUE) AS simulation_count,
           q.id AS quiz_id, q.key AS quiz_key, q.title AS quiz_title,
           q.passing_score, q.max_attempts, q.draw_count,
           (SELECT COUNT(*)::int FROM training_attempts a
             WHERE a.user_id = ${userId} AND a.quiz_id = q.id
               AND COALESCE(a.rubric_scores->>'draft', 'false') <> 'true') AS attempts,
           (SELECT MAX(a.score)::int FROM training_attempts a
             WHERE a.user_id = ${userId} AND a.quiz_id = q.id
               AND COALESCE(a.rubric_scores->>'draft', 'false') <> 'true') AS best_score,
           EXISTS (SELECT 1 FROM training_attempts a
                    WHERE a.user_id = ${userId} AND a.quiz_id = q.id AND a.passed = TRUE
                      AND COALESCE(a.rubric_scores->>'draft', 'false') <> 'true') AS quiz_passed,
           (SELECT MAX(a.created_at) FROM training_attempts a
             WHERE a.user_id = ${userId} AND a.quiz_id = q.id
               AND COALESCE(a.rubric_scores->>'draft', 'false') <> 'true') AS last_attempt_at
      FROM training_modules m
      LEFT JOIN training_quizzes q
        ON q.module_id = m.id AND q.kind = 'module' AND q.is_published = TRUE
     WHERE m.program_id = ${program.id}
       AND m.key = ${moduleKey}
       AND m.is_archived = FALSE AND m.is_published = TRUE
     LIMIT 1
  `);

  if (!module) {
    throw new TrainingV2Error(404, 'Module introuvable', 'module_not_found');
  }

  const moduleId = toInt(module.id);
  const lessonsTotal = toInt(module.lessons_total);
  const lessonsCompleted = toInt(module.lessons_completed);
  const percent = lessonsTotal > 0 ? Math.round((lessonsCompleted / lessonsTotal) * 100) : 0;
  const status = percent >= 100 ? 'completed' : percent > 0 ? 'in_progress' : 'not_started';

  const [lessons, quiz, questions, openAnswers, decisionCases, simulations, examRows] = await Promise.all([
    query<Row>(sql`
      SELECT l.id, l.key, l.title, l.body, l.kind, l.order_index, l.duration_minutes,
             COALESCE(lp.status, 'not_started') AS progress_status,
             lp.completed_at, lp.last_seen_at
        FROM training_lessons l
        LEFT JOIN training_lesson_progress lp
          ON lp.lesson_id = l.id AND lp.user_id = ${userId}
       WHERE l.module_id = ${moduleId} AND l.is_published = TRUE
       ORDER BY l.order_index, l.id
    `),
    module.quiz_id === null
      ? Promise.resolve(null)
      : query<Row>(sql`
          SELECT id, key, title, passing_score, max_attempts, draw_count, duration_minutes
            FROM training_quizzes
           WHERE id = ${toInt(module.quiz_id)} AND is_published = TRUE
           LIMIT 1
        `).then((rows) => rows[0] ?? null),
    query<Row>(sql`
      SELECT qu.id, qu.key, qu.prompt, qu.options, qu.order_index
        FROM training_questions qu
       WHERE qu.quiz_id = ${toNullableInt(module.quiz_id) ?? 0}
       ORDER BY qu.order_index, qu.id
    `),
    query<Row>(sql`
      SELECT id, key, prompt, max_score, order_index
        FROM training_open_answers
       WHERE module_id = ${moduleId} AND is_published = TRUE
       ORDER BY order_index, id
    `),
    query<Row>(sql`
      SELECT id, key, context, options, order_index
        FROM training_decision_cases
       WHERE module_id = ${moduleId} AND is_published = TRUE
       ORDER BY order_index, id
    `),
    query<Row>(sql`
      SELECT id, key, title, scenario, max_score, order_index
        FROM training_simulations
       WHERE module_id = ${moduleId} AND is_published = TRUE
       ORDER BY order_index, id
    `),
    query<Row>(sql`
      SELECT e.id, e.key, e.variant, e.title, e.passing_score, e.composition,
             (SELECT COUNT(*)::int FROM training_attempts a
               WHERE a.user_id = ${userId} AND a.assessment_type = 'final'
                 AND a.assessment_id = e.id
                 AND COALESCE(a.rubric_scores->>'draft', 'false') <> 'true') AS attempts,
             (SELECT MAX(a.score)::int FROM training_attempts a
               WHERE a.user_id = ${userId} AND a.assessment_type = 'final'
                 AND a.assessment_id = e.id
                 AND COALESCE(a.rubric_scores->>'draft', 'false') <> 'true') AS best_score,
             EXISTS (SELECT 1 FROM training_attempts a
                      WHERE a.user_id = ${userId} AND a.assessment_type = 'final'
                        AND a.assessment_id = e.id AND a.passed = TRUE
                        AND COALESCE(a.rubric_scores->>'draft', 'false') <> 'true') AS passed
        FROM training_exam_variants e
       WHERE e.program_id = ${program.id} AND e.is_published = TRUE
       ORDER BY e.variant
    `),
  ]);

  const maxAttempts = module.max_attempts === null ? 3 : toInt(module.max_attempts);
  const attempts = toInt(module.attempts);

  return {
    locale,
    program: mapProgram(program),
    module: {
      id: moduleId,
      key: String(module.key),
      title: String(module.title),
      objective: String(module.objective),
      description: module.description === null ? null : String(module.description),
      durationMinutes: toInt(module.duration_minutes),
      orderIndex: toInt(module.order_index),
      isRequired: toBool(module.is_required),
      contentVersion: String(module.content_version),
      lessonsTotal,
      lessonsCompleted,
      percent,
      status,
    },
    lessons: lessons.map((row) => ({
      id: toInt(row.id),
      key: String(row.key),
      title: String(row.title),
      body: String(row.body),
      kind: String(row.kind),
      orderIndex: toInt(row.order_index),
      durationMinutes: toInt(row.duration_minutes),
      status: String(row.progress_status),
      completedAt: toIso(row.completed_at),
      lastSeenAt: toIso(row.last_seen_at),
    })),
    quiz: quiz
      ? {
          id: toInt(quiz.id),
          key: String(quiz.key),
          title: String(quiz.title),
          passingScore: toInt(quiz.passing_score),
          maxAttempts: toInt(quiz.max_attempts),
          drawCount: toInt(quiz.draw_count),
          durationMinutes: toInt(quiz.duration_minutes),
          questions: questions.map((row) => ({
            id: toInt(row.id),
            key: String(row.key),
            prompt: String(row.prompt),
            options: asStringArray(row.options),
            orderIndex: toInt(row.order_index),
          })),
          attempts,
          attemptsRemaining: maxAttempts > 0 ? Math.max(0, maxAttempts - attempts) : null,
          bestScore: module.best_score === null ? null : toInt(module.best_score),
          passed: toBool(module.quiz_passed),
        }
      : null,
    openAnswers: openAnswers.map((row) => ({
      id: toInt(row.id),
      key: String(row.key),
      prompt: String(row.prompt),
      maxScore: toInt(row.max_score),
      orderIndex: toInt(row.order_index),
    })),
    decisionCases: decisionCases.map((row) => ({
      id: toInt(row.id),
      key: String(row.key),
      context: String(row.context),
      options: asStringArray(row.options),
      orderIndex: toInt(row.order_index),
    })),
    simulations: simulations.map((row) => ({
      id: toInt(row.id),
      key: String(row.key),
      title: String(row.title),
      scenario: String(row.scenario),
      maxScore: toInt(row.max_score),
      orderIndex: toInt(row.order_index),
    })),
    exams: examRows.map((row) => ({
      id: toInt(row.id),
      key: String(row.key),
      variant: String(row.variant),
      title: String(row.title),
      passingScore: toInt(row.passing_score),
      composition: sanitizeComposition(row.composition),
      passed: toBool(row.passed),
      bestScore: row.best_score === null ? null : toInt(row.best_score),
      attempts: toInt(row.attempts),
    })),
    generatedAt: new Date().toISOString(),
  };
}

/* ========================================================================= *
 * PROGRESSION DES LEÇONS
 * ========================================================================= */

export interface TrainingV2LessonProgressResult {
  lesson: {
    id: number;
    key: string;
    status: string;
    completedAt: string | null;
    lastSeenAt: string | null;
  };
  module: TrainingV2ModuleProgressView & { id: number; key: string };
}

export async function markLessonProgress(
  userId: number,
  lessonId: number,
  status: 'seen' | 'completed',
  options: { locale?: string | null } = {},
): Promise<TrainingV2LessonProgressResult> {
  const locale = await resolveAgentLocale(userId, options.locale);
  const program = await requirePublishedProgram(locale);

  const [lesson] = await query<Row>(sql`
    SELECT l.id, l.key, l.module_id
      FROM training_lessons l
      JOIN training_modules m ON m.id = l.module_id
     WHERE l.id = ${lessonId}
       AND m.program_id = ${program.id}
       AND l.is_published = TRUE
       AND m.is_published = TRUE AND m.is_archived = FALSE
     LIMIT 1
  `);
  if (!lesson) throw new TrainingV2Error(404, 'Leçon introuvable', 'lesson_not_found');

  const moduleId = toInt(lesson.module_id);

  await query(sql`
    INSERT INTO training_lesson_progress (user_id, lesson_id, status, completed_at, last_seen_at)
    VALUES (${userId}, ${lessonId}, ${status},
            CASE WHEN ${status} = 'completed' THEN NOW() ELSE NULL END, NOW())
    ON CONFLICT (user_id, lesson_id) DO UPDATE SET
      status = CASE
        WHEN training_lesson_progress.status = 'completed' THEN 'completed'
        ELSE EXCLUDED.status
      END,
      completed_at = CASE
        WHEN training_lesson_progress.completed_at IS NOT NULL THEN training_lesson_progress.completed_at
        WHEN EXCLUDED.status = 'completed' THEN NOW()
        ELSE NULL
      END,
      last_seen_at = NOW()
  `);

  const [counts] = await query<Row>(sql`
    SELECT COUNT(l.id)::int AS total,
           COUNT(lp.id) FILTER (WHERE lp.status = 'completed')::int AS completed
      FROM training_lessons l
      LEFT JOIN training_lesson_progress lp
        ON lp.lesson_id = l.id AND lp.user_id = ${userId}
     WHERE l.module_id = ${moduleId} AND l.is_published = TRUE
  `);
  const total = toInt(counts?.total);
  const completed = toInt(counts?.completed);
  const percent = total > 0 ? Math.round((completed / total) * 100) : 0;
  const moduleStatus = percent >= 100 ? 'completed' : percent > 0 ? 'in_progress' : 'not_started';

  await query(sql`
    INSERT INTO training_module_progress (user_id, module_id, percent, status, completed_at, updated_at)
    VALUES (${userId}, ${moduleId}, ${percent}, ${moduleStatus},
            CASE WHEN ${percent} >= 100 THEN NOW() ELSE NULL END, NOW())
    ON CONFLICT (user_id, module_id) DO UPDATE SET
      percent = EXCLUDED.percent,
      status = EXCLUDED.status,
      completed_at = CASE
        WHEN ${percent} >= 100 THEN COALESCE(training_module_progress.completed_at, NOW())
        ELSE training_module_progress.completed_at
      END,
      updated_at = NOW()
  `);

  const [progress] = await query<Row>(sql`
    SELECT percent, status, completed_at, updated_at
      FROM training_module_progress
     WHERE user_id = ${userId} AND module_id = ${moduleId}
     LIMIT 1
  `);

  const [fresh] = await query<Row>(sql`
    SELECT status, completed_at, last_seen_at
      FROM training_lesson_progress
     WHERE user_id = ${userId} AND lesson_id = ${lessonId}
     LIMIT 1
  `);

  const [moduleRow] = await query<Row>(sql`
    SELECT key FROM training_modules WHERE id = ${moduleId} LIMIT 1
  `);

  return {
    lesson: {
      id: lessonId,
      key: String(lesson.key),
      status: String(fresh?.status ?? status),
      completedAt: toIso(fresh?.completed_at),
      lastSeenAt: toIso(fresh?.last_seen_at),
    },
    module: {
      id: moduleId,
      key: String(moduleRow?.key ?? ''),
      percent: toInt(progress?.percent ?? percent),
      status: String(progress?.status ?? moduleStatus),
      lessonsCompleted: completed,
      lessonsTotal: total,
      completedAt: toIso(progress?.completed_at),
      updatedAt: toIso(progress?.updated_at),
    },
  };
}

/* ========================================================================= *
 * CORRIGÉS — lecture strictement serveur
 * ========================================================================= */

interface AnswerIndexEntry {
  correctIndex: number;
  explanation: string;
}

/**
 * Construit l'index questionKey → corrigé à partir des clés de correction du
 * programme. Cette fonction est la SEULE lectrice de `training_scoring_keys`
 * côté notation ; son résultat n'est jamais renvoyé tel quel.
 */
async function loadAnswerIndex(programId: number): Promise<Map<string, AnswerIndexEntry>> {
  const rows = await query<Row>(sql`
    SELECT k.assessment_type, k.payload
      FROM training_scoring_keys k
     WHERE (k.assessment_type = 'quiz'
            AND k.assessment_id IN (
              SELECT id FROM training_quizzes WHERE program_id = ${programId}
            ))
        OR (k.assessment_type = 'decision'
            AND k.assessment_id IN (
              SELECT dc.id FROM training_decision_cases dc
                JOIN training_modules m ON m.id = dc.module_id
               WHERE m.program_id = ${programId}
            ))
  `);

  const index = new Map<string, AnswerIndexEntry>();
  for (const row of rows) {
    const payload = asObject(row.payload);
    if (row.assessment_type === 'quiz') {
      for (const [key, value] of Object.entries(asObject(payload.answers))) {
        const entry = asObject(value);
        index.set(key, {
          correctIndex: toInt(entry.correct_index),
          explanation: typeof entry.rationale === 'string' ? entry.rationale : '',
        });
      }
    } else {
      const key = typeof payload.question_id === 'string' ? payload.question_id : null;
      if (!key) continue;
      index.set(key, {
        correctIndex: toInt(payload.correct_index),
        explanation: typeof payload.rationale === 'string' ? payload.rationale : '',
      });
    }
  }
  return index;
}

/* ========================================================================= *
 * QUIZ — TIRAGE ET NOTATION
 * ========================================================================= */

interface QuizRow {
  id: number;
  program_id: number;
  module_id: number | null;
  key: string;
  title: string;
  passing_score: number;
  max_attempts: number;
  draw_count: number;
  program_locale: string;
  program_status: string;
}

async function loadAgentQuiz(quizId: number): Promise<QuizRow> {
  const [quiz] = await query<QuizRow>(sql`
    SELECT q.id, q.program_id, q.module_id, q.key, q.title,
           q.passing_score, q.max_attempts, q.draw_count,
           p.locale AS program_locale, p.status AS program_status
      FROM training_quizzes q
      JOIN training_programs p ON p.id = q.program_id
     WHERE q.id = ${quizId}
       AND q.kind = 'module'
       AND q.is_published = TRUE
       AND p.status = 'published'
     LIMIT 1
  `);
  if (!quiz) throw new TrainingV2Error(404, 'Quiz introuvable', 'quiz_not_found');
  return quiz;
}

/** Mélange de Fisher-Yates — tirage sans biais de `count` éléments. */
function drawRandom<T>(items: T[], count: number): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy.slice(0, Math.min(count, copy.length));
}

/* ========================================================================= *
 * TENTATIVES DRAFT — TIRAGE FIGÉ, EXPIRATION, IDEMPOTENCE
 * ========================================================================= *
 *
 * Un `start` matérialise le tirage dans `training_attempts` : la ligne porte
 * `rubric_scores.draft = true`, la date d'expiration et, pour un quiz, les
 * clés exactes tirées. Le client reçoit ces questions SANS AUCUNE réponse ;
 * `submit` note uniquement ce tirage. Deux `start` consécutifs renvoient la
 * même tentative tant qu'elle n'est pas expirée ni soumise.
 *
 * Les tentatives draft ne comptent JAMAIS comme une tentative consommée ni
 * comme une production en attente de revue. Les requêtes qui comptent les
 * tentatives excluent donc `rubric_scores->>'draft' = 'true'`.
 */

/** Durée de vie d'un brouillon de tentative : 2 heures. */
export const TRAINING_V2_DRAFT_TTL_MS = 2 * 60 * 60 * 1000;

/** Échéance d'un draft, ou null s'il n'en porte pas. */
function draftExpiresAt(rubric: unknown): string | null {
  const value = asObject(rubric).expiresAt;
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/** Vrai si la ligne est un brouillon non soumis. */
function isDraftRubric(value: unknown): boolean {
  const draft = asObject(value).draft;
  return draft === true || draft === 'true';
}

/**
 * Purge les brouillons expirés. Appelée à chaque `start` et `submit` : pas de
 * tâche planifiée à maintenir, et un brouillon abandonné ne s'accumule pas.
 */
async function purgeExpiredDrafts(): Promise<void> {
  await query(sql`
    DELETE FROM training_attempts
     WHERE (rubric_scores->>'draft') = 'true'
       AND (
         created_at < NOW() - INTERVAL '2 hours'
         OR COALESCE((rubric_scores->>'expiresAt')::timestamptz, created_at) < NOW()
       )
  `);
}

interface DraftAttemptRow {
  id: number;
  user_id: number;
  quiz_id: number | null;
  assessment_type: string;
  assessment_id: number | null;
  variant: string | null;
  rubric_scores: unknown;
  created_at: unknown;
}

/** Retrouve le brouillon en cours d'un agent pour un support donné. */
async function loadOpenDraft(
  userId: number,
  assessmentType: 'quiz' | 'final',
  assessmentId: number,
  quizId: number | null = null,
): Promise<DraftAttemptRow | null> {
  const rows = await query<DraftAttemptRow>(sql`
    SELECT id, user_id, quiz_id, assessment_type, assessment_id, variant, rubric_scores, created_at
      FROM training_attempts
     WHERE user_id = ${userId}
       AND assessment_type = ${assessmentType}
       AND (rubric_scores->>'draft') = 'true'
       AND COALESCE((rubric_scores->>'expiresAt')::timestamptz, created_at) > NOW()
       AND (
         (${quizId}::int IS NOT NULL AND quiz_id = ${quizId})
         OR (${quizId}::int IS NULL AND assessment_id = ${assessmentId})
       )
     ORDER BY id DESC
     LIMIT 1
  `);
  return rows[0] ?? null;
}

/** Nombre de tentatives réellement soumises (hors brouillons). */
async function countSubmittedQuizAttempts(userId: number, quizId: number): Promise<number> {
  const [row] = await query<{ count: number }>(sql`
    SELECT COUNT(*)::int AS count FROM training_attempts
     WHERE user_id = ${userId} AND quiz_id = ${quizId}
       AND COALESCE(rubric_scores->>'draft', 'false') <> 'true'
  `);
  return toInt(row?.count);
}

function toQuestionView(row: Row): TrainingV2QuestionView {
  return {
    id: toInt(row.id),
    key: String(row.key),
    prompt: String(row.prompt),
    options: asStringArray(row.options),
    orderIndex: toInt(row.order_index),
  };
}

async function loadQuizBank(quizId: number): Promise<Row[]> {
  return query<Row>(sql`
    SELECT id, key, prompt, options, correct_index, explanation, order_index
      FROM training_questions
     WHERE quiz_id = ${quizId}
     ORDER BY order_index, id
  `);
}

/** Les questions d'un quiz, dans l'ordre exact du tirage enregistré. */
function orderDrawnQuestions(bank: Row[], keys: string[]): Row[] {
  const byKey = new Map(bank.map((row) => [String(row.key), row]));
  return keys
    .map((key) => byKey.get(key))
    .filter((row): row is Row => Boolean(row));
}

/** Le débriefing d'un quiz : corrections recopiées sous noms d'API, après coup. */
function buildQuizResult(input: {
  attemptId: number;
  quizId: number;
  quiz: QuizRow;
  drawn: Row[];
  answers: Array<{ questionKey: string; selectedIndex: number }>;
  answerIndex: Map<string, AnswerIndexEntry>;
  attemptsUsed: number;
  createdAt: unknown;
}): TrainingV2QuizAttemptResult {
  const submitted = new Map<string, number>();
  for (const answer of input.answers) submitted.set(answer.questionKey, answer.selectedIndex);

  const results = input.drawn.map((question) => {
    const key = String(question.key);
    const options = asStringArray(question.options);
    const selectedIndex = submitted.has(key) ? toInt(submitted.get(key)) : -1;
    const scoring = input.answerIndex.get(key);
    const fallback = toInt(question.correct_index);
    const correctIndex = scoring ? scoring.correctIndex : fallback;
    const explanation = scoring?.explanation
      || (typeof question.explanation === 'string' ? question.explanation : '');
    return {
      questionKey: key,
      prompt: String(question.prompt),
      options,
      selectedIndex,
      correctIndex,
      correct: selectedIndex === correctIndex,
      explanation,
    };
  });

  const correctCount = results.filter((item) => item.correct).length;
  const score = results.length > 0 ? Math.round((correctCount / results.length) * 100) : 0;
  const passed = score >= toInt(input.quiz.passing_score);
  const maxAttempts = toInt(input.quiz.max_attempts);

  return {
    id: input.attemptId,
    quizId: input.quizId,
    score,
    passed,
    passingScore: toInt(input.quiz.passing_score),
    createdAt: toIso(input.createdAt) ?? new Date().toISOString(),
    drawnCount: results.length,
    attemptsUsed: input.attemptsUsed,
    attemptsRemaining: maxAttempts > 0 ? Math.max(0, maxAttempts - input.attemptsUsed) : null,
    results,
  };
}

export interface TrainingV2QuizAttemptResult {
  id: number;
  quizId: number;
  score: number;
  passed: boolean;
  passingScore: number;
  createdAt: string;
  drawnCount: number;
  attemptsUsed: number;
  attemptsRemaining: number | null;
  results: Array<{
    questionKey: string;
    prompt: string;
    options: string[];
    selectedIndex: number;
    correctIndex: number;
    correct: boolean;
    explanation: string;
  }>;
}

export async function submitQuizAttempt(
  userId: number,
  quizId: number,
  answers: Array<{ questionKey: string; selectedIndex: number }>,
): Promise<TrainingV2QuizAttemptResult> {
  const quiz = await loadAgentQuiz(quizId);

  const [attemptRow] = await query<{ count: number }>(sql`
    SELECT COUNT(*)::int AS count FROM training_attempts
     WHERE user_id = ${userId} AND quiz_id = ${quizId}
       AND COALESCE(rubric_scores->>'draft', 'false') <> 'true'
  `);
  const attemptsUsed = toInt(attemptRow?.count);
  const maxAttempts = toInt(quiz.max_attempts);
  if (maxAttempts > 0 && attemptsUsed >= maxAttempts) {
    throw new TrainingV2Error(
      409,
      'Nombre maximal de tentatives atteint pour ce quiz',
      'max_attempts_reached',
      { maxAttempts, attemptsUsed },
    );
  }

  const bank = await query<Row>(sql`
    SELECT id, key, prompt, options, correct_index, explanation, order_index
      FROM training_questions
     WHERE quiz_id = ${quizId}
     ORDER BY order_index, id
  `);
  if (bank.length === 0) {
    throw new TrainingV2Error(409, 'Ce quiz ne contient aucune question', 'quiz_empty');
  }

  const drawCount = toInt(quiz.draw_count) > 0 ? toInt(quiz.draw_count) : bank.length;
  const drawn = drawRandom(bank, drawCount);
  const answerIndex = await loadAnswerIndex(toInt(quiz.program_id));
  const submitted = new Map<string, number>();
  for (const answer of answers) {
    submitted.set(answer.questionKey, answer.selectedIndex);
  }

  const results = drawn.map((question) => {
    const key = String(question.key);
    const options = asStringArray(question.options);
    const selectedIndex = submitted.has(key) ? toInt(submitted.get(key)) : -1;
    const scoring = answerIndex.get(key);
    const fallback = toInt(question.correct_index);
    const correctIndex = scoring ? scoring.correctIndex : fallback;
    const explanation = scoring?.explanation
      || (typeof question.explanation === 'string' ? question.explanation : '');
    return {
      questionKey: key,
      prompt: String(question.prompt),
      options,
      selectedIndex,
      correctIndex,
      correct: selectedIndex === correctIndex,
      explanation,
    };
  });

  const correctCount = results.filter((item) => item.correct).length;
  const score = results.length > 0 ? Math.round((correctCount / results.length) * 100) : 0;
  const passed = score >= toInt(quiz.passing_score);

  const [attempt] = await query<Row>(sql`
    INSERT INTO training_attempts (user_id, quiz_id, assessment_type, score, passed, answers)
    VALUES (${userId}, ${quizId}, 'quiz', ${score}, ${passed},
            ${JSON.stringify(results.map((item) => ({
              questionKey: item.questionKey,
              selectedIndex: item.selectedIndex,
              correct: item.correct,
            })))}::jsonb)
    RETURNING id, created_at
  `);

  const freshAttempts = attemptsUsed + 1;
  return {
    id: toInt(attempt?.id),
    quizId,
    score,
    passed,
    passingScore: toInt(quiz.passing_score),
    createdAt: toIso(attempt?.created_at) ?? new Date().toISOString(),
    drawnCount: results.length,
    attemptsUsed: freshAttempts,
    attemptsRemaining: maxAttempts > 0 ? Math.max(0, maxAttempts - freshAttempts) : null,
    results,
  };
}

export interface TrainingV2QuizStartResult {
  attemptId: number;
  quizId: number;
  quizKey: string;
  title: string;
  passingScore: number;
  /** Nombre de questions réellement tirées (figé pour cette tentative). */
  drawnCount: number;
  startedAt: string;
  expiresAt: string;
  /** `true` quand `start` a renvoyé une tentative déjà ouverte (idempotence). */
  resumed: boolean;
  attemptsUsed: number;
  attemptsRemaining: number | null;
  questions: TrainingV2QuestionView[];
}

/**
 * Démarre (ou reprend) une tentative de quiz. Le tirage est FIGÉ ici : les
 * questions renvoyées sont exactement celles qui seront notées au submit.
 * Aucune réponse, aucun corrigé ne sort de cette route.
 */
export async function startQuizAttempt(
  userId: number,
  quizId: number,
): Promise<TrainingV2QuizStartResult> {
  const quiz = await loadAgentQuiz(quizId);
  await purgeExpiredDrafts();

  const attemptsUsed = await countSubmittedQuizAttempts(userId, quizId);
  const maxAttempts = toInt(quiz.max_attempts);
  if (maxAttempts > 0 && attemptsUsed >= maxAttempts) {
    throw new TrainingV2Error(
      409,
      'Nombre maximal de tentatives atteint pour ce quiz',
      'max_attempts_reached',
      { maxAttempts, attemptsUsed },
    );
  }

  const bank = await loadQuizBank(quizId);
  if (bank.length === 0) {
    throw new TrainingV2Error(409, 'Ce quiz ne contient aucune question', 'quiz_empty');
  }

  const existing = await loadOpenDraft(userId, 'quiz', quizId, quizId);
  if (existing) {
    const keys = asStringArray(asObject(existing.rubric_scores).questionKeys);
    const drawn = orderDrawnQuestions(bank, keys);
    if (drawn.length > 0) {
      return {
        attemptId: toInt(existing.id),
        quizId,
        quizKey: String(quiz.key),
        title: String(quiz.title),
        passingScore: toInt(quiz.passing_score),
        drawnCount: drawn.length,
        startedAt: toIso(existing.created_at) ?? new Date().toISOString(),
        expiresAt: draftExpiresAt(existing.rubric_scores) ?? new Date().toISOString(),
        resumed: true,
        attemptsUsed,
        attemptsRemaining: maxAttempts > 0 ? Math.max(0, maxAttempts - attemptsUsed) : null,
        questions: drawn.map(toQuestionView),
      };
    }
    // Tirage illisible (contenu remplacé) : on jette ce brouillon et on retire.
    await query(sql`DELETE FROM training_attempts WHERE id = ${toInt(existing.id)}`);
  }

  const drawCount = toInt(quiz.draw_count) > 0 ? toInt(quiz.draw_count) : bank.length;
  const drawn = drawRandom(bank, drawCount);
  const expiresAt = new Date(Date.now() + TRAINING_V2_DRAFT_TTL_MS).toISOString();
  const [draft] = await query<Row>(sql`
    INSERT INTO training_attempts
      (user_id, quiz_id, assessment_type, score, passed, answers, rubric_scores)
    VALUES (${userId}, ${quizId}, 'quiz', 0, FALSE,
            ${JSON.stringify([])}::jsonb,
            ${JSON.stringify({
              draft: true,
              expiresAt,
              questionKeys: drawn.map((row) => String(row.key)),
            })}::jsonb)
    RETURNING id, created_at
  `);

  return {
    attemptId: toInt(draft?.id),
    quizId,
    quizKey: String(quiz.key),
    title: String(quiz.title),
    passingScore: toInt(quiz.passing_score),
    drawnCount: drawn.length,
    startedAt: toIso(draft?.created_at) ?? new Date().toISOString(),
    expiresAt,
    resumed: false,
    attemptsUsed,
    attemptsRemaining: maxAttempts > 0 ? Math.max(0, maxAttempts - attemptsUsed) : null,
    questions: drawn.map(toQuestionView),
  };
}

/**
 * Soumet une tentative de quiz ouverte par `start`. Vérifie l'appartenance,
 * l'expiration et l'unicité de la soumission AVANT de noter côté serveur.
 */
export async function submitQuizAttemptById(
  userId: number,
  attemptId: number,
  answers: Array<{ questionKey: string; selectedIndex: number }>,
): Promise<TrainingV2QuizAttemptResult> {
  const [attempt] = await query<DraftAttemptRow>(sql`
    SELECT id, user_id, quiz_id, assessment_type, assessment_id, variant,
           rubric_scores, created_at
      FROM training_attempts
     WHERE id = ${attemptId}
     LIMIT 1
  `);
  if (!attempt) {
    throw new TrainingV2Error(404, 'Tentative introuvable', 'attempt_not_found');
  }
  if (toInt(attempt.user_id) !== userId) {
    throw new TrainingV2Error(403, 'Cette tentative appartient à un autre agent', 'attempt_forbidden');
  }
  if (String(attempt.assessment_type) !== 'quiz') {
    throw new TrainingV2Error(409, 'Cette tentative n’est pas un quiz', 'attempt_not_submittable');
  }
  if (!isDraftRubric(attempt.rubric_scores)) {
    throw new TrainingV2Error(
      409,
      'Cette tentative a déjà été soumise',
      'attempt_already_submitted',
    );
  }
  const expiresAt = draftExpiresAt(attempt.rubric_scores);
  if (expiresAt && Date.parse(expiresAt) <= Date.now()) {
    await query(sql`DELETE FROM training_attempts WHERE id = ${attemptId}`);
    throw new TrainingV2Error(
      410,
      'Cette tentative a expiré : recommencez le quiz',
      'attempt_expired',
    );
  }
  await purgeExpiredDrafts();

  const quizId = toNullableInt(attempt.quiz_id);
  if (quizId === null) {
    throw new TrainingV2Error(409, 'Tentative de quiz sans quiz', 'attempt_incomplete');
  }
  const quiz = await loadAgentQuiz(quizId);
  const attemptsUsed = await countSubmittedQuizAttempts(userId, quizId);
  const maxAttempts = toInt(quiz.max_attempts);
  if (maxAttempts > 0 && attemptsUsed >= maxAttempts) {
    throw new TrainingV2Error(
      409,
      'Nombre maximal de tentatives atteint pour ce quiz',
      'max_attempts_reached',
      { maxAttempts, attemptsUsed },
    );
  }

  const bank = await loadQuizBank(quizId);
  const keys = asStringArray(asObject(attempt.rubric_scores).questionKeys);
  const drawn = keys.length > 0
    ? orderDrawnQuestions(bank, keys)
    : drawRandom(bank, toInt(quiz.draw_count) > 0 ? toInt(quiz.draw_count) : bank.length);
  if (drawn.length === 0) {
    throw new TrainingV2Error(409, 'Ce quiz ne contient aucune question', 'quiz_empty');
  }

  const answerIndex = await loadAnswerIndex(toInt(quiz.program_id));
  const result = buildQuizResult({
    attemptId,
    quizId,
    quiz,
    drawn,
    answers,
    answerIndex,
    attemptsUsed: attemptsUsed + 1,
    createdAt: attempt.created_at,
  });

  await query(sql`
    UPDATE training_attempts
       SET score = ${result.score},
           passed = ${result.passed},
           answers = ${JSON.stringify(result.results.map((item) => ({
             questionKey: item.questionKey,
             selectedIndex: item.selectedIndex,
             correct: item.correct,
           })))}::jsonb,
           rubric_scores = ${JSON.stringify({ submittedAt: new Date().toISOString() })}::jsonb
     WHERE id = ${attemptId}
  `);

  return result;
}

/* ========================================================================= *
 * PRODUCTIONS HUMAINES — OPEN / DECISION / SIMULATION
 * ========================================================================= */

interface ProductionAnchor {
  id: number;
  key: string;
  module_id: number;
  program_id: number;
  max_score: number;
}

async function loadOpenAnswerAnchor(openAnswerId: number): Promise<ProductionAnchor> {
  const [row] = await query<ProductionAnchor>(sql`
    SELECT oa.id, oa.key, oa.module_id, m.program_id, oa.max_score
      FROM training_open_answers oa
      JOIN training_modules m ON m.id = oa.module_id
      JOIN training_programs p ON p.id = m.program_id
     WHERE oa.id = ${openAnswerId}
       AND oa.is_published = TRUE
       AND m.is_published = TRUE AND m.is_archived = FALSE
       AND p.status = 'published'
     LIMIT 1
  `);
  if (!row) throw new TrainingV2Error(404, 'Question ouverte introuvable', 'open_answer_not_found');
  return row;
}

async function loadDecisionAnchor(caseId: number): Promise<ProductionAnchor & { options: unknown }> {
  const [row] = await query<ProductionAnchor & { options: unknown }>(sql`
    SELECT dc.id, dc.key, dc.module_id, m.program_id, 0::int AS max_score, dc.options
      FROM training_decision_cases dc
      JOIN training_modules m ON m.id = dc.module_id
      JOIN training_programs p ON p.id = m.program_id
     WHERE dc.id = ${caseId}
       AND dc.is_published = TRUE
       AND m.is_published = TRUE AND m.is_archived = FALSE
       AND p.status = 'published'
     LIMIT 1
  `);
  if (!row) throw new TrainingV2Error(404, 'Cas décisionnel introuvable', 'decision_case_not_found');
  return row;
}

async function loadSimulationAnchor(simulationId: number): Promise<ProductionAnchor> {
  const [row] = await query<ProductionAnchor>(sql`
    SELECT s.id, s.key, s.module_id, m.program_id, s.max_score
      FROM training_simulations s
      JOIN training_modules m ON m.id = s.module_id
      JOIN training_programs p ON p.id = m.program_id
     WHERE s.id = ${simulationId}
       AND s.is_published = TRUE
       AND m.is_published = TRUE AND m.is_archived = FALSE
       AND p.status = 'published'
     LIMIT 1
  `);
  if (!row) throw new TrainingV2Error(404, 'Simulation introuvable', 'simulation_not_found');
  return row;
}

export interface TrainingV2PendingAttemptResult {
  id: number;
  assessmentType: 'open' | 'simulation';
  assessmentId: number;
  status: 'pending_review';
  score: null;
  passingScore: null;
  submittedAt: string;
  /** Jamais la rubrique : seulement la note maximale publiable. */
  maxScore: number;
}

export async function submitOpenAnswerAttempt(
  userId: number,
  openAnswerId: number,
  text: string,
): Promise<TrainingV2PendingAttemptResult> {
  const anchor = await loadOpenAnswerAnchor(openAnswerId);
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    throw new TrainingV2Error(400, 'La réponse ne peut pas être vide', 'answer_required');
  }

  const [row] = await query<Row>(sql`
    INSERT INTO training_attempts (user_id, assessment_type, assessment_id, score, passed, answers)
    VALUES (${userId}, 'open', ${openAnswerId}, 0, FALSE,
            ${JSON.stringify([{
              questionKey: String(anchor.key),
              selectedIndex: -1,
              correct: false,
              text: trimmed,
            }])}::jsonb)
    RETURNING id, created_at
  `);

  return {
    id: toInt(row?.id),
    assessmentType: 'open',
    assessmentId: openAnswerId,
    status: 'pending_review',
    score: null,
    passingScore: null,
    submittedAt: toIso(row?.created_at) ?? new Date().toISOString(),
    maxScore: toInt(anchor.max_score),
  };
}

export interface TrainingV2DecisionAttemptResult {
  id: number;
  caseId: number;
  score: number;
  passed: boolean;
  correct: boolean;
  selectedIndex: number;
  correctIndex: number;
  explanation: string;
  createdAt: string;
}

export async function submitDecisionAttempt(
  userId: number,
  caseId: number,
  input: { selectedIndex: number; justification?: string | null },
): Promise<TrainingV2DecisionAttemptResult> {
  const anchor = await loadDecisionAnchor(caseId);
  const options = asStringArray(anchor.options);
  if (!Number.isInteger(input.selectedIndex) || input.selectedIndex < 0 || input.selectedIndex >= options.length) {
    throw new TrainingV2Error(400, 'Choix invalide', 'invalid_choice');
  }
  const justification = (input.justification ?? '').trim();
  if (justification.length === 0) {
    throw new TrainingV2Error(400, 'Une justification est obligatoire', 'justification_required');
  }

  const index = await loadAnswerIndex(toInt(anchor.program_id));
  const entry = index.get(String(anchor.key));
  if (!entry) {
    throw new TrainingV2Error(409, 'Corrigé indisponible pour ce cas', 'scoring_key_missing');
  }
  const correct = input.selectedIndex === entry.correctIndex;
  const score = correct ? 100 : 0;

  const [row] = await query<Row>(sql`
    INSERT INTO training_attempts (user_id, assessment_type, assessment_id, score, passed, answers)
    VALUES (${userId}, 'decision', ${caseId}, ${score}, ${correct},
            ${JSON.stringify([{
              questionKey: String(anchor.key),
              selectedIndex: input.selectedIndex,
              correct,
              justification,
            }])}::jsonb)
    RETURNING id, created_at
  `);

  return {
    id: toInt(row?.id),
    caseId,
    score,
    passed: correct,
    correct,
    selectedIndex: input.selectedIndex,
    correctIndex: entry.correctIndex,
    explanation: entry.explanation,
    createdAt: toIso(row?.created_at) ?? new Date().toISOString(),
  };
}

export async function submitSimulationAttempt(
  userId: number,
  simulationId: number,
  trace: string,
): Promise<TrainingV2PendingAttemptResult> {
  const anchor = await loadSimulationAnchor(simulationId);
  const trimmed = trace.trim();
  if (trimmed.length === 0) {
    throw new TrainingV2Error(400, 'La trace de simulation ne peut pas être vide', 'trace_required');
  }

  const [row] = await query<Row>(sql`
    INSERT INTO training_attempts (user_id, assessment_type, assessment_id, score, passed, answers)
    VALUES (${userId}, 'simulation', ${simulationId}, 0, FALSE,
            ${JSON.stringify([{
              questionKey: String(anchor.key),
              selectedIndex: -1,
              correct: false,
              text: trimmed,
            }])}::jsonb)
    RETURNING id, created_at
  `);

  return {
    id: toInt(row?.id),
    assessmentType: 'simulation',
    assessmentId: simulationId,
    status: 'pending_review',
    score: null,
    passingScore: null,
    submittedAt: toIso(row?.created_at) ?? new Date().toISOString(),
    maxScore: toInt(anchor.max_score),
  };
}

/* ========================================================================= *
 * EXAMEN FINAL A/B
 * ========================================================================= */

export interface TrainingV2ExamAttemptInput {
  mcq?: Array<{ questionKey: string; selectedIndex: number }>;
  decisions?: Array<{ questionKey: string; selectedIndex: number; justification?: string | null }>;
  openAnswers?: Array<{ key: string; text: string }>;
  simulations?: Array<{ key: string; trace: string }>;
}

export interface TrainingV2ExamAttemptResult {
  id: number;
  variantId: number;
  variant: string;
  score: number;
  passingScore: number;
  passed: boolean;
  pendingReview: boolean;
  createdAt: string;
  sections: {
    mcq: { total: number; correct: number };
    decisions: { total: number; correct: number };
    openAnswers: { total: number; pending: number; attemptIds: number[] };
    simulations: { total: number; pending: number; attemptIds: number[] };
  };
  results: Array<{
    questionKey: string;
    selectedIndex: number;
    correctIndex: number;
    correct: boolean;
    pendingReview: boolean;
  }>;
}

/** Composition complète PUBLIABLE d'un examen : ids et énoncés, sans corrigé. */
export interface TrainingV2ExamComposition {
  counts: { mcq: number; open: number; decision: number; simulation: number };
  estimatedMinutes: number | null;
  parts: Array<{ name: string; timeMinutes: number }>;
  criticalComplianceMustPass: boolean;
  questions: TrainingV2QuestionView[];
  openAnswers: TrainingV2OpenAnswerView[];
  decisions: TrainingV2DecisionCaseView[];
  simulations: TrainingV2SimulationView[];
}

/** Examen agent : composition + état des tentatives. */
export interface TrainingV2ExamDetail extends TrainingV2ExamComposition {
  id: number;
  key: string;
  variant: string;
  title: string;
  passingScore: number;
  passed: boolean;
  bestScore: number | null;
  attempts: number;
  /** Même composition, sous la forme attendue par les clients existants. */
  composition: TrainingV2ExamComposition;
  generatedAt: string;
}

interface ExamVariantRow {
  id: number;
  program_id: number;
  key: string;
  variant: string;
  title: string;
  passing_score: number;
  composition: unknown;
}

async function loadExamVariant(variantId: number): Promise<ExamVariantRow> {
  const [variant] = await query<ExamVariantRow>(sql`
    SELECT e.id, e.program_id, e.key, e.variant, e.title, e.passing_score, e.composition
      FROM training_exam_variants e
      JOIN training_programs p ON p.id = e.program_id
     WHERE e.id = ${variantId}
       AND e.is_published = TRUE
       AND p.status = 'published'
     LIMIT 1
  `);
  if (!variant) throw new TrainingV2Error(404, 'Examen introuvable', 'exam_not_found');
  return variant;
}

/**
 * Charge la composition exacte d'une variante, dans l'ordre éditorial.
 * Aucune clé de correction n'est lue ici : uniquement des énoncés.
 */
async function loadExamComposition(
  variant: ExamVariantRow,
): Promise<TrainingV2ExamComposition> {
  const programId = toInt(variant.program_id);
  const composition = asObject(variant.composition);
  const questionKeys = asStringArray(composition.question_ids);
  const openKeys = asStringArray(composition.open_ids);
  const decisionKeys = asStringArray(composition.decision_ids);
  const simulationKeys = asStringArray(composition.simulation_ids);

  const [questionRows, openRows, decisionRows, simulationRows] = await Promise.all([
    query<Row>(sql`
      SELECT qu.id, qu.key, qu.prompt, qu.options, qu.order_index
        FROM training_questions qu
       WHERE qu.program_id = ${programId}
    `),
    query<Row>(sql`
      SELECT oa.id, oa.key, oa.prompt, oa.max_score, oa.order_index
        FROM training_open_answers oa
        JOIN training_modules m ON m.id = oa.module_id
       WHERE m.program_id = ${programId} AND oa.is_published = TRUE
    `),
    query<Row>(sql`
      SELECT dc.id, dc.key, dc.context, dc.options, dc.order_index
        FROM training_decision_cases dc
        JOIN training_modules m ON m.id = dc.module_id
       WHERE m.program_id = ${programId} AND dc.is_published = TRUE
    `),
    query<Row>(sql`
      SELECT s.id, s.key, s.title, s.scenario, s.max_score, s.order_index
        FROM training_simulations s
        JOIN training_modules m ON m.id = s.module_id
       WHERE m.program_id = ${programId} AND s.is_published = TRUE
    `),
  ]);

  const pick = (rows: Row[], keys: string[]): Row[] => {
    const byKey = new Map(rows.map((row) => [String(row.key), row]));
    return keys.map((key) => byKey.get(key)).filter((row): row is Row => Boolean(row));
  };

  const questions = pick(questionRows, questionKeys);
  const openAnswers = pick(openRows, openKeys);
  const decisions = pick(decisionRows, decisionKeys);
  const simulations = pick(simulationRows, simulationKeys);
  const sanitized = sanitizeComposition(composition);

  return {
    counts: sanitized.counts,
    estimatedMinutes: sanitized.estimatedMinutes,
    parts: sanitized.parts,
    criticalComplianceMustPass: sanitized.criticalComplianceMustPass,
    questions: questions.map(toQuestionView),
    openAnswers: openAnswers.map((row) => ({
      id: toInt(row.id),
      key: String(row.key),
      prompt: String(row.prompt),
      maxScore: toInt(row.max_score),
      orderIndex: toInt(row.order_index),
    })),
    decisions: decisions.map((row) => ({
      id: toInt(row.id),
      key: String(row.key),
      context: String(row.context),
      options: asStringArray(row.options),
      orderIndex: toInt(row.order_index),
    })),
    simulations: simulations.map((row) => ({
      id: toInt(row.id),
      key: String(row.key),
      title: String(row.title),
      scenario: String(row.scenario),
      maxScore: toInt(row.max_score),
      orderIndex: toInt(row.order_index),
    })),
  };
}

/** `GET /exams/:variantId` — composition complète, sans corrigé. */
export async function getAgentExam(
  userId: number,
  variantId: number,
): Promise<TrainingV2ExamDetail> {
  const variant = await loadExamVariant(variantId);
  const composition = await loadExamComposition(variant);
  const [stats] = await query<Row>(sql`
    SELECT COUNT(*)::int AS attempts,
           MAX(a.score)::int AS best_score,
           COALESCE(BOOL_OR(a.passed), FALSE) AS passed
      FROM training_attempts a
     WHERE a.user_id = ${userId} AND a.assessment_type = 'final'
       AND a.assessment_id = ${variantId}
       AND COALESCE(a.rubric_scores->>'draft', 'false') <> 'true'
  `);

  return {
    id: toInt(variant.id),
    key: String(variant.key),
    variant: String(variant.variant),
    title: String(variant.title),
    passingScore: toInt(variant.passing_score),
    passed: toBool(stats?.passed),
    bestScore: stats?.best_score === null || stats?.best_score === undefined
      ? null
      : toInt(stats.best_score),
    attempts: toInt(stats?.attempts),
    ...composition,
    composition,
    generatedAt: new Date().toISOString(),
  };
}

export interface TrainingV2ExamStartResult {
  attemptId: number;
  variantId: number;
  key: string;
  variant: string;
  title: string;
  passingScore: number;
  startedAt: string;
  expiresAt: string;
  resumed: boolean;
  composition: TrainingV2ExamComposition;
}

/** Démarre (ou reprend) l'épreuve. La composition reste celle de la variante publiée. */
export async function startExamAttempt(
  userId: number,
  variantId: number,
): Promise<TrainingV2ExamStartResult> {
  const variant = await loadExamVariant(variantId);
  await purgeExpiredDrafts();
  const composition = await loadExamComposition(variant);

  const existing = await loadOpenDraft(userId, 'final', variantId, null);
  if (existing) {
    return {
      attemptId: toInt(existing.id),
      variantId,
      key: String(variant.key),
      variant: String(variant.variant),
      title: String(variant.title),
      passingScore: toInt(variant.passing_score),
      startedAt: toIso(existing.created_at) ?? new Date().toISOString(),
      expiresAt: draftExpiresAt(existing.rubric_scores) ?? new Date().toISOString(),
      resumed: true,
      composition,
    };
  }

  const expiresAt = new Date(Date.now() + TRAINING_V2_DRAFT_TTL_MS).toISOString();
  const [draft] = await query<Row>(sql`
    INSERT INTO training_attempts
      (user_id, assessment_type, assessment_id, variant, score, passed, answers, rubric_scores)
    VALUES (${userId}, 'final', ${variantId}, ${String(variant.variant)}, 0, FALSE,
            ${JSON.stringify([])}::jsonb,
            ${JSON.stringify({ draft: true, expiresAt })}::jsonb)
    RETURNING id, created_at
  `);

  return {
    attemptId: toInt(draft?.id),
    variantId,
    key: String(variant.key),
    variant: String(variant.variant),
    title: String(variant.title),
    passingScore: toInt(variant.passing_score),
    startedAt: toIso(draft?.created_at) ?? new Date().toISOString(),
    expiresAt,
    resumed: false,
    composition,
  };
}

export async function submitExamAttempt(
  userId: number,
  variantId: number,
  input: TrainingV2ExamAttemptInput,
  existingAttemptId: number | null = null,
): Promise<TrainingV2ExamAttemptResult> {
  const [variant] = await query<Row>(sql`
    SELECT e.id, e.program_id, e.key, e.variant, e.title, e.passing_score, e.composition
      FROM training_exam_variants e
      JOIN training_programs p ON p.id = e.program_id
     WHERE e.id = ${variantId}
       AND e.is_published = TRUE
       AND p.status = 'published'
     LIMIT 1
  `);
  if (!variant) throw new TrainingV2Error(404, 'Examen introuvable', 'exam_not_found');

  const programId = toInt(variant.program_id);
  const composition = asObject(variant.composition);
  const questionKeys = asStringArray(composition.question_ids);
  const openKeys = asStringArray(composition.open_ids);
  const decisionKeys = asStringArray(composition.decision_ids);
  const simulationKeys = asStringArray(composition.simulation_ids);

  const mcqAnswerMap = new Map<string, number>();
  for (const item of input.mcq ?? []) mcqAnswerMap.set(item.questionKey, toInt(item.selectedIndex));
  const decisionAnswerMap = new Map<string, { selectedIndex: number; justification: string }>();
  for (const item of input.decisions ?? []) {
    decisionAnswerMap.set(item.questionKey, {
      selectedIndex: toInt(item.selectedIndex),
      justification: (item.justification ?? '').trim(),
    });
  }
  const openAnswerMap = new Map<string, string>();
  for (const item of input.openAnswers ?? []) openAnswerMap.set(item.key, item.text.trim());
  const simulationMap = new Map<string, string>();
  for (const item of input.simulations ?? []) simulationMap.set(item.key, item.trace.trim());

  const [allQuestions, allDecisions, allOpens, allSimulations, answerIndex] = await Promise.all([
    query<Row>(sql`
      SELECT id, key, prompt, options, correct_index
        FROM training_questions
       WHERE program_id = ${programId}
    `),
    query<Row>(sql`
      SELECT dc.id, dc.key, dc.options
        FROM training_decision_cases dc
        JOIN training_modules m ON m.id = dc.module_id
       WHERE m.program_id = ${programId} AND dc.is_published = TRUE
    `),
    query<Row>(sql`
      SELECT oa.id, oa.key, oa.max_score, oa.prompt
        FROM training_open_answers oa
        JOIN training_modules m ON m.id = oa.module_id
       WHERE m.program_id = ${programId} AND oa.is_published = TRUE
    `),
    query<Row>(sql`
      SELECT s.id, s.key, s.max_score, s.title
        FROM training_simulations s
        JOIN training_modules m ON m.id = s.module_id
       WHERE m.program_id = ${programId} AND s.is_published = TRUE
    `),
    loadAnswerIndex(programId),
  ]);

  const wantsQuestion = new Set(questionKeys);
  const wantsDecision = new Set(decisionKeys);
  const wantsOpen = new Set(openKeys);
  const wantsSimulation = new Set(simulationKeys);
  const questions = allQuestions.filter((row) => wantsQuestion.has(String(row.key)));
  const decisions = allDecisions.filter((row) => wantsDecision.has(String(row.key)));
  const opens = allOpens.filter((row) => wantsOpen.has(String(row.key)));
  const simulations = allSimulations.filter((row) => wantsSimulation.has(String(row.key)));

  const questionByKey = new Map(questions.map((row) => [String(row.key), row]));
  const decisionByKey = new Map(decisions.map((row) => [String(row.key), row]));
  const openByKey = new Map(opens.map((row) => [String(row.key), row]));
  const simulationByKey = new Map(simulations.map((row) => [String(row.key), row]));

  const mcqResults: TrainingV2ExamAttemptResult['results'] = [];
  let mcqCorrect = 0;
  for (const key of questionKeys) {
    const question = questionByKey.get(key);
    if (!question) continue;
    const scoring = answerIndex.get(key);
    const correctIndex = scoring ? scoring.correctIndex : toInt(question.correct_index);
    const selectedIndex = mcqAnswerMap.has(key) ? toInt(mcqAnswerMap.get(key)) : -1;
    const correct = selectedIndex === correctIndex;
    if (correct) mcqCorrect += 1;
    mcqResults.push({
      questionKey: key,
      selectedIndex,
      correctIndex,
      correct,
      pendingReview: false,
    });
  }

  const decisionResults: TrainingV2ExamAttemptResult['results'] = [];
  let decisionCorrect = 0;
  let decisionMax = 0;
  let decisionPoints = 0;
  for (const key of decisionKeys) {
    const decision = decisionByKey.get(key);
    if (!decision) continue;
    const scoring = answerIndex.get(key);
    const correctIndex = scoring ? scoring.correctIndex : 0;
    const answer = decisionAnswerMap.get(key);
    const selectedIndex = answer ? answer.selectedIndex : -1;
    const correct = selectedIndex === correctIndex;
    decisionMax += 5;
    if (correct) {
      decisionCorrect += 1;
      decisionPoints += 5;
    }
    decisionResults.push({
      questionKey: key,
      selectedIndex,
      correctIndex,
      correct,
      pendingReview: false,
    });
  }

  const openToCreate = openKeys
    .map((key) => ({ key, row: openByKey.get(key), text: openAnswerMap.get(key) ?? '' }))
    .filter((item): item is { key: string; row: Row; text: string } => Boolean(item.row));
  const simulationToCreate = simulationKeys
    .map((key) => ({ key, row: simulationByKey.get(key), trace: simulationMap.get(key) ?? '' }))
    .filter((item): item is { key: string; row: Row; trace: string } => Boolean(item.row));

  const openMax = openToCreate.reduce((sum, item) => sum + toInt(item.row.max_score), 0);
  const simulationMax = simulationToCreate.reduce((sum, item) => sum + toInt(item.row.max_score), 0);
  const mcqMax = mcqResults.length;
  const autoPoints = mcqCorrect + decisionPoints;
  const autoMax = mcqMax + decisionMax;
  const pendingManual = openToCreate.length + simulationToCreate.length;
  const provisionalScore = autoMax > 0 ? Math.round((autoPoints / autoMax) * 100) : 0;
  const pendingReview = pendingManual > 0;

  const finalAnswers = JSON.stringify([
    {
      questionKey: '__exam_meta__',
      selectedIndex: -1,
      correct: false,
      autoPoints,
      autoMax,
      manualMax: openMax + simulationMax,
    },
    ...mcqResults,
    ...decisionResults,
  ]);

  let finalAttempt: Row | undefined;
  if (existingAttemptId === null) {
    [finalAttempt] = await query<Row>(sql`
      INSERT INTO training_attempts
        (user_id, assessment_type, assessment_id, variant, score, passed, answers,
         rubric_scores, reviewed_at)
      VALUES (${userId}, 'final', ${variantId}, ${String(variant.variant)}, ${provisionalScore},
              ${!pendingReview && provisionalScore >= toInt(variant.passing_score)},
              ${finalAnswers}::jsonb,
              ${JSON.stringify({})}::jsonb,
              ${pendingReview ? null : new Date()})
      RETURNING id, created_at
    `);
  } else {
    [finalAttempt] = await query<Row>(sql`
      UPDATE training_attempts
         SET variant = ${String(variant.variant)},
             score = ${provisionalScore},
             passed = ${!pendingReview && provisionalScore >= toInt(variant.passing_score)},
             answers = ${finalAnswers}::jsonb,
             rubric_scores = ${JSON.stringify({})}::jsonb,
             reviewed_at = ${pendingReview ? null : new Date()}
       WHERE id = ${existingAttemptId}
       RETURNING id, created_at
    `);
  }
  const finalAttemptId = toInt(finalAttempt?.id);

  const openAttemptIds: number[] = [];
  for (const item of openToCreate) {
    if (!item.text) continue;
    const [row] = await query<Row>(sql`
      INSERT INTO training_attempts
        (user_id, assessment_type, assessment_id, score, passed, answers, rubric_scores)
      VALUES (${userId}, 'open', ${toInt(item.row.id)}, 0, FALSE,
              ${JSON.stringify([{
                questionKey: item.key,
                selectedIndex: -1,
                correct: false,
                text: item.text,
              }])}::jsonb,
              ${JSON.stringify({ examAttemptId: finalAttemptId })}::jsonb)
      RETURNING id
    `);
    openAttemptIds.push(toInt(row?.id));
  }

  const simulationAttemptIds: number[] = [];
  for (const item of simulationToCreate) {
    if (!item.trace) continue;
    const [row] = await query<Row>(sql`
      INSERT INTO training_attempts
        (user_id, assessment_type, assessment_id, score, passed, answers, rubric_scores)
      VALUES (${userId}, 'simulation', ${toInt(item.row.id)}, 0, FALSE,
              ${JSON.stringify([{
                questionKey: item.key,
                selectedIndex: -1,
                correct: false,
                text: item.trace,
              }])}::jsonb,
              ${JSON.stringify({ examAttemptId: finalAttemptId })}::jsonb)
      RETURNING id
    `);
    simulationAttemptIds.push(toInt(row?.id));
  }

  return {
    id: finalAttemptId,
    variantId,
    variant: String(variant.variant),
    score: provisionalScore,
    passingScore: toInt(variant.passing_score),
    passed: !pendingReview && provisionalScore >= toInt(variant.passing_score),
    pendingReview,
    createdAt: toIso(finalAttempt?.created_at) ?? new Date().toISOString(),
    sections: {
      mcq: { total: mcqResults.length, correct: mcqCorrect },
      decisions: { total: decisionResults.length, correct: decisionCorrect },
      openAnswers: {
        total: openToCreate.length,
        pending: openAttemptIds.length,
        attemptIds: openAttemptIds,
      },
      simulations: {
        total: simulationToCreate.length,
        pending: simulationAttemptIds.length,
        attemptIds: simulationAttemptIds,
      },
    },
    results: [...mcqResults, ...decisionResults],
  };
}

/**
 * Soumet l'examen attaché à une tentative ouverte par `start`. Même barrière
 * que le quiz : appartenance, expiration, unicité de la soumission.
 */
export async function submitExamAttemptById(
  userId: number,
  attemptId: number,
  input: TrainingV2ExamAttemptInput,
): Promise<TrainingV2ExamAttemptResult> {
  const [attempt] = await query<DraftAttemptRow>(sql`
    SELECT id, user_id, quiz_id, assessment_type, assessment_id, variant,
           rubric_scores, created_at
      FROM training_attempts
     WHERE id = ${attemptId}
     LIMIT 1
  `);
  if (!attempt) {
    throw new TrainingV2Error(404, 'Tentative introuvable', 'attempt_not_found');
  }
  if (toInt(attempt.user_id) !== userId) {
    throw new TrainingV2Error(403, 'Cette tentative appartient à un autre agent', 'attempt_forbidden');
  }
  if (String(attempt.assessment_type) !== 'final') {
    throw new TrainingV2Error(409, 'Cette tentative n’est pas un examen', 'attempt_not_submittable');
  }
  if (!isDraftRubric(attempt.rubric_scores)) {
    throw new TrainingV2Error(
      409,
      'Cette tentative a déjà été soumise',
      'attempt_already_submitted',
    );
  }
  const expiresAt = draftExpiresAt(attempt.rubric_scores);
  if (expiresAt && Date.parse(expiresAt) <= Date.now()) {
    await query(sql`DELETE FROM training_attempts WHERE id = ${attemptId}`);
    throw new TrainingV2Error(
      410,
      'Cette tentative a expiré : recommencez l’examen',
      'attempt_expired',
    );
  }
  await purgeExpiredDrafts();

  const variantId = toNullableInt(attempt.assessment_id);
  if (variantId === null) {
    throw new TrainingV2Error(409, 'Tentative d’examen sans variante', 'attempt_incomplete');
  }
  return submitExamAttempt(userId, variantId, input, attemptId);
}

/* ========================================================================= *
 * /me — PROGRESSION, TENTATIVES, CERTIFICATION
 * ========================================================================= */

export interface TrainingV2AttemptView {
  id: number;
  assessmentType: string;
  quizId: number | null;
  assessmentId: number | null;
  variant: string | null;
  status: 'graded' | 'pending_review';
  score: number | null;
  passed: boolean;
  correctCount: number | null;
  totalCount: number | null;
  feedback: string | null;
  createdAt: string;
  reviewedAt: string | null;
}

export interface TrainingV2MissingItem {
  type: 'program' | 'module' | 'quiz' | 'exam' | 'review';
  code: string;
  label: string;
  count?: number;
}

export interface TrainingV2CertificationView {
  id: number;
  level: string;
  source: string;
  status: string;
  score: number | null;
  issuedAt: string | null;
  expiresAt: string | null;
  contentVersion: string | null;
}

export interface TrainingV2Me {
  locale: string;
  program: TrainingV2ProgramView | null;
  modules: Array<{
    id: number;
    key: string;
    title: string;
    percent: number;
    status: string;
    lessonsCompleted: number;
    lessonsTotal: number;
  }>;
  attempts: TrainingV2AttemptView[];
  certifications: TrainingV2CertificationView[];
  certification: TrainingV2CertificationView | null;
  certified: boolean;
  pendingReviews: number;
  missing: TrainingV2MissingItem[];
  generatedAt: string;
}

export async function getAgentMe(
  userId: number,
  options: { locale?: string | null } = {},
): Promise<TrainingV2Me> {
  const locale = await resolveAgentLocale(userId, options.locale);
  const program = await loadPublishedProgram(locale);

  const attemptRows = await query<Row>(sql`
    SELECT id, assessment_type, quiz_id, assessment_id, variant, score, passed,
           answers, reviewed_at, created_at
      FROM training_attempts
     WHERE user_id = ${userId}
       AND COALESCE(rubric_scores->>'draft', 'false') <> 'true'
     ORDER BY created_at DESC, id DESC
     LIMIT 200
  `);

  const attempts: TrainingV2AttemptView[] = attemptRows.map((row) => {
    const type = String(row.assessment_type);
    const human = type === 'open' || type === 'simulation';
    const isFinal = type === 'final';
    const reviewed = row.reviewed_at !== null && row.reviewed_at !== undefined;
    const answers = Array.isArray(row.answers) ? (row.answers as Array<Record<string, unknown>>) : [];
    const scoredAnswers = answers.filter((item) => item.questionKey !== '__exam_meta__');
    const feedback = answers.find((item) => typeof item.feedback === 'string')?.feedback;
    const correctCount = scoredAnswers.filter((item) => item.correct === true).length;
    const pending = human ? !reviewed : isFinal ? !reviewed : false;
    return {
      id: toInt(row.id),
      assessmentType: type,
      quizId: row.quiz_id === null ? null : toInt(row.quiz_id),
      assessmentId: row.assessment_id === null ? null : toInt(row.assessment_id),
      variant: row.variant === null ? null : String(row.variant),
      status: pending ? 'pending_review' : 'graded',
      score: pending ? null : toInt(row.score),
      passed: pending ? false : toBool(row.passed),
      correctCount: scoredAnswers.length > 0 ? correctCount : null,
      totalCount: scoredAnswers.length > 0 ? scoredAnswers.length : null,
      feedback: typeof feedback === 'string' ? feedback : null,
      createdAt: toIso(row.created_at) ?? '',
      reviewedAt: toIso(row.reviewed_at),
    };
  });

  const certRows = await query<Row>(sql`
    SELECT id, level, source, status, score, issued_at, expires_at, content_version
      FROM training_certifications
     WHERE user_id = ${userId} AND level = 'N1' AND status = 'active'
       AND (expires_at IS NULL OR expires_at > NOW())
     ORDER BY issued_at DESC, id DESC
  `);
  const certifications: TrainingV2CertificationView[] = certRows.map((row) => ({
    id: toInt(row.id),
    level: String(row.level),
    source: String(row.source),
    status: String(row.status),
    score: row.score === null ? null : toInt(row.score),
    issuedAt: toIso(row.issued_at),
    expiresAt: toIso(row.expires_at),
    contentVersion: row.content_version === null ? null : String(row.content_version),
  }));

  const missing: TrainingV2MissingItem[] = [];
  let modules: TrainingV2Me['modules'] = [];

  if (!program) {
    missing.push({
      type: 'program',
      code: 'program_not_published',
      label: 'Aucun programme publié pour votre locale',
    });
  } else {
    const rows = await loadCatalogModules(program.id, userId);
    modules = rows.map((row) => {
      const lessonsTotal = toInt(row.lessons_total);
      const lessonsCompleted = toInt(row.lessons_completed);
      const percent = lessonsTotal > 0 ? Math.round((lessonsCompleted / lessonsTotal) * 100) : 0;
      return {
        id: toInt(row.id),
        key: String(row.key),
        title: String(row.title),
        percent,
        status: percent >= 100 ? 'completed' : percent > 0 ? 'in_progress' : 'not_started',
        lessonsCompleted,
        lessonsTotal,
      };
    });

    for (const moduleRow of rows) {
      const percent = toInt(moduleRow.lessons_total) > 0
        ? Math.round((toInt(moduleRow.lessons_completed) / toInt(moduleRow.lessons_total)) * 100)
        : 0;
      if (toBool(moduleRow.is_required) && percent < 100) {
        missing.push({
          type: 'module',
          code: String(moduleRow.key),
          label: `Terminer le module ${String(moduleRow.title)}`,
        });
      }
      if (moduleRow.quiz_id !== null && !toBool(moduleRow.quiz_passed)) {
        missing.push({
          type: 'quiz',
          code: String(moduleRow.key),
          label: `Réussir le quiz ${String(moduleRow.quiz_title ?? moduleRow.key)}`,
        });
      }
    }

    const [examPassed] = await query<Row>(sql`
      SELECT 1 AS ok FROM training_attempts
       WHERE user_id = ${userId} AND assessment_type = 'final' AND passed = TRUE
       LIMIT 1
    `);
    if (!examPassed) {
      missing.push({
        type: 'exam',
        code: 'final_exam',
        label: 'Réussir l’examen final (FINAL-A ou FINAL-B)',
      });
    }
  }

  const [pendingRow] = await query<{ count: number }>(sql`
    SELECT COUNT(*)::int AS count FROM training_attempts
     WHERE user_id = ${userId}
       AND assessment_type IN ('open', 'simulation')
       AND reviewed_at IS NULL
  `);
  const pendingReviews = toInt(pendingRow?.count);
  if (pendingReviews > 0) {
    missing.push({
      type: 'review',
      code: 'pending_review',
      label: 'Attendre la relecture de vos productions',
      count: pendingReviews,
    });
  }

  return {
    locale,
    program: program ? mapProgram(program) : null,
    modules,
    attempts,
    certifications,
    certification: certifications[0] ?? null,
    certified: certifications.length > 0,
    pendingReviews,
    missing,
    generatedAt: new Date().toISOString(),
  };
}

/* ========================================================================= *
 * ADMIN — PROGRAMMES, REVUE, NOTATION, PUBLICATION, MARCHÉS, STATS
 * ========================================================================= */

export interface TrainingV2AdminProgram {
  id: number;
  key: string;
  title: string;
  version: string;
  locale: string;
  market: string | null;
  status: string;
  updatedAt: string | null;
  modules: number;
  lessons: number;
  quizzes: number;
  questions: number;
  openAnswers: number;
  decisionCases: number;
  simulations: number;
  exams: number;
  reviewsPending: number;
  reviewsApproved: number;
  reviewsRejected: number;
  marketStatus: string | null;
  publishedAt: string | null;
}

export async function listAdminPrograms(): Promise<TrainingV2AdminProgram[]> {
  const rows = await query<Row>(sql`
    SELECT p.id, p.key, p.title, p.version, p.locale, p.market, p.status, p.updated_at,
           (SELECT COUNT(*)::int FROM training_modules m WHERE m.program_id = p.id) AS modules,
           (SELECT COUNT(*)::int FROM training_lessons l WHERE l.program_id = p.id) AS lessons,
           (SELECT COUNT(*)::int FROM training_quizzes q WHERE q.program_id = p.id) AS quizzes,
           (SELECT COUNT(*)::int FROM training_questions q WHERE q.program_id = p.id) AS questions,
           (SELECT COUNT(*)::int FROM training_open_answers oa
              JOIN training_modules m ON m.id = oa.module_id WHERE m.program_id = p.id) AS open_answers,
           (SELECT COUNT(*)::int FROM training_decision_cases dc
              JOIN training_modules m ON m.id = dc.module_id WHERE m.program_id = p.id) AS decision_cases,
           (SELECT COUNT(*)::int FROM training_simulations s
              JOIN training_modules m ON m.id = s.module_id WHERE m.program_id = p.id) AS simulations,
           (SELECT COUNT(*)::int FROM training_exam_variants e WHERE e.program_id = p.id) AS exams,
           (SELECT COUNT(*)::int FROM training_review_queue r
             WHERE r.program_id = p.id AND r.status = 'pending') AS reviews_pending,
           (SELECT COUNT(*)::int FROM training_review_queue r
             WHERE r.program_id = p.id AND r.status = 'approved') AS reviews_approved,
           (SELECT COUNT(*)::int FROM training_review_queue r
             WHERE r.program_id = p.id AND r.status = 'rejected') AS reviews_rejected,
           (SELECT ma.status FROM training_market_approvals ma
             WHERE ma.locale = p.locale AND ma.market = p.market LIMIT 1) AS market_status,
           (SELECT MAX(pub.published_at) FROM training_publications pub
             WHERE pub.program_id = p.id) AS published_at
      FROM training_programs p
     ORDER BY p.locale, p.id
  `);

  return rows.map((row) => ({
    id: toInt(row.id),
    key: String(row.key),
    title: String(row.title),
    version: String(row.version),
    locale: String(row.locale),
    market: row.market === null ? null : String(row.market),
    status: String(row.status),
    updatedAt: toIso(row.updated_at),
    modules: toInt(row.modules),
    lessons: toInt(row.lessons),
    quizzes: toInt(row.quizzes),
    questions: toInt(row.questions),
    openAnswers: toInt(row.open_answers),
    decisionCases: toInt(row.decision_cases),
    simulations: toInt(row.simulations),
    exams: toInt(row.exams),
    reviewsPending: toInt(row.reviews_pending),
    reviewsApproved: toInt(row.reviews_approved),
    reviewsRejected: toInt(row.reviews_rejected),
    marketStatus: row.market_status === null ? null : String(row.market_status),
    publishedAt: toIso(row.published_at),
  }));
}

/* ------------------------------------------------------------------------- *
 * DÉTAIL D'UN PROGRAMME — structure complète, sans corrigé
 * ------------------------------------------------------------------------- */

export interface TrainingV2AdminLesson {
  id: number;
  key: string;
  title: string;
  kind: string;
  orderIndex: number;
  durationMinutes: number;
  isPublished: boolean;
}

export interface TrainingV2AdminModule {
  id: number;
  key: string;
  title: string;
  objective: string;
  description: string | null;
  orderIndex: number;
  durationMinutes: number;
  isRequired: boolean;
  isPublished: boolean;
  isArchived: boolean;
  contentVersion: string;
  lessonsTotal: number;
  lessonsPublished: number;
  lessons: TrainingV2AdminLesson[];
  quiz: {
    id: number;
    key: string;
    title: string;
    passingScore: number;
    maxAttempts: number;
    drawCount: number;
    durationMinutes: number;
    isPublished: boolean;
    questions: number;
  } | null;
  openAnswers: number;
  decisionCases: number;
  simulations: number;
}

export interface TrainingV2AdminProgramDetail {
  program: TrainingV2ProgramView & {
    updatedAt: string | null;
    publishedAt: string | null;
  };
  volumes: {
    modules: number;
    lessons: number;
    lessonsPublished: number;
    quizzes: number;
    questions: number;
    openAnswers: number;
    decisionCases: number;
    simulations: number;
    exams: number;
  };
  modules: TrainingV2AdminModule[];
  generatedAt: string;
}

/** Détail éditorial d'un programme : ordre, statuts et volumes, jamais un corrigé. */
export async function getAdminProgramDetail(
  programId: number,
): Promise<TrainingV2AdminProgramDetail> {
  const [program] = await query<ProgramRow & { updated_at: unknown }>(sql`
    SELECT id, key, title, version, locale, market, status, updated_at
      FROM training_programs
     WHERE id = ${programId}
     LIMIT 1
  `);
  if (!program) {
    throw new TrainingV2Error(404, 'Programme introuvable', 'program_not_found');
  }

  const [publishedRow] = await query<{ published_at: unknown }>(sql`
    SELECT MAX(published_at) AS published_at
      FROM training_publications WHERE program_id = ${programId}
  `);

  const [moduleRows, lessonRows, quizRows, openRows, decisionRows, simulationRows, examRows, questionRow] =
    await Promise.all([
      query<Row>(sql`
        SELECT id, key, title, objective, description, order_index, duration_minutes,
               is_required, is_published, is_archived, content_version
          FROM training_modules
         WHERE program_id = ${programId}
         ORDER BY order_index, id
      `),
      query<Row>(sql`
        SELECT id, module_id, key, title, kind, order_index, duration_minutes, is_published
          FROM training_lessons
         WHERE program_id = ${programId}
         ORDER BY module_id, order_index, id
      `),
      query<Row>(sql`
        SELECT id, module_id, key, title, passing_score, max_attempts, draw_count,
               duration_minutes, is_published
          FROM training_quizzes
         WHERE program_id = ${programId} AND kind = 'module'
         ORDER BY module_id, id
      `),
      query<Row>(sql`
        SELECT m.id AS module_id, COUNT(oa.id)::int AS count
          FROM training_modules m
          LEFT JOIN training_open_answers oa ON oa.module_id = m.id
         WHERE m.program_id = ${programId}
         GROUP BY m.id
      `),
      query<Row>(sql`
        SELECT m.id AS module_id, COUNT(dc.id)::int AS count
          FROM training_modules m
          LEFT JOIN training_decision_cases dc ON dc.module_id = m.id
         WHERE m.program_id = ${programId}
         GROUP BY m.id
      `),
      query<Row>(sql`
        SELECT m.id AS module_id, COUNT(s.id)::int AS count
          FROM training_modules m
          LEFT JOIN training_simulations s ON s.module_id = m.id
         WHERE m.program_id = ${programId}
         GROUP BY m.id
      `),
      query<Row>(sql`
        SELECT id, key, variant, title, passing_score, is_published
          FROM training_exam_variants
         WHERE program_id = ${programId}
         ORDER BY variant
      `),
      query<Row>(sql`
        SELECT quiz_id, COUNT(*)::int AS count
          FROM training_questions
         WHERE program_id = ${programId}
         GROUP BY quiz_id
      `),
    ]);

  const lessonsByModule = new Map<number, TrainingV2AdminLesson[]>();
  for (const row of lessonRows) {
    const moduleId = toInt(row.module_id);
    const list = lessonsByModule.get(moduleId) ?? [];
    list.push({
      id: toInt(row.id),
      key: String(row.key),
      title: String(row.title),
      kind: String(row.kind),
      orderIndex: toInt(row.order_index),
      durationMinutes: toInt(row.duration_minutes),
      isPublished: toBool(row.is_published),
    });
    lessonsByModule.set(moduleId, list);
  }

  const quizByModule = new Map<number, Row>();
  for (const row of quizRows) {
    const moduleId = toNullableInt(row.module_id);
    if (moduleId !== null) quizByModule.set(moduleId, row);
  }
  const questionCountByQuiz = new Map<number, number>();
  for (const row of questionRow) {
    const quizId = toNullableInt(row.quiz_id);
    if (quizId !== null) questionCountByQuiz.set(quizId, toInt(row.count));
  }
  const countByModule = (source: Row[]): Map<number, number> => {
    const map = new Map<number, number>();
    for (const row of source) map.set(toInt(row.module_id), toInt(row.count));
    return map;
  };
  const openCounts = countByModule(openRows);
  const decisionCounts = countByModule(decisionRows);
  const simulationCounts = countByModule(simulationRows);

  const modules: TrainingV2AdminModule[] = moduleRows.map((row) => {
    const moduleId = toInt(row.id);
    const lessons = lessonsByModule.get(moduleId) ?? [];
    const quizRow = quizByModule.get(moduleId);
    return {
      id: moduleId,
      key: String(row.key),
      title: String(row.title),
      objective: String(row.objective),
      description: row.description === null ? null : String(row.description),
      orderIndex: toInt(row.order_index),
      durationMinutes: toInt(row.duration_minutes),
      isRequired: toBool(row.is_required),
      isPublished: toBool(row.is_published),
      isArchived: toBool(row.is_archived),
      contentVersion: String(row.content_version),
      lessonsTotal: lessons.length,
      lessonsPublished: lessons.filter((lesson) => lesson.isPublished).length,
      lessons,
      quiz: quizRow
        ? {
            id: toInt(quizRow.id),
            key: String(quizRow.key),
            title: String(quizRow.title),
            passingScore: toInt(quizRow.passing_score),
            maxAttempts: toInt(quizRow.max_attempts),
            drawCount: toInt(quizRow.draw_count),
            durationMinutes: toInt(quizRow.duration_minutes),
            isPublished: toBool(quizRow.is_published),
            questions: questionCountByQuiz.get(toInt(quizRow.id)) ?? 0,
          }
        : null,
      openAnswers: openCounts.get(moduleId) ?? 0,
      decisionCases: decisionCounts.get(moduleId) ?? 0,
      simulations: simulationCounts.get(moduleId) ?? 0,
    };
  });

  return {
    program: {
      ...mapProgram(program),
      updatedAt: toIso(program.updated_at),
      publishedAt: toIso(publishedRow?.published_at),
    },
    volumes: {
      modules: modules.length,
      lessons: lessonRows.length,
      lessonsPublished: lessonRows.filter((row) => toBool(row.is_published)).length,
      quizzes: quizRows.length,
      questions: questionRow.reduce((sum, row) => sum + toInt(row.count), 0),
      openAnswers: openRows.reduce((sum, row) => sum + toInt(row.count), 0),
      decisionCases: decisionRows.reduce((sum, row) => sum + toInt(row.count), 0),
      simulations: simulationRows.reduce((sum, row) => sum + toInt(row.count), 0),
      exams: examRows.length,
    },
    modules,
    generatedAt: new Date().toISOString(),
  };
}

/* ------------------------------------------------------------------------- *
 * PUBLICATIONS — LISTE AVEC AUTEUR
 * ------------------------------------------------------------------------- */

export interface TrainingV2AdminPublication {
  publicationId: number;
  programId: number;
  programKey: string;
  programTitle: string;
  locale: string;
  version: string;
  marketStatus: Record<string, string>;
  author: { id: number; name: string } | null;
  /** Auteur à plat, pour les tableaux qui n’emboîtent pas l’objet. */
  authorName: string | null;
  publishedBy: number | null;
  publishedAt: string | null;
  notes: string | null;
}

export async function listAdminPublications(): Promise<TrainingV2AdminPublication[]> {
  const rows = await query<Row>(sql`
    SELECT pub.id, pub.program_id, p.key AS program_key, p.title AS program_title,
           pub.locale, pub.version, pub.market_status, pub.published_by,
           u.name AS author_name, pub.published_at, pub.notes
      FROM training_publications pub
      JOIN training_programs p ON p.id = pub.program_id
      LEFT JOIN users u ON u.id = pub.published_by
     ORDER BY pub.published_at DESC, pub.id DESC
  `);

  return rows.map((row) => ({
    publicationId: toInt(row.id),
    programId: toInt(row.program_id),
    programKey: String(row.program_key),
    programTitle: String(row.program_title),
    locale: String(row.locale),
    version: String(row.version),
    marketStatus: asObject(row.market_status) as Record<string, string>,
    author: row.published_by === null
      ? null
      : { id: toInt(row.published_by), name: String(row.author_name ?? '') },
    authorName: row.author_name === null || row.author_name === undefined
      ? null
      : String(row.author_name),
    publishedBy: row.published_by === null ? null : toInt(row.published_by),
    publishedAt: toIso(row.published_at),
    notes: row.notes === null ? null : String(row.notes),
  }));
}

/* ------------------------------------------------------------------------- *
 * FILE DES PRODUCTIONS À NOTER
 * ------------------------------------------------------------------------- */

export interface TrainingV2PendingAttemptItem {
  id: number;
  assessmentType: 'open' | 'simulation';
  assessmentId: number | null;
  agent: { id: number; name: string; email: string };
  program: { id: number; title: string; locale: string } | null;
  module: { id: number; key: string; title: string } | null;
  item: { key: string; title: string; maxScore: number };
  submittedAt: string;
}

/** Tentatives ouvertes/simulations non notées, avec agent, module et date. */
export async function listPendingManualAttempts(
  type?: 'open' | 'simulation',
): Promise<TrainingV2PendingAttemptItem[]> {
  const rows = type
    ? await query<Row>(sql`
        SELECT a.id, a.assessment_type, a.assessment_id, a.created_at,
               u.id AS agent_id, u.name AS agent_name, u.email AS agent_email,
               COALESCE(oa.key, s.key) AS item_key,
               COALESCE(oa.prompt, s.title) AS item_title,
               COALESCE(oa.max_score, s.max_score) AS max_score,
               m.id AS module_id, m.key AS module_key, m.title AS module_title,
               p.id AS program_id, p.title AS program_title, p.locale AS program_locale
          FROM training_attempts a
          JOIN users u ON u.id = a.user_id
          LEFT JOIN training_open_answers oa
            ON a.assessment_type = 'open' AND oa.id = a.assessment_id
          LEFT JOIN training_simulations s
            ON a.assessment_type = 'simulation' AND s.id = a.assessment_id
          LEFT JOIN training_modules m ON m.id = COALESCE(oa.module_id, s.module_id)
          LEFT JOIN training_programs p ON p.id = m.program_id
         WHERE a.reviewed_at IS NULL
           AND a.assessment_type = ${type}
           AND COALESCE(a.rubric_scores->>'draft', 'false') <> 'true'
         ORDER BY a.created_at, a.id
      `)
    : await query<Row>(sql`
        SELECT a.id, a.assessment_type, a.assessment_id, a.created_at,
               u.id AS agent_id, u.name AS agent_name, u.email AS agent_email,
               COALESCE(oa.key, s.key) AS item_key,
               COALESCE(oa.prompt, s.title) AS item_title,
               COALESCE(oa.max_score, s.max_score) AS max_score,
               m.id AS module_id, m.key AS module_key, m.title AS module_title,
               p.id AS program_id, p.title AS program_title, p.locale AS program_locale
          FROM training_attempts a
          JOIN users u ON u.id = a.user_id
          LEFT JOIN training_open_answers oa
            ON a.assessment_type = 'open' AND oa.id = a.assessment_id
          LEFT JOIN training_simulations s
            ON a.assessment_type = 'simulation' AND s.id = a.assessment_id
          LEFT JOIN training_modules m ON m.id = COALESCE(oa.module_id, s.module_id)
          LEFT JOIN training_programs p ON p.id = m.program_id
         WHERE a.reviewed_at IS NULL
           AND a.assessment_type IN ('open', 'simulation')
           AND COALESCE(a.rubric_scores->>'draft', 'false') <> 'true'
         ORDER BY a.created_at, a.id
      `);

  return rows.map((row) => ({
    id: toInt(row.id),
    assessmentType: String(row.assessment_type) as 'open' | 'simulation',
    assessmentId: toNullableInt(row.assessment_id),
    agent: {
      id: toInt(row.agent_id),
      name: String(row.agent_name),
      email: String(row.agent_email),
    },
    program: row.program_id === null
      ? null
      : {
          id: toInt(row.program_id),
          title: String(row.program_title),
          locale: String(row.program_locale),
        },
    module: row.module_id === null
      ? null
      : {
          id: toInt(row.module_id),
          key: String(row.module_key),
          title: String(row.module_title),
        },
    item: {
      key: String(row.item_key ?? ''),
      title: String(row.item_title ?? ''),
      maxScore: toInt(row.max_score),
    },
    submittedAt: toIso(row.created_at) ?? '',
  }));
}

/* ------------------------------------------------------------------------- *
 * MARCHÉS — LISTE DES APPROBATIONS
 * ------------------------------------------------------------------------- */

export interface TrainingV2AdminMarketApproval extends TrainingV2MarketApproval {
  author: { id: number; name: string } | null;
}

export async function listMarketApprovals(): Promise<TrainingV2AdminMarketApproval[]> {
  const rows = await query<Row>(sql`
    SELECT ma.id, ma.market, ma.locale, ma.status, ma.approved_by,
           u.name AS author_name, ma.approved_at, ma.evidence, ma.notes
      FROM training_market_approvals ma
      LEFT JOIN users u ON u.id = ma.approved_by
     ORDER BY ma.market, ma.locale
  `);

  return rows.map((row) => ({
    id: toInt(row.id),
    market: String(row.market),
    locale: String(row.locale),
    status: String(row.status),
    approvedBy: row.approved_by === null ? null : toInt(row.approved_by),
    approvedAt: toIso(row.approved_at),
    evidence: row.evidence === null ? null : String(row.evidence),
    notes: row.notes === null ? null : String(row.notes),
    author: row.approved_by === null
      ? null
      : { id: toInt(row.approved_by), name: String(row.author_name ?? '') },
  }));
}

export interface TrainingV2ReviewItem {
  id: number;
  programId: number;
  programLocale: string;
  itemType: string;
  itemRef: string;
  status: string;
  decisionNotes: string | null;
  reviewerId: number | null;
  createdAt: string;
  decidedAt: string | null;
}

export async function listReviewQueue(status?: string): Promise<TrainingV2ReviewItem[]> {
  const rows = status
    ? await query<Row>(sql`
        SELECT r.id, r.program_id, p.locale AS program_locale, r.item_type, r.item_ref,
               r.status, r.decision_notes, r.reviewer_id, r.created_at, r.decided_at
          FROM training_review_queue r
          JOIN training_programs p ON p.id = r.program_id
         WHERE r.status = ${status}
         ORDER BY r.created_at, r.id
      `)
    : await query<Row>(sql`
        SELECT r.id, r.program_id, p.locale AS program_locale, r.item_type, r.item_ref,
               r.status, r.decision_notes, r.reviewer_id, r.created_at, r.decided_at
          FROM training_review_queue r
          JOIN training_programs p ON p.id = r.program_id
         ORDER BY r.created_at, r.id
      `);

  return rows.map((row) => ({
    id: toInt(row.id),
    programId: toInt(row.program_id),
    programLocale: String(row.program_locale),
    itemType: String(row.item_type),
    itemRef: String(row.item_ref),
    status: String(row.status),
    decisionNotes: row.decision_notes === null ? null : String(row.decision_notes),
    reviewerId: row.reviewer_id === null ? null : toInt(row.reviewer_id),
    createdAt: toIso(row.created_at) ?? '',
    decidedAt: toIso(row.decided_at),
  }));
}

export async function decideReview(input: {
  reviewId: number;
  decision: 'approve' | 'reject';
  notes?: string | null;
  adminId: number;
}): Promise<TrainingV2ReviewItem> {
  const [existing] = await query<Row>(sql`
    SELECT id, status FROM training_review_queue WHERE id = ${input.reviewId} LIMIT 1
  `);
  if (!existing) throw new TrainingV2Error(404, 'Entrée de revue introuvable', 'review_not_found');

  const status = input.decision === 'approve' ? 'approved' : 'rejected';
  const [row] = await query<Row>(sql`
    UPDATE training_review_queue
       SET status = ${status},
           reviewer_id = ${input.adminId},
           decision_notes = ${input.notes ?? null},
           decided_at = NOW()
     WHERE id = ${input.reviewId}
     RETURNING id, program_id, item_type, item_ref, status, decision_notes,
               reviewer_id, created_at, decided_at
  `);

  const [program] = await query<Row>(sql`
    SELECT locale FROM training_programs WHERE id = ${toInt(row?.program_id)} LIMIT 1
  `);

  await audit({
    entity: 'training_review_queue',
    entityId: input.reviewId,
    action: 'training_review_decision',
    actorUserId: input.adminId,
    before: { status: String(existing.status) },
    after: { status, notes: input.notes ?? null },
  });

  return {
    id: toInt(row?.id),
    programId: toInt(row?.program_id),
    programLocale: String(program?.locale ?? ''),
    itemType: String(row?.item_type),
    itemRef: String(row?.item_ref),
    status: String(row?.status),
    decisionNotes: row?.decision_notes === null ? null : String(row?.decision_notes),
    reviewerId: row?.reviewer_id === null ? null : toInt(row?.reviewer_id),
    createdAt: toIso(row?.created_at) ?? '',
    decidedAt: toIso(row?.decided_at),
  };
}

export interface TrainingV2GradeResult {
  id: number;
  assessmentType: string;
  assessmentId: number | null;
  reviewerId: number;
  reviewedAt: string | null;
  points: number;
  maxScore: number;
  score: number;
  passed: boolean;
  feedback: string | null;
  rubric: Record<string, number>;
}

export async function gradeAttempt(input: {
  attemptId: number;
  points: number;
  feedback?: string | null;
  rubric?: Record<string, number>;
  adminId: number;
  /**
   * Dérogation EXPLICITE d'un administrateur pour renoter une tentative déjà
   * notée. Sans ce flag, une seconde notation est refusée (409
   * `already_graded`) : la note est une preuve, pas un formulaire éditable.
   */
  force?: boolean;
}): Promise<TrainingV2GradeResult> {
  const [attempt] = await query<Row>(sql`
    SELECT a.id, a.assessment_type, a.assessment_id, a.answers, a.score,
           a.reviewed_at, a.reviewer_id, a.rubric_scores,
           oa.max_score AS open_max, s.max_score AS simulation_max
      FROM training_attempts a
      LEFT JOIN training_open_answers oa
        ON a.assessment_type = 'open' AND oa.id = a.assessment_id
      LEFT JOIN training_simulations s
        ON a.assessment_type = 'simulation' AND s.id = a.assessment_id
     WHERE a.id = ${input.attemptId}
     LIMIT 1
  `);
  if (!attempt) throw new TrainingV2Error(404, 'Tentative introuvable', 'attempt_not_found');

  // Une tentative déjà notée ne se renote que sur dérogation explicite.
  const alreadyReviewed = attempt.reviewed_at !== null && attempt.reviewed_at !== undefined;
  if (alreadyReviewed && input.force !== true) {
    throw new TrainingV2Error(
      409,
      'Cette tentative est déjà notée ; utilisez le forçage administrateur pour la renoter',
      'already_graded',
      { reviewedAt: toIso(attempt.reviewed_at), score: toInt(attempt.score) },
    );
  }

  const type = String(attempt.assessment_type);
  if (type !== 'open' && type !== 'simulation') {
    throw new TrainingV2Error(
      409,
      'Seules les réponses ouvertes et les simulations se notent manuellement',
      'attempt_not_gradable',
    );
  }
  const maxScore = toInt(type === 'open' ? attempt.open_max : attempt.simulation_max);
  if (maxScore <= 0) {
    throw new TrainingV2Error(409, 'Barème introuvable', 'max_score_missing');
  }
  if (!Number.isFinite(input.points) || input.points < 0 || input.points > maxScore) {
    throw new TrainingV2Error(400, 'Note hors barème', 'points_out_of_range', { maxScore });
  }

  const score = Math.round((input.points / maxScore) * 100);
  const passed = score >= 50;
  const rubric = input.rubric ?? {};
  // On PRÉSERVE les métadonnées déjà portées par la tentative : c'est
  // `examAttemptId` qui relie une production à son examen final. Écraser
  // `rubric_scores` ici rendrait la note finale impossible à recomposer.
  const mergedRubric: Record<string, number> = {
    ...asObject(attempt.rubric_scores) as Record<string, number>,
    ...rubric,
  };
  const existingAnswers = Array.isArray(attempt.answers)
    ? (attempt.answers as Array<Record<string, unknown>>)
    : [];
  const answers = existingAnswers.map((item) => ({
    ...item,
    feedback: input.feedback ?? null,
  }));

  const gradedAt = new Date();
  const gradedRows = await query<{ id: number }>(sql`
    UPDATE training_attempts
       SET score = ${score},
           passed = ${passed},
           reviewer_id = ${input.adminId},
           reviewed_at = NOW(),
           rubric_scores = ${JSON.stringify(mergedRubric)}::jsonb,
           answers = ${JSON.stringify(answers)}::jsonb
     WHERE id = ${input.attemptId}
       ${input.force === true ? sql`` : sql`AND reviewed_at IS NULL`}
     RETURNING id
  `);

  // Course entre deux notations sans forçage : la seconde n'a modifié aucune
  // ligne et doit être refusée, pas écraser la première note.
  if (gradedRows.length === 0) {
    throw new TrainingV2Error(
      409,
      'Cette tentative est déjà notée ; utilisez le forçage administrateur pour la renoter',
      'already_graded',
    );
  }

  await audit({
    entity: 'training_attempt',
    entityId: input.attemptId,
    action: 'training_attempt_grade',
    actorUserId: input.adminId,
    before: {
      score: toInt(attempt.score),
      reviewedAt: toIso(attempt.reviewed_at),
      reviewerId: toNullableInt(attempt.reviewer_id),
    },
    after: {
      score,
      points: input.points,
      rubric,
      reviewedAt: gradedAt.toISOString(),
      reviewerId: input.adminId,
      forced: input.force === true && alreadyReviewed,
    },
  });

  // Si la production appartient à un examen final, la note finale peut
  // maintenant être recomposée (seuil du pack).
  await recomputeLinkedExam(input.attemptId);

  return {
    id: input.attemptId,
    assessmentType: type,
    assessmentId: attempt.assessment_id === null ? null : toInt(attempt.assessment_id),
    reviewerId: input.adminId,
    reviewedAt: new Date().toISOString(),
    points: input.points,
    maxScore,
    score,
    passed,
    feedback: input.feedback ?? null,
    rubric,
  };
}

/**
 * Recalcule l'examen final lié à une production gradée. Sans cette fonction,
 * noter les 2 ouvertes et 2 simulations d'un FINAL ne changerait jamais la
 * note finale : l'agent resterait bloqué sur une note provisoire.
 */
async function recomputeLinkedExam(attemptId: number): Promise<void> {
  const [sub] = await query<Row>(sql`
    SELECT rubric_scores FROM training_attempts WHERE id = ${attemptId} LIMIT 1
  `);
  const examAttemptId = sub ? toNullableInt(asObject(sub.rubric_scores).examAttemptId) : null;
  if (examAttemptId === null) return;

  const [finalAttempt] = await query<Row>(sql`
    SELECT id, assessment_id, answers, score, reviewed_at
      FROM training_attempts
     WHERE id = ${examAttemptId} AND assessment_type = 'final'
     LIMIT 1
  `);
  if (!finalAttempt) return;

  const [pendingRow] = await query<{ count: number }>(sql`
    SELECT COUNT(*)::int AS count FROM training_attempts
     WHERE rubric_scores->>'examAttemptId' = ${String(examAttemptId)}
       AND reviewed_at IS NULL
  `);
  if (toInt(pendingRow?.count) > 0) return;

  const linked = await query<Row>(sql`
    SELECT a.id, a.assessment_type, a.assessment_id, a.score,
           oa.max_score AS open_max, s.max_score AS simulation_max
      FROM training_attempts a
      LEFT JOIN training_open_answers oa
        ON a.assessment_type = 'open' AND oa.id = a.assessment_id
      LEFT JOIN training_simulations s
        ON a.assessment_type = 'simulation' AND s.id = a.assessment_id
     WHERE a.rubric_scores->>'examAttemptId' = ${String(examAttemptId)}
  `);

  const payload = Array.isArray(finalAttempt.answers)
    ? asObject((finalAttempt.answers as unknown[])[0])
    : {};
  const autoPoints = toInt(payload.autoPoints);
  const autoMax = toInt(payload.autoMax);
  let manualPoints = 0;
  let manualMax = 0;
  for (const row of linked) {
    const max = toInt(String(row.assessment_type) === 'open' ? row.open_max : row.simulation_max);
    manualPoints += Math.round((toInt(row.score) / 100) * max);
    manualMax += max;
  }

  const total = autoMax + manualMax;
  const score = total > 0 ? Math.round(((autoPoints + manualPoints) / total) * 100) : 0;

  const [variant] = await query<Row>(sql`
    SELECT passing_score FROM training_exam_variants
     WHERE id = ${toInt(finalAttempt.assessment_id)} LIMIT 1
  `);
  const passingScore = toInt(variant?.passing_score);

  await query(sql`
    UPDATE training_attempts
       SET score = ${score}, passed = ${score >= passingScore}, reviewed_at = NOW()
     WHERE id = ${examAttemptId}
  `);
}

export interface TrainingV2PublicationBlocker {
  code: string;
  message: string;
  count?: number;
}

/**
 * Toutes les conditions de publication, dans l'ordre où un humain les vérifie.
 * Aucune n'est facultative : la publication d'une locale est un acte opposable.
 */
export async function collectPublicationBlockers(programId: number): Promise<TrainingV2PublicationBlocker[]> {
  const [program] = await query<Row>(sql`
    SELECT id, locale, market, status, version FROM training_programs
     WHERE id = ${programId} LIMIT 1
  `);
  if (!program) throw new TrainingV2Error(404, 'Programme introuvable', 'program_not_found');
  if (String(program.status) === 'published') {
    return [{ code: 'already_published', message: 'Ce programme est déjà publié' }];
  }
  if (String(program.status) === 'archived') {
    return [{ code: 'archived', message: 'Un programme archivé ne se republie pas directement' }];
  }

  const blockers: TrainingV2PublicationBlocker[] = [];

  const [review] = await query<Row>(sql`
    SELECT COUNT(*)::int AS total,
           COUNT(*) FILTER (WHERE status = 'pending')::int AS pending,
           COUNT(*) FILTER (WHERE status = 'rejected')::int AS rejected
      FROM training_review_queue WHERE program_id = ${programId}
  `);
  const reviewTotal = toInt(review?.total);
  const reviewPending = toInt(review?.pending);
  const reviewRejected = toInt(review?.rejected);
  if (reviewTotal === 0) {
    blockers.push({
      code: 'review_queue_empty',
      message: 'Aucune entrée de revue : le contenu n’a pas été relu',
    });
  } else {
    if (reviewPending > 0) {
      blockers.push({
        code: 'review_pending',
        message: 'Des entrées de revue sont encore en attente',
        count: reviewPending,
      });
    }
    if (reviewRejected > 0) {
      blockers.push({
        code: 'review_rejected',
        message: 'Des entrées de revue ont été rejetées',
        count: reviewRejected,
      });
    }
  }

  const market = program.market === null ? null : String(program.market);
  if (!market) {
    blockers.push({ code: 'market_unknown', message: 'Le programme ne déclare aucun marché' });
  } else {
    const [approval] = await query<Row>(sql`
      SELECT status FROM training_market_approvals
       WHERE market = ${market} AND locale = ${String(program.locale)} LIMIT 1
    `);
    if (!approval) {
      blockers.push({
        code: 'market_approval_missing',
        message: `Aucune approbation marché ${market}/${String(program.locale)}`,
      });
    } else if (String(approval.status) !== 'approved') {
      blockers.push({
        code: 'market_not_approved',
        message: `L’approbation marché ${market}/${String(program.locale)} n’est pas approuvée`,
      });
    }
  }

  const [content] = await query<Row>(sql`
    SELECT
      (SELECT COUNT(*)::int FROM training_modules WHERE program_id = ${programId}) AS modules,
      (SELECT COUNT(*)::int FROM training_modules m
        WHERE m.program_id = ${programId}
          AND (SELECT COUNT(*) FROM training_lessons l WHERE l.module_id = m.id) > 0) AS modules_with_lessons,
      (SELECT COUNT(*)::int FROM training_modules m
        WHERE m.program_id = ${programId}
          AND (SELECT COUNT(*) FROM training_quizzes q
                WHERE q.module_id = m.id AND q.kind = 'module') > 0) AS modules_with_quiz,
      (SELECT COUNT(*)::int FROM training_exam_variants WHERE program_id = ${programId}) AS exams,
      (SELECT COUNT(*)::int FROM training_open_answers oa
        JOIN training_modules m ON m.id = oa.module_id WHERE m.program_id = ${programId}) AS open_answers,
      (SELECT COUNT(*)::int FROM training_decision_cases dc
        JOIN training_modules m ON m.id = dc.module_id WHERE m.program_id = ${programId}) AS decisions,
      (SELECT COUNT(*)::int FROM training_simulations s
        JOIN training_modules m ON m.id = s.module_id WHERE m.program_id = ${programId}) AS simulations,
      (SELECT COUNT(*)::int FROM training_scoring_keys k
        WHERE (k.assessment_type = 'quiz' AND k.assessment_id IN (
                 SELECT id FROM training_quizzes WHERE program_id = ${programId}))
           OR (k.assessment_type = 'open' AND k.assessment_id IN (
                 SELECT oa.id FROM training_open_answers oa
                   JOIN training_modules m ON m.id = oa.module_id WHERE m.program_id = ${programId}))
           OR (k.assessment_type = 'decision' AND k.assessment_id IN (
                 SELECT dc.id FROM training_decision_cases dc
                   JOIN training_modules m ON m.id = dc.module_id WHERE m.program_id = ${programId}))
           OR (k.assessment_type = 'simulation' AND k.assessment_id IN (
                 SELECT s.id FROM training_simulations s
                   JOIN training_modules m ON m.id = s.module_id WHERE m.program_id = ${programId}))
           OR (k.assessment_type = 'final' AND k.assessment_id IN (
                 SELECT id FROM training_exam_variants WHERE program_id = ${programId}))
      ) AS scoring_keys
  `);

  const modules = toInt(content?.modules);
  if (modules === 0) {
    blockers.push({ code: 'content_empty', message: 'Le programme ne contient aucun module' });
  }
  if (toInt(content?.modules_with_lessons) !== modules) {
    blockers.push({
      code: 'content_lessons_missing',
      message: 'Tous les modules doivent contenir au moins une leçon',
      count: modules - toInt(content?.modules_with_lessons),
    });
  }
  if (toInt(content?.modules_with_quiz) !== modules) {
    blockers.push({
      code: 'content_quiz_missing',
      message: 'Chaque module doit avoir son quiz',
      count: modules - toInt(content?.modules_with_quiz),
    });
  }
  if (toInt(content?.exams) === 0) {
    blockers.push({ code: 'content_exam_missing', message: 'Aucun examen final (FINAL-A/B)' });
  }
  if (toInt(content?.open_answers) === 0) {
    blockers.push({ code: 'content_open_missing', message: 'Aucune question ouverte' });
  }
  if (toInt(content?.decisions) === 0) {
    blockers.push({ code: 'content_decision_missing', message: 'Aucun cas décisionnel' });
  }
  if (toInt(content?.simulations) === 0) {
    blockers.push({ code: 'content_simulation_missing', message: 'Aucune simulation' });
  }
  if (toInt(content?.scoring_keys) === 0) {
    blockers.push({ code: 'content_scoring_missing', message: 'Aucune clé de correction' });
  }

  return blockers;
}

export interface TrainingV2PublicationImpact {
  /** Locale du programme publié. */
  locale: string;
  /** Nombre d'AGENTS distincts dont une N1 active sera révoquée. */
  agentsAffected: number;
}

/**
 * MAPPING PAYS → LOCALE EFFECTIVE POUR LA PUBLICATION.
 *
 * Une publication ne révoque QUE les N1 de sa propre locale. Pour compter (et
 * révoquer) exactement les bons agents, on applique la même règle que le gate :
 *
 *   - `FR` → `fr-FR` ;
 *   - `DE` → `de-DE` ;
 *   - `CH` → `fr-CH` par défaut, avec REPLI `de-DE` pour un agent germanophone
 *     qualifié `de-DE` et non qualifié `fr-CH` ;
 *   - tout autre pays → `fr-CH` (défaut historique).
 *
 * Ce mapping est volontairement identique à `resolveGateLocale` dans
 * `training.ts` : sans cela, on révoquerait une N1 que le gate ne considère
 * pas comme relevant de la locale publiée.
 */
function agentEffectiveLocaleSql(locale: string): SQLWrapper {
  return sql`(
    CASE
      WHEN UPPER(COALESCE(u.country, '')) = 'FR' THEN 'fr-FR'
      WHEN UPPER(COALESCE(u.country, '')) = 'DE' THEN 'de-DE'
      WHEN UPPER(COALESCE(u.country, '')) = 'CH'
        AND NOT EXISTS (
          SELECT 1 FROM training_language_qualifications f
           WHERE f.user_id = u.id AND f.locale = 'fr-CH' AND f.status = 'qualified'
        )
        AND EXISTS (
          SELECT 1 FROM training_language_qualifications d
           WHERE d.user_id = u.id AND d.locale = 'de-DE' AND d.status = 'qualified'
        )
        THEN 'de-DE'
      ELSE 'fr-CH'
    END
  ) = ${locale}`;
}

/**
 * Agents (distincts) dont une N1 est ACTIVE et dont la locale effective est
 * celle du programme. `run` permet d'exécuter la lecture dans la transaction
 * de publication.
 */
async function findAgentsAffectedByLocale(
  locale: string,
  loadRows?: (statement: SQLWrapper) => Promise<Row[]>,
): Promise<number[]> {
  if (!isSupportedLocale(locale)) return [];
  const statement = sql`
    SELECT DISTINCT u.id
      FROM users u
      JOIN training_certifications c
        ON c.user_id = u.id AND c.level = 'N1' AND c.status = 'active'
     WHERE ${agentEffectiveLocaleSql(locale)}
     ORDER BY u.id
  `;
  const rows = loadRows ? await loadRows(statement) : await query<Row>(statement);
  return rows.map((row) => toInt(row.id));
}

/**
 * IMPACT D'UNE PUBLICATION — lecture seule, avant confirmation.
 *
 * Renvoie le nombre d'agents dont la N1 active sera révoquée par la publication
 * du programme. Aucune écriture, aucun verrou : la route est un aperçu.
 */
export async function getPublicationImpact(programId: number): Promise<TrainingV2PublicationImpact> {
  const [program] = await query<Row>(sql`
    SELECT id, locale FROM training_programs WHERE id = ${programId} LIMIT 1
  `);
  if (!program) {
    throw new TrainingV2Error(404, 'Programme introuvable', 'program_not_found');
  }
  const locale = String(program.locale);
  const affected = await findAgentsAffectedByLocale(locale);
  return { locale, agentsAffected: affected.length };
}

export interface TrainingV2PublicationResult {
  publication: {
    id: number;
    programId: number;
    locale: string;
    version: string;
    marketStatus: Record<string, string>;
    publishedBy: number | null;
    publishedAt: string | null;
  };
  archivedProgramId: number | null;
  revokedCertifications: number;
  /** Aperçu identique à `GET /publications/impact` (agents distincts). */
  impact: TrainingV2PublicationImpact;
  publishedContent: {
    quizzes: number;
    openAnswers: number;
    decisionCases: number;
    simulations: number;
    examVariants: number;
  };
}

export async function publishProgram(input: {
  programId: number;
  confirm: boolean;
  reason: string;
  adminId: number;
}): Promise<TrainingV2PublicationResult> {
  if (input.confirm !== true) {
    throw new TrainingV2Error(
      400,
      'Publication refusée : confirm=true est obligatoire',
      'confirm_required',
    );
  }
  const reason = input.reason.trim();
  if (reason.length < 3) {
    throw new TrainingV2Error(400, 'Un motif de publication est obligatoire', 'reason_required');
  }

  const blockers = await collectPublicationBlockers(input.programId);
  if (blockers.length > 0) {
    throw new TrainingV2Error(
      409,
      'Publication refusée : toutes les conditions ne sont pas réunies',
      'publication_blocked',
      { blockers },
    );
  }

  const result = await db.transaction(async (tx) => {
    const run = <T = Row>(statement: SQLWrapper) => queryWith<T>(tx, statement);

    const [program] = await run<Row>(sql`
      SELECT id, locale, market, version FROM training_programs
       WHERE id = ${input.programId} LIMIT 1
    `);
    if (!program) throw new TrainingV2Error(404, 'Programme introuvable', 'program_not_found');
    const locale = String(program.locale);

    const [previous] = await run<Row>(sql`
      SELECT id FROM training_programs
       WHERE locale = ${locale} AND status = 'published' AND id <> ${input.programId}
       LIMIT 1
    `);
    const archivedProgramId = previous ? toInt(previous.id) : null;
    if (archivedProgramId !== null) {
      await run(sql`
        UPDATE training_programs SET status = 'archived', updated_at = NOW()
         WHERE id = ${archivedProgramId}
      `);
    }

    const content = await run<Row>(sql`
      UPDATE training_quizzes SET is_published = TRUE
       WHERE program_id = ${input.programId}
       RETURNING id
    `);
    const openAnswers = await run<Row>(sql`
      UPDATE training_open_answers oa SET is_published = TRUE
        FROM training_modules m
       WHERE oa.module_id = m.id AND m.program_id = ${input.programId}
       RETURNING oa.id
    `);
    const decisionCases = await run<Row>(sql`
      UPDATE training_decision_cases dc SET is_published = TRUE
        FROM training_modules m
       WHERE dc.module_id = m.id AND m.program_id = ${input.programId}
       RETURNING dc.id
    `);
    const simulations = await run<Row>(sql`
      UPDATE training_simulations s SET is_published = TRUE
        FROM training_modules m
       WHERE s.module_id = m.id AND m.program_id = ${input.programId}
       RETURNING s.id
    `);
    const examVariants = await run<Row>(sql`
      UPDATE training_exam_variants SET is_published = TRUE
       WHERE program_id = ${input.programId}
       RETURNING id
    `);
    // Le programme EST le conteneur de publication : sans ce flip, un contenu
    // importé en `draft` (modules et leçons naissent `is_published = FALSE`)
    // resterait invisible au catalogue et au gate, même après publication.
    // Les modules archivés restent hors catalogue, et leurs leçons avec eux.
    await run<Row>(sql`
      UPDATE training_modules SET is_published = TRUE
       WHERE program_id = ${input.programId}
         AND is_archived = FALSE
       RETURNING id
    `);
    await run<Row>(sql`
      UPDATE training_lessons l SET is_published = TRUE
        FROM training_modules m
       WHERE l.module_id = m.id AND m.program_id = ${input.programId}
         AND m.is_archived = FALSE
       RETURNING l.id
    `);

    const markets = await run<Row>(sql`
      SELECT market, status FROM training_market_approvals WHERE locale = ${locale}
    `);
    const marketStatus: Record<string, string> = {};
    for (const row of markets) marketStatus[String(row.market)] = String(row.status);

    await run(sql`
      UPDATE training_programs SET status = 'published', updated_at = NOW()
       WHERE id = ${input.programId}
    `);

    const [publication] = await run<Row>(sql`
      INSERT INTO training_publications
        (program_id, locale, version, market_status, published_by, notes)
      VALUES (${input.programId}, ${locale}, ${String(program.version)},
              ${JSON.stringify(marketStatus)}::jsonb, ${input.adminId}, ${reason})
      ON CONFLICT (program_id, locale, version) DO UPDATE SET
        market_status = EXCLUDED.market_status,
        published_by = EXCLUDED.published_by,
        published_at = NOW(),
        notes = EXCLUDED.notes
      RETURNING id, program_id, locale, version, market_status, published_by, published_at
    `);

    // RÉVOCATION CIBLÉE : uniquement les N1 des agents de la locale publiée.
    // Les autres locales conservent leur programme N1 (et, si leur locale V2
    // n'est pas publiée, leur accès legacy via le repli du gate).
    const affectedAgentIds = await findAgentsAffectedByLocale(locale, run);
    const revoked = affectedAgentIds.length === 0
      ? []
      : await run<Row>(sql`
          UPDATE training_certifications
             SET status = 'revoked', revoked_at = NOW(), revoke_reason = 'program_replaced'
           WHERE level = 'N1' AND status = 'active'
             AND user_id IN (${sql.join(affectedAgentIds.map((id) => sql`${id}`), sql`, `)})
           RETURNING id
        `);

    return {
      publication: {
        id: toInt(publication?.id),
        programId: toInt(publication?.program_id),
        locale: String(publication?.locale),
        version: String(publication?.version),
        marketStatus: asObject(publication?.market_status) as Record<string, string>,
        publishedBy: publication?.published_by === null ? null : toInt(publication?.published_by),
        publishedAt: toIso(publication?.published_at),
      },
      archivedProgramId,
      revokedCertifications: revoked.length,
      impact: { locale, agentsAffected: affectedAgentIds.length },
      publishedContent: {
        quizzes: content.length,
        openAnswers: openAnswers.length,
        decisionCases: decisionCases.length,
        simulations: simulations.length,
        examVariants: examVariants.length,
      },
    };
  });

  await audit({
    entity: 'training_program',
    entityId: input.programId,
    action: 'training_program_publish',
    actorUserId: input.adminId,
    before: { status: 'draft' },
    after: {
      status: 'published',
      reason,
      archivedProgramId: result.archivedProgramId,
      revokedCertifications: result.revokedCertifications,
      publicationId: result.publication.id,
    },
  });

  return result;
}

export async function unpublishPublication(input: {
  publicationId: number;
  adminId: number;
  reason?: string | null;
}): Promise<{ programId: number; status: string }> {
  const [publication] = await query<Row>(sql`
    SELECT id, program_id FROM training_publications WHERE id = ${input.publicationId} LIMIT 1
  `);
  if (!publication) {
    throw new TrainingV2Error(404, 'Publication introuvable', 'publication_not_found');
  }
  const programId = toInt(publication.program_id);

  await db.transaction(async (tx) => {
    const run = <T = Row>(statement: SQLWrapper) => queryWith<T>(tx, statement);
    await run(sql`
      UPDATE training_programs SET status = 'archived', updated_at = NOW()
       WHERE id = ${programId}
    `);
    await run(sql`UPDATE training_quizzes SET is_published = FALSE WHERE program_id = ${programId}`);
    await run(sql`UPDATE training_exam_variants SET is_published = FALSE WHERE program_id = ${programId}`);
    await run(sql`
      UPDATE training_open_answers oa SET is_published = FALSE
        FROM training_modules m WHERE oa.module_id = m.id AND m.program_id = ${programId}
    `);
    await run(sql`
      UPDATE training_decision_cases dc SET is_published = FALSE
        FROM training_modules m WHERE dc.module_id = m.id AND m.program_id = ${programId}
    `);
    await run(sql`
      UPDATE training_simulations s SET is_published = FALSE
        FROM training_modules m WHERE s.module_id = m.id AND m.program_id = ${programId}
    `);
    // Symétrie de la publication : sans ce retour à FALSE, les modules et
    // leçons du programme dépublié resteraient visibles au catalogue legacy
    // (`getCatalog` lit `is_published` sans filtrer par programme).
    await run(sql`
      UPDATE training_lessons l SET is_published = FALSE
        FROM training_modules m WHERE l.module_id = m.id AND m.program_id = ${programId}
    `);
    await run(sql`
      UPDATE training_modules SET is_published = FALSE WHERE program_id = ${programId}
    `);
  });

  await audit({
    entity: 'training_publication',
    entityId: input.publicationId,
    action: 'training_program_unpublish',
    actorUserId: input.adminId,
    before: { status: 'published' },
    after: { status: 'archived', programId, reason: input.reason ?? null },
  });

  return { programId, status: 'archived' };
}

export interface TrainingV2MarketApproval {
  id: number;
  market: string;
  locale: string;
  status: string;
  approvedBy: number | null;
  approvedAt: string | null;
  evidence: string | null;
  notes: string | null;
}

export async function upsertMarketApproval(input: {
  market: string;
  locale: string;
  status: 'needs_review' | 'approved' | 'rejected';
  evidence?: string | null;
  notes?: string | null;
  adminId: number;
}): Promise<TrainingV2MarketApproval> {
  if (!['CH', 'FR', 'DE'].includes(input.market)) {
    throw new TrainingV2Error(400, 'Marché invalide', 'invalid_market');
  }
  if (!isSupportedLocale(input.locale)) {
    throw new TrainingV2Error(400, 'Locale invalide', 'invalid_locale');
  }

  const [before] = await query<Row>(sql`
    SELECT status FROM training_market_approvals
     WHERE market = ${input.market} AND locale = ${input.locale} LIMIT 1
  `);

  const [row] = await query<Row>(sql`
    INSERT INTO training_market_approvals
      (market, locale, status, approved_by, approved_at, evidence, notes)
    VALUES (${input.market}, ${input.locale}, ${input.status},
            ${input.adminId},
            CASE WHEN ${input.status} = 'approved' THEN NOW() ELSE NULL END,
            ${input.evidence ?? null}, ${input.notes ?? null})
    ON CONFLICT (market, locale) DO UPDATE SET
      status = EXCLUDED.status,
      approved_by = EXCLUDED.approved_by,
      approved_at = EXCLUDED.approved_at,
      evidence = EXCLUDED.evidence,
      notes = EXCLUDED.notes
    RETURNING id, market, locale, status, approved_by, approved_at, evidence, notes
  `);

  await audit({
    entity: 'training_market_approval',
    entityId: toInt(row?.id),
    action: 'training_market_approval',
    actorUserId: input.adminId,
    before: before ? { status: String(before.status) } : null,
    after: { market: input.market, locale: input.locale, status: input.status },
  });

  return {
    id: toInt(row?.id),
    market: String(row?.market),
    locale: String(row?.locale),
    status: String(row?.status),
    approvedBy: row?.approved_by === null ? null : toInt(row?.approved_by),
    approvedAt: toIso(row?.approved_at),
    evidence: row?.evidence === null ? null : String(row?.evidence),
    notes: row?.notes === null ? null : String(row?.notes),
  };
}

export interface TrainingV2Stats {
  programs: Record<string, number>;
  volumes: {
    modules: number;
    lessons: number;
    quizzes: number;
    questions: number;
    openAnswers: number;
    decisionCases: number;
    simulations: number;
    examVariants: number;
    scoringKeys: number;
  };
  attempts: Array<{ assessmentType: string; total: number; passed: number; pendingReview: number }>;
  certifications: { active: number; revoked: number };
  reviews: Record<string, number>;
  publications: number;
  marketApprovals: Record<string, number>;
  completionByModule: Array<{
    moduleId: number;
    programId: number;
    locale: string;
    key: string;
    title: string;
    learners: number;
    completed: number;
    completionRate: number;
  }>;
}

export async function getAdminStats(): Promise<TrainingV2Stats> {
  const [programRows, volumeRow, attemptRows, certRow, reviewRow, publicationRow, marketRows, moduleRows] = await Promise.all([
    query<Row>(sql`SELECT status, COUNT(*)::int AS count FROM training_programs GROUP BY status`),
    query<Row>(sql`
      SELECT
        (SELECT COUNT(*)::int FROM training_modules) AS modules,
        (SELECT COUNT(*)::int FROM training_lessons) AS lessons,
        (SELECT COUNT(*)::int FROM training_quizzes) AS quizzes,
        (SELECT COUNT(*)::int FROM training_questions) AS questions,
        (SELECT COUNT(*)::int FROM training_open_answers) AS open_answers,
        (SELECT COUNT(*)::int FROM training_decision_cases) AS decision_cases,
        (SELECT COUNT(*)::int FROM training_simulations) AS simulations,
        (SELECT COUNT(*)::int FROM training_exam_variants) AS exam_variants,
        (SELECT COUNT(*)::int FROM training_scoring_keys) AS scoring_keys
    `),
    query<Row>(sql`
      SELECT assessment_type,
             COUNT(*)::int AS total,
             COUNT(*) FILTER (WHERE passed = TRUE)::int AS passed,
             COUNT(*) FILTER (WHERE reviewed_at IS NULL
                               AND assessment_type IN ('open', 'simulation'))::int AS pending_review
        FROM training_attempts
       WHERE COALESCE(rubric_scores->>'draft', 'false') <> 'true'
       GROUP BY assessment_type
       ORDER BY assessment_type
    `),
    query<Row>(sql`
      SELECT
        COUNT(*) FILTER (WHERE status = 'active')::int AS active,
        COUNT(*) FILTER (WHERE status = 'revoked')::int AS revoked
        FROM training_certifications
    `),
    query<Row>(sql`SELECT status, COUNT(*)::int AS count FROM training_review_queue GROUP BY status`),
    query<Row>(sql`SELECT COUNT(*)::int AS count FROM training_publications`),
    query<Row>(sql`SELECT status, COUNT(*)::int AS count FROM training_market_approvals GROUP BY status`),
    query<Row>(sql`
      SELECT m.id, m.program_id, p.locale, m.key, m.title,
             (SELECT COUNT(DISTINCT lp.user_id)
                FROM training_lesson_progress lp
                JOIN training_lessons l ON l.id = lp.lesson_id
               WHERE l.module_id = m.id) AS learners,
             (SELECT COUNT(*)::int FROM training_module_progress mp
               WHERE mp.module_id = m.id AND mp.status = 'completed') AS completed
        FROM training_modules m
        JOIN training_programs p ON p.id = m.program_id
       WHERE p.status = 'published'
       ORDER BY p.locale, m.order_index, m.id
    `),
  ]);

  const programs: Record<string, number> = {};
  for (const row of programRows) programs[String(row.status)] = toInt(row.count);
  const reviews: Record<string, number> = {};
  for (const row of reviewRow) reviews[String(row.status)] = toInt(row.count);
  const marketApprovals: Record<string, number> = {};
  for (const row of marketRows) marketApprovals[String(row.status)] = toInt(row.count);

  const volumes = volumeRow[0] ?? {};
  const certs = certRow[0] ?? {};

  return {
    programs,
    volumes: {
      modules: toInt(volumes.modules),
      lessons: toInt(volumes.lessons),
      quizzes: toInt(volumes.quizzes),
      questions: toInt(volumes.questions),
      openAnswers: toInt(volumes.open_answers),
      decisionCases: toInt(volumes.decision_cases),
      simulations: toInt(volumes.simulations),
      examVariants: toInt(volumes.exam_variants),
      scoringKeys: toInt(volumes.scoring_keys),
    },
    attempts: attemptRows.map((row) => ({
      assessmentType: String(row.assessment_type),
      total: toInt(row.total),
      passed: toInt(row.passed),
      pendingReview: toInt(row.pending_review),
    })),
    certifications: { active: toInt(certs.active), revoked: toInt(certs.revoked) },
    reviews,
    publications: toInt(publicationRow[0]?.count),
    marketApprovals,
    completionByModule: moduleRows.map((row) => {
      const learners = toInt(row.learners);
      const completed = toInt(row.completed);
      return {
        moduleId: toInt(row.id),
        programId: toInt(row.program_id),
        locale: String(row.locale),
        key: String(row.key),
        title: String(row.title),
        learners,
        completed,
        completionRate: learners > 0 ? Math.round((completed / learners) * 100) : 0,
      };
    }),
  };
}

/* ========================================================================= *
 * MANAGER — PÉRIMÈTRE STRICT
 * ========================================================================= */

export interface TrainingV2ManagerAgent {
  id: number;
  name: string;
  email: string;
  country: string;
  departmentId: number | null;
  locale: string;
  program: TrainingV2ProgramView | null;
  certified: boolean;
  certification: TrainingV2CertificationView | null;
  approved: boolean;
  approvedAt: string | null;
  languages: Array<{ locale: string; status: string; qualifiedAt: string | null }>;
  modulesCompleted: number;
  modulesTotal: number;
  percent: number;
}

export async function getManagerTrainingAgents(managerId: number): Promise<{
  scope: { departmentId: number | null; departmentName: string | null; country: string | null; agentCount: number };
  agents: TrainingV2ManagerAgent[];
}> {
  const scope = await getManagerScope(managerId);
  const agents: TrainingV2ManagerAgent[] = [];

  for (const agent of scope.agentIds) {
    const [user] = await query<Row>(sql`
      SELECT id, name, email, country, department_id FROM users WHERE id = ${agent} LIMIT 1
    `);
    if (!user) continue;
    const locale = localeForCountry(String(user.country));
    const program = await loadPublishedProgram(locale);
    const [cert] = await query<Row>(sql`
      SELECT id, level, source, status, score, issued_at, expires_at, content_version
        FROM training_certifications
       WHERE user_id = ${agent} AND level = 'N1' AND status = 'active'
         AND (expires_at IS NULL OR expires_at > NOW())
       ORDER BY issued_at DESC, id DESC LIMIT 1
    `);
    const languages = await query<Row>(sql`
      SELECT locale, status, qualified_at FROM training_language_qualifications
       WHERE user_id = ${agent} ORDER BY locale
    `);
    const [approval] = program
      ? await query<Row>(sql`
          SELECT approved_at FROM training_agent_approvals
           WHERE user_id = ${agent} AND program_id = ${program.id} LIMIT 1
        `)
      : [];

    let modulesCompleted = 0;
    let modulesTotal = 0;
    let percent = 0;
    if (program) {
      const [counts] = await query<Row>(sql`
        SELECT
          (SELECT COUNT(*)::int FROM training_modules m
            WHERE m.program_id = ${program.id} AND m.is_published = TRUE AND m.is_archived = FALSE) AS total,
          (SELECT COUNT(*)::int FROM training_module_progress mp
             JOIN training_modules m ON m.id = mp.module_id
            WHERE m.program_id = ${program.id} AND m.is_published = TRUE
              AND mp.user_id = ${agent} AND mp.status = 'completed') AS completed
      `);
      modulesTotal = toInt(counts?.total);
      modulesCompleted = toInt(counts?.completed);
      percent = modulesTotal > 0 ? Math.round((modulesCompleted / modulesTotal) * 100) : 0;
    }

    agents.push({
      id: toInt(user.id),
      name: String(user.name),
      email: String(user.email),
      country: String(user.country),
      departmentId: user.department_id === null ? null : toInt(user.department_id),
      locale,
      program: program ? mapProgram(program) : null,
      certified: Boolean(cert),
      certification: cert
        ? {
            id: toInt(cert.id),
            level: String(cert.level),
            source: String(cert.source),
            status: String(cert.status),
            score: cert.score === null ? null : toInt(cert.score),
            issuedAt: toIso(cert.issued_at),
            expiresAt: toIso(cert.expires_at),
            contentVersion: cert.content_version === null ? null : String(cert.content_version),
          }
        : null,
      approved: Boolean(approval),
      approvedAt: approval ? toIso(approval.approved_at) : null,
      languages: languages.map((row) => ({
        locale: String(row.locale),
        status: String(row.status),
        qualifiedAt: toIso(row.qualified_at),
      })),
      modulesCompleted,
      modulesTotal,
      percent,
    });
  }

  return {
    scope: {
      departmentId: scope.departmentId,
      departmentName: scope.departmentName,
      country: scope.country,
      agentCount: scope.agentIds.length,
    },
    agents,
  };
}

async function assertAgentInScope(managerId: number, agentId: number): Promise<void> {
  const scope = await getManagerScope(managerId);
  if (!scope.agentIds.includes(agentId)) {
    throw new TrainingV2Error(
      403,
      'Cet agent n’est pas dans votre périmètre',
      'agent_out_of_scope',
    );
  }
}

export async function approveAgentTraining(input: {
  managerId: number;
  agentId: number;
  programId: number;
  notes?: string | null;
}): Promise<{ userId: number; programId: number; approvedAt: string | null; notes: string | null }> {
  await assertAgentInScope(input.managerId, input.agentId);

  const [program] = await query<Row>(sql`
    SELECT id, status FROM training_programs WHERE id = ${input.programId} LIMIT 1
  `);
  if (!program) throw new TrainingV2Error(404, 'Programme introuvable', 'program_not_found');

  const [row] = await query<Row>(sql`
    INSERT INTO training_agent_approvals (user_id, program_id, approved_by, notes)
    VALUES (${input.agentId}, ${input.programId}, ${input.managerId}, ${input.notes ?? null})
    ON CONFLICT (user_id, program_id) DO UPDATE SET
      approved_by = EXCLUDED.approved_by,
      approved_at = NOW(),
      notes = EXCLUDED.notes
    RETURNING user_id, program_id, approved_at, notes
  `);

  await audit({
    entity: 'training_agent_approval',
    entityId: input.agentId,
    action: 'training_agent_approval',
    actorUserId: input.managerId,
    after: { programId: input.programId, notes: input.notes ?? null },
  });

  return {
    userId: toInt(row?.user_id),
    programId: toInt(row?.program_id),
    approvedAt: toIso(row?.approved_at),
    notes: row?.notes === null ? null : String(row?.notes),
  };
}

export async function qualifyAgentLanguage(input: {
  managerId: number;
  agentId: number;
  locale: string;
  status: 'pending' | 'qualified' | 'revoked';
}): Promise<{ userId: number; locale: string; status: string; qualifiedAt: string | null }> {
  await assertAgentInScope(input.managerId, input.agentId);
  if (!isSupportedLocale(input.locale)) {
    throw new TrainingV2Error(400, 'Locale invalide', 'invalid_locale');
  }

  const [row] = await query<Row>(sql`
    INSERT INTO training_language_qualifications
      (user_id, locale, status, qualified_by, qualified_at)
    VALUES (${input.agentId}, ${input.locale}, ${input.status}, ${input.managerId},
            CASE WHEN ${input.status} = 'qualified' THEN NOW() ELSE NULL END)
    ON CONFLICT (user_id, locale) DO UPDATE SET
      status = EXCLUDED.status,
      qualified_by = EXCLUDED.qualified_by,
      qualified_at = EXCLUDED.qualified_at
    RETURNING user_id, locale, status, qualified_at
  `);

  await audit({
    entity: 'training_language_qualification',
    entityId: input.agentId,
    action: 'training_language_qualification',
    actorUserId: input.managerId,
    after: { locale: input.locale, status: input.status },
  });

  return {
    userId: toInt(row?.user_id),
    locale: String(row?.locale),
    status: String(row?.status),
    qualifiedAt: toIso(row?.qualified_at),
  };
}

export { ManagerScopeError };
