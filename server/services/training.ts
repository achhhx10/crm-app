/**
 * SERVICE FORMATION — Académie interne, certification N1.
 *
 * Ce service est la SOURCE UNIQUE des règles de formation. Trois consommateurs
 * s'y branchent, et aucun ne duplique la règle :
 *
 *   1. L'API (`server/routes/training.ts`) : catalogue, progression, quiz,
 *      jeux de rôle, console admin.
 *   2. Le GATE DE PHONING (travailleur另行) : `isPhoningAllowed(userId)` et
 *      sa variante batch. Le gate ne lit QUE ce service — il ne connaît ni la
 *      base, ni les tables, ni les règles.
 *   3. Les TESTS : règles pures (`evaluateTrainingRules`) et comportement API.
 *
 * ---------------------------------------------------------------------------
 * RÈGLES DE CERTIFICATION N1 (source unique, à lire avant de modifier)
 * ---------------------------------------------------------------------------
 *
 * N1 est ACCORDÉE quand :
 *   (a) TOUS les modules REQUIS sont terminés (toutes leurs leçons publiées
 *       sont terminées) ;
 *   (b) TOUS les quiz de ces modules ont été RÉUSSIS (au moins une tentative
 *       `passed = true`) ;
 *   (c) au moins 3 JEUX DE RÔLE sont PUBLIÉS (statut `published` — un jeu de
 *       rôle en brouillon ou en attente de relecture ne compte pas).
 *
 * CAS PARTICULIERS :
 *   - Une certification LEGACY (`source = 'legacy'`, `status = 'active'`,
 *     sans expiration) vaut SEULE : les agents déjà en activité au moment de la
 *     migration 0013 n'ont pas à repasser le parcours. Elle est valide même si
 *     le parcours n'est pas terminé.
 *   - Une REVOCATION est un VETO. La dernière certification N1 de l'agent
 *     (`issued_at` puis `id`) fait foi : si elle est `revoked` ou `expired`,
 *     l'agent est bloqué, même si son parcours est complet. Il faut une
 *     NOUVELLE certification (accord explicite d'un administrateur) pour
 *    Lever le veto.
 *   - Une certification `assessment` n'est AUTO-délivrée que si les trois
 *     conditions (a)(b)(c) sont réunies. Un administrateur peut en créer une
 *     `admin_override` (dérogation) — c'est alors sa décision, pas le parcours,
 *     qui fonde la certification ; elle est tracée dans le journal d'audit.
 *
 * MODULES REQUIS : la base fait foi (`training_modules.is_required = true` ET
 * `is_published = true`). La liste statique `REQUIRED_TRAINING_MODULE_KEYS`
 * (server/services/trainingContent.ts) est le contrat éditorial ; le service
 * NE s'y fie pas pour décider, car un module dépublié ne doit pas bloquer un
 * agent. En revanche, si la base ne contient AUCUN module requis (catalogue
 * non appliqué), les conditions (a) ne sont PAS vacuously vraies : l'agent
 * est bloqué et le motif est explicite (« catalogue indisponible »). Un
 * parcours sans modules ne vaut pas une certification.
 *
 * ---------------------------------------------------------------------------
 * ISOLATION
 * ---------------------------------------------------------------------------
 *
 * Les données de parcours (`training_lesson_progress`,
 * `training_module_progress`, `training_attempts`, `training_roleplays`) sont
 * PERSONNELLES : les lectures agent filtrent TOUJOURS par `user_id`, et
 * l'identifiant de l'agent vient du JETON (`req.user`), jamais du corps de la
 * requête. Un agent ne peut donc pas lire la progression d'un pair, ni par
 * `GET /api/training/me`, ni par `GET /api/training/catalog`.
 *
 * Le contenu du quiz (bonne réponse, explication) n'est JAMAIS renvoyé avant
 * une tentative : `GET /api/training/modules/:key` expose l'énoncé et les
 * propositions, pas `correct_index` ni `explanation`. Le débriefing arrive
 * avec le résultat de la tentative, une fois celle-ci enregistrée.
 */
import { sql, type SQLWrapper } from 'drizzle-orm';
import { db } from '../db/index.js';
import { audit } from '../utils/audit.js';
import {
  TRAINING_CERTIFICATION_LEVEL,
  TRAINING_CONTENT_VERSION,
  TRAINING_ROLEPLAY_SCENARIOS,
  type TrainingRoleplayScenario,
} from './trainingContent.js';
import type {
  TrainingCertificationSource,
  TrainingCertificationStatus,
  TrainingProgressStatus,
  TrainingRoleplayStatus,
} from '../db/schema/training.js';

/* ========================================================================= *
 * CONSTANTES
 * ========================================================================= */

/**
 * Nombre de jeux de rôle PUBLIÉS exigé pour la certification N1.
 *
 * « Publié » et non « créé » : un jeu de rôle en brouillon ou en attente de
 * relecture ne prouve rien — c'est la relecture admin qui fait la preuve.
 */
export const TRAINING_REQUIRED_PUBLISHED_ROLEPLAYS = 3;

/** Niveau visé par le parcours. */
export const TRAINING_LEVEL = TRAINING_CERTIFICATION_LEVEL;

/** Version du contenu portée par les certifications délivrées. */
export const TRAINING_CONTENT = TRAINING_CONTENT_VERSION;

/**
 * CAPACITÉS CERTIFIABLES.
 *
 * La liste est la source unique : le schéma, l'API, le gate et l'UI la lisent.
 * `close_deal` reste soumis au flag `users.can_close` en plus de la capacité.
 */
export const CERTIFICATION_CAPABILITIES = [
  'call',
  'book_meeting',
  'close_deal',
  'view_amounts',
] as const;

export type CertificationCapability = (typeof CERTIFICATION_CAPABILITIES)[number];

/** Liste complète : vaut certification complète (niveau N1 historique). */
export const FULL_CERTIFICATION_CAPABILITIES: readonly CertificationCapability[] = CERTIFICATION_CAPABILITIES;

export function isCertificationCapability(value: unknown): value is CertificationCapability {
  return typeof value === 'string' && (CERTIFICATION_CAPABILITIES as readonly string[]).includes(value);
}

/** Normalise une liste venue de la base ou de l'API, sans doublon ni valeur inconnue. */
export function normalizeCapabilities(raw: unknown): CertificationCapability[] {
  if (!Array.isArray(raw)) return [];
  return [...new Set(raw.filter(isCertificationCapability))];
}

export function isCompleteCertification(capabilities: readonly CertificationCapability[]): boolean {
  return FULL_CERTIFICATION_CAPABILITIES.every((capability) => capabilities.includes(capability));
}

/* ========================================================================= *
 * TYPES PUBLICS
 * ========================================================================= */

/** Ce qui manque exactement pour obtenir la N1. */
export type TrainingMissingCode =
  | 'catalogue_unavailable'
  | 'module_not_completed'
  | 'quiz_not_passed'
  | 'roleplays_missing'
  | 'certification_revoked'
  | 'certification_expired'
  | 'certification_partial'
  | 'can_close_required'
  // ── GATE D'ACTIVATION V2 (pack Prospection Academy) ──────────────────────
  // Codes ADDITIFS : le contrat legacy ci-dessus reste inchangé. Le gate V2
  // expose chaque barrière du pack séparément pour que l'agent sache
  // exactement ce qui lui manque (compétence critique, examen, approbation…).
  | 'program_not_published'
  | 'critical_competencies_missing'
  | 'final_exams_missing'
  | 'simulations_missing'
  | 'agent_not_approved'
  | 'language_not_qualified'
  | 'market_not_approved'
  | 'certification_missing'
  | 'prospect_not_eligible';

export interface TrainingMissingItem {
  code: TrainingMissingCode;
  /** Phrase lisible, en français. */
  label: string;
  /** Clé métier du module concerné (module / quiz). */
  moduleKey?: string;
  /** Nombre d'éléments manquants (jeux de rôle). */
  count?: number;
}

/** Certification telle que l'API la renvoie. */
export interface TrainingCertificationView {
  id: number;
  level: string;
  source: TrainingCertificationSource;
  status: TrainingCertificationStatus;
  score: number | null;
  issuedAt: string | null;
  expiresAt: string | null;
  grantedBy: number | null;
  revokedAt: string | null;
  revokeReason: string | null;
  contentVersion: string | null;
  /** Capacités couvertes (liste vide = certification sans effet). */
  capabilities: CertificationCapability[];
  /** Toutes les capacités sont couvertes (N1 historique). */
  isComplete: boolean;
}

/** Progression d'un module, vue agent. */
export interface TrainingModuleProgressView {
  moduleId: number;
  moduleKey: string;
  title: string;
  isRequired: boolean;
  percent: number;
  status: TrainingProgressStatus;
  lessonsCompleted: number;
  lessonsTotal: number;
  completedAt: string | null;
  updatedAt: string | null;
}

/** Résultat d'un quiz pour un agent. */
export interface TrainingQuizResultView {
  quizId: number;
  quizKey: string;
  moduleKey: string;
  title: string;
  passingScore: number;
  maxAttempts: number;
  attempts: number;
  /** `null` = illimité (`max_attempts = 0`). */
  attemptsRemaining: number | null;
  bestScore: number | null;
  passed: boolean;
  lastAttemptAt: string | null;
}

/**
 * État de formation d'un agent — la réponse à « peut-il phoner ? ».
 *
 * `certified` est l'UNIQUE booléen qui autorise le phoning. Il est faux si
 * la dernière certification est révoquée ou expirée, même si le parcours est
 * complet (veto de la révocation).
 */
export interface TrainingStatus {
  userId: number;
  /** Accès au phoning accordé. */
  certified: boolean;
  /** Le parcours seul accorde N1 (sans compter une certification existante). */
  eligible: boolean;
  /** Capacités effectivement ouvertes aujourd'hui (union cert + parcours). */
  capabilities: CertificationCapability[];
  /** `call` : accès au poste d'appel. */
  canCall: boolean;
  /** `book_meeting` : peut poser un rendez-vous. */
  canBookMeeting: boolean;
  /** `close_deal` ET flag `users.can_close`. */
  canCloseDeal: boolean;
  /** `view_amounts` : peut voir les montants. */
  canViewAmounts: boolean;
  /** Toutes les capacités sont couvertes (certification complète). */
  fullyCertified: boolean;
  level: string;
  contentVersion: string;
  /** Dernière certification N1 (toutes sources confondues). */
  certification: TrainingCertificationView | null;
  modules: {
    /** Modules requis. */
    total: number;
    /** Modules requis terminés. */
    completed: number;
    /** Quiz réussis (parmi les modules requis). */
    quizzesPassed: number;
    quizzesTotal: number;
  };
  roleplays: {
    published: number;
    required: number;
  };
  /** Ce qui manque, dans l'ordre d'action. Vide si l'agent est certifié. */
  missing: TrainingMissingItem[];
  /** Phrase unique, pour le bandeau du poste d'appel. `null` si certifié. */
  blockReason: string | null;
}

/** Leçon (sans corps dans le catalogue). */
export interface TrainingLessonView {
  id: number;
  key: string;
  title: string;
  kind: string;
  durationMinutes: number;
  orderIndex: number;
  /** Corps du contenu : présent UNIQUEMENT sur le détail d'un module. */
  body?: string;
  progress?: {
    status: TrainingProgressStatus;
    completedAt: string | null;
    lastSeenAt: string | null;
  };
}

/** Question exposée AVANT une tentative : jamais de bonne réponse. */
export interface TrainingQuizQuestionPublic {
  id: number;
  key: string;
  prompt: string;
  options: string[];
  orderIndex: number;
}

export interface TrainingQuizSummary {
  id: number;
  key: string;
  title: string;
  passingScore: number;
  maxAttempts: number;
  questionCount: number;
}

export interface TrainingQuizDetail extends TrainingQuizSummary {
  questions: TrainingQuizQuestionPublic[];
}

export interface TrainingCatalogModule {
  id: number;
  key: string;
  title: string;
  objective: string;
  description: string | null;
  durationMinutes: number;
  orderIndex: number;
  isRequired: boolean;
  /** Version du contenu sur laquelle ce module est publié (`fr-v1`). */
  contentVersion: string;
  lessons: TrainingLessonView[];
  quiz: TrainingQuizSummary | null;
  progress: TrainingModuleProgressView;
  quizResult: TrainingQuizResultView | null;
}

export interface TrainingCatalog {
  contentVersion: string;
  level: string;
  generatedAt: string;
  modules: TrainingCatalogModule[];
  status: TrainingStatus;
}

export interface TrainingModuleDetail {
  module: Omit<TrainingCatalogModule, 'lessons' | 'quiz' | 'progress' | 'quizResult'>;
  lessons: TrainingLessonView[];
  quiz: TrainingQuizDetail | null;
  progress: TrainingModuleProgressView;
  quizResult: TrainingQuizResultView | null;
  roleplays: TrainingRoleplayView[];
  status: TrainingStatus;
}

export interface TrainingRoleplayView {
  id: number;
  moduleId: number;
  moduleKey: string | null;
  moduleTitle: string | null;
  scenario: string;
  script: string | null;
  status: TrainingRoleplayStatus;
  score: number | null;
  feedback: string | null;
  reviewerUserId: number | null;
  createdAt: string;
  reviewedAt: string | null;
}

/**
 * Scénario officiel exposé à l'agent.
 *
 * Le contenu reste dans `trainingContent.ts` (source éditoriale unique) ; ce
 * type est la forme PUBLIQUE renvoyée par l'API. Le `scenarioText` complet
 * n'est pas nécessaire au client : il envoie `scenarioKey` et le serveur
 * reconstruit le texte stocké, ce qui garantit qu'un scénario officiel n'est
 * jamais altéré par le formulaire.
 */
export interface TrainingRoleplayScenarioView {
  key: string;
  moduleKey: string;
  title: string;
  context: string;
  prospectRole: string;
  objective: string;
  evaluationCriteria: string[];
  sampleAnswer: string;
}

/** État d'un scénario vu par l'agent : la carte « à faire / soumis / publié / refusé ». */
export type TrainingRoleplayScenarioState = 'todo' | 'draft' | 'submitted' | 'published' | 'rejected';

export interface TrainingRoleplayScenarioCard extends TrainingRoleplayScenarioView {
  state: TrainingRoleplayScenarioState;
  /** Dernière réponse pertinente pour ce scénario (la plus avancée). */
  roleplay: TrainingRoleplayView | null;
}

export interface TrainingRoleplayOverview {
  required: number;
  published: number;
  submitted: number;
  remaining: number;
  scenarios: TrainingRoleplayScenarioCard[];
  roleplays: TrainingRoleplayView[];
}

/** Débriefing d'une tentative : livré APRÈS l'enregistrement. */
export interface TrainingAttemptView {
  id: number;
  score: number;
  passed: boolean;
  createdAt: string;
  attemptsUsed: number;
  /** `null` = illimité. */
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

export interface TrainingMyTraining {
  certifications: TrainingCertificationView[];
  status: TrainingStatus;
  modules: TrainingModuleProgressView[];
  quizzes: TrainingQuizResultView[];
  roleplays: TrainingRoleplayView[];
}

/* ---- Console admin ---- */

export interface TrainingAdminAgentRow {
  userId: number;
  name: string;
  email: string;
  disabled: boolean;
  certified: boolean;
  /** Capacités ouvertes (partielles comprises). */
  capabilities: CertificationCapability[];
  canCall: boolean;
  canCloseDeal: boolean;
  fullyCertified: boolean;
  certification: TrainingCertificationView | null;
  modulesCompleted: number;
  modulesRequired: number;
  quizzesPassed: number;
  quizzesTotal: number;
  quizzes: Array<{
    moduleKey: string;
    quizKey: string;
    title: string;
    attempts: number;
    bestScore: number | null;
    passed: boolean;
    passingScore: number;
  }>;
  roleplays: {
    total: number;
    published: number;
    pending: number;
  };
  /** Ce qui manque exactement (vide si l'agent est certifié). */
  missing: TrainingMissingItem[];
  blockReason: string | null;
  lastActivityAt: string | null;
}

export interface TrainingAdminOverview {
  generatedAt: string;
  contentVersion: string;
  level: string;
  global: {
    agents: number;
    certified: number;
    blocked: number;
    /** Part des agents certifiés (0-1). */
    completionRate: number;
    /** Part des agents ayant terminé TOUS les modules requis (0-1). */
    modulesCompletionRate: number;
    averageModulesCompleted: number;
    pendingRoleplays: number;
    revokedCertifications: number;
  };
  agents: TrainingAdminAgentRow[];
  /** Agents bloqués, avec le motif exact. */
  blockingList: Array<{
    userId: number;
    name: string;
    email: string;
    missing: TrainingMissingItem[];
    blockReason: string;
  }>;
  /** Certifications révoquées (historique). */
  revoked: Array<{
    certificationId: number;
    userId: number;
    name: string;
    email: string;
    level: string;
    source: TrainingCertificationSource;
    revokedAt: string | null;
    revokeReason: string | null;
  }>;
}

/* ========================================================================= *
 * ERREUR
 * ========================================================================= */

export class TrainingError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: unknown;

  constructor(status: number, message: string, code: string, details?: unknown) {
    super(message);
    this.name = 'TrainingError';
    this.status = status;
    this.code = code;
    this.details = details ?? null;
  }
}

/* ========================================================================= *
 * ACCÈS BASE
 * ========================================================================= */

type Row = Record<string, unknown>;

async function query<T = Row>(statement: SQLWrapper): Promise<T[]> {
  const result = (await db.execute(statement)) as { rows?: unknown } | null;
  const rows = result?.rows;
  return Array.isArray(rows) ? (rows as T[]) : [];
}

function toIso(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'string') return value;
  return String(value);
}

function toInt(value: unknown): number {
  if (typeof value === 'number') return value;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function toBool(value: unknown): boolean {
  return value === true || value === 't' || value === 'true' || value === 1;
}

/* ========================================================================= *
 * FAITS (état brut) ET RÈGLES PURES
 * ========================================================================= */

export interface TrainingFacts {
  userId: number;
  /** Modules publiés du catalogue. */
  modules: Array<{
    id: number;
    key: string;
    title: string;
    isRequired: boolean;
    lessonsTotal: number;
    /** Modules requis terminés. */
    completed: boolean;
    /** Quiz du module réussi. */
    quizPassed: boolean;
  }>;
  roleplaysPublished: number;
  certifications: TrainingCertificationView[];
  /** Certificats N1, du plus récent au plus ancien. */
  n1Certifications: TrainingCertificationView[];
  /** Flag administratif `users.can_close` (droit de conclure). */
  canCloseFlag: boolean;
}

/**
 * ÉVALUATION PURE DES RÈGLES — aucune base de données, aucun effet de bord.
 *
 * C'est le point de vérité testable : `evaluateTrainingRules` est une fonction
 * de son seul argument. Le service de base ne fait que charger les faits et
 * l'appeler.
 */
export function evaluateTrainingRules(facts: TrainingFacts): {
  eligible: boolean;
  certified: boolean;
  certification: TrainingCertificationView | null;
  capabilities: CertificationCapability[];
  canCall: boolean;
  canBookMeeting: boolean;
  canCloseDeal: boolean;
  canViewAmounts: boolean;
  fullyCertified: boolean;
  missing: TrainingMissingItem[];
  blockReason: string | null;
  modulesCompleted: number;
  modulesTotal: number;
  quizzesPassed: number;
  quizzesTotal: number;
} {
  const required = facts.modules.filter((module) => module.isRequired);
  const missing: TrainingMissingItem[] = [];

  // (a) modules requis terminés
  const modulesTotal = required.length;
  const modulesCompleted = required.filter((module) => module.completed).length;
  if (modulesTotal === 0) {
    missing.push({
      code: 'catalogue_unavailable',
      label: 'Catalogue de formation indisponible',
    });
  } else {
    for (const module of required) {
      if (!module.completed) {
        missing.push({
          code: 'module_not_completed',
          moduleKey: module.key,
          label: `Module « ${module.title} » non terminé`,
        });
      }
    }
  }

  // (b) quiz réussis
  const quizzesTotal = required.length;
  const quizzesPassed = required.filter((module) => module.quizPassed).length;
  for (const module of required) {
    if (!module.quizPassed) {
      missing.push({
        code: 'quiz_not_passed',
        moduleKey: module.key,
        label: `Quiz « ${module.title} » non réussi`,
      });
    }
  }

  // (c) jeux de rôle publiés
  const roleplaysMissing = Math.max(0, TRAINING_REQUIRED_PUBLISHED_ROLEPLAYS - facts.roleplaysPublished);
  if (roleplaysMissing > 0) {
    missing.push({
      code: 'roleplays_missing',
      count: roleplaysMissing,
      label:
        roleplaysMissing === 1
          ? '1 jeu de rôle à publier'
          : `${roleplaysMissing} jeux de rôle à publier`,
    });
  }

  const eligible =
    modulesTotal > 0 &&
    modulesCompleted === modulesTotal &&
    quizzesPassed === quizzesTotal &&
    roleplaysMissing === 0;

  // Certification : la DERNIÈRE N1 fait foi (revocation = veto).
  const certification = facts.n1Certifications[0] ?? null;
  let certified = false;
  let capabilities: CertificationCapability[] = [];
  const certificationIssues: TrainingMissingItem[] = [];

  if (certification) {
    const expired =
      certification.status === 'expired' ||
      (certification.expiresAt !== null &&
        certification.expiresAt !== undefined &&
        new Date(certification.expiresAt).getTime() <= Date.now());
    if (certification.status === 'active' && !expired) {
      capabilities = certification.capabilities;
      certified = certification.isComplete;
      if (!certification.isComplete) {
        const missingCaps = FULL_CERTIFICATION_CAPABILITIES.filter(
          (capability) => !capabilities.includes(capability),
        );
        certificationIssues.push({
          code: 'certification_partial',
          label: `Certification partielle : ${missingCaps.join(', ')} non couvert${missingCaps.length > 1 ? 's' : ''}`,
        });
      }
    } else if (certification.status === 'revoked' || expired) {
      const revoked = certification.status === 'revoked';
      certificationIssues.push({
        code: revoked ? 'certification_revoked' : 'certification_expired',
        label: revoked
          ? `Certification révoquée${certification.revokeReason ? ` (${certification.revokeReason})` : ''}`
          : 'Certification expirée',
      });
    }
  } else if (eligible) {
    // Aucune certification : le parcours suffit, la N1 sera délivrée à la
    // prochaine écriture (auto-délivrance `assessment`).
    capabilities = [...FULL_CERTIFICATION_CAPABILITIES];
    certified = true;
  }

  // Le flag `can_close` est une condition SUPPLÉMENTAIRE : la capacité seule
  // ne suffit pas, et le flag seul ne suffit pas non plus.
  const hasCloseCapability = capabilities.includes('close_deal');
  if (hasCloseCapability && !facts.canCloseFlag) {
    certificationIssues.push({
      code: 'can_close_required',
      label: 'Droit de conclure non accordé (flag can_close)',
    });
  }

  const fullyCertified = isCompleteCertification(capabilities);
  const finalMissing = certified ? [] : [...certificationIssues, ...missing];
  const blockReason = certified ? null : finalMissing.map((item) => item.label).join(' · ');

  return {
    eligible,
    certified,
    certification,
    capabilities,
    canCall: capabilities.includes('call'),
    canBookMeeting: capabilities.includes('book_meeting'),
    canCloseDeal: facts.canCloseFlag && hasCloseCapability,
    canViewAmounts: capabilities.includes('view_amounts'),
    fullyCertified,
    missing: finalMissing,
    blockReason,
    modulesCompleted,
    modulesTotal,
    quizzesPassed,
    quizzesTotal,
  };
}

/* ========================================================================= *
 * CHARGEMENT DES FAITS
 * ========================================================================= */

interface ModuleRow {
  id: number;
  key: string;
  title: string;
  is_required: boolean;
}

interface QuizRow {
  quiz_id: number;
  quiz_key: string;
  quiz_title: string;
  passing_score: number;
  max_attempts: number;
  module_id: number;
  module_key: string;
  question_count: number;
}

interface LessonCountRow {
  module_id: number;
  lessons_total: number;
}

interface LessonProgressRow {
  user_id: number;
  module_id: number;
  status: string;
}

interface ModuleProgressRow {
  user_id: number;
  module_id: number;
  percent: number;
  status: string;
  completed_at: unknown;
  updated_at: unknown;
}

interface AttemptAggRow {
  user_id: number;
  quiz_id: number;
  attempts: number;
  best_score: number | null;
  passed: boolean;
  last_attempt_at: unknown;
}

interface RoleplayRow {
  id: number;
  user_id: number;
  module_id: number;
  scenario: string;
  script: string | null;
  status: string;
  score: number | null;
  feedback: string | null;
  reviewer_user_id: number | null;
  created_at: unknown;
  reviewed_at: unknown;
}

interface CertificationRow {
  id: number;
  user_id: number;
  level: string;
  source: string;
  status: string;
  score: number | null;
  issued_at: unknown;
  expires_at: unknown;
  granted_by: number | null;
  revoked_at: unknown;
  revoke_reason: string | null;
  content_version: string | null;
  capabilities: unknown;
}

function emptyFacts(userId: number): TrainingFacts {
  return {
    userId,
    modules: [],
    roleplaysPublished: 0,
    certifications: [],
    n1Certifications: [],
    canCloseFlag: false,
  };
}

function toCertificationView(row: CertificationRow): TrainingCertificationView {
  // Une ligne historique sans capabilities (NULL) vaut certification complète :
  // c'est le sens de la N1 avant l'introduction des capacités. Une liste vide
  // explicite, elle, ne couvre rien.
  const capabilities = row.capabilities == null
    ? [...FULL_CERTIFICATION_CAPABILITIES]
    : normalizeCapabilities(row.capabilities);
  return {
    id: toInt(row.id),
    level: row.level,
    source: row.source as TrainingCertificationSource,
    status: row.status as TrainingCertificationStatus,
    score: row.score === null || row.score === undefined ? null : toInt(row.score),
    issuedAt: toIso(row.issued_at),
    expiresAt: toIso(row.expires_at),
    grantedBy: row.granted_by === null || row.granted_by === undefined ? null : toInt(row.granted_by),
    revokedAt: toIso(row.revoked_at),
    revokeReason: row.revoke_reason ?? null,
    contentVersion: row.content_version ?? null,
    capabilities,
    isComplete: isCompleteCertification(capabilities),
  };
}

/**
 * Charge les faits de formation pour un lot d'agents (8 requêtes au total,
 * quelle que soit la taille du lot).
 */
async function loadFacts(userIds: number[]): Promise<Map<number, TrainingFacts>> {
  const facts = new Map<number, TrainingFacts>();
  for (const id of userIds) facts.set(id, emptyFacts(id));
  if (userIds.length === 0) return facts;

  const moduleRows = await query<ModuleRow>(sql`
    SELECT id, key, title, is_required
      FROM training_modules
     WHERE is_published = TRUE
     ORDER BY order_index, id
  `);

  const quizRows = await query<QuizRow>(sql`
    SELECT q.id AS quiz_id, q.key AS quiz_key, q.title AS quiz_title,
           q.passing_score, q.max_attempts, q.module_id,
           m.key AS module_key,
           (SELECT COUNT(*)::int FROM training_questions qu WHERE qu.quiz_id = q.id) AS question_count
      FROM training_quizzes q
      JOIN training_modules m ON m.id = q.module_id
     WHERE q.is_published = TRUE
     ORDER BY m.order_index, q.id
  `);

  const lessonCountRows = await query<LessonCountRow>(sql`
    SELECT module_id, COUNT(*)::int AS lessons_total
      FROM training_lessons
     WHERE is_published = TRUE
     GROUP BY module_id
  `);

  const lessonProgressRows = await query<LessonProgressRow>(sql`
    SELECT lp.user_id, l.module_id, lp.status
      FROM training_lesson_progress lp
      JOIN training_lessons l ON l.id = lp.lesson_id
     WHERE lp.user_id IN (${sql.join(userIds, sql`, `)})
       AND l.is_published = TRUE
  `);

  const moduleProgressRows = await query<ModuleProgressRow>(sql`
    SELECT user_id, module_id, percent, status, completed_at, updated_at
      FROM training_module_progress
     WHERE user_id IN (${sql.join(userIds, sql`, `)})
  `);

  const attemptRows = await query<AttemptAggRow>(sql`
    SELECT user_id, quiz_id,
           COUNT(*)::int AS attempts,
           MAX(score)::int AS best_score,
           BOOL_OR(passed) AS passed,
           MAX(created_at) AS last_attempt_at
      FROM training_attempts
     WHERE user_id IN (${sql.join(userIds, sql`, `)})
     GROUP BY user_id, quiz_id
  `);

  const roleplayRows = await query<RoleplayRow>(sql`
    SELECT id, user_id, module_id, scenario, script, status, score, feedback,
           reviewer_user_id, created_at, reviewed_at
      FROM training_roleplays
     WHERE user_id IN (${sql.join(userIds, sql`, `)})
     ORDER BY created_at DESC, id DESC
  `);

  const certificationRows = await query<CertificationRow>(sql`
    SELECT id, user_id, level, source, status, score, issued_at, expires_at,
           granted_by, revoked_at, revoke_reason, content_version, capabilities
      FROM training_certifications
     WHERE user_id IN (${sql.join(userIds, sql`, `)})
     ORDER BY issued_at DESC, id DESC
  `);

  const userFlagRows = await query<{ id: number; can_close: boolean }>(sql`
    SELECT id, can_close
      FROM users
     WHERE id IN (${sql.join(userIds, sql`, `)})
  `);
  const canCloseByUser = new Map<number, boolean>(
    userFlagRows.map((row) => [toInt(row.id), toBool(row.can_close)]),
  );

  const lessonTotals = new Map<number, number>(
    lessonCountRows.map((row) => [toInt(row.module_id), toInt(row.lessons_total)]),
  );

  // Agrégats par agent.
  const completedLessons = new Map<number, Map<number, number>>();
  for (const row of lessonProgressRows) {
    if (row.status !== 'completed') continue;
    const userId = toInt(row.user_id);
    const moduleId = toInt(row.module_id);
    const map = completedLessons.get(userId) ?? new Map<number, number>();
    map.set(moduleId, (map.get(moduleId) ?? 0) + 1);
    completedLessons.set(userId, map);
  }

  const moduleProgressByUser = new Map<number, Map<number, ModuleProgressRow>>();
  for (const row of moduleProgressRows) {
    const userId = toInt(row.user_id);
    const map = moduleProgressByUser.get(userId) ?? new Map<number, ModuleProgressRow>();
    map.set(toInt(row.module_id), row);
    moduleProgressByUser.set(userId, map);
  }

  const attemptsByUser = new Map<number, Map<number, AttemptAggRow>>();
  for (const row of attemptRows) {
    const userId = toInt(row.user_id);
    const map = attemptsByUser.get(userId) ?? new Map<number, AttemptAggRow>();
    map.set(toInt(row.quiz_id), row);
    attemptsByUser.set(userId, map);
  }

  const roleplaysByUser = new Map<number, RoleplayRow[]>();
  for (const row of roleplayRows) {
    const userId = toInt(row.user_id);
    const list = roleplaysByUser.get(userId) ?? [];
    list.push(row);
    roleplaysByUser.set(userId, list);
  }

  const certificationsByUser = new Map<number, TrainingCertificationView[]>();
  for (const row of certificationRows) {
    const userId = toInt(row.user_id);
    const list = certificationsByUser.get(userId) ?? [];
    list.push(toCertificationView(row));
    certificationsByUser.set(userId, list);
  }

  for (const userId of userIds) {
    const userCompleted = completedLessons.get(userId) ?? new Map<number, number>();
    const userModuleProgress = moduleProgressByUser.get(userId) ?? new Map<number, ModuleProgressRow>();
    const userAttempts = attemptsByUser.get(userId) ?? new Map<number, AttemptAggRow>();
    const userRoleplays = roleplaysByUser.get(userId) ?? [];
    const userCertifications = certificationsByUser.get(userId) ?? [];

    const modules = moduleRows.map((module) => {
      const moduleId = toInt(module.id);
      const lessonsTotal = lessonTotals.get(moduleId) ?? 0;
      const lessonsCompleted = userCompleted.get(moduleId) ?? 0;
      const completed = lessonsTotal > 0 && lessonsCompleted >= lessonsTotal;
      const quiz = quizRows.find((item) => toInt(item.module_id) === moduleId);
      const attempts = quiz ? userAttempts.get(toInt(quiz.quiz_id)) : undefined;
      return {
        id: moduleId,
        key: module.key,
        title: module.title,
        isRequired: toBool(module.is_required),
        lessonsTotal,
        completed,
        quizPassed: attempts ? toBool(attempts.passed) : false,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        ...({ moduleProgress: userModuleProgress.get(moduleId) } as any),
      };
    });

    facts.set(userId, {
      userId,
      modules: modules.map((module) => {
        const { moduleProgress, ...rest } = module as typeof module & { moduleProgress?: ModuleProgressRow };
        void moduleProgress;
        return rest;
      }),
      roleplaysPublished: userRoleplays.filter((row) => row.status === 'published').length,
      certifications: userCertifications,
      n1Certifications: userCertifications.filter((cert) => cert.level === TRAINING_LEVEL),
      canCloseFlag: canCloseByUser.get(userId) ?? false,
    });
  }

  return facts;
}

/* ========================================================================= *
 * ÉTAT PUBLIC
 * ========================================================================= */

function buildStatus(userId: number, facts: TrainingFacts): TrainingStatus {
  const evaluation = evaluateTrainingRules(facts);
  return {
    userId,
    certified: evaluation.certified,
    eligible: evaluation.eligible,
    capabilities: evaluation.capabilities,
    canCall: evaluation.canCall,
    canBookMeeting: evaluation.canBookMeeting,
    canCloseDeal: evaluation.canCloseDeal,
    canViewAmounts: evaluation.canViewAmounts,
    fullyCertified: evaluation.fullyCertified,
    level: TRAINING_LEVEL,
    contentVersion: TRAINING_CONTENT,
    certification: evaluation.certification,
    modules: {
      total: evaluation.modulesTotal,
      completed: evaluation.modulesCompleted,
      quizzesPassed: evaluation.quizzesPassed,
      quizzesTotal: evaluation.quizzesTotal,
    },
    roleplays: {
      published: facts.roleplaysPublished,
      required: TRAINING_REQUIRED_PUBLISHED_ROLEPLAYS,
    },
    missing: evaluation.missing,
    blockReason: evaluation.blockReason,
  };
}

/**
 * État de formation d'un agent.
 *
 * C'est la brique que consomme le GATE DE PHONING : `certified` est l'unique
 * booléen d'accès. La fonction lève si la base est injoignable — un gate qui
 * ne sait pas doit le savoir.
 */
export async function getTrainingStatus(userId: number): Promise<TrainingStatus> {
  const facts = await loadFacts([userId]);
  return buildStatus(userId, facts.get(userId) ?? emptyFacts(userId));
}

/**
 * L'agent a-t-il le droit de phoner ?
 *
 * Règle : capacité `call` ouverte par une certification active (complète ou
 * partielle) OU parcours complet. Une certification révoquée ou expirée
 * BLOQUE, même avec un parcours complet.
 *
 * VARIANTE BATCH : `isPhoningAllowedBatch` répond pour un lot d'agents en
 * quelques requêtes (la console admin et le gate de file l'utilisent).
 */
export async function isPhoningAllowed(userId: number): Promise<boolean> {
  const status = await getTrainingStatus(userId);
  return status.canCall;
}

/** Variante batch : une entrée par identifiant demandé. */
export async function isPhoningAllowedBatch(userIds: number[]): Promise<Map<number, boolean>> {
  const facts = await loadFacts(userIds);
  const result = new Map<number, boolean>();
  for (const userId of userIds) {
    const userFacts = facts.get(userId) ?? emptyFacts(userId);
    result.set(userId, evaluateTrainingRules(userFacts).canCall);
  }
  return result;
}

/** Variante batch de l'état complet. */
export async function getTrainingStatuses(userIds: number[]): Promise<Map<number, TrainingStatus>> {
  const facts = await loadFacts(userIds);
  const result = new Map<number, TrainingStatus>();
  for (const userId of userIds) {
    const userFacts = facts.get(userId) ?? emptyFacts(userId);
    result.set(userId, buildStatus(userId, userFacts));
  }
  return result;
}

/**
 * Droit de conclure un deal.
 *
 * Double condition, volontairement non contournable par l'UI :
 *   1. `users.can_close` est vrai (flag administratif) ;
 *   2. la certification active couvre `close_deal` (ou est complète).
 *
 * L'admin n'est pas exempté ici : c'est la route qui décide de l'exempter ou
 * non. Cette fonction ne connaît que l'état de l'utilisateur ciblé.
 */
export async function canCloseDeal(userId: number): Promise<boolean> {
  const decision = await evaluateCloseDeal(userId);
  return decision.allowed;
}

/* ========================================================================= *
 * GATE D'ACTIVATION V2 — LES 8 BARRIÈRES DU PACK PROSPECTION ACADEMY
 * ========================================================================= *
 *
 * POURQUOI UN GATE V2 SÉPARÉ DU GATE LEGACY.
 *
 * Le gate historique (`canCall` issu de la certification N1) reste la règle
 * tant qu'AUCUN programme V2 n'est publié pour la locale de l'agent. Dès qu'un
 * programme est publié, le pack devient la source de vérité : une note
 * d'examen seule ne débloque plus un appel, et chaque tentative repasse les
 * huit barrières cumulatives.
 *
 * CONTRAT LEGACY PRÉSERVÉ. Le résultat expose toujours
 * `missing.{modules,quizzes,roleplays}`, `resumeUrl` et `blockReason`, PLUS
 * `barriers`, `programKey` et `locale`. Les écrans existants (cockpit,
 * académie, console) continuent donc de fonctionner sans modification.
 *
 * CE QUI EST ÉVALUÉ (ordre d'affichage) :
 *   1. programme publié pour la locale de l'agent ;
 *   2. compétences critiques acquises (evidence dans les tentatives notées) ;
 *   3. modules requis terminés (leçons publiées) ;
 *   4. quiz de module réussis au seuil ;
 *   5. FINAL-A **et** FINAL-B réussis au seuil (90 % pack) ;
 *   6. au moins 2 simulations notées et validées par rubrique humaine (85 %) ;
 *   7. approbation explicite du responsable (`training_agent_approvals`) ;
 *   8. langue du marché qualifiée (`training_language_qualifications`) ;
 *   9. marché approuvé juridiquement (`training_market_approvals`) ;
 *  10. certification N1 active, non révoquée, non expirée ;
 *  11. (contexte) prospect éligible : DNC, archivé/fusionné, déjà signé ou
 *      perdu, hors périmètre, cooldown.
 *
 * CACHE À EMPREINTE — 5 SECONDES MAX.
 *
 * Le chemin chaud (`/queue/next`, `/queue/:id/claim`, `/calls/sessions/start`,
 * `POST /calls`) ne peut pas payer 12 requêtes à chaque prise de fiche. La
 * décision d'ENTRAÎNEMENT est donc mise en cache par agent, validée par une
 * empreinte unique qui couvre : certifications, tentatives, progression,
 * approbations agent, qualifications de langue, approbations marché,
 * programme publié et publications. Une révocation, une approbation retirée
 * ou un examen validé change l'empreinte ⇒ rechargement immédiat, sans
 * attendre le TTL. Le TTL de 5 s borne uniquement les changements de CONTENU
 * (module publié/dépublié) que l'empreinte ne couvre pas explicitement.
 *
 * La vérification du prospect n'est JAMAIS mise en cache : DNC, archivage et
 * cooldown sont des écritures métier qui doivent être lues à chaque tentative.
 */

/** Simulation validée : seuil du pack (`pass_simulation_pct`). */
export const TRAINING_GATE_V2_SIMULATION_PASS_SCORE = 85;

/** Nombre de simulations validées exigées par le pack. */
export const TRAINING_GATE_V2_REQUIRED_SIMULATIONS = 2;

/** Seuil des examens finaux du pack (`pass_theory_pct`). */
export const TRAINING_GATE_V2_EXAM_PASS_SCORE = 90;

/** Clés stables des barrières — testées par l'API et le cockpit. */
export type TrainingGateBarrierKey =
  | 'program_published'
  | 'critical_competencies'
  | 'modules_completed'
  | 'quizzes_passed'
  | 'final_exams'
  | 'simulations'
  | 'agent_approval'
  | 'language_qualified'
  | 'market_approved'
  | 'certification_valid'
  | 'prospect_eligible';

/** Une barrière du pack : son état, son motif stable, son libellé lisible. */
export interface TrainingGateBarrier {
  key: TrainingGateBarrierKey;
  ok: boolean;
  /** Code stable et machine (`program_not_published`, `certification_revoked`…). */
  reason: string | null;
  /** Phrase française prête à afficher. */
  label: string;
  /** Éléments précis manquants (clés de modules, variantes, compétences…). */
  missing?: string[];
}

/** Ce qui manque, décomposé selon les trois conditions legacy de la N1. */
export interface TrainingGateMissing {
  /** Clés des modules requis non terminés. */
  modules: string[];
  /** Clés des modules dont le quiz n'est pas réussi. */
  quizzes: string[];
  /** Nombre de simulations/jeux de rôle encore manquants. */
  roleplays: number;
}

/** `missing` V2 : le contrat legacy + les détails additifs du pack. */
export interface TrainingGateMissingV2 extends TrainingGateMissing {
  /** Variantes d'examen manquantes (`FINAL-A`, `FINAL-B`). */
  exams: string[];
  /** Clés des barrières en échec (l'ordre du pack est conservé). */
  barriers: TrainingGateBarrierKey[];
  /** Détail code/label, comme le `details` legacy. */
  details: TrainingMissingItem[];
}

/** Décision complète du gate V2. */
export interface TrainingGateV2Result {
  userId: number;
  allowed: boolean;
  locale: string;
  programKey: string | null;
  programId: number | null;
  barriers: TrainingGateBarrier[];
  missing: TrainingGateMissingV2;
  resumeUrl: string;
  blockReason: string | null;
  evaluatedAt: string;
}

/** Contexte optionnel : un prospect précis rend la barrière 7 évaluable. */
export interface TrainingGateV2Context {
  contactId?: number | null;
}

/** Décision « droit de conclure » : flag + capacité + examen final V2. */
export interface CloseDealDecision {
  allowed: boolean;
  barriers: TrainingGateBarrier[];
}

/** Cache court du gate V2 : 5 secondes par défaut (borne de contenu). */
const DEFAULT_V2_GATE_CACHE_TTL_MS = 5_000;

function v2GateCacheTtlMs(): number {
  const raw = process.env.TRAINING_GATE_V2_CACHE_TTL_MS;
  if (!raw) return DEFAULT_V2_GATE_CACHE_TTL_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_V2_GATE_CACHE_TTL_MS;
  return parsed;
}

interface V2GateCacheEntry {
  locale: string;
  result: TrainingGateV2Result;
  fingerprint: string;
  expiresAt: number;
}

const v2GateCache = new Map<number, V2GateCacheEntry>();
const MAX_V2_GATE_CACHE_ENTRIES = 1_000;

/** Vide le cache V2 d'un agent (ou de tous). */
export function invalidateTrainingGateV2(userId?: number): void {
  if (userId === undefined) {
    v2GateCache.clear();
    return;
  }
  v2GateCache.delete(userId);
}

function pruneV2GateCache(): void {
  if (v2GateCache.size <= MAX_V2_GATE_CACHE_ENTRIES) return;
  const now = Date.now();
  for (const [userId, entry] of v2GateCache) {
    if (entry.expiresAt <= now) v2GateCache.delete(userId);
  }
  while (v2GateCache.size > MAX_V2_GATE_CACHE_ENTRIES) {
    const oldest = v2GateCache.keys().next();
    if (oldest.done) break;
    v2GateCache.delete(oldest.value);
  }
}

/** Locale éditoriale déduite du pays — miroir de `trainingV2.localeForCountry`. */
function gateLocaleForCountry(country: string | null | undefined): string {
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

/**
 * Locale EFFECTIVE de l'agent pour la formation.
 *
 * Règle de repli suisse : un compte `CH` est `fr-CH` par défaut, mais un agent
 * germanophone qualifié `de-DE` (et non qualifié `fr-CH`) est rattaché à
 * `de-DE`. C'est le même mapping que celui utilisé pour l'impact et la
 * révocation à la publication : publier `fr-CH` ne doit pas toucher un agent
 * dont la locale effective est `de-DE`, et inversement.
 *
 * FR → fr-FR, DE → de-DE, tout autre pays → fr-CH (défaut historique).
 */
async function resolveGateLocale(userId: number): Promise<string> {
  const [row] = await query<{
    country: string | null;
    fr_ch_qualified: boolean | number;
    de_de_qualified: boolean | number;
  }>(sql`
    SELECT u.country,
           EXISTS (
             SELECT 1 FROM training_language_qualifications f
              WHERE f.user_id = u.id AND f.locale = 'fr-CH' AND f.status = 'qualified'
           ) AS fr_ch_qualified,
           EXISTS (
             SELECT 1 FROM training_language_qualifications d
              WHERE d.user_id = u.id AND d.locale = 'de-DE' AND d.status = 'qualified'
           ) AS de_de_qualified
      FROM users u
     WHERE u.id = ${userId}
     LIMIT 1
  `);
  if (!row) return 'fr-CH';

  const country = (row.country ?? '').toUpperCase();
  if (country === 'FR') return 'fr-FR';
  if (country === 'DE') return 'de-DE';
  // Le repli germanophone est un cas SUISSE : il ne doit pas rattacher un
  // compte d'un autre pays (ou sans pays) à `de-DE`. Cette condition est le
  // miroir exact de `agentEffectiveLocaleSql` (trainingV2.ts), qui restreint
  // le repli à `country = 'CH'` ; sans elle, le gate évaluerait un programme
  // que la publication ne révoque pas.
  if (country === 'CH' && !toBool(row.fr_ch_qualified) && toBool(row.de_de_qualified)) {
    return 'de-DE';
  }
  return 'fr-CH';
}

/** Marché commercial d'une locale (la locale fr-CH porte le marché CH). */
function gateMarketForLocale(locale: string): string {
  if (locale === 'fr-FR') return 'FR';
  if (locale === 'de-DE') return 'DE';
  return 'CH';
}

interface GateProgramRow {
  id: number;
  key: string;
  title: string;
  version: string;
  locale: string;
  market: string | null;
  status: string;
  updated_at?: unknown;
}

async function loadGateProgram(locale: string): Promise<GateProgramRow | null> {
  const rows = await query<GateProgramRow>(sql`
    SELECT id, key, title, version, locale, market, status, updated_at
      FROM training_programs
     WHERE locale = ${locale} AND status = 'published'
     ORDER BY updated_at DESC, id DESC
     LIMIT 1
  `);
  return rows[0] ?? null;
}

/** Une locale a-t-elle déjà un programme (même draft/archivé) ? */
async function hasGateProgramForLocale(locale: string): Promise<boolean> {
  const rows = await query<{ id: number }>(sql`
    SELECT id FROM training_programs WHERE locale = ${locale} LIMIT 1
  `);
  return rows.length > 0;
}

/**
 * Programme historique publié (`crm-n1`).
 *
 * Il est créé par la migration 0029 avec la locale générique `fr`. C'est le
 * seul programme que le gate peut évaluer quand une locale V2 n'a encore
 * aucun programme : les agents de cette locale conservent alors leur accès
 * N1 au lieu d'être bloqués par `no_published_program`.
 */
async function loadPublishedLegacyProgram(): Promise<GateProgramRow | null> {
  const rows = await query<GateProgramRow>(sql`
    SELECT id, key, title, version, locale, market, status, updated_at
      FROM training_programs
     WHERE key = 'crm-n1' AND status = 'published'
     ORDER BY (locale = 'fr') DESC, updated_at DESC, id DESC
     LIMIT 1
  `);
  return rows[0] ?? null;
}

/**
 * REPLI LEGACY DU GATE — locale sans aucun programme V2.
 *
 * On ne refuse PAS `no_published_program` : on évalue le programme historique
 * publié (`crm-n1`) avec les règles N1 (`getTrainingStatus`, source unique).
 * Les barrières V2 non applicables (compétences critiques, examens finaux,
 * simulations, approbation manager, langue, marché) sont marquées `ok` avec
 * `reason = legacy_mode` pour conserver un contrat de 10 barrières stable.
 *
 * Ce repli ne s'applique QUE si la locale n'a aucune ligne de programme : un
 * programme V2 existant mais `draft` continue de produire le refus explicite
 * `no_published_program` (comportement verrouillé par les tests de gate).
 */
async function loadLegacyGateFallback(
  userId: number,
  locale: string,
): Promise<TrainingGateV2Result | null> {
  const program = await loadPublishedLegacyProgram();
  if (!program) return null;

  const status = await getTrainingStatus(userId);
  const missingModules = status.missing
    .filter((item) => item.code === 'module_not_completed')
    .map((item) => item.moduleKey)
    .filter((key): key is string => Boolean(key));
  const missingQuizzes = status.missing
    .filter((item) => item.code === 'quiz_not_passed')
    .map((item) => item.moduleKey)
    .filter((key): key is string => Boolean(key));
  const roleplays = status.missing.find((item) => item.code === 'roleplays_missing');
  const canCall = status.canCall;

  // En mode legacy, la décision est `canCall` (source unique N1). Une
  // certification partielle peut ouvrir `call` sans que le parcours soit
  // complet : les barrières de progression ne doivent donc pas contredire
  // `canCall` quand l'accès est déjà accordé. Elles restent renseignées pour
  // le payload d'un agent réellement bloqué.
  const barriers: TrainingGateBarrier[] = [
    {
      key: 'program_published',
      ok: true,
      reason: 'legacy_program',
      label: `Programme historique « ${program.title} » publié (${program.version})`,
    },
    { key: 'critical_competencies', ok: true, reason: 'legacy_mode', label: 'Non exigé en mode legacy' },
    {
      key: 'modules_completed',
      ok: canCall || missingModules.length === 0,
      reason: canCall || missingModules.length === 0 ? null : 'module_not_completed',
      label: canCall || missingModules.length === 0
        ? 'Modules requis terminés'
        : 'Modules requis non terminés',
      missing: !canCall && missingModules.length > 0 ? missingModules : undefined,
    },
    {
      key: 'quizzes_passed',
      ok: canCall || missingQuizzes.length === 0,
      reason: canCall || missingQuizzes.length === 0 ? null : 'quiz_not_passed',
      label: canCall || missingQuizzes.length === 0
        ? 'Quiz de module réussis'
        : 'Quiz de module non réussis',
      missing: !canCall && missingQuizzes.length > 0 ? missingQuizzes : undefined,
    },
    { key: 'final_exams', ok: true, reason: 'legacy_mode', label: 'Non exigé en mode legacy' },
    {
      key: 'simulations',
      ok: canCall || !roleplays,
      reason: canCall || !roleplays ? null : 'roleplays_missing',
      label: canCall || !roleplays ? 'Jeux de rôle validés' : roleplays.label,
      missing: !canCall && roleplays?.count ? [String(roleplays.count)] : undefined,
    },
    { key: 'agent_approval', ok: true, reason: 'legacy_mode', label: 'Non exigé en mode legacy' },
    { key: 'language_qualified', ok: true, reason: 'legacy_mode', label: 'Non exigé en mode legacy' },
    { key: 'market_approved', ok: true, reason: 'legacy_mode', label: 'Non exigé en mode legacy' },
    {
      key: 'certification_valid',
      ok: canCall,
      reason: canCall ? null : 'certification_missing',
      label: canCall ? 'Certification N1 valide' : 'Certification N1 absente, révoquée ou expirée',
    },
  ];

  return finalizeGate(userId, locale, program, barriers, {
    modules: canCall ? [] : missingModules,
    quizzes: canCall ? [] : missingQuizzes,
    roleplays: canCall ? 0 : roleplays?.count ?? 0,
    exams: [],
    barriers: [],
    details: canCall ? [] : status.missing,
  });
}

interface GateModuleRow {
  id: number;
  key: string;
  title: string;
  is_required: boolean;
  lessons_total: number;
  lessons_completed: number;
  quiz_id: number | null;
  quiz_passed: boolean;
}

async function loadGateModules(programId: number, userId: number): Promise<GateModuleRow[]> {
  return query<GateModuleRow>(sql`
    SELECT m.id, m.key, m.title, m.is_required,
           (SELECT COUNT(*)::int FROM training_lessons l
             WHERE l.module_id = m.id AND l.is_published = TRUE) AS lessons_total,
           (SELECT COUNT(*)::int
              FROM training_lesson_progress lp
              JOIN training_lessons l ON l.id = lp.lesson_id
             WHERE l.module_id = m.id AND l.is_published = TRUE
               AND lp.user_id = ${userId} AND lp.status = 'completed') AS lessons_completed,
           q.id AS quiz_id,
           EXISTS (SELECT 1 FROM training_attempts a
                    WHERE a.user_id = ${userId} AND a.quiz_id = q.id
                      AND a.passed = TRUE AND a.score >= q.passing_score) AS quiz_passed
      FROM training_modules m
      LEFT JOIN training_quizzes q
        ON q.module_id = m.id AND q.kind = 'module' AND q.is_published = TRUE
     WHERE m.program_id = ${programId}
       AND m.is_archived = FALSE AND m.is_published = TRUE
     ORDER BY m.order_index, m.id
  `);
}

interface GateExamRow {
  id: number;
  key: string;
  variant: string;
  passing_score: number;
}

async function loadGateExams(programId: number): Promise<GateExamRow[]> {
  return query<GateExamRow>(sql`
    SELECT id, key, variant, passing_score
      FROM training_exam_variants
     WHERE program_id = ${programId} AND is_published = TRUE
     ORDER BY variant
  `);
}

interface GateExamAttemptRow {
  variant: string;
  score: number;
  passed: boolean;
}

async function loadGateExamPasses(userId: number): Promise<GateExamAttemptRow[]> {
  return query<GateExamAttemptRow>(sql`
    SELECT e.variant AS variant, a.score, a.passed
      FROM training_attempts a
      JOIN training_exam_variants e ON e.id = a.assessment_id
     WHERE a.user_id = ${userId}
       AND a.assessment_type = 'final'
       AND a.reviewed_at IS NOT NULL
       AND a.passed = TRUE
       AND a.score >= e.passing_score
       AND e.is_published = TRUE
  `);
}

async function loadGateValidatedSimulations(
  programId: number,
  userId: number,
): Promise<number> {
  const [row] = await query<{ count: number }>(sql`
    SELECT COUNT(DISTINCT a.assessment_id)::int AS count
      FROM training_attempts a
      JOIN training_simulations s ON s.id = a.assessment_id
      JOIN training_modules m ON m.id = s.module_id
     WHERE a.user_id = ${userId}
       AND a.assessment_type = 'simulation'
       AND a.reviewed_at IS NOT NULL
       AND a.passed = TRUE
       AND a.score >= ${TRAINING_GATE_V2_SIMULATION_PASS_SCORE}
       AND s.is_published = TRUE
       AND m.program_id = ${programId}
  `);
  return toInt(row?.count);
}

/**
 * Compétences critiques ACQUISES.
 *
 * Une compétence est prouvée par au moins une réponse CORRECTE dans une
 * tentative réussie (quiz de module ou examen final). Les `competency_ids`
 * vivent dans `training_scoring_keys` (server-only) : le gate ne lit donc
 * jamais le corrigé côté client, il ne fait que constater la preuve.
 *
 * Si le programme n'a aucune compétence critique mappée (contenu legacy),
 * la barrière passe : on n'invente pas une exigence absente du référentiel.
 */
async function loadCriticalCompetencies(
  programId: number,
  userId: number,
): Promise<{ critical: string[]; acquired: Set<string> }> {
  const [criticalRows, quizKeyRows, otherKeyRows, attemptRows] = await Promise.all([
    query<{ competency_key: string }>(sql`
      SELECT competency_key FROM training_competency_map WHERE is_critical = TRUE
    `),
    query<{ payload: unknown }>(sql`
      SELECT k.payload
        FROM training_scoring_keys k
        JOIN training_quizzes q ON q.id = k.assessment_id
       WHERE k.assessment_type = 'quiz' AND q.program_id = ${programId}
    `),
    query<{ assessment_type: string; assessment_id: number; payload: unknown }>(sql`
      SELECT k.assessment_type, k.assessment_id, k.payload
        FROM training_scoring_keys k
       WHERE k.assessment_type IN ('open', 'decision')
         AND k.assessment_id IN (
           SELECT oa.id FROM training_open_answers oa
             JOIN training_modules m ON m.id = oa.module_id
            WHERE m.program_id = ${programId}
           UNION
           SELECT dc.id FROM training_decision_cases dc
             JOIN training_modules m ON m.id = dc.module_id
            WHERE m.program_id = ${programId}
         )
    `),
    query<{
      assessment_type: string;
      assessment_id: number | null;
      answers: unknown;
      passed: boolean;
    }>(sql`
      SELECT assessment_type, assessment_id, answers, passed
        FROM training_attempts
       WHERE user_id = ${userId}
         AND assessment_type IN ('quiz', 'final', 'open', 'decision')
         AND passed = TRUE
    `),
  ]);

  // Index questionKey → compétences, alimenté par les corrigés quiz. Il sert
  // aussi aux QCM des examens finaux : les clés de question sont les mêmes.
  const competencyByQuestion = new Map<string, string[]>();
  for (const row of quizKeyRows) {
    const payload = (row.payload ?? {}) as Record<string, unknown>;
    const answers = (payload.answers ?? {}) as Record<string, unknown>;
    for (const [questionKey, raw] of Object.entries(answers)) {
      const item = (raw ?? {}) as Record<string, unknown>;
      const ids = Array.isArray(item.competency_ids)
        ? item.competency_ids.filter((value): value is string => typeof value === 'string')
        : [];
      if (ids.length > 0) competencyByQuestion.set(questionKey, ids);
    }
  }

  // Index `type:id` → compétences, pour les productions ouvertes/décisions
  // (leur corrigé porte directement les compétences de l'élément).
  const competencyByAssessment = new Map<string, string[]>();
  for (const row of otherKeyRows) {
    const payload = (row.payload ?? {}) as Record<string, unknown>;
    const ids = Array.isArray(payload.competency_ids)
      ? payload.competency_ids.filter((value): value is string => typeof value === 'string')
      : [];
    if (ids.length > 0) {
      competencyByAssessment.set(
        `${String(row.assessment_type)}:${toInt(row.assessment_id)}`,
        ids,
      );
    }
  }

  const acquired = new Set<string>();
  for (const row of attemptRows) {
    // Une production humaine prouve ses compétences par sa RÉUSSITE (la note
    // est portée par la tentative, pas par une case `correct`).
    const type = String(row.assessment_type);
    if (type === 'open' || type === 'decision') {
      const ids = competencyByAssessment.get(`${type}:${toInt(row.assessment_id)}`) ?? [];
      for (const competency of ids) acquired.add(competency);
      continue;
    }
    const answers = Array.isArray(row.answers)
      ? (row.answers as Array<Record<string, unknown>>)
      : [];
    for (const answer of answers) {
      if (answer.correct !== true) continue;
      const key = typeof answer.questionKey === 'string' ? answer.questionKey : null;
      if (!key) continue;
      for (const competency of competencyByQuestion.get(key) ?? []) acquired.add(competency);
    }
  }

  return {
    critical: criticalRows.map((row) => String(row.competency_key)),
    acquired,
  };
}

interface GateCertificationRow {
  id: number;
  status: string;
  expires_at: unknown;
  revoked_at: unknown;
  revoke_reason: string | null;
}

async function loadGateCertification(userId: number): Promise<GateCertificationRow | null> {
  const rows = await query<GateCertificationRow>(sql`
    SELECT id, status, expires_at, revoked_at, revoke_reason
      FROM training_certifications
     WHERE user_id = ${userId} AND level = 'N1'
     ORDER BY issued_at DESC, id DESC
     LIMIT 1
  `);
  return rows[0] ?? null;
}

interface GateProspectRow {
  id: number;
  dnc: unknown;
  archived_at: unknown;
  merged_into: unknown;
  stage: string | null;
  assigned_to: unknown;
  country: string | null;
}

/**
 * Barrière « prospect éligible » — relue À CHAQUE tentative (jamais cachée).
 *
 * Les règles sont celles de la file (`services/queue.ts`) : DNC, archivage,
 * fusion, étape terminale, cooldown actif, propriétaire. On y ajoute le pays :
 * appeler un prospect hors du marché de l'agent contournerait l'approbation
 * juridique du marché (barrière 6).
 */
async function evaluateProspectEligibility(
  userId: number,
  locale: string,
  contactId: number,
): Promise<{ barrier: TrainingGateBarrier; detail: TrainingMissingItem | null }> {
  const [contact] = await query<GateProspectRow>(sql`
    SELECT id, dnc, archived_at, merged_into, stage, assigned_to, country
      FROM contacts
     WHERE id = ${contactId}
     LIMIT 1
  `);

  const fail = (reason: string, label: string): { barrier: TrainingGateBarrier; detail: TrainingMissingItem } => ({
    barrier: {
      key: 'prospect_eligible',
      ok: false,
      reason,
      label,
      missing: [String(contactId)],
    },
    detail: {
      code: 'prospect_not_eligible',
      label,
      count: 1,
    },
  });

  if (!contact) {
    return fail('contact_not_found', 'Prospect introuvable');
  }
  if (toBool(contact.dnc)) {
    return fail('prospect_dnc', 'Prospect en opposition (DNC)');
  }
  if (contact.archived_at !== null && contact.archived_at !== undefined) {
    return fail('prospect_archived', 'Prospect archivé');
  }
  if (contact.merged_into !== null && contact.merged_into !== undefined) {
    return fail('prospect_merged', 'Prospect fusionné dans une autre fiche');
  }
  const stage = (contact.stage ?? 'identifie').toLowerCase();
  if (stage === 'signe') {
    return fail('prospect_already_signed', 'Prospect déjà signé');
  }
  if (stage === 'perdu') {
    return fail('prospect_lost', 'Prospect perdu');
  }
  const owner = contact.assigned_to === null || contact.assigned_to === undefined
    ? null
    : toInt(contact.assigned_to);
  if (owner !== null && owner !== userId) {
    return fail('prospect_out_of_scope', 'Prospect hors de votre périmètre');
  }
  const contactLocale = gateLocaleForCountry(contact.country);
  if (contactLocale !== locale) {
    return fail('prospect_outside_market', 'Prospect hors du marché de votre formation');
  }

  const [cooldown] = await query<{ id: number }>(sql`
    SELECT id FROM contact_cooldowns
     WHERE contact_id = ${contactId}
       AND released_at IS NULL
       AND (until IS NULL OR until > NOW())
     LIMIT 1
  `);
  if (cooldown) {
    return fail('prospect_cooldown', 'Prospect en période de refroidissement');
  }

  return {
    barrier: {
      key: 'prospect_eligible',
      ok: true,
      reason: null,
      label: 'Prospect éligible',
    },
    detail: null,
  };
}

/**
 * Empreinte du cache V2 — UNE requête, tous les faits invalidants.
 *
 * Elle couvre exactement ce que le prompt exige (certifications, approbations,
 * qualifications, marchés, publications) PLUS les tentatives et la progression
 * pour qu'un examen validé ou une simulation notée débloque immédiatement,
 * sans attendre les 5 s.
 */
async function readV2GateFingerprint(userId: number, locale: string): Promise<string> {
  const fallbackMarket = gateMarketForLocale(locale);
  const [row] = await query<Record<string, unknown>>(sql`
    SELECT
      COALESCE(p.id, 0)::int AS program_id,
      COALESCE(p.status, '') AS program_status,
      COALESCE(p.updated_at::text, '') AS program_updated_at,
      COALESCE(p.version, '') AS program_version,
      COALESCE(p.market, '') AS program_market,
      (SELECT COUNT(*)::int FROM training_modules m
        WHERE m.program_id = p.id AND m.is_published = TRUE AND m.is_archived = FALSE) AS modules,
      (SELECT COALESCE(MAX(m.updated_at)::text, '') FROM training_modules m
        WHERE m.program_id = p.id) AS modules_updated,
      (SELECT COUNT(*)::int FROM training_quizzes q
        WHERE q.program_id = p.id AND q.is_published = TRUE) AS quizzes,
      (SELECT COUNT(*)::int FROM training_exam_variants e
        WHERE e.program_id = p.id AND e.is_published = TRUE) AS exams,
      (SELECT COUNT(*)::int FROM training_simulations s
        JOIN training_modules m ON m.id = s.module_id
        WHERE m.program_id = p.id AND s.is_published = TRUE) AS simulations,
      (SELECT COUNT(*)::int FROM training_certifications c
        WHERE c.user_id = ${userId} AND c.level = 'N1') AS cert_count,
      (SELECT COALESCE(MAX(c.id), 0)::int FROM training_certifications c
        WHERE c.user_id = ${userId} AND c.level = 'N1') AS cert_max_id,
      (SELECT COALESCE(c.status, '') FROM training_certifications c
        WHERE c.user_id = ${userId} AND c.level = 'N1'
        ORDER BY c.issued_at DESC, c.id DESC LIMIT 1) AS cert_status,
      (SELECT COALESCE(c.revoked_at::text, '') FROM training_certifications c
        WHERE c.user_id = ${userId} AND c.level = 'N1'
        ORDER BY c.issued_at DESC, c.id DESC LIMIT 1) AS cert_revoked_at,
      (SELECT COALESCE(c.expires_at::text, '') FROM training_certifications c
        WHERE c.user_id = ${userId} AND c.level = 'N1'
        ORDER BY c.issued_at DESC, c.id DESC LIMIT 1) AS cert_expires_at,
      (SELECT COUNT(*)::int FROM training_agent_approvals a
        WHERE a.user_id = ${userId} AND a.program_id = p.id) AS approval_count,
      (SELECT COALESCE(MAX(a.id), 0)::int FROM training_agent_approvals a
        WHERE a.user_id = ${userId} AND a.program_id = p.id) AS approval_max_id,
      (SELECT COALESCE(a.approved_at::text, '') FROM training_agent_approvals a
        WHERE a.user_id = ${userId} AND a.program_id = p.id
        ORDER BY a.id DESC LIMIT 1) AS approval_at,
      (SELECT COALESCE(l.status, '') FROM training_language_qualifications l
        WHERE l.user_id = ${userId} AND l.locale = ${locale} LIMIT 1) AS language_status,
      (SELECT COALESCE(l.qualified_at::text, '') FROM training_language_qualifications l
        WHERE l.user_id = ${userId} AND l.locale = ${locale} LIMIT 1) AS language_at,
      (SELECT COALESCE(ma.status, '') FROM training_market_approvals ma
        WHERE ma.locale = ${locale}
          AND ma.market = COALESCE(p.market, ${fallbackMarket}) LIMIT 1) AS market_status,
      (SELECT COALESCE(ma.approved_at::text, '') FROM training_market_approvals ma
        WHERE ma.locale = ${locale}
          AND ma.market = COALESCE(p.market, ${fallbackMarket}) LIMIT 1) AS market_at,
      (SELECT COUNT(*)::int FROM training_publications pub
        WHERE pub.program_id = p.id) AS publication_count,
      (SELECT COALESCE(MAX(pub.id), 0)::int FROM training_publications pub
        WHERE pub.program_id = p.id) AS publication_max_id,
      (SELECT COUNT(*)::int FROM training_attempts a
        WHERE a.user_id = ${userId}) AS attempt_count,
      (SELECT COALESCE(MAX(a.id), 0)::int FROM training_attempts a
        WHERE a.user_id = ${userId}) AS attempt_max_id,
      (SELECT COALESCE(MAX(a.reviewed_at)::text, '') FROM training_attempts a
        WHERE a.user_id = ${userId}) AS attempt_reviewed_at,
      (SELECT COUNT(*)::int FROM training_lesson_progress lp
        WHERE lp.user_id = ${userId}) AS lesson_progress_count,
      (SELECT COALESCE(MAX(lp.last_seen_at)::text, '') FROM training_lesson_progress lp
        WHERE lp.user_id = ${userId}) AS lesson_progress_seen_at
    FROM (SELECT 1 AS anchor) anchor
    LEFT JOIN (
      SELECT id, status, updated_at, version, market
        FROM training_programs
       WHERE locale = ${locale} AND status = 'published'
       ORDER BY updated_at DESC, id DESC
       LIMIT 1
    ) p ON TRUE
  `);

  if (!row) return 'empty';
  return Object.values(row).map((value) => String(value ?? '')).join('|');
}

/** Fusionne la décision d'entraînement (cachée) et la barrière prospect (fraîche). */
function withProspectBarrier(
  base: TrainingGateV2Result,
  barrier: TrainingGateBarrier,
  detail: TrainingMissingItem | null,
): TrainingGateV2Result {
  const barriers = [...base.barriers, barrier];
  const failed = barriers.filter((item) => !item.ok);
  const missing: TrainingGateMissingV2 = {
    ...base.missing,
    barriers: failed.map((item) => item.key),
    details: detail ? [...base.missing.details, detail] : base.missing.details,
    roleplays: base.missing.roleplays,
  };
  return {
    ...base,
    allowed: failed.length === 0,
    barriers,
    missing,
    blockReason: failed.length === 0
      ? null
      : failed.map((item) => item.label).join(' · '),
    evaluatedAt: new Date().toISOString(),
  };
}

/**
 * ÉVALUATION DU GATE V2 — fonction pure de lecture, sans effet de bord.
 *
 * `evaluateTrainingGateV2(userId)` évalue les 10 barrières d'entraînement.
 * `evaluateTrainingGateV2(userId, { contactId })` ajoute la barrière
 * `prospect_eligible` (DNC, archivage, étape, périmètre, cooldown).
 *
 * Une DÉCISION N'EST JAMAIS UNE ÉCRITURE : refuser ne crée aucun claim,
 * n'ouvre aucune session et n'enregistre aucun appel.
 */
export async function evaluateTrainingGateV2(
  userId: number,
  context: TrainingGateV2Context = {},
): Promise<TrainingGateV2Result> {
  const locale = await resolveGateLocale(userId);
  const now = Date.now();
  const cached = v2GateCache.get(userId);
  let base: TrainingGateV2Result | null = null;

  if (cached && cached.locale === locale && cached.expiresAt > now) {
    try {
      const fingerprint = await readV2GateFingerprint(userId, locale);
      if (fingerprint === cached.fingerprint) base = cached.result;
    } catch (error) {
      console.error('[training-gate-v2] empreinte illisible, état rechargé :', error);
    }
  }

  if (!base) {
    // L'empreinte est lue AVANT le chargement : si une révocation survient
    // pendant les lectures, le cache est en retard (donc rechargé au prochain
    // appel), jamais en avance sur un veto.
    let fingerprint = 'unavailable';
    try {
      fingerprint = await readV2GateFingerprint(userId, locale);
    } catch (error) {
      console.error('[training-gate-v2] empreinte initiale illisible :', error);
    }
    base = await loadTrainingGateV2(userId, locale);
    v2GateCache.set(userId, {
      locale,
      result: base,
      fingerprint,
      expiresAt: Date.now() + v2GateCacheTtlMs(),
    });
    pruneV2GateCache();
  }

  const contactId = context.contactId ?? null;
  if (contactId === null || !Number.isFinite(contactId)) return base;

  // En mode legacy (programme `crm-n1`), la barrière prospect n'est PAS
  // ajoutée : c'est le contrat historique du middleware, et la file filtre
  // déjà les fiches hors périmètre. L'ajouter ici transformerait un accès
  // legacy valide en 403 sur une fiche d'un pair.
  const legacyFallback = base.barriers.some((barrier) => barrier.reason === 'legacy_program');
  if (legacyFallback) return base;

  const prospect = await evaluateProspectEligibility(userId, locale, contactId);
  return withProspectBarrier(base, prospect.barrier, prospect.detail);
}

/** Chargement complet de la décision d'entraînement (sans prospect). */
async function loadTrainingGateV2(
  userId: number,
  locale: string,
): Promise<TrainingGateV2Result> {
  const barriers: TrainingGateBarrier[] = [];
  const details: TrainingMissingItem[] = [];
  const missingModules: string[] = [];
  const missingQuizzes: string[] = [];
  const missingExams: string[] = [];
  let missingSimulations = 0;

  const program = await loadGateProgram(locale);
  if (!program) {
    // Aucun programme publié : si la locale n'a AUCUN programme (ni draft ni
    // archivé), le programme historique `crm-n1` prend le relais. Un programme
    // V2 existant mais non publié conserve le refus explicite historique.
    if (!(await hasGateProgramForLocale(locale))) {
      const legacy = await loadLegacyGateFallback(userId, locale);
      if (legacy) return legacy;
    }
    barriers.push({
      key: 'program_published',
      ok: false,
      reason: 'no_published_program',
      label: 'Aucun programme de formation publié pour votre locale',
      missing: [locale],
    });
    details.push({
      code: 'program_not_published',
      label: 'Aucun programme de formation publié pour votre locale',
    });
    // Les barrières suivantes ne sont pas évaluables ; on les marque en
    // échec pour que le 403 reste explicite et stable.
    for (const key of [
      'critical_competencies',
      'modules_completed',
      'quizzes_passed',
      'final_exams',
      'simulations',
      'agent_approval',
      'language_qualified',
      'market_approved',
      'certification_valid',
    ] as TrainingGateBarrierKey[]) {
      barriers.push({
        key,
        ok: false,
        reason: 'no_published_program',
        label: 'Programme de formation non publié',
      });
    }
    return finalizeGate(userId, locale, null, barriers, {
      modules: missingModules,
      quizzes: missingQuizzes,
      roleplays: 0,
      exams: missingExams,
      barriers: [],
      details,
    });
  }

  const programId = toInt(program.id);
  barriers.push({
    key: 'program_published',
    ok: true,
    reason: null,
    label: `Programme « ${program.title} » publié (${program.version})`,
  });

  const [modules, exams, examPasses, validatedSimulations, critical, certification] =
    await Promise.all([
      loadGateModules(programId, userId),
      loadGateExams(programId),
      loadGateExamPasses(userId),
      loadGateValidatedSimulations(programId, userId),
      loadCriticalCompetencies(programId, userId),
      loadGateCertification(userId),
    ]);

  // ── 1. Compétences critiques ──────────────────────────────────────────────
  const missingCritical = critical.critical.filter((key) => !critical.acquired.has(key));
  if (missingCritical.length > 0) {
    const label = `Compétences critiques non acquises : ${missingCritical.join(', ')}`;
    barriers.push({
      key: 'critical_competencies',
      ok: false,
      reason: 'critical_competencies_missing',
      label,
      missing: missingCritical,
    });
    details.push({ code: 'critical_competencies_missing', label });
  } else {
    barriers.push({
      key: 'critical_competencies',
      ok: true,
      reason: null,
      label: critical.critical.length === 0
        ? 'Aucune compétence critique exigée par le programme'
        : 'Compétences critiques acquises',
    });
  }

  // ── 2. Modules requis terminés ────────────────────────────────────────────
  const requiredModules = modules.filter((module) => toBool(module.is_required));
  const incomplete = requiredModules.filter(
    (module) => toInt(module.lessons_total) === 0 ||
      toInt(module.lessons_completed) < toInt(module.lessons_total),
  );
  for (const module of incomplete) missingModules.push(String(module.key));
  if (requiredModules.length === 0) {
    barriers.push({
      key: 'modules_completed',
      ok: false,
      reason: 'catalogue_unavailable',
      label: 'Aucun module requis publié dans le programme',
    });
    details.push({ code: 'catalogue_unavailable', label: 'Aucun module requis publié dans le programme' });
  } else if (incomplete.length > 0) {
    for (const module of incomplete) {
      details.push({
        code: 'module_not_completed',
        moduleKey: String(module.key),
        label: `Module « ${module.title} » non terminé`,
      });
    }
    barriers.push({
      key: 'modules_completed',
      ok: false,
      reason: 'module_not_completed',
      label: `${incomplete.length} module(s) requis non terminé(s)`,
      missing: missingModules,
    });
  } else {
    barriers.push({
      key: 'modules_completed',
      ok: true,
      reason: null,
      label: 'Modules requis terminés',
    });
  }

  // ── 3. Quiz de module ─────────────────────────────────────────────────────
  const requiredQuizzes = requiredModules.filter((module) => module.quiz_id !== null);
  const failedQuizzes = requiredQuizzes.filter((module) => !toBool(module.quiz_passed));
  for (const module of failedQuizzes) missingQuizzes.push(String(module.key));
  if (failedQuizzes.length > 0) {
    for (const module of failedQuizzes) {
      details.push({
        code: 'quiz_not_passed',
        moduleKey: String(module.key),
        label: `Quiz du module « ${module.title} » non réussi`,
      });
    }
    barriers.push({
      key: 'quizzes_passed',
      ok: false,
      reason: 'quiz_not_passed',
      label: `${failedQuizzes.length} quiz de module non réussi(s)`,
      missing: missingQuizzes,
    });
  } else {
    barriers.push({
      key: 'quizzes_passed',
      ok: true,
      reason: null,
      label: requiredQuizzes.length === 0 ? 'Aucun quiz de module exigé' : 'Quiz de module réussis',
    });
  }

  // ── 4. FINAL-A ET FINAL-B ────────────────────────────────────────────────
  const passedVariants = new Set(
    examPasses
      .filter((attempt) => toFloat(attempt.score) >= TRAINING_GATE_V2_EXAM_PASS_SCORE)
      .map((attempt) => String(attempt.variant)),
  );
  const requiredVariants = exams.length > 0
    ? exams.map((exam) => String(exam.variant))
    : ['A', 'B'];
  for (const variant of ['A', 'B']) {
    if (!requiredVariants.includes(variant)) requiredVariants.push(variant);
  }
  const missingVariants = requiredVariants.filter((variant) => !passedVariants.has(variant));
  if (missingVariants.length > 0) {
    for (const variant of missingVariants) missingExams.push(`FINAL-${variant}`);
    const label = `Examens finaux non validés : ${missingExams.join(', ')}`;
    barriers.push({
      key: 'final_exams',
      ok: false,
      reason: 'final_exams_missing',
      label,
      missing: missingExams,
    });
    details.push({ code: 'final_exams_missing', label, count: missingExams.length });
  } else {
    barriers.push({
      key: 'final_exams',
      ok: true,
      reason: null,
      label: 'Examens finaux FINAL-A et FINAL-B validés',
    });
  }

  // ── 5. Deux simulations validées par rubrique humaine ─────────────────────
  missingSimulations = Math.max(0, TRAINING_GATE_V2_REQUIRED_SIMULATIONS - validatedSimulations);
  if (missingSimulations > 0) {
    const label = missingSimulations === 1
      ? '1 simulation notée et validée manquante'
      : `${missingSimulations} simulations notées et validées manquantes`;
    barriers.push({
      key: 'simulations',
      ok: false,
      reason: 'simulations_missing',
      label,
      missing: [`${validatedSimulations}/${TRAINING_GATE_V2_REQUIRED_SIMULATIONS}`],
    });
    details.push({ code: 'roleplays_missing', label, count: missingSimulations });
    details.push({ code: 'simulations_missing', label, count: missingSimulations });
  } else {
    barriers.push({
      key: 'simulations',
      ok: true,
      reason: null,
      label: `${TRAINING_GATE_V2_REQUIRED_SIMULATIONS} simulations validées`,
    });
  }

  // ── 6. Approbation du responsable ────────────────────────────────────────
  const [approval] = await query<{ id: number }>(sql`
    SELECT id FROM training_agent_approvals
     WHERE user_id = ${userId} AND program_id = ${programId}
     LIMIT 1
  `);
  if (!approval) {
    const label = 'Approbation explicite du responsable manquante';
    barriers.push({
      key: 'agent_approval',
      ok: false,
      reason: 'agent_not_approved',
      label,
    });
    details.push({ code: 'agent_not_approved', label });
  } else {
    barriers.push({
      key: 'agent_approval',
      ok: true,
      reason: null,
      label: 'Approbation du responsable accordée',
    });
  }

  // ── 7. Langue qualifiée pour le marché ───────────────────────────────────
  const [language] = await query<{ status: string }>(sql`
    SELECT status FROM training_language_qualifications
     WHERE user_id = ${userId} AND locale = ${locale}
     LIMIT 1
  `);
  if (!language || language.status !== 'qualified') {
    const label = language?.status === 'revoked'
      ? 'Qualification de langue révoquée'
      : 'Langue du marché non qualifiée';
    barriers.push({
      key: 'language_qualified',
      ok: false,
      reason: language?.status === 'revoked' ? 'language_revoked' : 'language_not_qualified',
      label,
      missing: [locale],
    });
    details.push({ code: 'language_not_qualified', label });
  } else {
    barriers.push({
      key: 'language_qualified',
      ok: true,
      reason: null,
      label: `Langue ${locale} qualifiée`,
    });
  }

  // ── 8. Marché approuvé juridiquement ─────────────────────────────────────
  const market = program.market ?? gateMarketForLocale(locale);
  const [marketApproval] = await query<{ status: string }>(sql`
    SELECT status FROM training_market_approvals
     WHERE locale = ${locale} AND market = ${market}
     LIMIT 1
  `);
  if (!marketApproval || marketApproval.status !== 'approved') {
    const label = `Marché ${market} non approuvé juridiquement`;
    barriers.push({
      key: 'market_approved',
      ok: false,
      reason: 'market_not_approved',
      label,
      missing: [market],
    });
    details.push({ code: 'market_not_approved', label });
  } else {
    barriers.push({
      key: 'market_approved',
      ok: true,
      reason: null,
      label: `Marché ${market} approuvé`,
    });
  }

  // ── 9. Certification active, non révoquée, non expirée ───────────────────
  if (!certification) {
    const label = 'Aucune certification N1 active';
    barriers.push({
      key: 'certification_valid',
      ok: false,
      reason: 'certification_missing',
      label,
    });
    details.push({ code: 'certification_missing', label });
  } else if (certification.status === 'revoked' || toIso(certification.revoked_at) !== null) {
    const label = certification.revoke_reason
      ? `Certification révoquée (${certification.revoke_reason})`
      : 'Certification révoquée';
    barriers.push({
      key: 'certification_valid',
      ok: false,
      reason: 'certification_revoked',
      label,
    });
    details.push({ code: 'certification_revoked', label });
  } else {
    const expiresAt = toIso(certification.expires_at);
    const expired = certification.status === 'expired' ||
      (expiresAt !== null && new Date(expiresAt).getTime() <= Date.now());
    if (expired) {
      const label = 'Certification expirée';
      barriers.push({
        key: 'certification_valid',
        ok: false,
        reason: 'certification_expired',
        label,
      });
      details.push({ code: 'certification_expired', label });
    } else if (certification.status !== 'active') {
      const label = `Certification au statut « ${certification.status} »`;
      barriers.push({
        key: 'certification_valid',
        ok: false,
        reason: 'certification_not_active',
        label,
      });
      details.push({ code: 'certification_missing', label });
    } else {
      barriers.push({
        key: 'certification_valid',
        ok: true,
        reason: null,
        label: 'Certification N1 active',
      });
    }
  }

  return finalizeGate(userId, locale, program, barriers, {
    modules: missingModules,
    quizzes: missingQuizzes,
    roleplays: missingSimulations,
    exams: missingExams,
    barriers: [],
    details,
  });
}

/** `toFloat` local : les notes SQL peuvent arriver en nombre ou en texte. */
function toFloat(value: unknown): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function finalizeGate(
  userId: number,
  locale: string,
  program: GateProgramRow | null,
  barriers: TrainingGateBarrier[],
  missing: TrainingGateMissingV2,
): TrainingGateV2Result {
  const failed = barriers.filter((barrier) => !barrier.ok);
  return {
    userId,
    allowed: failed.length === 0,
    locale,
    programKey: program ? String(program.key) : null,
    programId: program ? toInt(program.id) : null,
    barriers,
    missing: {
      ...missing,
      barriers: failed.map((barrier) => barrier.key),
    },
    resumeUrl: '/training',
    blockReason: failed.length === 0
      ? null
      : failed.map((barrier) => barrier.label).join(' · '),
    evaluatedAt: new Date().toISOString(),
  };
}

/**
 * DROIT DE CONCLURE — flag `users.can_close` + capacité `close_deal` +
 * (si un programme V2 est publié) FINAL-A et FINAL-B validés.
 *
 * Le gate V2 n'est PAS exigé ici en bloc : un agent peut conclure un deal sans
 * être habilité au phoning. Seule la preuve de l'examen final est ajoutée,
 * conformément au pack, et uniquement quand un programme V2 est publié pour
 * sa locale.
 */
export async function evaluateCloseDeal(userId: number): Promise<CloseDealDecision> {
  const status = await getTrainingStatus(userId);
  const barriers: TrainingGateBarrier[] = [];

  if (!status.canCloseDeal) {
    barriers.push({
      key: 'certification_valid',
      ok: false,
      reason: 'can_close_required',
      label: 'Droit de conclure non accordé (flag can_close et capacité close_deal requis)',
    });
  } else {
    barriers.push({
      key: 'certification_valid',
      ok: true,
      reason: null,
      label: 'Capacité close_deal accordée',
    });
  }

  const locale = await resolveGateLocale(userId);
  const program = await loadGateProgram(locale);
  if (program) {
    const exams = await loadGateExams(toInt(program.id));
    const passes = await loadGateExamPasses(userId);
    const passedVariants = new Set(
      passes
        .filter((attempt) => toFloat(attempt.score) >= TRAINING_GATE_V2_EXAM_PASS_SCORE)
        .map((attempt) => String(attempt.variant)),
    );
    const required = exams.length > 0 ? exams.map((exam) => String(exam.variant)) : ['A', 'B'];
    for (const variant of ['A', 'B']) {
      if (!required.includes(variant)) required.push(variant);
    }
    const missing = required.filter((variant) => !passedVariants.has(variant));
    if (missing.length > 0) {
      barriers.push({
        key: 'final_exams',
        ok: false,
        reason: 'final_exams_missing',
        label: `Examen final non validé : ${missing.map((variant) => `FINAL-${variant}`).join(', ')}`,
        missing: missing.map((variant) => `FINAL-${variant}`),
      });
    } else {
      barriers.push({
        key: 'final_exams',
        ok: true,
        reason: null,
        label: 'Examens finaux validés',
      });
    }
  }

  return {
    allowed: barriers.every((barrier) => barrier.ok),
    barriers,
  };
}

/* ========================================================================= *
 * CATALOGUE ET DÉTAIL
 * ========================================================================= */

interface ModuleFullRow {
  id: number;
  key: string;
  title: string;
  objective: string;
  description: string | null;
  duration_minutes: number;
  order_index: number;
  is_required: boolean;
  content_version: string;
}

interface LessonFullRow {
  id: number;
  module_id: number;
  key: string;
  title: string;
  body: string;
  kind: string;
  order_index: number;
  duration_minutes: number;
}

interface QuestionRow {
  id: number;
  quiz_id: number;
  key: string;
  prompt: string;
  options: string[];
  order_index: number;
}

async function loadModuleRows(): Promise<ModuleFullRow[]> {
  return query<ModuleFullRow>(sql`
    SELECT id, key, title, objective, description, duration_minutes, order_index,
           is_required, content_version
      FROM training_modules
     WHERE is_published = TRUE
     ORDER BY order_index, id
  `);
}

async function loadLessons(moduleIds: number[]): Promise<LessonFullRow[]> {
  if (moduleIds.length === 0) return [];
  return query<LessonFullRow>(sql`
    SELECT id, module_id, key, title, body, kind, order_index, duration_minutes
      FROM training_lessons
     WHERE is_published = TRUE
       AND module_id IN (${sql.join(moduleIds, sql`, `)})
     ORDER BY module_id, order_index, id
  `);
}

async function loadQuizzes(moduleIds: number[]): Promise<QuizRow[]> {
  if (moduleIds.length === 0) return [];
  return query<QuizRow>(sql`
    SELECT q.id AS quiz_id, q.key AS quiz_key, q.title AS quiz_title,
           q.passing_score, q.max_attempts, q.module_id,
           m.key AS module_key,
           (SELECT COUNT(*)::int FROM training_questions qu WHERE qu.quiz_id = q.id) AS question_count
      FROM training_quizzes q
      JOIN training_modules m ON m.id = q.module_id
     WHERE q.is_published = TRUE
       AND q.module_id IN (${sql.join(moduleIds, sql`, `)})
     ORDER BY m.order_index, q.id
  `);
}

function quizResultOf(
  quiz: QuizRow,
  attempts: Map<number, AttemptAggRow>,
): TrainingQuizResultView {
  const agg = attempts.get(toInt(quiz.quiz_id));
  const used = agg ? toInt(agg.attempts) : 0;
  const maxAttempts = toInt(quiz.max_attempts);
  return {
    quizId: toInt(quiz.quiz_id),
    quizKey: quiz.quiz_key,
    moduleKey: quiz.module_key,
    title: quiz.quiz_title,
    passingScore: toInt(quiz.passing_score),
    maxAttempts,
    attempts: used,
    attemptsRemaining: maxAttempts > 0 ? Math.max(0, maxAttempts - used) : null,
    bestScore: agg && agg.best_score !== null ? toInt(agg.best_score) : null,
    passed: agg ? toBool(agg.passed) : false,
    lastAttemptAt: agg ? toIso(agg.last_attempt_at) : null,
  };
}

function moduleProgressOf(
  module: ModuleFullRow,
  facts: TrainingFacts,
  lessonsCompleted: number,
  lessonsTotal: number,
): TrainingModuleProgressView {
  const stored = (facts.modules as Array<TrainingFacts['modules'][number] & { moduleProgress?: ModuleProgressRow }>)
    .find((item) => item.id === toInt(module.id));
  const raw = stored?.moduleProgress;
  const derivedCompleted = lessonsTotal > 0 && lessonsCompleted >= lessonsTotal;
  const derivedPercent = lessonsTotal > 0 ? Math.round((lessonsCompleted / lessonsTotal) * 100) : 0;
  return {
    moduleId: toInt(module.id),
    moduleKey: module.key,
    title: module.title,
    isRequired: toBool(module.is_required),
    percent: raw ? toInt(raw.percent) : derivedPercent,
    status: (raw ? (raw.status as TrainingProgressStatus) : derivedCompleted ? 'completed' : derivedPercent > 0 ? 'in_progress' : 'not_started'),
    lessonsCompleted,
    lessonsTotal,
    completedAt: raw ? toIso(raw.completed_at) : null,
    updatedAt: raw ? toIso(raw.updated_at) : null,
  };
}

/**
 * GET /api/training/catalog — le parcours de l'agent.
 *
 * Le catalogue porte les modules PUBLIÉS, leurs leçons (métadonnées, sans le
 * corps : le corps est volumineux et sert au détail), les quiz (sans les
 * questions) et la progression de l'agent.
 */
export async function getCatalog(userId: number): Promise<TrainingCatalog> {
  const moduleRows = await loadModuleRows();
  const moduleIds = moduleRows.map((row) => toInt(row.id));
  const [lessonRows, quizRows, facts] = await Promise.all([
    loadLessons(moduleIds),
    loadQuizzes(moduleIds),
    loadFacts([userId]),
  ]);

  const userFacts = facts.get(userId) ?? emptyFacts(userId);

  const attemptRows = await query<AttemptAggRow>(sql`
    SELECT user_id, quiz_id,
           COUNT(*)::int AS attempts,
           MAX(score)::int AS best_score,
           BOOL_OR(passed) AS passed,
           MAX(created_at) AS last_attempt_at
      FROM training_attempts
     WHERE user_id = ${userId}
     GROUP BY user_id, quiz_id
  `);
  const attempts = new Map(attemptRows.map((row) => [toInt(row.quiz_id), row]));

  const moduleProgressRows = await query<ModuleProgressRow>(sql`
    SELECT user_id, module_id, percent, status, completed_at, updated_at
      FROM training_module_progress
     WHERE user_id = ${userId}
  `);
  const progressByModule = new Map(moduleProgressRows.map((row) => [toInt(row.module_id), row]));

  const lessonProgressRows = await query<LessonProgressRow & { lesson_id: number; completed_at: unknown; last_seen_at: unknown }>(sql`
    SELECT lp.user_id, lp.lesson_id, l.module_id, lp.status, lp.completed_at, lp.last_seen_at
      FROM training_lesson_progress lp
      JOIN training_lessons l ON l.id = lp.lesson_id
     WHERE lp.user_id = ${userId}
  `);
  const lessonProgressByLesson = new Map(lessonProgressRows.map((row) => [toInt(row.lesson_id), row]));

  const modules: TrainingCatalogModule[] = moduleRows.map((module) => {
    const moduleId = toInt(module.id);
    const lessons = lessonRows.filter((lesson) => toInt(lesson.module_id) === moduleId);
    const quiz = quizRows.find((item) => toInt(item.module_id) === moduleId) ?? null;
    const lessonsCompleted = lessons.filter(
      (lesson) => lessonProgressByLesson.get(toInt(lesson.id))?.status === 'completed',
    ).length;
    const raw = progressByModule.get(moduleId);
    const derivedCompleted = lessons.length > 0 && lessonsCompleted === lessons.length;
    const derivedPercent = lessons.length > 0 ? Math.round((lessonsCompleted / lessons.length) * 100) : 0;

    return {
      id: moduleId,
      key: module.key,
      title: module.title,
      objective: module.objective,
      description: module.description ?? null,
      durationMinutes: toInt(module.duration_minutes),
      orderIndex: toInt(module.order_index),
      isRequired: toBool(module.is_required),
      contentVersion: module.content_version,
      lessons: lessons.map((lesson) => ({
        id: toInt(lesson.id),
        key: lesson.key,
        title: lesson.title,
        kind: lesson.kind,
        durationMinutes: toInt(lesson.duration_minutes),
        orderIndex: toInt(lesson.order_index),
      })),
      quiz: quiz
        ? {
            id: toInt(quiz.quiz_id),
            key: quiz.quiz_key,
            title: quiz.quiz_title,
            passingScore: toInt(quiz.passing_score),
            maxAttempts: toInt(quiz.max_attempts),
            questionCount: toInt(quiz.question_count),
          }
        : null,
      progress: {
        moduleId,
        moduleKey: module.key,
        title: module.title,
        isRequired: toBool(module.is_required),
        percent: raw ? toInt(raw.percent) : derivedPercent,
        status: (raw
          ? (raw.status as TrainingProgressStatus)
          : derivedCompleted
            ? 'completed'
            : derivedPercent > 0
              ? 'in_progress'
              : 'not_started'),
        lessonsCompleted,
        lessonsTotal: lessons.length,
        completedAt: raw ? toIso(raw.completed_at) : null,
        updatedAt: raw ? toIso(raw.updated_at) : null,
      },
      quizResult: quiz ? quizResultOf(quiz, attempts) : null,
    };
  });

  return {
    contentVersion: TRAINING_CONTENT,
    level: TRAINING_LEVEL,
    generatedAt: new Date().toISOString(),
    modules,
    status: buildStatus(userId, userFacts),
  };
}

/**
 * GET /api/training/modules/:key — le détail d'un module.
 *
 * Le quiz est renvoyé SANS `correct_index` ni `explanation` : ces deux
 * colonnes sont la réponse. Elles ne sortent qu'après une tentative
 * (`submitQuizAttempt`).
 */
export async function getModuleDetail(userId: number, moduleKey: string): Promise<TrainingModuleDetail> {
  const moduleRows = await query<ModuleFullRow>(sql`
    SELECT id, key, title, objective, description, duration_minutes, order_index,
           is_required, content_version
      FROM training_modules
     WHERE key = ${moduleKey} AND is_published = TRUE
     LIMIT 1
  `);
  const module = moduleRows[0];
  if (!module) {
    throw new TrainingError(404, 'Module de formation introuvable', 'module_not_found');
  }
  const moduleId = toInt(module.id);

  const [lessons, quizzes, facts] = await Promise.all([
    loadLessons([moduleId]),
    loadQuizzes([moduleId]),
    loadFacts([userId]),
  ]);
  const userFacts = facts.get(userId) ?? emptyFacts(userId);

  const quiz = quizzes[0] ?? null;
  const questions: QuestionRow[] = quiz
    ? await query<QuestionRow>(sql`
        SELECT id, quiz_id, key, prompt, options, order_index
          FROM training_questions
         WHERE quiz_id = ${toInt(quiz.quiz_id)}
         ORDER BY order_index, id
      `)
    : [];

  const attemptRows = await query<AttemptAggRow>(sql`
    SELECT user_id, quiz_id,
           COUNT(*)::int AS attempts,
           MAX(score)::int AS best_score,
           BOOL_OR(passed) AS passed,
           MAX(created_at) AS last_attempt_at
      FROM training_attempts
     WHERE user_id = ${userId}
     GROUP BY user_id, quiz_id
  `);
  const attempts = new Map(attemptRows.map((row) => [toInt(row.quiz_id), row]));

  const moduleProgressRows = await query<ModuleProgressRow>(sql`
    SELECT user_id, module_id, percent, status, completed_at, updated_at
      FROM training_module_progress
     WHERE user_id = ${userId} AND module_id = ${moduleId}
  `);
  const raw = moduleProgressRows[0];

  const lessonProgressRows = await query<{
    lesson_id: number;
    status: string;
    completed_at: unknown;
    last_seen_at: unknown;
  }>(sql`
    SELECT lp.lesson_id, lp.status, lp.completed_at, lp.last_seen_at
      FROM training_lesson_progress lp
      JOIN training_lessons l ON l.id = lp.lesson_id
     WHERE lp.user_id = ${userId} AND l.module_id = ${moduleId}
  `);
  const lessonProgressByLesson = new Map(lessonProgressRows.map((row) => [toInt(row.lesson_id), row]));

  const lessonsCompleted = lessons.filter(
    (lesson) => lessonProgressByLesson.get(toInt(lesson.id))?.status === 'completed',
  ).length;
  const derivedCompleted = lessons.length > 0 && lessonsCompleted === lessons.length;
  const derivedPercent = lessons.length > 0 ? Math.round((lessonsCompleted / lessons.length) * 100) : 0;

  const roleplayRows = await query<RoleplayRow>(sql`
    SELECT id, user_id, module_id, scenario, script, status, score, feedback,
           reviewer_user_id, created_at, reviewed_at
      FROM training_roleplays
     WHERE user_id = ${userId} AND module_id = ${moduleId}
     ORDER BY created_at DESC, id DESC
  `);

  return {
    module: {
      id: moduleId,
      key: module.key,
      title: module.title,
      objective: module.objective,
      description: module.description ?? null,
      durationMinutes: toInt(module.duration_minutes),
      orderIndex: toInt(module.order_index),
      isRequired: toBool(module.is_required),
      contentVersion: module.content_version,
    },
    lessons: lessons.map((lesson) => {
      const progress = lessonProgressByLesson.get(toInt(lesson.id));
      return {
        id: toInt(lesson.id),
        key: lesson.key,
        title: lesson.title,
        body: lesson.body,
        kind: lesson.kind,
        durationMinutes: toInt(lesson.duration_minutes),
        orderIndex: toInt(lesson.order_index),
        progress: {
          status: (progress?.status as TrainingProgressStatus) ?? 'not_started',
          completedAt: progress ? toIso(progress.completed_at) : null,
          lastSeenAt: progress ? toIso(progress.last_seen_at) : null,
        },
      };
    }),
    quiz: quiz
      ? {
          id: toInt(quiz.quiz_id),
          key: quiz.quiz_key,
          title: quiz.quiz_title,
          passingScore: toInt(quiz.passing_score),
          maxAttempts: toInt(quiz.max_attempts),
          questionCount: toInt(quiz.question_count),
          questions: questions.map((question) => ({
            id: toInt(question.id),
            key: question.key,
            prompt: question.prompt,
            options: Array.isArray(question.options) ? question.options : [],
            orderIndex: toInt(question.order_index),
          })),
        }
      : null,
    progress: {
      moduleId,
      moduleKey: module.key,
      title: module.title,
      isRequired: toBool(module.is_required),
      percent: raw ? toInt(raw.percent) : derivedPercent,
      status: (raw
        ? (raw.status as TrainingProgressStatus)
        : derivedCompleted
          ? 'completed'
          : derivedPercent > 0
            ? 'in_progress'
            : 'not_started'),
      lessonsCompleted,
      lessonsTotal: lessons.length,
      completedAt: raw ? toIso(raw.completed_at) : null,
      updatedAt: raw ? toIso(raw.updated_at) : null,
    },
    quizResult: quiz ? quizResultOf(quiz, attempts) : null,
    roleplays: roleplayRows.map((row) => ({
      id: toInt(row.id),
      moduleId: toInt(row.module_id),
      moduleKey: module.key,
      moduleTitle: module.title,
      scenario: row.scenario,
      script: row.script ?? null,
      status: row.status as TrainingRoleplayStatus,
      score: row.score === null ? null : toInt(row.score),
      feedback: row.feedback ?? null,
      reviewerUserId: row.reviewer_user_id === null ? null : toInt(row.reviewer_user_id),
      createdAt: toIso(row.created_at) ?? '',
      reviewedAt: toIso(row.reviewed_at),
    })),
    status: buildStatus(userId, userFacts),
  };
}

/* ========================================================================= *
 * PROGRESSION
 * ========================================================================= */

/**
 * Recalcule la progression d'un module à partir des leçons terminées.
 *
 * `completed_at` n'est jamais effacé : une fois le module terminé, la date de
 * fin reste celle de la fin réelle.
 */
async function recomputeModuleProgress(userId: number, moduleId: number): Promise<TrainingModuleProgressView> {
  const counts = await query<{ lessons_total: number; lessons_completed: number }>(sql`
    SELECT COUNT(*)::int AS lessons_total,
           COUNT(*) FILTER (WHERE lp.status = 'completed')::int AS lessons_completed
      FROM training_lessons l
      LEFT JOIN training_lesson_progress lp
             ON lp.lesson_id = l.id AND lp.user_id = ${userId}
     WHERE l.module_id = ${moduleId} AND l.is_published = TRUE
  `);
  const total = toInt(counts[0]?.lessons_total ?? 0);
  const completed = toInt(counts[0]?.lessons_completed ?? 0);
  const percent = total > 0 ? Math.round((completed / total) * 100) : 0;
  const status: TrainingProgressStatus =
    total === 0 ? 'not_started' : percent === 100 ? 'completed' : completed > 0 ? 'in_progress' : 'not_started';

  await query(sql`
    INSERT INTO training_module_progress (user_id, module_id, percent, status, completed_at, updated_at)
    VALUES (${userId}, ${moduleId}, ${percent}, ${status},
            CASE WHEN ${status} = 'completed' THEN NOW() ELSE NULL END, NOW())
    ON CONFLICT (user_id, module_id) DO UPDATE SET
      percent = EXCLUDED.percent,
      status = EXCLUDED.status,
      completed_at = CASE
        WHEN EXCLUDED.status = 'completed'
          THEN COALESCE(training_module_progress.completed_at, NOW())
        ELSE training_module_progress.completed_at
      END,
      updated_at = NOW()
  `);

  const modules = await query<ModuleFullRow>(sql`
    SELECT id, key, title, objective, description, duration_minutes, order_index,
           is_required, content_version
      FROM training_modules WHERE id = ${moduleId} LIMIT 1
  `);
  const module = modules[0];
  return {
    moduleId,
    moduleKey: module?.key ?? '',
    title: module?.title ?? '',
    isRequired: module ? toBool(module.is_required) : false,
    percent,
    status,
    lessonsCompleted: completed,
    lessonsTotal: total,
    completedAt: null,
    updatedAt: null,
  };
}

/**
 * POST /api/training/lessons/:id/progress — marquer une leçon.
 *
 * `seen` (ou corps vide) : l'agent a ouvert la leçon → statut `in_progress`.
 * `completed` : la leçon est terminée. Une leçon terminée ne peut PAS être
 * remise en cours : le statut `completed` est terminal.
 */
export async function markLessonProgress(
  userId: number,
  lessonId: number,
  requested: 'seen' | 'in_progress' | 'completed',
): Promise<{
  lesson: { id: number; status: TrainingProgressStatus; completedAt: string | null; lastSeenAt: string | null };
  module: TrainingModuleProgressView;
  status: TrainingStatus;
}> {
  const lessons = await query<{ id: number; module_id: number }>(sql`
    SELECT id, module_id FROM training_lessons
     WHERE id = ${lessonId} AND is_published = TRUE
     LIMIT 1
  `);
  const lesson = lessons[0];
  if (!lesson) {
    throw new TrainingError(404, 'Leçon de formation introuvable', 'lesson_not_found');
  }
  const moduleId = toInt(lesson.module_id);

  const target: TrainingProgressStatus = requested === 'completed' ? 'completed' : 'in_progress';

  await query(sql`
    INSERT INTO training_lesson_progress (user_id, lesson_id, status, completed_at, last_seen_at)
    VALUES (${userId}, ${lessonId}, ${target},
            CASE WHEN ${target} = 'completed' THEN NOW() ELSE NULL END, NOW())
    ON CONFLICT (user_id, lesson_id) DO UPDATE SET
      status = CASE
        WHEN EXCLUDED.status = 'completed' THEN 'completed'
        ELSE training_lesson_progress.status
      END,
      completed_at = CASE
        WHEN EXCLUDED.status = 'completed'
          THEN COALESCE(training_lesson_progress.completed_at, NOW())
        ELSE training_lesson_progress.completed_at
      END,
      last_seen_at = NOW()
  `);

  const moduleProgress = await recomputeModuleProgress(userId, moduleId);
  await maybeIssueAssessmentCertification(userId);

  const rows = await query<{ status: string; completed_at: unknown; last_seen_at: unknown }>(sql`
    SELECT status, completed_at, last_seen_at
      FROM training_lesson_progress
     WHERE user_id = ${userId} AND lesson_id = ${lessonId}
     LIMIT 1
  `);
  const row = rows[0];

  return {
    lesson: {
      id: lessonId,
      status: (row?.status as TrainingProgressStatus) ?? 'not_started',
      completedAt: row ? toIso(row.completed_at) : null,
      lastSeenAt: row ? toIso(row.last_seen_at) : null,
    },
    module: moduleProgress,
    status: await getTrainingStatus(userId),
  };
}

/* ========================================================================= *
 * QUIZ
 * ========================================================================= */

export interface TrainingAttemptInput {
  answers: Array<{ questionKey: string; selectedIndex: number }>;
}

/**
 * POST /api/training/quizzes/:id/attempt — passer le quiz.
 *
 * LE SCORE EST CALCULÉ PAR LE SERVEUR. Le client n'envoie que des choix ; il
 * ne peut donc ni annoncer sa note, ni la falsifier.
 *
 * Le nombre de tentatives est borné par la LIGNE DU QUIZ (`max_attempts`).
 * `max_attempts = 0` signifie « illimité ».
 *
 * Le débriefing (bonne réponse + explication) n'est renvoyé qu'APRÈS
 * l'enregistrement de la tentative.
 */
export async function submitQuizAttempt(
  userId: number,
  quizId: number,
  input: TrainingAttemptInput,
): Promise<TrainingAttemptView> {
  const quizzes = await query<QuizRow>(sql`
    SELECT q.id AS quiz_id, q.key AS quiz_key, q.title AS quiz_title,
           q.passing_score, q.max_attempts, q.module_id,
           m.key AS module_key,
           (SELECT COUNT(*)::int FROM training_questions qu WHERE qu.quiz_id = q.id) AS question_count
      FROM training_quizzes q
      JOIN training_modules m ON m.id = q.module_id
     WHERE q.id = ${quizId} AND q.is_published = TRUE
     LIMIT 1
  `);
  const quiz = quizzes[0];
  if (!quiz) {
    throw new TrainingError(404, 'Quiz de formation introuvable', 'quiz_not_found');
  }

  const questions = await query<QuestionRow & { correct_index: number; explanation: string }>(sql`
    SELECT id, quiz_id, key, prompt, options, correct_index, explanation, order_index
      FROM training_questions
     WHERE quiz_id = ${quizId}
     ORDER BY order_index, id
  `);
  if (questions.length === 0) {
    throw new TrainingError(409, 'Ce quiz ne contient aucune question', 'quiz_empty');
  }

  const attemptRows = await query<{ attempts: number }>(sql`
    SELECT COUNT(*)::int AS attempts FROM training_attempts
     WHERE user_id = ${userId} AND quiz_id = ${quizId}
  `);
  const attemptsUsed = toInt(attemptRows[0]?.attempts ?? 0);
  const maxAttempts = toInt(quiz.max_attempts);
  if (maxAttempts > 0 && attemptsUsed >= maxAttempts) {
    throw new TrainingError(
      409,
      `Nombre maximal de tentatives atteint (${maxAttempts}) pour ce quiz`,
      'max_attempts_reached',
      { attemptsUsed, maxAttempts },
    );
  }

  const submitted = new Map<string, number>();
  for (const answer of input.answers) {
    if (!answer || typeof answer.questionKey !== 'string') continue;
    const index = Number(answer.selectedIndex);
    submitted.set(answer.questionKey, Number.isInteger(index) ? index : -1);
  }

  const results = questions.map((question) => {
    const selectedIndex = submitted.has(question.key) ? (submitted.get(question.key) as number) : -1;
    const correct = selectedIndex === toInt(question.correct_index);
    return {
      questionKey: question.key,
      prompt: question.prompt,
      options: Array.isArray(question.options) ? question.options : [],
      selectedIndex,
      correctIndex: toInt(question.correct_index),
      correct,
      explanation: question.explanation,
    };
  });

  const correctCount = results.filter((result) => result.correct).length;
  const score = Math.round((correctCount / results.length) * 100);
  const passed = score >= toInt(quiz.passing_score);

  const inserted = await query<{ id: number; created_at: unknown }>(sql`
    INSERT INTO training_attempts (user_id, quiz_id, score, passed, answers)
    VALUES (${userId}, ${quizId}, ${score}, ${passed},
            ${JSON.stringify(results.map((result) => ({
              questionKey: result.questionKey,
              selectedIndex: result.selectedIndex,
              correct: result.correct,
            })))}::jsonb)
    RETURNING id, created_at
  `);

  await maybeIssueAssessmentCertification(userId);

  const used = attemptsUsed + 1;
  return {
    id: toInt(inserted[0]?.id),
    score,
    passed,
    createdAt: toIso(inserted[0]?.created_at) ?? new Date().toISOString(),
    attemptsUsed: used,
    attemptsRemaining: maxAttempts > 0 ? Math.max(0, maxAttempts - used) : null,
    results,
  };
}

/* ========================================================================= *
 * JEUX DE RÔLE
 * ========================================================================= */

export interface TrainingRoleplayInput {
  /** Scénario officiel (`m2-roleplay-accroche`, `m5-roleplay-arnaque`, `m6-roleplay-rdv`). */
  scenarioKey?: string;
  moduleKey?: string;
  moduleId?: number;
  scenario?: string;
  /** La réponse écrite de l'agent (alias de `script`, plus parlant côté UI). */
  response?: string | null;
  script?: string | null;
  status?: TrainingRoleplayStatus;
}

/** Les trois scénarios officiels, dans l'ordre éditorial. */
export function getRoleplayScenarios(): TrainingRoleplayScenarioView[] {
  return TRAINING_ROLEPLAY_SCENARIOS.map((scenario) => ({
    key: scenario.key,
    moduleKey: scenario.moduleKey,
    title: scenario.title,
    context: scenario.context,
    prospectRole: scenario.prospectRole,
    objective: scenario.objective,
    evaluationCriteria: [...scenario.evaluationCriteria],
    sampleAnswer: scenario.sampleAnswer,
  }));
}

function scenarioDefinition(key: string): TrainingRoleplayScenario | null {
  return TRAINING_ROLEPLAY_SCENARIOS.find((scenario) => scenario.key === key) ?? null;
}

/**
 * Construit les cartes de suivi SANS base de données.
 *
 * L'association scénario → réponse se fait par `moduleKey` : chaque scénario
 * officiel porte un module distinct (M2, M5, M6), et la table historique
 * `training_roleplays` n'a pas de colonne `scenario_key`. Cette fonction est
 * donc volontairement pure et testable ; `getRoleplayOverview` ne fait que
 * charger les lignes et l'appeler.
 *
 * Priorité d'affichage : une réussite (`published`) reste visible même si
 * l'agent a ensuite ouvert un brouillon ; sinon la réponse envoyée la plus
 * récente ; sinon un brouillon refusé, puis un brouillon en cours.
 */
export function buildRoleplayOverview(
  scenarios: readonly TrainingRoleplayScenarioView[],
  roleplays: readonly TrainingRoleplayView[],
): TrainingRoleplayOverview {
  const byModule = new Map<string, TrainingRoleplayView[]>();
  for (const roleplay of roleplays) {
    if (!roleplay.moduleKey) continue;
    const list = byModule.get(roleplay.moduleKey) ?? [];
    list.push(roleplay);
    byModule.set(roleplay.moduleKey, list);
  }

  const newestFirst = (items: TrainingRoleplayView[]): TrainingRoleplayView[] =>
    [...items].sort((a, b) => {
      const timeA = Date.parse(a.createdAt) || 0;
      const timeB = Date.parse(b.createdAt) || 0;
      return timeB - timeA || b.id - a.id;
    });

  const cards: TrainingRoleplayScenarioCard[] = scenarios.map((scenario) => {
    const rows = newestFirst(byModule.get(scenario.moduleKey) ?? []);
    const published = rows.find((row) => row.status === 'published') ?? null;
    const submitted = rows.find((row) => row.status === 'submitted') ?? null;
    const latest = rows[0] ?? null;

    let state: TrainingRoleplayScenarioState = 'todo';
    let roleplay: TrainingRoleplayView | null = null;
    if (published) {
      state = 'published';
      roleplay = published;
    } else if (submitted) {
      state = 'submitted';
      roleplay = submitted;
    } else if (latest) {
      // Un brouillon déjà relu est un refus : l'agent doit voir le motif et
      // pouvoir resoumettre. Un brouillon jamais relu reste « à faire ».
      state = latest.feedback || latest.reviewedAt ? 'rejected' : 'draft';
      roleplay = latest;
    }

    return { ...scenario, state, roleplay };
  });

  const published = roleplays.filter((roleplay) => roleplay.status === 'published').length;
  const submitted = roleplays.filter((roleplay) => roleplay.status === 'submitted').length;
  return {
    required: TRAINING_REQUIRED_PUBLISHED_ROLEPLAYS,
    published,
    submitted,
    remaining: Math.max(0, TRAINING_REQUIRED_PUBLISHED_ROLEPLAYS - published),
    scenarios: cards,
    roleplays: [...roleplays],
  };
}

/** Le suivi des trois scénarios pour l'agent connecté. */
export async function getRoleplayOverview(userId: number): Promise<TrainingRoleplayOverview> {
  const rows = await query<RoleplayRow & { module_key: string | null; module_title: string | null }>(sql`
    SELECT r.id, r.user_id, r.module_id, r.scenario, r.script, r.status, r.score, r.feedback,
           r.reviewer_user_id, r.created_at, r.reviewed_at,
           m.key AS module_key, m.title AS module_title
      FROM training_roleplays r
      JOIN training_modules m ON m.id = r.module_id
     WHERE r.user_id = ${userId}
     ORDER BY r.created_at DESC, r.id DESC
  `);

  const roleplays: TrainingRoleplayView[] = rows.map((row) => ({
    id: toInt(row.id),
    moduleId: toInt(row.module_id),
    moduleKey: row.module_key ?? null,
    moduleTitle: row.module_title ?? null,
    scenario: row.scenario,
    script: row.script ?? null,
    status: row.status as TrainingRoleplayStatus,
    score: row.score === null ? null : toInt(row.score),
    feedback: row.feedback ?? null,
    reviewerUserId: row.reviewer_user_id === null ? null : toInt(row.reviewer_user_id),
    createdAt: toIso(row.created_at) ?? '',
    reviewedAt: toIso(row.reviewed_at),
  }));

  return buildRoleplayOverview(getRoleplayScenarios(), roleplays);
}

/**
 * POST /api/training/roleplays — créer un jeu de rôle.
 *
 * L'agent écrit sa mise en situation : la situation (`scenario`) et ce qu'il
 * a dit (`script`). Le jeu de rôle naît en `draft` (travail en cours) ou
 * `submitted` (envoyé à l'encadrant). Seul le `published` compte pour la N1.
 */
export async function createRoleplay(userId: number, input: TrainingRoleplayInput): Promise<TrainingRoleplayView> {
  let moduleId: number | null = null;
  let moduleKey: string | null = null;
  let moduleTitle: string | null = null;
  let scenarioText = input.scenario?.trim() ?? '';
  let requestedModuleKey = input.moduleKey;
  let requestedModuleId = input.moduleId;

  // Un scénario OFFICIEL est identifié par sa clé : le serveur retrouve le
  // module et le texte exacts dans le contenu éditorial. L'agent ne peut donc
  // ni modifier l'énoncé, ni le rattacher à un autre module.
  if (input.scenarioKey) {
    const definition = scenarioDefinition(input.scenarioKey);
    if (!definition) {
      throw new TrainingError(404, 'Scénario de jeu de rôle introuvable', 'scenario_not_found');
    }
    requestedModuleKey = definition.moduleKey;
    requestedModuleId = undefined;
    scenarioText = definition.scenarioText;
  }
  if (!scenarioText) {
    throw new TrainingError(400, 'La situation est requise', 'scenario_required');
  }

  if (requestedModuleKey) {
    const rows = await query<{ id: number; key: string; title: string }>(sql`
      SELECT id, key, title FROM training_modules
       WHERE key = ${requestedModuleKey} AND is_published = TRUE
       LIMIT 1
    `);
    const module = rows[0];
    if (!module) {
      throw new TrainingError(404, 'Module de formation introuvable', 'module_not_found');
    }
    moduleId = toInt(module.id);
    moduleKey = module.key;
    moduleTitle = module.title;
  } else if (typeof requestedModuleId === 'number') {
    const rows = await query<{ id: number; key: string; title: string }>(sql`
      SELECT id, key, title FROM training_modules
       WHERE id = ${requestedModuleId} AND is_published = TRUE
       LIMIT 1
    `);
    const module = rows[0];
    if (!module) {
      throw new TrainingError(404, 'Module de formation introuvable', 'module_not_found');
    }
    moduleId = toInt(module.id);
    moduleKey = module.key;
    moduleTitle = module.title;
  } else {
    throw new TrainingError(400, 'Module de formation requis', 'module_required');
  }

  const status: TrainingRoleplayStatus = input.status === 'submitted' ? 'submitted' : 'draft';
  const response = input.response ?? input.script ?? null;

  const inserted = await query<{
    id: number;
    scenario: string;
    script: string | null;
    status: string;
    score: number | null;
    feedback: string | null;
    reviewer_user_id: number | null;
    created_at: unknown;
    reviewed_at: unknown;
  }>(sql`
    INSERT INTO training_roleplays (user_id, module_id, scenario, script, status)
    VALUES (${userId}, ${moduleId}, ${scenarioText}, ${response}, ${status})
    RETURNING id, scenario, script, status, score, feedback, reviewer_user_id, created_at, reviewed_at
  `);

  return {
    id: toInt(inserted[0].id),
    moduleId,
    moduleKey,
    moduleTitle,
    scenario: inserted[0].scenario,
    script: inserted[0].script ?? null,
    status: inserted[0].status as TrainingRoleplayStatus,
    score: inserted[0].score === null ? null : toInt(inserted[0].score),
    feedback: inserted[0].feedback ?? null,
    reviewerUserId: inserted[0].reviewer_user_id === null ? null : toInt(inserted[0].reviewer_user_id),
    createdAt: toIso(inserted[0].created_at) ?? '',
    reviewedAt: toIso(inserted[0].reviewed_at),
  };
}

/* ========================================================================= *
 * MON FORMATION
 * ========================================================================= */

/** GET /api/training/me — tout mon parcours, en un appel. */
export async function getMyTraining(userId: number): Promise<TrainingMyTraining> {
  const facts = await loadFacts([userId]);
  const userFacts = facts.get(userId) ?? emptyFacts(userId);

  const moduleRows = await loadModuleRows();
  const lessonRows = await loadLessons(moduleRows.map((row) => toInt(row.id)));
  const quizRows = await loadQuizzes(moduleRows.map((row) => toInt(row.id)));

  const attemptRows = await query<AttemptAggRow>(sql`
    SELECT user_id, quiz_id,
           COUNT(*)::int AS attempts,
           MAX(score)::int AS best_score,
           BOOL_OR(passed) AS passed,
           MAX(created_at) AS last_attempt_at
      FROM training_attempts
     WHERE user_id = ${userId}
     GROUP BY user_id, quiz_id
  `);
  const attempts = new Map(attemptRows.map((row) => [toInt(row.quiz_id), row]));

  const moduleProgressRows = await query<ModuleProgressRow>(sql`
    SELECT user_id, module_id, percent, status, completed_at, updated_at
      FROM training_module_progress WHERE user_id = ${userId}
  `);
  const progressByModule = new Map(moduleProgressRows.map((row) => [toInt(row.module_id), row]));

  const lessonProgressRows = await query<{ lesson_id: number; status: string }>(sql`
    SELECT lp.lesson_id, lp.status
      FROM training_lesson_progress lp
      JOIN training_lessons l ON l.id = lp.lesson_id
     WHERE lp.user_id = ${userId} AND l.is_published = TRUE
  `);
  const completedLessons = new Map<number, number>();
  for (const row of lessonProgressRows) {
    if (row.status !== 'completed') continue;
    const lesson = lessonRows.find((item) => toInt(item.id) === toInt(row.lesson_id));
    if (!lesson) continue;
    const moduleId = toInt(lesson.module_id);
    completedLessons.set(moduleId, (completedLessons.get(moduleId) ?? 0) + 1);
  }

  const roleplayRows = await query<RoleplayRow>(sql`
    SELECT id, user_id, module_id, scenario, script, status, score, feedback,
           reviewer_user_id, created_at, reviewed_at
      FROM training_roleplays
     WHERE user_id = ${userId}
     ORDER BY created_at DESC, id DESC
  `);

  const modules: TrainingModuleProgressView[] = moduleRows.map((module) => {
    const moduleId = toInt(module.id);
    const lessons = lessonRows.filter((lesson) => toInt(lesson.module_id) === moduleId);
    const lessonsCompleted = completedLessons.get(moduleId) ?? 0;
    const raw = progressByModule.get(moduleId);
    const derivedCompleted = lessons.length > 0 && lessonsCompleted === lessons.length;
    const derivedPercent = lessons.length > 0 ? Math.round((lessonsCompleted / lessons.length) * 100) : 0;
    return {
      moduleId,
      moduleKey: module.key,
      title: module.title,
      isRequired: toBool(module.is_required),
      percent: raw ? toInt(raw.percent) : derivedPercent,
      status: (raw
        ? (raw.status as TrainingProgressStatus)
        : derivedCompleted
          ? 'completed'
          : derivedPercent > 0
            ? 'in_progress'
            : 'not_started'),
      lessonsCompleted,
      lessonsTotal: lessons.length,
      completedAt: raw ? toIso(raw.completed_at) : null,
      updatedAt: raw ? toIso(raw.updated_at) : null,
    };
  });

  const quizzes: TrainingQuizResultView[] = quizRows.map((quiz) => quizResultOf(quiz, attempts));

  const roleplays: TrainingRoleplayView[] = roleplayRows.map((row) => {
    const module = moduleRows.find((item) => toInt(item.id) === toInt(row.module_id));
    return {
      id: toInt(row.id),
      moduleId: toInt(row.module_id),
      moduleKey: module?.key ?? null,
      moduleTitle: module?.title ?? null,
      scenario: row.scenario,
      script: row.script ?? null,
      status: row.status as TrainingRoleplayStatus,
      score: row.score === null ? null : toInt(row.score),
      feedback: row.feedback ?? null,
      reviewerUserId: row.reviewer_user_id === null ? null : toInt(row.reviewer_user_id),
      createdAt: toIso(row.created_at) ?? '',
      reviewedAt: toIso(row.reviewed_at),
    };
  });

  return {
    certifications: userFacts.certifications,
    status: buildStatus(userId, userFacts),
    modules,
    quizzes,
    roleplays,
  };
}

/* ========================================================================= *
 * CONSOLE ADMIN
 * ========================================================================= */

interface AdminUserRow {
  id: number;
  name: string;
  email: string;
  disabled_at: unknown;
}

/**
 * GET /api/admin/training/overview — l'état de formation de tous les agents.
 *
 * Pour chaque agent : modules terminés, notes de quiz, jeux de rôle en
 * attente, état de la certification (legacy / assessment / admin_override),
 * certificats révoqués et dernière activité. Le tableau de bord donne le taux
 * de complétion global et la LISTE DE BLOCAGE — pour chaque agent bloqué, ce
 * qui manque EXACTEMENT.
 */
export async function getAdminOverview(): Promise<TrainingAdminOverview> {
  const agents = await query<AdminUserRow>(sql`
    SELECT id, name, email, disabled_at
      FROM users
     WHERE role IN ('agent', 'demarcheur')
     ORDER BY name, id
  `);
  const agentIds = agents.map((row) => toInt(row.id));

  const facts = await loadFacts(agentIds);
  const quizzes = await loadQuizzes(
    (
      await query<{ id: number }>(sql`SELECT id FROM training_modules WHERE is_published = TRUE`)
    ).map((row) => toInt(row.id)),
  );

  const attemptRows = await query<AttemptAggRow>(sql`
    SELECT user_id, quiz_id,
           COUNT(*)::int AS attempts,
           MAX(score)::int AS best_score,
           BOOL_OR(passed) AS passed,
           MAX(created_at) AS last_attempt_at
      FROM training_attempts
     WHERE user_id IN (${agentIds.length > 0 ? sql.join(agentIds, sql`, `) : sql`-1`})
     GROUP BY user_id, quiz_id
  `);
  const attemptsByUser = new Map<number, Map<number, AttemptAggRow>>();
  for (const row of attemptRows) {
    const userId = toInt(row.user_id);
    const map = attemptsByUser.get(userId) ?? new Map<number, AttemptAggRow>();
    map.set(toInt(row.quiz_id), row);
    attemptsByUser.set(userId, map);
  }

  const roleplayRows = await query<{
    user_id: number;
    module_id: number;
    status: string;
  }>(sql`
    SELECT user_id, module_id, status FROM training_roleplays
     WHERE user_id IN (${agentIds.length > 0 ? sql.join(agentIds, sql`, `) : sql`-1`})
  `);

  const lastActivityRows = agentIds.length
    ? await query<{ user_id: number; last_activity_at: unknown }>(sql`
        SELECT user_id, MAX(ts) AS last_activity_at
          FROM (
            SELECT user_id, last_seen_at AS ts FROM training_lesson_progress
            UNION ALL SELECT user_id, updated_at FROM training_module_progress
            UNION ALL SELECT user_id, created_at FROM training_attempts
            UNION ALL SELECT user_id, GREATEST(created_at, COALESCE(reviewed_at, created_at)) FROM training_roleplays
            UNION ALL SELECT user_id, issued_at FROM training_certifications
          ) activity
         WHERE user_id IN (${sql.join(agentIds, sql`, `)})
         GROUP BY user_id
      `)
    : [];
  const lastActivity = new Map(lastActivityRows.map((row) => [toInt(row.user_id), toIso(row.last_activity_at)]));

  const roleplaysByUser = new Map<number, { total: number; published: number; pending: number }>();
  for (const row of roleplayRows) {
    const userId = toInt(row.user_id);
    const agg = roleplaysByUser.get(userId) ?? { total: 0, published: 0, pending: 0 };
    agg.total += 1;
    if (row.status === 'published') agg.published += 1;
    if (row.status === 'submitted') agg.pending += 1;
    roleplaysByUser.set(userId, agg);
  }

  const moduleRows = await loadModuleRows();
  const moduleTitleById = new Map(moduleRows.map((row) => [toInt(row.id), row.title]));

  const rows: TrainingAdminAgentRow[] = agents.map((agent) => {
    const userId = toInt(agent.id);
    const userFacts = facts.get(userId) ?? emptyFacts(userId);
    const status = buildStatus(userId, userFacts);
    const userAttempts = attemptsByUser.get(userId) ?? new Map<number, AttemptAggRow>();

    const agentQuizzes = quizzes.map((quiz) => {
      const agg = userAttempts.get(toInt(quiz.quiz_id));
      return {
        moduleKey: quiz.module_key,
        quizKey: quiz.quiz_key,
        title: quiz.quiz_title,
        attempts: agg ? toInt(agg.attempts) : 0,
        bestScore: agg && agg.best_score !== null ? toInt(agg.best_score) : null,
        passed: agg ? toBool(agg.passed) : false,
        passingScore: toInt(quiz.passing_score),
      };
    });

    return {
      userId,
      name: agent.name,
      email: agent.email,
      disabled: agent.disabled_at !== null && agent.disabled_at !== undefined,
      certified: status.certified,
      capabilities: status.capabilities,
      canCall: status.canCall,
      canCloseDeal: status.canCloseDeal,
      fullyCertified: status.fullyCertified,
      certification: status.certification,
      modulesCompleted: status.modules.completed,
      modulesRequired: status.modules.total,
      quizzesPassed: status.modules.quizzesPassed,
      quizzesTotal: status.modules.quizzesTotal,
      quizzes: agentQuizzes,
      roleplays: roleplaysByUser.get(userId) ?? { total: 0, published: 0, pending: 0 },
      missing: status.missing,
      blockReason: status.blockReason,
      lastActivityAt: lastActivity.get(userId) ?? null,
    };
  });

  const certifiedCount = rows.filter((row) => row.certified).length;
  const modulesCompleteCount = rows.filter(
    (row) => row.modulesRequired > 0 && row.modulesCompleted === row.modulesRequired,
  ).length;
  const totalModules = rows.reduce((sum, row) => sum + row.modulesRequired, 0);
  const totalCompletedModules = rows.reduce((sum, row) => sum + row.modulesCompleted, 0);

  const revokedRows = await query<{
    id: number;
    user_id: number;
    level: string;
    source: string;
    revoked_at: unknown;
    revoke_reason: string | null;
    name: string;
    email: string;
  }>(sql`
    SELECT c.id, c.user_id, c.level, c.source, c.revoked_at, c.revoke_reason,
           COALESCE(u.name, 'Compte supprimé') AS name,
           COALESCE(u.email, '') AS email
      FROM training_certifications c
      LEFT JOIN users u ON u.id = c.user_id
     WHERE c.status = 'revoked'
     ORDER BY c.revoked_at DESC NULLS LAST, c.id DESC
  `);

  return {
    generatedAt: new Date().toISOString(),
    contentVersion: TRAINING_CONTENT,
    level: TRAINING_LEVEL,
    global: {
      agents: rows.length,
      certified: certifiedCount,
      blocked: rows.length - certifiedCount,
      completionRate: rows.length > 0 ? certifiedCount / rows.length : 0,
      modulesCompletionRate: rows.length > 0 ? modulesCompleteCount / rows.length : 0,
      averageModulesCompleted: rows.length > 0 ? Number((totalCompletedModules / rows.length).toFixed(2)) : 0,
      pendingRoleplays: rows.reduce((sum, row) => sum + row.roleplays.pending, 0),
      revokedCertifications: revokedRows.length,
    },
    agents: rows,
    blockingList: rows
      .filter((row) => !row.certified)
      .map((row) => ({
        userId: row.userId,
        name: row.name,
        email: row.email,
        missing: row.missing,
        blockReason: row.blockReason ?? 'Parcours de formation incomplet',
      })),
    revoked: revokedRows.map((row) => ({
      certificationId: toInt(row.id),
      userId: toInt(row.user_id),
      name: row.name,
      email: row.email,
      level: row.level,
      source: row.source as TrainingCertificationSource,
      revokedAt: toIso(row.revoked_at),
      revokeReason: row.revoke_reason ?? null,
    })),
  };
}

/** Liste des jeux de rôle à relire (console admin). */
export async function listRoleplaysForAdmin(
  options: { status?: TrainingRoleplayStatus; limit?: number } = {},
): Promise<TrainingRoleplayView[]> {
  const limit = Math.min(Math.max(options.limit ?? 100, 1), 500);
  const statusFilter = options.status;
  const rows = await query<RoleplayRow & { module_key: string | null; module_title: string | null }>(sql`
    SELECT r.id, r.user_id, r.module_id, r.scenario, r.script, r.status, r.score, r.feedback,
           r.reviewer_user_id, r.created_at, r.reviewed_at,
           m.key AS module_key, m.title AS module_title
      FROM training_roleplays r
      JOIN training_modules m ON m.id = r.module_id
     ${statusFilter ? sql`WHERE r.status = ${statusFilter}` : sql``}
     ORDER BY r.created_at DESC, r.id DESC
     LIMIT ${limit}
  `);
  return rows.map((row) => ({
    id: toInt(row.id),
    moduleId: toInt(row.module_id),
    moduleKey: row.module_key ?? null,
    moduleTitle: row.module_title ?? null,
    scenario: row.scenario,
    script: row.script ?? null,
    status: row.status as TrainingRoleplayStatus,
    score: row.score === null ? null : toInt(row.score),
    feedback: row.feedback ?? null,
    reviewerUserId: row.reviewer_user_id === null ? null : toInt(row.reviewer_user_id),
    createdAt: toIso(row.created_at) ?? '',
    reviewedAt: toIso(row.reviewed_at),
  }));
}

export interface TrainingRoleplayReviewInput {
  action: 'publish' | 'send_back';
  score?: number | null;
  feedback?: string | null;
  /**
   * Statut cible quand l'action est `send_back` : `draft` UNIQUEMENT.
   *
   * `submitted` est refusé : le jeu de rôle resterait dans la file de
   * relecture, et le bouton « Renvoyer » ne renverrait donc rien. L'absence
   * de statut vaut `draft` (le renvoi par défaut sort de la file).
   */
  status?: TrainingRoleplayStatus;
}

/**
 * POST /api/admin/training/roleplays/:id/review — relire un jeu de rôle.
 *
 * `publish` : le jeu de rôle est PUBLIÉ (note + retour). C'est ce statut qui
 * compte pour la N1 — et qui peut donc déclencher l'auto-délivrance de la
 * certification si le parcours est complet.
 * `send_back` : il est renvoyé à l'agent en `draft` avec un retour. Un renvoi
 * qui laisserait le statut à `submitted` est REFUSÉ : il ne renverrait rien.
 *
 * L'action est AUDITÉE : elle engage la certification de l'agent.
 */
export async function reviewRoleplay(
  adminUserId: number,
  roleplayId: number,
  input: TrainingRoleplayReviewInput,
): Promise<TrainingRoleplayView> {
  const rows = await query<RoleplayRow & { module_key: string | null; module_title: string | null }>(sql`
    SELECT r.id, r.user_id, r.module_id, r.scenario, r.script, r.status, r.score, r.feedback,
           r.reviewer_user_id, r.created_at, r.reviewed_at,
           m.key AS module_key, m.title AS module_title
      FROM training_roleplays r
      JOIN training_modules m ON m.id = r.module_id
     WHERE r.id = ${roleplayId}
     LIMIT 1
  `);
  const roleplay = rows[0];
  if (!roleplay) {
    throw new TrainingError(404, 'Jeu de rôle introuvable', 'roleplay_not_found');
  }

  /**
   * Une relecture ne part QUE d'un jeu de rôle envoyé (`submitted`).
   *
   * Rejouer une publication, renvoyer un brouillon jamais soumis, ou relire un
   * jeu déjà publié n'a aucun sens et permettrait de réécrire une preuve. Le
   * statut est donc verrouillé AVANT toute validation de payload : un appel
   * invalide ne doit pas produire un message trompeur sur la note.
   */
  if (roleplay.status !== 'submitted') {
    throw new TrainingError(
      409,
      'Seuls les jeux de rôle envoyés pour relecture peuvent être relus',
      'invalid_roleplay_state',
      { status: roleplay.status },
    );
  }

  const before = {
    status: roleplay.status,
    score: roleplay.score,
    feedback: roleplay.feedback,
    reviewerUserId: roleplay.reviewer_user_id,
  };

  let status: TrainingRoleplayStatus;
  let score: number | null;
  let feedback: string | null;

  if (input.action === 'publish') {
    if (typeof input.score !== 'number' || !Number.isFinite(input.score)) {
      throw new TrainingError(400, 'Une note est obligatoire pour publier un jeu de rôle', 'score_required');
    }
    if (input.score < 0 || input.score > 100) {
      throw new TrainingError(400, 'La note doit être comprise entre 0 et 100', 'score_out_of_range');
    }
    status = 'published';
    score = Math.round(input.score);
    feedback = input.feedback ?? null;
  } else {
    // Un renvoi DOIT sortir le jeu de rôle de la file (`submitted`). Sinon
    // l'admin clique « Renvoyer », la ligne réapparaît aussitôt, et l'agent
    // n'a rien reçu. `draft` est le seul statut de renvoi acceptable.
    const target = input.status ?? 'draft';
    if (target !== 'draft') {
      throw new TrainingError(
        400,
        'Un renvoi doit retirer le jeu de rôle de la file de relecture (statut « draft » attendu)',
        'send_back_status_invalid',
      );
    }
    status = 'draft';
    score = typeof input.score === 'number' && Number.isFinite(input.score) ? Math.round(input.score) : null;
    feedback = input.feedback ?? null;
    if (!feedback) {
      throw new TrainingError(400, 'Un retour est obligatoire pour renvoyer un jeu de rôle', 'feedback_required');
    }
  }

  const updated = await query<{
    id: number;
    module_id: number;
    scenario: string;
    script: string | null;
    status: string;
    score: number | null;
    feedback: string | null;
    reviewer_user_id: number | null;
    created_at: unknown;
    reviewed_at: unknown;
  }>(sql`
    UPDATE training_roleplays
       SET status = ${status},
           score = ${score},
           feedback = ${feedback},
           reviewer_user_id = ${adminUserId},
           reviewed_at = NOW()
     WHERE id = ${roleplayId}
       AND status = 'submitted'
     RETURNING id, module_id, scenario, script, status, score, feedback, reviewer_user_id, created_at, reviewed_at
  `);

  // Deux administrateurs peuvent relire le même jeu en parallèle : le second
  // UPDATE ne trouve plus de ligne `submitted` et doit échouer, pas écraser
  // silencieusement la première décision.
  if (updated.length === 0) {
    throw new TrainingError(
      409,
      'Ce jeu de rôle n’est plus en attente de relecture',
      'invalid_roleplay_state',
    );
  }

  await audit({
    entity: 'training_roleplay',
    entityId: roleplayId,
    action: input.action === 'publish' ? 'review_publish' : 'review_send_back',
    actorUserId: adminUserId,
    before,
    after: { status, score, feedback, reviewerUserId: adminUserId },
  });

  await maybeIssueAssessmentCertification(toInt(roleplay.user_id));

  return {
    id: toInt(updated[0].id),
    moduleId: toInt(updated[0].module_id),
    moduleKey: roleplay.module_key ?? null,
    moduleTitle: roleplay.module_title ?? null,
    scenario: updated[0].scenario,
    script: updated[0].script ?? null,
    status: updated[0].status as TrainingRoleplayStatus,
    score: updated[0].score === null ? null : toInt(updated[0].score),
    feedback: updated[0].feedback ?? null,
    reviewerUserId: updated[0].reviewer_user_id === null ? null : toInt(updated[0].reviewer_user_id),
    createdAt: toIso(updated[0].created_at) ?? '',
    reviewedAt: toIso(updated[0].reviewed_at),
  };
}

/* ========================================================================= *
 * RELECTURE EN LOT (ADMIN)
 * ========================================================================= */

/** Nombre maximal de jeux de rôle traités par un lot admin. */
export const TRAINING_ROLEPLAY_BULK_MAX = 50;

export interface TrainingRoleplayBulkReviewInput {
  action: 'publish' | 'send_back';
  /** Identifiants sélectionnés : 1 à 50, sans doublon. */
  ids: number[];
  /** Note commune (obligatoire pour `publish`). */
  score?: number | null;
  /** Retour commun (obligatoire pour `send_back`). */
  feedback?: string | null;
}

export interface TrainingRoleplayBulkReviewResult {
  action: 'publish' | 'send_back';
  reviewed: TrainingRoleplayView[];
}

/**
 * POST /api/admin/training/roleplays/bulk-review — relire une sélection.
 *
 * Le lot est ATOMIQUE : toutes les lignes doivent être `submitted`, sinon
 * aucune n'est modifiée (409 `roleplay_not_submitted`). Cette règle évite un
 * demi-lot publié que l'admin croirait complet.
 *
 * Chaque ligne est AUDITÉE séparément (`review_publish` / `review_send_back`),
 * avec son état avant et après. Après publication, l'auto-délivrance de la N1
 * est tentée pour chaque agent concerné — la règle reste dans
 * `maybeIssueAssessmentCertification`, jamais dupliquée ici.
 */
export async function bulkReviewRoleplays(
  adminUserId: number,
  input: TrainingRoleplayBulkReviewInput,
): Promise<TrainingRoleplayBulkReviewResult> {
  const ids = [...new Set(input.ids.map((id) => Number(id)))];
  if (ids.length === 0) {
    throw new TrainingError(400, 'Sélectionnez au moins un jeu de rôle', 'ids_required');
  }
  if (ids.some((id) => !Number.isInteger(id) || id <= 0)) {
    throw new TrainingError(400, 'Identifiant de jeu de rôle invalide', 'invalid_ids');
  }
  if (ids.length > TRAINING_ROLEPLAY_BULK_MAX) {
    throw new TrainingError(
      400,
      `${TRAINING_ROLEPLAY_BULK_MAX} jeux de rôle maximum par lot`,
      'too_many_roleplays',
      { max: TRAINING_ROLEPLAY_BULK_MAX },
    );
  }

  let status: TrainingRoleplayStatus;
  let score: number | null;
  let feedback: string | null;

  if (input.action === 'publish') {
    if (typeof input.score !== 'number' || !Number.isFinite(input.score)) {
      throw new TrainingError(400, 'Une note est obligatoire pour publier un jeu de rôle', 'score_required');
    }
    if (input.score < 0 || input.score > 100) {
      throw new TrainingError(400, 'La note doit être comprise entre 0 et 100', 'score_out_of_range');
    }
    status = 'published';
    score = Math.round(input.score);
    feedback = input.feedback ?? null;
  } else {
    feedback = (input.feedback ?? '').trim();
    if (!feedback) {
      throw new TrainingError(400, 'Un retour est obligatoire pour renvoyer un jeu de rôle', 'feedback_required');
    }
    status = 'draft';
    score = typeof input.score === 'number' && Number.isFinite(input.score) ? Math.round(input.score) : null;
  }

  const rows = await query<RoleplayRow & { module_key: string | null; module_title: string | null }>(sql`
    SELECT r.id, r.user_id, r.module_id, r.scenario, r.script, r.status, r.score, r.feedback,
           r.reviewer_user_id, r.created_at, r.reviewed_at,
           m.key AS module_key, m.title AS module_title
      FROM training_roleplays r
      JOIN training_modules m ON m.id = r.module_id
     WHERE r.id IN (${sql.join(ids, sql`, `)})
  `);
  if (rows.length !== ids.length) {
    const found = new Set(rows.map((row) => toInt(row.id)));
    throw new TrainingError(404, 'Jeu de rôle introuvable', 'roleplay_not_found', {
      missingIds: ids.filter((id) => !found.has(id)),
    });
  }
  const notSubmitted = rows.filter((row) => row.status !== 'submitted');
  if (notSubmitted.length > 0) {
    throw new TrainingError(
      409,
      'Seuls les jeux de rôle envoyés pour relecture peuvent être traités en lot',
      'roleplay_not_submitted',
      { ids: notSubmitted.map((row) => toInt(row.id)) },
    );
  }

  const beforeById = new Map(rows.map((row) => [toInt(row.id), row]));

  // Une seule transaction : l'UPDATE et son contrôle de cardinalité sont
  // atomiques. Si une ligne a changé de statut entre la lecture et l'écriture,
  // le lot entier est annulé.
  const updated = await db.transaction(async (tx) => {
    const result = (await tx.execute(sql`
      UPDATE training_roleplays
         SET status = ${status},
             score = ${score},
             feedback = ${feedback},
             reviewer_user_id = ${adminUserId},
             reviewed_at = NOW()
       WHERE id IN (${sql.join(ids, sql`, `)})
         AND status = 'submitted'
      RETURNING id, user_id, module_id, scenario, script, status, score, feedback,
                reviewer_user_id, created_at, reviewed_at
    `)) as { rows?: unknown } | null;
    const updatedRows = Array.isArray(result?.rows) ? (result?.rows as RoleplayRow[]) : [];
    if (updatedRows.length !== ids.length) {
      throw new TrainingError(
        409,
        'Un jeu de rôle a changé de statut pendant la relecture ; aucun n’a été modifié',
        'roleplay_not_submitted',
      );
    }
    return updatedRows;
  });

  const updatedById = new Map(updated.map((row) => [toInt(row.id), row]));

  // Audit PAR LIGNE : chaque décision reste opposable séparément.
  for (const id of ids) {
    const before = beforeById.get(id);
    const after = updatedById.get(id);
    if (!before || !after) continue;
    await audit({
      entity: 'training_roleplay',
      entityId: id,
      action: input.action === 'publish' ? 'review_publish' : 'review_send_back',
      actorUserId: adminUserId,
      before: {
        status: before.status,
        score: before.score,
        feedback: before.feedback,
        reviewerUserId: before.reviewer_user_id,
      },
      after: {
        status: after.status,
        score: after.score,
        feedback: after.feedback,
        reviewerUserId: adminUserId,
      },
    });
  }

  if (input.action === 'publish') {
    for (const userId of new Set(rows.map((row) => toInt(row.user_id)))) {
      await maybeIssueAssessmentCertification(userId);
    }
  }

  return {
    action: input.action,
    reviewed: ids.map((id) => {
      const row = updatedById.get(id) as RoleplayRow;
      const source = beforeById.get(id);
      return {
        id: toInt(row.id),
        moduleId: toInt(row.module_id),
        moduleKey: source?.module_key ?? null,
        moduleTitle: source?.module_title ?? null,
        scenario: row.scenario,
        script: row.script ?? null,
        status: row.status as TrainingRoleplayStatus,
        score: row.score === null || row.score === undefined ? null : toInt(row.score),
        feedback: row.feedback ?? null,
        reviewerUserId: row.reviewer_user_id === null || row.reviewer_user_id === undefined
          ? null
          : toInt(row.reviewer_user_id),
        createdAt: toIso(row.created_at) ?? '',
        reviewedAt: toIso(row.reviewed_at),
      };
    }),
  };
}

/* ========================================================================= *
 * CERTIFICATIONS (ADMIN)
 * ========================================================================= */

export interface TrainingCertificationGrantInput {
  userId: number;
  level?: string;
  /**
   * `assessment` : la certification constate un parcours RÉELLEMENT validé —
   *   les règles (a)(b)(c) doivent être réunies, sinon la demande est
   *   refusée. `admin_override` : dérogation explicite d'un administrateur.
   */
  source?: TrainingCertificationSource;
  score?: number | null;
  /**
   * Capacités accordées. Absent = certification complète (comportement N1
   * historique). Une liste vide est refusée : elle ne prouverait rien.
   */
  capabilities?: CertificationCapability[];
}

export interface TrainingCertificationRevokeInput {
  userId: number;
  /** Motif OBLIGATOIRE : une révocation sans motif n'est pas opposable. */
  reason: string;
}

/**
 * POST /api/admin/training/certifications — accorder ou révoquer une N1.
 *
 * ACCORDER :
 *   - `source = 'assessment'` : refusé si le parcours n'est pas complet
 *     (réponse 409 avec la liste de ce qui manque) ;
 *   - `source = 'admin_override'` : dérogation, toujours possible, toujours
 *     auditée.
 *
 * RÉVOKER : le motif est obligatoire et la date de révocation est posée. La
 * révocation est un VETO : tant qu'aucune certification plus récente n'est
 * accordée, l'agent reste bloqué.
 */
export async function grantCertification(
  adminUserId: number,
  input: TrainingCertificationGrantInput,
): Promise<TrainingCertificationView> {
  const userId = input.userId;
  const level = input.level ?? TRAINING_LEVEL;
  if (level !== TRAINING_LEVEL) {
    throw new TrainingError(400, `Niveau de certification inconnu : ${level}`, 'invalid_level');
  }

  const source: TrainingCertificationSource = input.source ?? 'admin_override';
  if (source !== 'assessment' && source !== 'admin_override') {
    throw new TrainingError(
      400,
      "Une certification accordée doit venir d'une évaluation (assessment) ou d'une dérogation (admin_override)",
      'invalid_source',
    );
  }

  if (source === 'assessment') {
    const status = await getTrainingStatus(userId);
    if (!status.eligible) {
      throw new TrainingError(
        409,
        'Le parcours de formation n\'est pas validé : la certification ne peut pas être attestée',
        'rules_not_met',
        { missing: status.missing },
      );
    }
  }

  const score =
    typeof input.score === 'number' && Number.isFinite(input.score)
      ? Math.max(0, Math.min(100, Math.round(input.score)))
      : null;

  const capabilities = input.capabilities === undefined
    ? [...FULL_CERTIFICATION_CAPABILITIES]
    : normalizeCapabilities(input.capabilities);
  if (capabilities.length === 0) {
    throw new TrainingError(
      400,
      'Une certification doit couvrir au moins une capacité',
      'capabilities_required',
    );
  }

  /**
   * RENOUVELLEMENT D'UNE CERTIFICATION EXPIRÉE.
   *
   * Une certification dont `expires_at` est passé ne doit jamais bloquer un
   * nouveau grant : on la matérialise en `expired` AVANT le contrôle d'unicité
   * et l'INSERT. Sans cette écriture, l'index partiel
   * `training_certifications_active_user_uq` refuserait la nouvelle ligne et
   * l'admin devrait révoquer manuellement une preuve déjà périmée.
   */
  await expireStaleCertificationsForUser(userId);

  /**
   * UNE SEULE CERTIFICATION ACTIVE PAR UTILISATEUR.
   *
   * Le contrôle est fait ici pour renvoyer un 409 métier lisible ; l'index
   * unique partiel de la migration 0053 reste le filet de sécurité en cas de
   * course entre deux grants. Une révocation ou une expiration préalable ne
   * bloque pas : elle laisse `status = 'revoked'` / `'expired'`, donc aucune
   * ligne active valide. La condition sur `expires_at` est une seconde
   * barrière : même si l'UPDATE d'expiration venait à être contourné, une
   * échéance passée n'est pas une certification valide.
   */
  const activeRows = await query<{ id: number }>(sql`
    SELECT id
      FROM training_certifications
     WHERE user_id = ${userId}
       AND status = 'active'
       AND revoked_at IS NULL
       AND (expires_at IS NULL OR expires_at > NOW())
     LIMIT 1
  `);
  if (activeRows[0]) {
    throw new TrainingError(
      409,
      'Ce compte possède déjà une certification active ; révoquez-la avant d’en accorder une nouvelle',
      'active_certification_exists',
      { certificationId: toInt(activeRows[0].id) },
    );
  }

  const inserted = await query<{
    id: number;
    level: string;
    source: string;
    status: string;
    score: number | null;
    issued_at: unknown;
    expires_at: unknown;
    granted_by: number | null;
    revoked_at: unknown;
    revoke_reason: string | null;
    content_version: string | null;
    capabilities: unknown;
  }>(sql`
    INSERT INTO training_certifications
      (user_id, level, source, status, score, issued_at, expires_at, granted_by, content_version, capabilities)
    VALUES (${userId}, ${level}, ${source}, 'active', ${score}, NOW(), NULL, ${adminUserId}, ${TRAINING_CONTENT}, ${JSON.stringify(capabilities)}::jsonb)
    ON CONFLICT DO NOTHING
    RETURNING id, level, source, status, score, issued_at, expires_at, granted_by,
              revoked_at, revoke_reason, content_version, capabilities
  `);

  // Course perdue contre un autre grant : l'index partiel a tranché.
  if (inserted.length === 0) {
    throw new TrainingError(
      409,
      'Ce compte possède déjà une certification active ; révoquez-la avant d’en accorder une nouvelle',
      'active_certification_exists',
    );
  }

  const view = toCertificationView({
    ...inserted[0],
    user_id: userId,
  } as CertificationRow);

  await audit({
    entity: 'training_certification',
    entityId: view.id,
    action: 'grant',
    actorUserId: adminUserId,
    before: null,
    after: {
      userId,
      level,
      source,
      score,
      capabilities,
      contentVersion: TRAINING_CONTENT,
    },
  });

  return view;
}

/** Révoque la certification N1 active la plus récente de l'agent. */
export async function revokeCertification(
  adminUserId: number,
  input: TrainingCertificationRevokeInput,
): Promise<TrainingCertificationView> {
  const reason = (input.reason ?? '').trim();
  if (reason.length < 3) {
    throw new TrainingError(400, 'Un motif de révocation est obligatoire', 'reason_required');
  }

  const rows = await query<CertificationRow>(sql`
    SELECT id, user_id, level, source, status, score, issued_at, expires_at,
           granted_by, revoked_at, revoke_reason, content_version, capabilities
      FROM training_certifications
     WHERE user_id = ${input.userId} AND level = ${TRAINING_LEVEL} AND status = 'active'
     ORDER BY issued_at DESC, id DESC
     LIMIT 1
  `);
  const certification = rows[0];
  if (!certification) {
    throw new TrainingError(
      404,
      'Aucune certification active à révoquer pour ce compte',
      'certification_not_found',
    );
  }

  const updated = await query<CertificationRow>(sql`
    UPDATE training_certifications
       SET status = 'revoked', revoked_at = NOW(), revoke_reason = ${reason}
     WHERE id = ${toInt(certification.id)}
     RETURNING id, user_id, level, source, status, score, issued_at, expires_at,
               granted_by, revoked_at, revoke_reason, content_version, capabilities
  `);

  const view = toCertificationView(updated[0]);

  await audit({
    entity: 'training_certification',
    entityId: view.id,
    action: 'revoke',
    actorUserId: adminUserId,
    before: {
      userId: input.userId,
      level: certification.level,
      source: certification.source,
      status: certification.status,
      issuedAt: toIso(certification.issued_at),
    },
    after: { userId: input.userId, status: 'revoked', revokedAt: view.revokedAt, reason },
  });

  return view;
}

/* ========================================================================= *
 * EXPIRATION DES CERTIFICATIONS
 * ========================================================================= */

export interface ExpireCertificationsResult {
  /** Nombre de lignes passées de `active` à `expired` par CET appel. */
  expired: number;
  ids: number[];
}

interface ExpiredCertificationRow {
  id: number;
  user_id: number;
  level: string;
  expires_at: unknown;
}

/**
 * Matérialise en base les certifications dont l'échéance est passée.
 *
 * POURQUOI UNE ÉCRITURE ET PAS SEULEMENT UN TEST À LA LECTURE.
 * Le gate sait déjà refuser une ligne `active` dont `expires_at` est dépassé
 * (défense en profondeur), mais le statut restait `active` pour toujours :
 * l'administrateur voyait « active » dans la console, l'index unique partiel
 * `training_certifications_active_user_uq` bloquait un renouvellement, et
 * aucune trace d'expiration n'existait. Le balayage rend l'état lisible et
 * libère l'index pour une nouvelle certification.
 *
 * IDEMPOTENT : le prédicat est `status = 'active' AND expires_at <= now()`;
 * une seconde exécution ne trouve plus ces lignes. Chaque transition est
 * auditée (`action = 'expire'`, acteur NULL : décision du temps, pas d'un
 * humain). Aucune ligne n'est supprimée.
 */
export async function expireStaleCertifications(
  now: Date = new Date(),
): Promise<ExpireCertificationsResult> {
  return expireStaleCertificationsFor(undefined, now);
}

/**
 * Variante ciblée utilisée avant un grant : on expire les lignes périmées DU
 * COMPTE pour que le renouvellement ne soit pas bloqué par l'index unique ni
 * par le contrôle `active_certification_exists`.
 */
export async function expireStaleCertificationsForUser(
  userId: number,
  now: Date = new Date(),
): Promise<ExpireCertificationsResult> {
  return expireStaleCertificationsFor(userId, now);
}

async function expireStaleCertificationsFor(
  userId: number | undefined,
  now: Date,
): Promise<ExpireCertificationsResult> {
  const userFilter = userId === undefined ? sql`` : sql`AND user_id = ${userId}`;
  const rows = await query<ExpiredCertificationRow>(sql`
    UPDATE training_certifications
       SET status = 'expired'
     WHERE status = 'active'
       AND revoked_at IS NULL
       AND expires_at IS NOT NULL
       AND expires_at <= ${now}
       ${userFilter}
    RETURNING id, user_id, level, expires_at
  `);

  for (const row of rows) {
    const expiresAt = toIso(row.expires_at);
    await audit({
      entity: 'training_certification',
      entityId: toInt(row.id),
      action: 'expire',
      actorUserId: null,
      before: {
        userId: toInt(row.user_id),
        level: String(row.level),
        status: 'active',
        expiresAt,
      },
      after: {
        userId: toInt(row.user_id),
        level: String(row.level),
        status: 'expired',
        expiresAt,
      },
    });
  }

  return { expired: rows.length, ids: rows.map((row) => toInt(row.id)) };
}

/* ========================================================================= *
 * AUTO-DÉLIVRANCE
 * ========================================================================= */

/**
 * Délivre automatiquement la certification `assessment` quand le parcours est
 * complet — et SEULEMENT dans ce cas.
 *
 * Elle ne s'exécute pas si l'agent possède déjà une certification N1 (active,
 * révoquée ou expirée) : une révocation est un veto, elle ne se contourne pas
 * par une auto-délivrance.
 */
export async function maybeIssueAssessmentCertification(userId: number): Promise<TrainingCertificationView | null> {
  const facts = await loadFacts([userId]);
  const userFacts = facts.get(userId) ?? emptyFacts(userId);
  const evaluation = evaluateTrainingRules(userFacts);

  // Une révocation MANUELLE est un veto définitif : l'auto-délivrance ne la
  // contourne pas. En revanche, une révocation par publication d'un programme
  // V2 (`program_replaced`) ne doit pas fermer la porte : le gate des 10
  // barrières exige une N1 active et l'auto-délivrance la refusait, ce qui
  // bloquait définitivement toute la locale publiée.
  const blockingN1 = userFacts.n1Certifications.filter(
    (cert) => !(cert.revokedAt !== null && cert.revokeReason === 'program_replaced'),
  );
  if (blockingN1.length > 0) return null;
  if (!evaluation.eligible) return null;

  const required = userFacts.modules.filter((module) => module.isRequired);
  const quizzes = await query<QuizRow>(sql`
    SELECT q.id AS quiz_id, q.key AS quiz_key, q.title AS quiz_title,
           q.passing_score, q.max_attempts, q.module_id, m.key AS module_key,
           (SELECT COUNT(*)::int FROM training_questions qu WHERE qu.quiz_id = q.id) AS question_count
      FROM training_quizzes q
      JOIN training_modules m ON m.id = q.module_id
     WHERE q.is_published = TRUE
  `);
  const attempts = await query<{ quiz_id: number; best_score: number }>(sql`
    SELECT quiz_id, MAX(score)::int AS best_score
      FROM training_attempts
     WHERE user_id = ${userId} AND passed = TRUE
     GROUP BY quiz_id
  `);
  const bestByQuiz = new Map(attempts.map((row) => [toInt(row.quiz_id), toInt(row.best_score)]));

  const scores: number[] = [];
  for (const module of required) {
    const quiz = quizzes.find((item) => item.module_key === module.key);
    if (!quiz) continue;
    const best = bestByQuiz.get(toInt(quiz.quiz_id));
    if (typeof best === 'number') scores.push(best);
  }
  const score = scores.length > 0 ? Math.round(scores.reduce((sum, value) => sum + value, 0) / scores.length) : null;

  const inserted = await query<{
    id: number;
    level: string;
    source: string;
    status: string;
    score: number | null;
    issued_at: unknown;
    expires_at: unknown;
    granted_by: number | null;
    revoked_at: unknown;
    revoke_reason: string | null;
    content_version: string | null;
    capabilities: unknown;
  }>(sql`
    INSERT INTO training_certifications
      (user_id, level, source, status, score, issued_at, expires_at, granted_by, content_version, capabilities)
    VALUES (${userId}, ${TRAINING_LEVEL}, 'assessment', 'active', ${score}, NOW(), NULL, NULL, ${TRAINING_CONTENT}, ${JSON.stringify(FULL_CERTIFICATION_CAPABILITIES)}::jsonb)
    ON CONFLICT DO NOTHING
    RETURNING id, level, source, status, score, issued_at, expires_at, granted_by,
              revoked_at, revoke_reason, content_version, capabilities
  `);

  // Une autre délivrance a gagné la course : aucune seconde certification
  // active ne doit être créée, même automatiquement.
  if (inserted.length === 0) return null;

  const view = toCertificationView({ ...inserted[0], user_id: userId } as CertificationRow);

  await audit({
    entity: 'training_certification',
    entityId: view.id,
    action: 'auto_issue_assessment',
    actorUserId: null,
    before: null,
    after: { userId, level: TRAINING_LEVEL, source: 'assessment', score, contentVersion: TRAINING_CONTENT },
  });

  return view;
}
