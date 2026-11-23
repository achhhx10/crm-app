import { Router, type NextFunction, type Request, type Response } from 'express';
import { and, desc, eq, inArray, isNull } from 'drizzle-orm';
import { db } from '../db/index.js';
import { leaveRequests, users } from '../db/schema.js';
import { authMiddleware, requireManagerOrAdmin, requireRole, type AuthRequest } from '../middleware/auth.js';
import {
  cancelLeave,
  createPortfolioBatch,
  decideLeave,
  getPortfolioOverview,
  getPortfolioSummary,
  getQualityDistribution,
  listAssignmentBatches,
  PORTFOLIO_RULES,
  requestLeave,
} from '../services/portfolio.js';
import { getManagerScope } from '../services/manager.js';

/**
 * ROUTES PORTEFEUILLE — lecture pour l'agent, pilotage pour le manager et
 * l'admin, décisions de congé pour l'encadrement.
 *
 * Express 4 n'attrape pas les rejets des handlers async : sans ce `handle`,
 * une erreur SQL remonte en `unhandledRejection` et le processus s'arrête
 * (le garde-fou de `server/index.ts` fait `process.exit(1)`). Toute route de
 * ce module passe donc par le wrapper, qui traduit `err.status` en réponse
 * métier et délègue le reste au gestionnaire global.
 */

type Handler = (req: AuthRequest, res: Response, next: NextFunction) => Promise<unknown>;

const handle = (fn: Handler) => (req: Request, res: Response, next: NextFunction): void => {
  Promise.resolve(fn(req as AuthRequest, res, next)).catch((err: unknown) => {
    const status = Number((err as { status?: number })?.status) || 500;
    if (status >= 500) {
      next(err);
      return;
    }
    res.status(status).json({ error: (err as Error)?.message || 'Requête invalide' });
  });
};

const router = Router();
router.use(authMiddleware);

function badRequest(message: string): never {
  throw Object.assign(new Error(message), { status: 400 });
}

async function scopeUserIds(req: AuthRequest): Promise<number[]> {
  if (req.user!.role === 'admin') {
    const rows = await db
      .select({ id: users.id })
      .from(users)
      .where(inArray(users.role, ['agent', 'demarcheur', 'manager']));
    return rows.map((row) => row.id);
  }
  const scope = await getManagerScope(req.user!.userId);
  return scope.agentIds;
}

/** GET /api/portfolio/me — le lot, la couverture, la semaine, le congé. */
router.get(
  '/me',
  handle(async (req, res) => {
    const summary = await getPortfolioSummary(req.user!.userId);
    res.json({ ...summary, rules: PORTFOLIO_RULES });
  }),
);

/** GET /api/portfolio/overview — manager : son périmètre ; admin : tous. */
router.get(
  '/overview',
  requireManagerOrAdmin,
  handle(async (req, res) => {
    const ids = await scopeUserIds(req);
    const overview = await getPortfolioOverview(ids);
    res.json({ agents: overview, rules: PORTFOLIO_RULES });
  }),
);

/** POST /api/portfolio/batches — création d'un lot daté (admin uniquement). */
router.post(
  '/batches',
  requireRole('admin'),
  handle(async (req, res) => {
    const body = req.body as {
      targetUserId?: number;
      contactIds?: number[];
      filters?: Record<string, unknown>;
      dueInDays?: number;
      note?: string;
      limit?: number;
    };

    const targetUserId = Number(body.targetUserId);
    if (!Number.isInteger(targetUserId) || targetUserId <= 0) badRequest('Agent cible invalide');

    if (!Array.isArray(body.contactIds) || body.contactIds.length === 0) {
      if (!body.filters) badRequest('Indiquez des prospects ou des filtres');
    }

    const dueInDays = Number(body.dueInDays ?? PORTFOLIO_RULES.batchDays);
    if (!Number.isFinite(dueInDays) || dueInDays < 1 || dueInDays > 180) {
      badRequest('Échéance invalide (1 à 180 jours)');
    }

    const result = await createPortfolioBatch({
      actorId: req.user!.userId,
      targetUserId,
      contactIds: body.contactIds,
      filters: body.filters as never,
      dueInDays,
      note: body.note,
      limit: body.limit,
    });

    res.status(201).json(result);
  }),
);

/**
 * GET /api/portfolio/batches — historique des lots (admin).
 *
 * Le journal existait en base depuis le début (`kind`, `due_at`, `note`,
 * `closed_at`, `undone_at`) sans qu'aucune surface ne le lise. Cette route
 * donne à l'admin la mémoire de ses attributions et des retours automatiques.
 */
router.get(
  '/batches',
  requireRole('admin'),
  handle(async (req, res) => {
    const limite = Number(req.query.limit ?? 50);
    res.json({ batches: await listAssignmentBatches(Number.isFinite(limite) ? limite : 50) });
  }),
);

/** GET /api/portfolio/stats — R6 en observation, aucun déclenchement. */
router.get(
  '/stats',
  requireRole('admin'),
  handle(async (_req, res) => {
    res.json(await getQualityDistribution());
  }),
);

/**
 * GET /api/portfolio/leaves — agent : les siennes ; manager : son périmètre ;
 * admin : toutes.
 */
router.get(
  '/leaves',
  handle(async (req, res) => {
    const role = req.user!.role;

    if (role === 'admin') {
      const rows = await db
        .select({
          id: leaveRequests.id,
          userId: leaveRequests.userId,
          userName: users.name,
          startDate: leaveRequests.startDate,
          endDate: leaveRequests.endDate,
          reason: leaveRequests.reason,
          status: leaveRequests.status,
          createdAt: leaveRequests.createdAt,
          decidedAt: leaveRequests.decidedAt,
        })
        .from(leaveRequests)
        .innerJoin(users, eq(users.id, leaveRequests.userId))
        .orderBy(desc(leaveRequests.createdAt));
      res.json({ leaves: rows });
      return;
    }

    if (role === 'manager') {
      const scope = await getManagerScope(req.user!.userId);
      const rows = scope.agentIds.length
        ? await db
            .select({
              id: leaveRequests.id,
              userId: leaveRequests.userId,
              userName: users.name,
              startDate: leaveRequests.startDate,
              endDate: leaveRequests.endDate,
              reason: leaveRequests.reason,
              status: leaveRequests.status,
              createdAt: leaveRequests.createdAt,
              decidedAt: leaveRequests.decidedAt,
            })
            .from(leaveRequests)
            .innerJoin(users, eq(users.id, leaveRequests.userId))
            .where(inArray(leaveRequests.userId, scope.agentIds))
            .orderBy(desc(leaveRequests.createdAt))
        : [];
      res.json({ leaves: rows });
      return;
    }

    const rows = await db
      .select()
      .from(leaveRequests)
      .where(eq(leaveRequests.userId, req.user!.userId))
      .orderBy(desc(leaveRequests.createdAt));
    res.json({ leaves: rows });
  }),
);

/** POST /api/portfolio/leaves — demande de congé (tout compte authentifié). */
router.post(
  '/leaves',
  handle(async (req, res) => {
    const body = req.body as { startDate?: string; endDate?: string; reason?: string };
    if (!body.startDate || !body.endDate) badRequest('Dates requises');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(body.startDate) || !/^\d{4}-\d{2}-\d{2}$/.test(body.endDate)) {
      badRequest('Format de date attendu : AAAA-MM-JJ');
    }
    if (body.endDate < body.startDate) badRequest('La date de fin doit suivre la date de début');

    const { id } = await requestLeave({
      userId: req.user!.userId,
      startDate: body.startDate,
      endDate: body.endDate,
      reason: body.reason ?? null,
    });
    res.status(201).json({ id });
  }),
);

/**
 * PATCH /api/portfolio/leaves/:id/decision — manager de périmètre ou admin.
 * L'admin peut trancher à tout moment, y compris à la place d'un manager
 * absent ; la décision est tracée avec son auteur.
 */
router.patch(
  '/leaves/:id/decision',
  requireManagerOrAdmin,
  handle(async (req, res) => {
    const leaveId = Number(req.params.id);
    if (!Number.isInteger(leaveId) || leaveId <= 0) badRequest('Demande invalide');

    const body = req.body as { decision?: string; note?: string };
    if (body.decision !== 'approved' && body.decision !== 'refused') {
      badRequest('Décision attendue : approved ou refused');
    }

    const [leave] = await db.select().from(leaveRequests).where(eq(leaveRequests.id, leaveId));
    if (!leave) {
      res.status(404).json({ error: 'Demande introuvable' });
      return;
    }

    if (req.user!.role === 'manager') {
      const scope = await getManagerScope(req.user!.userId);
      if (!scope.agentIds.includes(leave.userId)) {
        res.status(403).json({ error: 'Hors de votre périmètre' });
        return;
      }
    }

    res.json(
      await decideLeave({
        leaveId,
        decision: body.decision,
        actorId: req.user!.userId,
        note: body.note ?? null,
      }),
    );
  }),
);

/** POST /api/portfolio/leaves/:id/cancel — l'auteur annule sa demande en attente. */
router.post(
  '/leaves/:id/cancel',
  handle(async (req, res) => {
    const leaveId = Number(req.params.id);
    if (!Number.isInteger(leaveId) || leaveId <= 0) badRequest('Demande invalide');
    await cancelLeave(leaveId, req.user!.userId);
    res.json({ ok: true });
  }),
);

/** GET /api/portfolio/agents — cibles valides pour une attribution. */
router.get(
  '/agents',
  requireRole('admin'),
  handle(async (_req, res) => {
    const rows = await db
      .select({ id: users.id, name: users.name, email: users.email, role: users.role })
      .from(users)
      .where(and(inArray(users.role, ['agent', 'demarcheur', 'manager']), isNull(users.disabledAt)))
      .orderBy(users.name);
    res.json({ agents: rows });
  }),
);

export default router;
