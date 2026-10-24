import { Router, type Response } from 'express';
import { getModuleReadiness } from '../services/moduleReadiness.js';
import { authMiddleware, requireRole, type AuthRequest } from '../middleware/auth.js';

/**
 * MODULES D20/D21 — lecture seule admin.
 *
 * Aucune route d'écriture : le statut reste `unconfigured` tant que les
 * décisions PENDING ne sont pas tranchées. Cette API ne calcule aucun montant.
 */
const router = Router();
router.use(authMiddleware, requireRole('admin'));

router.get('/readiness', async (_req: AuthRequest, res: Response) => {
  try {
    res.json(await getModuleReadiness());
  } catch (error) {
    console.error('[modules] readiness error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

export default router;
