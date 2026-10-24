import { Router, type Response } from 'express';
import { z } from 'zod';
import {
  PRODUCTION_STATUSES,
  ProductionError,
  createProductionCase,
  getProductionCase,
  listEligibleSignedDeals,
  listProductionCases,
  transitionProductionCase,
} from '../services/production.js';
import { authMiddleware, requireRole, type AuthRequest } from '../middleware/auth.js';
import { audit } from '../utils/audit.js';
import { parseId } from '../utils/paramId.js';

/**
 * PRODUCTION / APRÈS-VENTE — API admin (D20/P07).
 *
 * Workflow linéaire : a_faire → en_cours → livre → maintenance.
 * Chaque transition est une validation admin auditée.
 */
const router = Router();
router.use(authMiddleware, requireRole('admin'));

function sendError(res: Response, error: unknown): void {
  if (error instanceof ProductionError) {
    res.status(error.status).json({ error: error.message, code: error.code });
    return;
  }
  console.error('[production] erreur inattendue:', error);
  res.status(500).json({ error: 'Erreur serveur' });
}

const createSchema = z.object({
  dealId: z.number().int().positive(),
  note: z.string().max(4_000).optional().nullable(),
});

const transitionSchema = z.object({
  toStatus: z.enum(PRODUCTION_STATUSES),
  note: z.string().max(4_000).optional().nullable(),
});

router.get('/cases', async (_req: AuthRequest, res: Response) => {
  try {
    res.json({ cases: await listProductionCases() });
  } catch (error) {
    sendError(res, error);
  }
});

router.get('/eligible-deals', async (_req: AuthRequest, res: Response) => {
  try {
    res.json({ deals: await listEligibleSignedDeals() });
  } catch (error) {
    sendError(res, error);
  }
});

router.get('/cases/:id', async (req: AuthRequest, res: Response) => {
  try {
    const id = parseId(req.params.id);
    if (id === null) {
      res.status(404).json({ error: 'Dossier introuvable', code: 'production_case_not_found' });
      return;
    }
    const detail = await getProductionCase(id);
    if (!detail) {
      res.status(404).json({ error: 'Dossier introuvable', code: 'production_case_not_found' });
      return;
    }
    res.json({ case: detail });
  } catch (error) {
    sendError(res, error);
  }
});

router.post('/cases', async (req: AuthRequest, res: Response) => {
  try {
    const parsed = createSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        error: parsed.error.errors.map((issue) => issue.message).join(', '),
        code: 'invalid_production_case',
      });
      return;
    }
    const created = await createProductionCase({
      dealId: parsed.data.dealId,
      actorId: req.user!.userId,
      note: parsed.data.note,
    });
    await audit({
      entity: 'production_case',
      entityId: created.id,
      action: 'create',
      actorUserId: req.user!.userId,
      before: null,
      after: {
        dealId: created.dealId,
        dealLabel: created.dealLabel,
        dealAmount: created.dealAmount,
        status: created.status,
      },
    });
    res.status(201).json({ case: created });
  } catch (error) {
    sendError(res, error);
  }
});

router.post('/cases/:id/transition', async (req: AuthRequest, res: Response) => {
  try {
    const id = parseId(req.params.id);
    if (id === null) {
      res.status(404).json({ error: 'Dossier introuvable', code: 'production_case_not_found' });
      return;
    }
    const parsed = transitionSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        error: parsed.error.errors.map((issue) => issue.message).join(', '),
        code: 'invalid_transition',
      });
      return;
    }
    const before = await getProductionCase(id);
    if (!before) {
      res.status(404).json({ error: 'Dossier introuvable', code: 'production_case_not_found' });
      return;
    }
    const updated = await transitionProductionCase({
      caseId: id,
      toStatus: parsed.data.toStatus,
      actorId: req.user!.userId,
      note: parsed.data.note,
    });
    await audit({
      entity: 'production_case',
      entityId: id,
      action: 'transition',
      actorUserId: req.user!.userId,
      before: { status: before.status },
      after: { status: updated.status, note: parsed.data.note ?? null },
    });
    res.json({ case: updated });
  } catch (error) {
    sendError(res, error);
  }
});

export default router;
