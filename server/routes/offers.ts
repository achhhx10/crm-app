import { Router, type Response } from 'express';
import { z } from 'zod';
import { eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import { offers } from '../db/schema.js';
import { authMiddleware, requireRole, type AuthRequest } from '../middleware/auth.js';
import { audit } from '../utils/audit.js';
import { parseId } from '../utils/paramId.js';

/**
 * CATALOGUE D'OFFRES (P06).
 *
 * Lecture : tout utilisateur authentifié, offres actives uniquement.
 * Écriture : admin seul. On ne supprime pas une offre référencée ; `active`
 * la retire du sélecteur sans casser les devis existants.
 */
const router = Router();
router.use(authMiddleware);

const offerSchema = z.object({
  name: z.string().trim().min(1).max(200),
  description: z.string().max(2_000).optional().nullable(),
  unitPrice: z.number().min(0).max(10_000_000),
  active: z.boolean().optional(),
});

function sendError(res: Response, error: unknown): void {
  if (error && typeof error === 'object' && 'code' in error && (error as any).code === '23505') {
    res.status(409).json({ error: 'Une offre porte déjà ce nom', code: 'offer_name_taken' });
    return;
  }
  console.error('[offers] erreur inattendue:', error);
  res.status(500).json({ error: 'Erreur serveur' });
}

router.get('/', async (req: AuthRequest, res: Response) => {
  try {
    const includeInactive = req.user?.role === 'admin' && req.query.includeInactive === '1';
    const rows = includeInactive
      ? await db.select().from(offers).orderBy(offers.name)
      : await db.select().from(offers).where(eq(offers.active, true)).orderBy(offers.name);
    res.json({ offers: rows });
  } catch (error) {
    sendError(res, error);
  }
});

router.post('/', requireRole('admin'), async (req: AuthRequest, res: Response) => {
  try {
    const parsed = offerSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.errors.map((e) => e.message).join(', '), code: 'invalid_offer' });
      return;
    }
    const [created] = await db
      .insert(offers)
      .values({
        name: parsed.data.name,
        description: parsed.data.description ?? null,
        unitPrice: parsed.data.unitPrice,
        active: parsed.data.active ?? true,
        createdBy: req.user!.userId,
        updatedAt: new Date(),
      })
      .returning();
    await audit({
      entity: 'offer',
      entityId: created.id,
      action: 'create',
      actorUserId: req.user!.userId,
      before: null,
      after: { name: created.name, unitPrice: created.unitPrice, active: created.active },
    });
    res.status(201).json({ offer: created });
  } catch (error) {
    sendError(res, error);
  }
});

router.put('/:id', requireRole('admin'), async (req: AuthRequest, res: Response) => {
  try {
    const id = parseId(req.params.id);
    if (id === null) {
      res.status(404).json({ error: 'Offre introuvable', code: 'offer_not_found' });
      return;
    }
    const parsed = offerSchema.partial().safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.errors.map((e) => e.message).join(', '), code: 'invalid_offer' });
      return;
    }
    const [before] = await db.select().from(offers).where(eq(offers.id, id)).limit(1);
    if (!before) {
      res.status(404).json({ error: 'Offre introuvable', code: 'offer_not_found' });
      return;
    }
    const [updated] = await db
      .update(offers)
      .set({
        ...(parsed.data.name !== undefined ? { name: parsed.data.name } : {}),
        ...(parsed.data.description !== undefined ? { description: parsed.data.description } : {}),
        ...(parsed.data.unitPrice !== undefined ? { unitPrice: parsed.data.unitPrice } : {}),
        ...(parsed.data.active !== undefined ? { active: parsed.data.active } : {}),
        updatedAt: new Date(),
      })
      .where(eq(offers.id, id))
      .returning();
    await audit({
      entity: 'offer',
      entityId: id,
      action: 'update',
      actorUserId: req.user!.userId,
      before: { name: before.name, unitPrice: before.unitPrice, active: before.active },
      after: { name: updated.name, unitPrice: updated.unitPrice, active: updated.active },
    });
    res.json({ offer: updated });
  } catch (error) {
    sendError(res, error);
  }
});

export default router;
