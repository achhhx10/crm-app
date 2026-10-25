import { Router, type Response } from 'express';
import { z } from 'zod';
import {
  ManagerScopeError,
  getManagerOverview,
  grantManagerCertification,
  listManagerCalls,
  listManagerContacts,
  reassignManagerContact,
  revokeManagerCertification,
  updateManagerReview,
  upsertManagerReview,
} from '../services/manager.js';
import { TrainingError } from '../services/training.js';
import { CoachingError } from '../services/coaching.js';
import { authMiddleware, requireManager, type AuthRequest } from '../middleware/auth.js';
import { audit } from '../utils/audit.js';
import { parseId } from '../utils/paramId.js';

/**
 * ESPACE MANAGER (D15/P10) — routes strictement scopées.
 *
 * Toutes les réponses sont filtrées par département + pays. Les routes admin
 * globales restent interdites au rôle manager. Aucune route de paiement,
 * paramètre global ou production n'est exposée ici.
 */
const router = Router();
router.use(authMiddleware, requireManager);

function sendError(res: Response, error: unknown): void {
  if (
    error instanceof ManagerScopeError
    || error instanceof TrainingError
    || error instanceof CoachingError
  ) {
    res.status(error.status).json({ error: error.message, code: error.code });
    return;
  }
  console.error('[manager] erreur inattendue:', error);
  res.status(500).json({ error: 'Erreur serveur' });
}

router.get('/overview', async (req: AuthRequest, res: Response) => {
  try {
    res.json(await getManagerOverview(req.user!.userId));
  } catch (error) {
    sendError(res, error);
  }
});

router.get('/contacts', async (req: AuthRequest, res: Response) => {
  try {
    const agentId = req.query.agentId === undefined ? null : Number(req.query.agentId);
    if (req.query.agentId !== undefined && (!Number.isInteger(agentId) || (agentId ?? 0) <= 0)) {
      res.status(400).json({ error: 'agentId invalide', code: 'invalid_agent' });
      return;
    }
    const limit = req.query.limit === undefined ? undefined : Number(req.query.limit);
    const contacts = await listManagerContacts(req.user!.userId, {
      search: typeof req.query.search === 'string' ? req.query.search : undefined,
      agentId,
      limit: Number.isFinite(limit) ? limit : undefined,
    });
    res.json({ contacts });
  } catch (error) {
    sendError(res, error);
  }
});

router.post('/contacts/:id/assign', async (req: AuthRequest, res: Response) => {
  try {
    const contactId = parseId(req.params.id);
    if (contactId === null) {
      res.status(404).json({ error: 'Prospect introuvable', code: 'contact_not_found' });
      return;
    }
    const body = z.object({
      toUserId: z.number().int().positive().nullable(),
    }).safeParse(req.body ?? {});
    if (!body.success) {
      res.status(400).json({ error: 'toUserId invalide', code: 'invalid_target' });
      return;
    }
    const result = await reassignManagerContact({
      managerId: req.user!.userId,
      contactId,
      toUserId: body.data.toUserId,
    });
    await audit({
      entity: 'contact',
      entityId: contactId,
      action: 'manager_assign',
      actorUserId: req.user!.userId,
      before: { assignedTo: result.fromUserId },
      after: { assignedTo: result.toUserId },
    });
    res.json(result);
  } catch (error) {
    sendError(res, error);
  }
});

router.get('/calls', async (req: AuthRequest, res: Response) => {
  try {
    const agentId = req.query.agentId === undefined ? null : Number(req.query.agentId);
    if (req.query.agentId !== undefined && (!Number.isInteger(agentId) || (agentId ?? 0) <= 0)) {
      res.status(400).json({ error: 'agentId invalide', code: 'invalid_agent' });
      return;
    }
    const limit = req.query.limit === undefined ? undefined : Number(req.query.limit);
    res.json({
      calls: await listManagerCalls(req.user!.userId, {
        agentId,
        limit: Number.isFinite(limit) ? limit : undefined,
      }),
    });
  } catch (error) {
    sendError(res, error);
  }
});

const reviewSchema = z.object({
  callId: z.number().int().positive(),
  score: z.number().int().min(1).max(5),
  strengths: z.string().max(2_000).optional().nullable(),
  improvements: z.string().max(2_000).optional().nullable(),
  tags: z.array(z.string().trim().min(1).max(40)).max(10).optional(),
  publish: z.boolean().optional(),
});

router.post('/reviews', async (req: AuthRequest, res: Response) => {
  try {
    const parsed = reviewSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        error: parsed.error.errors.map((issue) => issue.message).join(', '),
        code: 'invalid_review',
      });
      return;
    }
    const review = await upsertManagerReview(req.user!.userId, parsed.data);
    await audit({
      entity: 'call_review',
      entityId: review.id,
      action: 'manager_upsert',
      actorUserId: req.user!.userId,
      before: null,
      after: { callId: review.callId, agentId: review.agentId, status: review.status },
    });
    res.status(201).json({ review });
  } catch (error) {
    sendError(res, error);
  }
});

const reviewUpdateSchema = reviewSchema.omit({ callId: true }).partial();

router.put('/reviews/:id', async (req: AuthRequest, res: Response) => {
  try {
    const id = parseId(req.params.id);
    if (id === null) {
      res.status(404).json({ error: 'Revue introuvable', code: 'review_not_found' });
      return;
    }
    const parsed = reviewUpdateSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        error: parsed.error.errors.map((issue) => issue.message).join(', '),
        code: 'invalid_review',
      });
      return;
    }
    const review = await updateManagerReview(req.user!.userId, id, parsed.data);
    await audit({
      entity: 'call_review',
      entityId: id,
      action: 'manager_update',
      actorUserId: req.user!.userId,
      before: null,
      after: { status: review.status, score: review.score },
    });
    res.json({ review });
  } catch (error) {
    sendError(res, error);
  }
});

const certificationSchema = z.object({
  action: z.enum(['grant', 'revoke']),
  capabilities: z.array(z.string()).optional(),
  reason: z.string().max(2_000).optional().nullable(),
});

router.post('/agents/:id/certification', async (req: AuthRequest, res: Response) => {
  try {
    const agentId = parseId(req.params.id);
    if (agentId === null) {
      res.status(404).json({ error: 'Agent introuvable', code: 'agent_not_found' });
      return;
    }
    const parsed = certificationSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        error: parsed.error.errors.map((issue) => issue.message).join(', '),
        code: 'invalid_certification',
      });
      return;
    }
    if (parsed.data.action === 'grant') {
      const certification = await grantManagerCertification(
        req.user!.userId,
        agentId,
        parsed.data.capabilities,
      );
      res.status(201).json({ action: 'grant', certification });
      return;
    }
    const reason = String(parsed.data.reason ?? '').trim();
    if (reason.length < 3) {
      res.status(400).json({ error: 'Un motif de révocation est obligatoire', code: 'reason_required' });
      return;
    }
    const certification = await revokeManagerCertification(req.user!.userId, agentId, reason);
    res.json({ action: 'revoke', certification });
  } catch (error) {
    sendError(res, error);
  }
});

export default router;
