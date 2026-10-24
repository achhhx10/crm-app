import { Router, type Response } from 'express';
import { z } from 'zod';
import {
  PaymentError,
  createPayment,
  getPayment,
  listPayableDeals,
  listPayments,
  rejectPayment,
  verifyPayment,
} from '../services/payments.js';
import { authMiddleware, requireRole, type AuthRequest } from '../middleware/auth.js';
import { audit } from '../utils/audit.js';
import { parseId } from '../utils/paramId.js';

/**
 * ENCAISSEMENTS — API admin (P03/D21).
 *
 * Saisie puis vérification MANUELLE. Aucune commission n'est calculée.
 * L'admin seul peut saisir et décider.
 */
const router = Router();
router.use(authMiddleware, requireRole('admin'));

function sendError(res: Response, error: unknown): void {
  if (error instanceof PaymentError) {
    res.status(error.status).json({ error: error.message, code: error.code });
    return;
  }
  console.error('[payments] erreur inattendue:', error);
  res.status(500).json({ error: 'Erreur serveur' });
}

const createSchema = z.object({
  dealId: z.number().int().positive(),
  amount: z.number().positive().max(10_000_000),
  method: z.string().max(40).optional().nullable(),
  reference: z.string().max(200).optional().nullable(),
  receivedAt: z.string().datetime().optional().nullable(),
  notes: z.string().max(2_000).optional().nullable(),
});

router.get('/deals', async (_req: AuthRequest, res: Response) => {
  try {
    res.json({ deals: await listPayableDeals() });
  } catch (error) {
    sendError(res, error);
  }
});

router.get('/', async (_req: AuthRequest, res: Response) => {
  try {
    res.json({ payments: await listPayments() });
  } catch (error) {
    sendError(res, error);
  }
});

router.post('/', async (req: AuthRequest, res: Response) => {
  try {
    const parsed = createSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        error: parsed.error.errors.map((issue) => issue.message).join(', '),
        code: 'invalid_payment',
      });
      return;
    }
    const created = await createPayment({
      dealId: parsed.data.dealId,
      amount: parsed.data.amount,
      method: parsed.data.method,
      reference: parsed.data.reference,
      receivedAt: parsed.data.receivedAt ? new Date(parsed.data.receivedAt) : null,
      notes: parsed.data.notes,
      actorId: req.user!.userId,
    });
    await audit({
      entity: 'payment',
      entityId: created.id,
      action: 'create',
      actorUserId: req.user!.userId,
      before: null,
      after: { dealId: created.dealId, amount: created.amount, status: created.status },
    });
    res.status(201).json({ payment: created });
  } catch (error) {
    sendError(res, error);
  }
});

router.post('/:id/verify', async (req: AuthRequest, res: Response) => {
  try {
    const id = parseId(req.params.id);
    if (id === null) {
      res.status(404).json({ error: 'Encaissement introuvable', code: 'payment_not_found' });
      return;
    }
    const before = await getPayment(id);
    if (!before) {
      res.status(404).json({ error: 'Encaissement introuvable', code: 'payment_not_found' });
      return;
    }
    const updated = await verifyPayment(id, req.user!.userId);
    await audit({
      entity: 'payment',
      entityId: id,
      action: 'verify',
      actorUserId: req.user!.userId,
      before: { status: before.status },
      after: { status: updated.status },
    });
    res.json({ payment: updated });
  } catch (error) {
    sendError(res, error);
  }
});

router.post('/:id/reject', async (req: AuthRequest, res: Response) => {
  try {
    const id = parseId(req.params.id);
    if (id === null) {
      res.status(404).json({ error: 'Encaissement introuvable', code: 'payment_not_found' });
      return;
    }
    const before = await getPayment(id);
    if (!before) {
      res.status(404).json({ error: 'Encaissement introuvable', code: 'payment_not_found' });
      return;
    }
    const updated = await rejectPayment(id, req.user!.userId);
    await audit({
      entity: 'payment',
      entityId: id,
      action: 'reject',
      actorUserId: req.user!.userId,
      before: { status: before.status },
      after: { status: updated.status },
    });
    res.json({ payment: updated });
  } catch (error) {
    sendError(res, error);
  }
});

export default router;
