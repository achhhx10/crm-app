/**
 * API FORMATION V2 — contrat `/api/training/v2`, `/api/admin/training/v2`,
 * `/api/manager/training`.
 *
 * ADDITIF, JAMAIS REMPLAÇANT : les routes historiques `/api/training` et
 * `/api/admin/training` (server/routes/training.ts) restent montées et
 * inchangées pour l'UI actuelle. Ce fichier n'en importe rien et ne modifie
 * aucune de leurs réponses.
 *
 * ---------------------------------------------------------------------------
 * CE QUE CES ROUTES NE RENVOIENT JAMAIS
 * ---------------------------------------------------------------------------
 *
 *  - un programme non publié (les routes agent joignent `status='published'`) ;
 *  - `training_scoring_keys` ni aucun de ses champs (`correct_index`,
 *    `rubric`, `expected_points`, `scoring_strategy`, `answer_key`,
 *    `rationale`) : le service recopie les corrections APRÈS soumission sous
 *    des noms d'API (`correctIndex`, `explanation`) et ne renvoie jamais la
 *    rubrique ;
 *  - la note d'une réponse ouverte ou d'une simulation avant `grade`.
 *
 * ---------------------------------------------------------------------------
 * ISOLATION
 * ---------------------------------------------------------------------------
 *
 * L'identité de l'agent vient TOUJOURS du jeton. Aucune route agent n'accepte
 * de `userId`. Les routes manager vérifient l'appartenance au périmètre
 * (`getManagerScope`) AVANT toute lecture ou écriture.
 */
import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { authMiddleware, requireAdmin, requireManager, requireRole, type AuthRequest } from '../middleware/auth.js';
import { parseId } from '../utils/paramId.js';
import {
  ManagerScopeError,
  TrainingV2Error,
  approveAgentTraining,
  decideReview,
  getAdminProgramDetail,
  getAdminStats,
  getAgentCatalog,
  getAgentExam,
  getAgentMe,
  getAgentModule,
  getManagerTrainingAgents,
  getPublicationImpact,
  gradeAttempt,
  listAdminPrograms,
  listAdminPublications,
  listMarketApprovals,
  listPendingManualAttempts,
  listReviewQueue,
  markLessonProgress,
  publishProgram,
  qualifyAgentLanguage,
  startExamAttempt,
  startQuizAttempt,
  submitDecisionAttempt,
  submitExamAttempt,
  submitExamAttemptById,
  submitOpenAnswerAttempt,
  submitQuizAttempt,
  submitQuizAttemptById,
  submitSimulationAttempt,
  unpublishPublication,
  upsertMarketApproval,
} from '../services/trainingV2.js';
import { getAdminOverview } from '../services/training.js';

/* ========================================================================= *
 * OUTILS
 * ========================================================================= */

function sendError(res: Response, error: unknown): void {
  if (error instanceof TrainingV2Error) {
    res.status(error.status).json({
      error: error.message,
      code: error.code,
      details: error.details,
    });
    return;
  }
  if (error instanceof ManagerScopeError) {
    res.status(error.status).json({ error: error.message, code: error.code });
    return;
  }
  // Erreurs de services voisins portant déjà un statut (TrainingError…).
  const shaped = error as { status?: unknown; code?: unknown; message?: unknown };
  if (typeof shaped?.status === 'number' && typeof shaped?.code === 'string') {
    res.status(shaped.status).json({
      error: typeof shaped.message === 'string' ? shaped.message : 'Erreur',
      code: shaped.code,
    });
    return;
  }
  console.error('[training-v2] erreur inattendue:', error);
  res.status(500).json({ error: 'Erreur serveur' });
}

function invalidPayload(res: Response, error: z.ZodError): void {
  res.status(400).json({
    error: 'Requête invalide',
    code: 'invalid_payload',
    details: error.issues.map((issue) => ({
      path: issue.path.join('.'),
      message: issue.message,
    })),
  });
}

function notFound(res: Response, message: string, code: string): void {
  res.status(404).json({ error: message, code });
}

/** `?locale=` peut arriver en tableau si le client répète le paramètre. */
function localeParam(req: Request): string | null {
  const raw = req.query.locale;
  if (typeof raw === 'string' && raw.length > 0) return raw;
  return null;
}

/* ========================================================================= *
 * SCHÉMAS
 * ========================================================================= */

const progressSchema = z.object({
  status: z.enum(['seen', 'completed']),
}).strict();

const quizAttemptSchema = z.object({
  answers: z.array(z.object({
    questionKey: z.string().min(1),
    selectedIndex: z.number().int().min(-1),
  }).strict()).min(1),
}).strict();

const openAnswerSchema = z.object({
  text: z.string().min(1).optional(),
  /** Alias accepté : certains clients nomment le champ `answer`. */
  answer: z.string().min(1).optional(),
}).strict().refine(
  (value) => value.text !== undefined || value.answer !== undefined,
  { message: 'text est obligatoire', path: ['text'] },
);

const decisionSchema = z.object({
  selectedIndex: z.number().int().min(0),
  justification: z.string().min(1),
}).strict();

const simulationSchema = z.object({
  trace: z.string().min(1),
}).strict();

const examAttemptSchema = z.object({
  mcq: z.array(z.object({
    questionKey: z.string().min(1),
    selectedIndex: z.number().int().min(-1),
  }).strict()).optional(),
  decisions: z.array(z.object({
    questionKey: z.string().min(1),
    selectedIndex: z.number().int().min(-1),
    justification: z.string().optional(),
  }).strict()).optional(),
  openAnswers: z.array(z.object({
    key: z.string().min(1),
    text: z.string().min(1),
  }).strict()).optional(),
  simulations: z.array(z.object({
    key: z.string().min(1),
    trace: z.string().min(1),
  }).strict()).optional(),
}).strict();

const reviewDecisionSchema = z.object({
  decision: z.enum(['approve', 'reject']),
  notes: z.string().max(4000).optional(),
}).strict();

const gradeSchema = z.object({
  points: z.number().min(0).optional(),
  /** Alias accepté : la note peut être nommée `score` par un client existant. */
  score: z.number().min(0).optional(),
  feedback: z.string().max(8000).optional(),
  rubric: z.record(z.number()).optional(),
  /** Dérogation explicite pour renoter une tentative déjà notée. */
  force: z.boolean().optional(),
}).strict().refine(
  (value) => value.points !== undefined || value.score !== undefined,
  { message: 'points (ou score) est obligatoire', path: ['points'] },
);

const publicationSchema = z.object({
  programId: z.number().int().positive(),
  confirm: z.boolean(),
  reason: z.string().min(3).max(2000),
}).strict();

const unpublishSchema = z.object({
  reason: z.string().max(2000).optional(),
}).strict();

const marketApprovalSchema = z.object({
  locale: z.enum(['fr-FR', 'fr-CH', 'de-DE']),
  status: z.enum(['needs_review', 'approved', 'rejected']),
  evidence: z.string().max(4000).optional(),
  notes: z.string().max(4000).optional(),
}).strict();

const agentApprovalSchema = z.object({
  programId: z.number().int().positive(),
  notes: z.string().max(2000).optional(),
}).strict();

const languageSchema = z.object({
  locale: z.enum(['fr-FR', 'fr-CH', 'de-DE']),
  status: z.enum(['pending', 'qualified', 'revoked']),
}).strict();

const reviewStatuses = new Set(['pending', 'approved', 'rejected']);

/* ========================================================================= *
 * ROUTEUR AGENT — /api/training/v2
 * ========================================================================= */

export const trainingV2Routes = Router();
trainingV2Routes.use(authMiddleware, requireRole('agent'));

trainingV2Routes.get('/catalog', async (req: AuthRequest, res: Response) => {
  try {
    res.json(await getAgentCatalog(req.user!.userId, { locale: localeParam(req) }));
  } catch (error) {
    sendError(res, error);
  }
});

trainingV2Routes.get('/modules/:key', async (req: AuthRequest, res: Response) => {
  try {
    const key = String(req.params.key ?? '').trim();
    if (!key) {
      notFound(res, 'Module introuvable', 'module_not_found');
      return;
    }
    res.json(await getAgentModule(req.user!.userId, key, { locale: localeParam(req) }));
  } catch (error) {
    sendError(res, error);
  }
});

trainingV2Routes.post('/lessons/:id/progress', async (req: AuthRequest, res: Response) => {
  try {
    const lessonId = parseId(req.params.id);
    if (lessonId === null) {
      notFound(res, 'Leçon introuvable', 'lesson_not_found');
      return;
    }
    const parsed = progressSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      invalidPayload(res, parsed.error);
      return;
    }
    res.json(await markLessonProgress(req.user!.userId, lessonId, parsed.data.status, {
      locale: localeParam(req),
    }));
  } catch (error) {
    sendError(res, error);
  }
});

trainingV2Routes.post('/quizzes/:id/attempt', async (req: AuthRequest, res: Response) => {
  try {
    const quizId = parseId(req.params.id);
    if (quizId === null) {
      notFound(res, 'Quiz introuvable', 'quiz_not_found');
      return;
    }
    const parsed = quizAttemptSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      invalidPayload(res, parsed.error);
      return;
    }
    res.status(201).json(await submitQuizAttempt(req.user!.userId, quizId, parsed.data.answers));
  } catch (error) {
    sendError(res, error);
  }
});

/**
 * Démarre une tentative : le serveur fige le tirage. Idempotent tant que la
 * tentative n'est ni expirée (2 h) ni soumise.
 */
trainingV2Routes.post('/quizzes/:id/start', async (req: AuthRequest, res: Response) => {
  try {
    const quizId = parseId(req.params.id);
    if (quizId === null) {
      notFound(res, 'Quiz introuvable', 'quiz_not_found');
      return;
    }
    res.status(201).json(await startQuizAttempt(req.user!.userId, quizId));
  } catch (error) {
    sendError(res, error);
  }
});

/** Soumet la tentative ouverte par `start` (appartenance et unicité vérifiées). */
trainingV2Routes.post('/attempts/:id/submit', async (req: AuthRequest, res: Response) => {
  try {
    const attemptId = parseId(req.params.id);
    if (attemptId === null) {
      notFound(res, 'Tentative introuvable', 'attempt_not_found');
      return;
    }
    const parsed = quizAttemptSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      invalidPayload(res, parsed.error);
      return;
    }
    res.json(await submitQuizAttemptById(req.user!.userId, attemptId, parsed.data.answers));
  } catch (error) {
    sendError(res, error);
  }
});

trainingV2Routes.post('/open-answers/:id/attempt', async (req: AuthRequest, res: Response) => {
  try {
    const openAnswerId = parseId(req.params.id);
    if (openAnswerId === null) {
      notFound(res, 'Question ouverte introuvable', 'open_answer_not_found');
      return;
    }
    const parsed = openAnswerSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      invalidPayload(res, parsed.error);
      return;
    }
    res.status(201).json(await submitOpenAnswerAttempt(
      req.user!.userId,
      openAnswerId,
      parsed.data.text ?? parsed.data.answer ?? '',
    ));
  } catch (error) {
    sendError(res, error);
  }
});

trainingV2Routes.post('/decision-cases/:id/attempt', async (req: AuthRequest, res: Response) => {
  try {
    const caseId = parseId(req.params.id);
    if (caseId === null) {
      notFound(res, 'Cas décisionnel introuvable', 'decision_case_not_found');
      return;
    }
    const parsed = decisionSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      invalidPayload(res, parsed.error);
      return;
    }
    res.status(201).json(await submitDecisionAttempt(req.user!.userId, caseId, parsed.data));
  } catch (error) {
    sendError(res, error);
  }
});

trainingV2Routes.post('/simulations/:id/attempt', async (req: AuthRequest, res: Response) => {
  try {
    const simulationId = parseId(req.params.id);
    if (simulationId === null) {
      notFound(res, 'Simulation introuvable', 'simulation_not_found');
      return;
    }
    const parsed = simulationSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      invalidPayload(res, parsed.error);
      return;
    }
    res.status(201).json(await submitSimulationAttempt(req.user!.userId, simulationId, parsed.data.trace));
  } catch (error) {
    sendError(res, error);
  }
});

trainingV2Routes.get('/exams/:variantId', async (req: AuthRequest, res: Response) => {
  try {
    const variantId = parseId(req.params.variantId);
    if (variantId === null) {
      notFound(res, 'Examen introuvable', 'exam_not_found');
      return;
    }
    res.json(await getAgentExam(req.user!.userId, variantId));
  } catch (error) {
    sendError(res, error);
  }
});

/** Démarre l'épreuve : composition complète, sans aucun corrigé. */
trainingV2Routes.post('/exams/:variantId/start', async (req: AuthRequest, res: Response) => {
  try {
    const variantId = parseId(req.params.variantId);
    if (variantId === null) {
      notFound(res, 'Examen introuvable', 'exam_not_found');
      return;
    }
    res.status(201).json(await startExamAttempt(req.user!.userId, variantId));
  } catch (error) {
    sendError(res, error);
  }
});

trainingV2Routes.post('/exam-attempts/:id/submit', async (req: AuthRequest, res: Response) => {
  try {
    const attemptId = parseId(req.params.id);
    if (attemptId === null) {
      notFound(res, 'Tentative introuvable', 'attempt_not_found');
      return;
    }
    const parsed = examAttemptSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      invalidPayload(res, parsed.error);
      return;
    }
    res.json(await submitExamAttemptById(req.user!.userId, attemptId, parsed.data));
  } catch (error) {
    sendError(res, error);
  }
});

trainingV2Routes.post('/exams/:variantId/attempt', async (req: AuthRequest, res: Response) => {
  try {
    const variantId = parseId(req.params.variantId);
    if (variantId === null) {
      notFound(res, 'Examen introuvable', 'exam_not_found');
      return;
    }
    const parsed = examAttemptSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      invalidPayload(res, parsed.error);
      return;
    }
    res.status(201).json(await submitExamAttempt(req.user!.userId, variantId, parsed.data));
  } catch (error) {
    sendError(res, error);
  }
});

trainingV2Routes.get('/me', async (req: AuthRequest, res: Response) => {
  try {
    res.json(await getAgentMe(req.user!.userId, { locale: localeParam(req) }));
  } catch (error) {
    sendError(res, error);
  }
});

/* ========================================================================= *
 * ROUTEUR ADMIN — /api/admin/training/v2
 * ========================================================================= */

export const adminTrainingV2Routes = Router();
adminTrainingV2Routes.use(authMiddleware, requireAdmin);

/**
 * GET /console — UN SEUL appel pour toute la console Formation V2.
 *
 * La page chargeait huit ressources en parallèle (programmes, revue complète,
 * revue filtrée, stats, agents bloqués, publications, marchés, tentatives à
 * noter). Chaque requête consommait le quota global et la moindre panne de ce
 * quota affichait huit cartes « Trop de requêtes ».
 *
 * Ici les lectures restent indépendantes : `Promise.allSettled` renvoie une
 * section `null` et renseigne `errors.<section>` si elle échoue, sans faire
 * tomber les sept autres. Les routes unitaires restent en place pour les
 * actions et la compatibilité.
 */
adminTrainingV2Routes.get('/console', async (req: AuthRequest, res: Response) => {
  const raw = req.query.reviewStatus;
  if (raw !== undefined && (typeof raw !== 'string' || !reviewStatuses.has(raw))) {
    res.status(400).json({ error: 'Statut de revue invalide', code: 'invalid_status' });
    return;
  }
  const reviewStatus = (raw as 'pending' | 'approved' | 'rejected' | undefined) ?? 'pending';

  const [programs, reviewAll, review, stats, overview, publications, markets, pending] =
    await Promise.allSettled([
      listAdminPrograms(),
      listReviewQueue(),
      listReviewQueue(reviewStatus),
      getAdminStats(),
      getAdminOverview(),
      listAdminPublications(),
      listMarketApprovals(),
      listPendingManualAttempts(),
    ]);

  const errors: Record<string, string> = {};
  const section = <T>(result: PromiseSettledResult<T>, key: string): T | null => {
    if (result.status === 'fulfilled') return result.value;
    errors[key] = result.reason instanceof TrainingV2Error
      ? result.reason.message
      : 'Erreur serveur';
    if (!(result.reason instanceof TrainingV2Error)) {
      console.error(`[training-v2] console ${key}:`, result.reason);
    }
    return null;
  };

  res.json({
    programs: section(programs, 'programs'),
    reviewAll: section(reviewAll, 'reviewAll'),
    review: section(review, 'review'),
    stats: section(stats, 'stats'),
    overview: section(overview, 'overview'),
    publications: section(publications, 'publications'),
    markets: section(markets, 'markets'),
    pendingAttempts: section(pending, 'pendingAttempts'),
    errors,
    reviewStatus,
    generatedAt: new Date().toISOString(),
  });
});

adminTrainingV2Routes.get('/programs', async (_req: AuthRequest, res: Response) => {
  try {
    res.json({ programs: await listAdminPrograms() });
  } catch (error) {
    sendError(res, error);
  }
});

adminTrainingV2Routes.get('/programs/:id', async (req: AuthRequest, res: Response) => {
  try {
    const programId = parseId(req.params.id);
    if (programId === null) {
      notFound(res, 'Programme introuvable', 'program_not_found');
      return;
    }
    res.json(await getAdminProgramDetail(programId));
  } catch (error) {
    sendError(res, error);
  }
});

/**
 * GET /publications/impact?programId= — APERÇU AVANT CONFIRMATION.
 *
 * Répond `{ locale, agentsAffected }` : nombre d'agents distincts dont la N1
 * active sera révoquée par la publication. Lecture seule, aucun effet de bord.
 * La règle de révocation est ciblée par locale (voir `publishProgram`).
 */
adminTrainingV2Routes.get('/publications/impact', async (req: AuthRequest, res: Response) => {
  try {
    const programId = parseId(req.query.programId);
    if (programId === null) {
      res.status(400).json({
        error: 'programId est obligatoire',
        code: 'invalid_program_id',
      });
      return;
    }
    res.json(await getPublicationImpact(programId));
  } catch (error) {
    sendError(res, error);
  }
});

adminTrainingV2Routes.get('/publications', async (_req: AuthRequest, res: Response) => {
  try {
    res.json({ items: await listAdminPublications() });
  } catch (error) {
    sendError(res, error);
  }
});

adminTrainingV2Routes.get('/attempts/pending', async (req: AuthRequest, res: Response) => {
  try {
    const raw = req.query.type;
    if (raw !== undefined && raw !== 'open' && raw !== 'simulation') {
      res.status(400).json({
        error: 'Type de tentative invalide',
        code: 'invalid_attempt_type',
      });
      return;
    }
    const type = raw === 'open' || raw === 'simulation' ? raw : undefined;
    res.json({ items: await listPendingManualAttempts(type) });
  } catch (error) {
    sendError(res, error);
  }
});

adminTrainingV2Routes.get('/markets', async (_req: AuthRequest, res: Response) => {
  try {
    res.json({ items: await listMarketApprovals() });
  } catch (error) {
    sendError(res, error);
  }
});

adminTrainingV2Routes.get('/review', async (req: AuthRequest, res: Response) => {
  try {
    const raw = req.query.status;
    if (raw !== undefined && (typeof raw !== 'string' || !reviewStatuses.has(raw))) {
      res.status(400).json({ error: 'Statut de revue invalide', code: 'invalid_status' });
      return;
    }
    res.json({ items: await listReviewQueue(raw) });
  } catch (error) {
    sendError(res, error);
  }
});

adminTrainingV2Routes.post('/review/:id/decision', async (req: AuthRequest, res: Response) => {
  try {
    const reviewId = parseId(req.params.id);
    if (reviewId === null) {
      notFound(res, 'Entrée de revue introuvable', 'review_not_found');
      return;
    }
    const parsed = reviewDecisionSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      invalidPayload(res, parsed.error);
      return;
    }
    res.json(await decideReview({
      reviewId,
      decision: parsed.data.decision,
      notes: parsed.data.notes ?? null,
      adminId: req.user!.userId,
    }));
  } catch (error) {
    sendError(res, error);
  }
});

adminTrainingV2Routes.post('/attempts/:id/grade', async (req: AuthRequest, res: Response) => {
  try {
    const attemptId = parseId(req.params.id);
    if (attemptId === null) {
      notFound(res, 'Tentative introuvable', 'attempt_not_found');
      return;
    }
    const parsed = gradeSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      invalidPayload(res, parsed.error);
      return;
    }
    res.json(await gradeAttempt({
      attemptId,
      points: parsed.data.points ?? parsed.data.score ?? 0,
      feedback: parsed.data.feedback ?? null,
      rubric: parsed.data.rubric ?? {},
      adminId: req.user!.userId,
      force: parsed.data.force ?? false,
    }));
  } catch (error) {
    sendError(res, error);
  }
});

adminTrainingV2Routes.post('/publications', async (req: AuthRequest, res: Response) => {
  try {
    const parsed = publicationSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      if (!parsed.error.issues.some((issue) => issue.path[0] === 'confirm')) {
        invalidPayload(res, parsed.error);
        return;
      }
      res.status(400).json({
        error: 'Publication refusée : confirm=true est obligatoire',
        code: 'confirm_required',
      });
      return;
    }
    res.status(201).json(await publishProgram({
      programId: parsed.data.programId,
      confirm: parsed.data.confirm,
      reason: parsed.data.reason,
      adminId: req.user!.userId,
    }));
  } catch (error) {
    sendError(res, error);
  }
});

adminTrainingV2Routes.post('/publications/:id/unpublish', async (req: AuthRequest, res: Response) => {
  try {
    const publicationId = parseId(req.params.id);
    if (publicationId === null) {
      notFound(res, 'Publication introuvable', 'publication_not_found');
      return;
    }
    const parsed = unpublishSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      invalidPayload(res, parsed.error);
      return;
    }
    res.json(await unpublishPublication({
      publicationId,
      adminId: req.user!.userId,
      reason: parsed.data.reason ?? null,
    }));
  } catch (error) {
    sendError(res, error);
  }
});

adminTrainingV2Routes.post('/markets/:market/approval', async (req: AuthRequest, res: Response) => {
  try {
    const market = String(req.params.market ?? '').toUpperCase();
    if (!['CH', 'FR', 'DE'].includes(market)) {
      res.status(400).json({ error: 'Marché invalide', code: 'invalid_market' });
      return;
    }
    const parsed = marketApprovalSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      invalidPayload(res, parsed.error);
      return;
    }
    res.json(await upsertMarketApproval({
      market,
      locale: parsed.data.locale,
      status: parsed.data.status,
      evidence: parsed.data.evidence ?? null,
      notes: parsed.data.notes ?? null,
      adminId: req.user!.userId,
    }));
  } catch (error) {
    sendError(res, error);
  }
});

adminTrainingV2Routes.get('/stats', async (_req: AuthRequest, res: Response) => {
  try {
    res.json(await getAdminStats());
  } catch (error) {
    sendError(res, error);
  }
});

/* ========================================================================= *
 * ROUTEUR MANAGER — /api/manager/training
 * ========================================================================= */

export const managerTrainingV2Routes = Router();
managerTrainingV2Routes.use(authMiddleware, requireManager);

managerTrainingV2Routes.get('/agents', async (req: AuthRequest, res: Response) => {
  try {
    res.json(await getManagerTrainingAgents(req.user!.userId));
  } catch (error) {
    sendError(res, error);
  }
});

managerTrainingV2Routes.post('/agents/:id/approval', async (req: AuthRequest, res: Response) => {
  try {
    const agentId = parseId(req.params.id);
    if (agentId === null) {
      notFound(res, 'Agent introuvable', 'agent_not_found');
      return;
    }
    const parsed = agentApprovalSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      invalidPayload(res, parsed.error);
      return;
    }
    res.status(201).json(await approveAgentTraining({
      managerId: req.user!.userId,
      agentId,
      programId: parsed.data.programId,
      notes: parsed.data.notes ?? null,
    }));
  } catch (error) {
    sendError(res, error);
  }
});

managerTrainingV2Routes.post('/agents/:id/language', async (req: AuthRequest, res: Response) => {
  try {
    const agentId = parseId(req.params.id);
    if (agentId === null) {
      notFound(res, 'Agent introuvable', 'agent_not_found');
      return;
    }
    const parsed = languageSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      invalidPayload(res, parsed.error);
      return;
    }
    res.json(await qualifyAgentLanguage({
      managerId: req.user!.userId,
      agentId,
      locale: parsed.data.locale,
      status: parsed.data.status,
    }));
  } catch (error) {
    sendError(res, error);
  }
});

export default trainingV2Routes;
