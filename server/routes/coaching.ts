import { Router, type Response } from 'express';
import { z } from 'zod';
import { authMiddleware, requireAdmin, type AuthRequest } from '../middleware/auth.js';
import { parseId } from '../utils/paramId.js';
import {
  CoachingError,
  getReview,
  getSummary,
  listRecentCalls,
  listReviews,
  resolveCoachingPeriod,
  updateReview,
  upsertReview,
  type CoachingActor,
  type ReviewStatus,
} from '../services/coaching.js';

/**
 * API COACHING 1.0 — revue des appels.
 *
 *   GET  /api/coaching/calls          → appels récents + revue éventuelle (admin)
 *   GET  /api/coaching/reviews        → revues (admin : toutes ; agent : les siennes publiées)
 *   GET  /api/coaching/summary        → compteurs admin ou agent
 *   GET  /api/coaching/reviews/:id    → une revue (droits vérifiés dans le service)
 *   POST /api/coaching/reviews        → créer/mettre à jour la revue d'un appel (admin)
 *   PUT  /api/coaching/reviews/:id    → modifier / publier (admin)
 *
 * `globalApiAuth` protège déjà /api ; ce routeur repose `authMiddleware` pour
 * rester sûr même monté dans un autre contexte (tests, futur mobile). L'acteur
 * est TOUJOURS `req.user`, jamais un identifiant fourni par le client.
 */
const router = Router();
router.use(authMiddleware);

function actorOf(req: AuthRequest): CoachingActor {
  return { userId: req.user!.userId, role: req.user!.role };
}

function sendError(res: Response, error: unknown): void {
  if (error instanceof CoachingError) {
    res.status(error.status).json({ error: error.message, code: error.code });
    return;
  }
  console.error('[coaching] erreur inattendue:', error);
  res.status(500).json({ error: 'Erreur serveur' });
}

/** Enveloppe une route async : aucune rejection non gérée ne tue le process. */
function handle(fn: (req: AuthRequest, res: Response) => Promise<void>) {
  return (req: AuthRequest, res: Response): void => {
    void fn(req, res).catch((error) => sendError(res, error));
  };
}

function periodOf(req: AuthRequest): ReturnType<typeof resolveCoachingPeriod> {
  return resolveCoachingPeriod(req.query as Record<string, unknown>);
}

const statusSchema = z.enum(['draft', 'published']);

const reviewsQuerySchema = z.object({
  from: z.string().optional(),
  to: z.string().optional(),
  agentId: z.coerce.number().int().positive().optional(),
  status: statusSchema.optional(),
});

const callsQuerySchema = z.object({
  from: z.string().optional(),
  to: z.string().optional(),
  agentId: z.coerce.number().int().positive().optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});

const reviewCreateSchema = z
  .object({
    callId: z.number().int().positive('callId doit être un entier positif'),
    score: z.number().int().min(1, 'La note doit être comprise entre 1 et 5').max(5, 'La note doit être comprise entre 1 et 5'),
    strengths: z.string().trim().max(2000, 'Les points forts dépassent 2000 caractères').nullish(),
    improvements: z.string().trim().max(2000, "Les axes d'amélioration dépassent 2000 caractères").nullish(),
    tags: z
      .array(z.string().trim().min(1).max(40, 'Un tag dépasse 40 caractères'))
      .max(10, '10 tags maximum')
      .optional(),
    publish: z.boolean().optional(),
  })
  .strict();

const reviewUpdateSchema = z
  .object({
    score: z.number().int().min(1, 'La note doit être comprise entre 1 et 5').max(5, 'La note doit être comprise entre 1 et 5').optional(),
    strengths: z.string().trim().max(2000, 'Les points forts dépassent 2000 caractères').nullish(),
    improvements: z.string().trim().max(2000, "Les axes d'amélioration dépassent 2000 caractères").nullish(),
    tags: z
      .array(z.string().trim().min(1).max(40, 'Un tag dépasse 40 caractères'))
      .max(10, '10 tags maximum')
      .optional(),
    publish: z.boolean().optional(),
  })
  .strict()
  .refine(
    (value) =>
      value.score !== undefined
      || value.strengths !== undefined
      || value.improvements !== undefined
      || value.tags !== undefined
      || value.publish !== undefined,
    { message: 'Aucun champ à mettre à jour' },
  );

function badRequest(res: Response, error: z.ZodError): void {
  res.status(400).json({
    error: error.errors.map((issue) => issue.message).join(', '),
    code: 'invalid_payload',
  });
}

router.get(
  '/calls',
  requireAdmin,
  handle(async (req, res) => {
    const parsed = callsQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      badRequest(res, parsed.error);
      return;
    }
    const period = periodOf(req);
    if (!period.ok) {
      res.status(400).json({ error: period.error });
      return;
    }
    res.json(
      await listRecentCalls({
        from: period.from,
        to: period.to,
        agentId: parsed.data.agentId ?? null,
        limit: parsed.data.limit ?? 30,
      }),
    );
  }),
);

router.get(
  '/reviews',
  handle(async (req, res) => {
    const parsed = reviewsQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      badRequest(res, parsed.error);
      return;
    }
    const period = periodOf(req);
    if (!period.ok) {
      res.status(400).json({ error: period.error });
      return;
    }
    res.json(
      await listReviews({
        actor: actorOf(req),
        from: period.from,
        to: period.to,
        agentId: parsed.data.agentId ?? null,
        status: (parsed.data.status as ReviewStatus | undefined) ?? null,
      }),
    );
  }),
);

router.get(
  '/summary',
  handle(async (req, res) => {
    const period = periodOf(req);
    if (!period.ok) {
      res.status(400).json({ error: period.error });
      return;
    }
    res.json(await getSummary(actorOf(req), period.from, period.to));
  }),
);

router.get(
  '/reviews/:id',
  handle(async (req, res) => {
    const id = parseId(req.params.id);
    if (!id) {
      res.status(400).json({ error: 'Identifiant de revue invalide', code: 'invalid_review_id' });
      return;
    }
    res.json(await getReview(actorOf(req), id));
  }),
);

router.post(
  '/reviews',
  requireAdmin,
  handle(async (req, res) => {
    const parsed = reviewCreateSchema.safeParse(req.body);
    if (!parsed.success) {
      badRequest(res, parsed.error);
      return;
    }
    const review = await upsertReview(actorOf(req), parsed.data);
    res.status(201).json(review);
  }),
);

router.put(
  '/reviews/:id',
  requireAdmin,
  handle(async (req, res) => {
    const id = parseId(req.params.id);
    if (!id) {
      res.status(400).json({ error: 'Identifiant de revue invalide', code: 'invalid_review_id' });
      return;
    }
    const parsed = reviewUpdateSchema.safeParse(req.body);
    if (!parsed.success) {
      badRequest(res, parsed.error);
      return;
    }
    res.json(await updateReview(actorOf(req), id, parsed.data));
  }),
);

export default router;
