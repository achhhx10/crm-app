import { Router, type Response } from 'express';
import { z } from 'zod';
import {
  PaymentError,
  computePaymentTotals,
  createPayment,
  getPayment,
  getPaymentBalances,
  listPayableDeals,
  listPayments,
  rejectPayment,
  reversePayment,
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

const rejectSchema = z.object({
  /** Obligatoire, y compris espaces : le trim est fait dans le service. */
  reason: z.string().min(1).max(500),
});

const reverseSchema = z.object({
  reason: z.string().min(3).max(500),
});

/**
 * Période comptable : `from`/`to` acceptent un datetime ISO complet ou une
 * date `YYYY-MM-DD` (bornes de journée incluses). Aucun paramètre = toutes
 * les lignes, mais l'UI affiche toujours la période explicitement.
 */
function parsePeriod(req: AuthRequest): { from: Date | null; to: Date | null } {
  const rawFrom = req.query.from;
  const rawTo = req.query.to;
  if (rawFrom !== undefined && typeof rawFrom !== 'string') {
    throw new PaymentError(400, 'invalid_payment_period', 'Paramètre de période invalide');
  }
  if (rawTo !== undefined && typeof rawTo !== 'string') {
    throw new PaymentError(400, 'invalid_payment_period', 'Paramètre de période invalide');
  }
  const parse = (raw: string | undefined, boundary: 'start' | 'end'): Date | null => {
    if (!raw) return null;
    const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(raw);
    const value = dateOnly
      ? `${raw}T${boundary === 'start' ? '00:00:00.000' : '23:59:59.999'}Z`
      : raw;
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) {
      throw new PaymentError(400, 'invalid_payment_period', 'Paramètre de période invalide');
    }
    return date;
  };
  const from = parse(rawFrom, 'start');
  const to = parse(rawTo, 'end');
  if (from && to && from.getTime() > to.getTime()) {
    throw new PaymentError(400, 'invalid_payment_period', 'La date de début dépasse la date de fin');
  }
  return { from, to };
}

router.get('/deals', async (_req: AuthRequest, res: Response) => {
  try {
    res.json({ deals: await listPayableDeals() });
  } catch (error) {
    sendError(res, error);
  }
});

router.get('/balances', async (_req: AuthRequest, res: Response) => {
  try {
    res.json({ balances: await getPaymentBalances() });
  } catch (error) {
    sendError(res, error);
  }
});

router.get('/', async (req: AuthRequest, res: Response) => {
  try {
    const period = parsePeriod(req);
    const rows = await listPayments(period);
    res.json({
      payments: rows,
      totals: computePaymentTotals(rows),
      period: {
        from: period.from?.toISOString() ?? null,
        to: period.to?.toISOString() ?? null,
      },
    });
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
    const parsed = rejectSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        error: 'Le motif de rejet est obligatoire',
        code: 'rejection_reason_required',
      });
      return;
    }
    const updated = await rejectPayment(id, req.user!.userId, parsed.data.reason);
    await audit({
      entity: 'payment',
      entityId: id,
      action: 'reject',
      actorUserId: req.user!.userId,
      before: { status: before.status, rejectionReason: before.rejectionReason },
      after: { status: updated.status, rejectionReason: updated.rejectionReason },
    });
    res.json({ payment: updated });
  } catch (error) {
    sendError(res, error);
  }
});

router.post('/:id/reverse', async (req: AuthRequest, res: Response) => {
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
    const parsed = reverseSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        error: 'Le motif de contre-passation est obligatoire (3 caractères minimum)',
        code: 'reversal_reason_required',
      });
      return;
    }
    const created = await reversePayment(id, req.user!.userId, parsed.data.reason);
    await audit({
      entity: 'payment',
      entityId: created.id,
      action: 'reverse',
      actorUserId: req.user!.userId,
      before: { originalPaymentId: id, status: before.status, amount: before.amount },
      after: { reversalPaymentId: created.id, amount: created.amount, reason: parsed.data.reason.trim() },
    });
    res.status(201).json({ payment: created });
  } catch (error) {
    sendError(res, error);
  }
});

export default router;
