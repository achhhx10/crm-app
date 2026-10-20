import { Router, Response } from 'express';
import { authMiddleware, requireAdmin, type AuthRequest } from '../middleware/auth.js';
import { getCampaignConversion, resolveConversionPeriod } from '../services/conversion.js';

/**
 * CONVERSION PAR CAMPAGNE — admin uniquement (P3.1).
 *
 * Monté sous `/api/admin/conversion`. Le routeur applique `authMiddleware` et
 * `requireAdmin` à TOUTES ses routes : une future route ajoutée ici hérite du
 * contrôle d'accès sans qu'on ait à y penser. Aucune donnée de cette API n'est
 * exposée aux agents — leur propre objectif vit dans `/api/me/target`.
 */
const router = Router();

router.use(authMiddleware, requireAdmin);

/**
 * GET /api/admin/conversion/campaigns?from=YYYY-MM-DD&to=YYYY-MM-DD
 *
 * `from`/`to` inclusifs, ISO complet accepté. Défaut : mois courant. Les
 * bornes sont validées avant toute requête : date illisible, ordre inversé ou
 * période > 366 jours répondent 400, jamais un rapport sur une autre période
 * que celle demandée.
 */
router.get('/campaigns', async (req: AuthRequest, res: Response) => {
  try {
    const period = resolveConversionPeriod(req.query as Record<string, unknown>);
    if (!period.ok) {
      res.status(400).json({ error: period.error });
      return;
    }

    const report = await getCampaignConversion(period.from, period.to);
    res.json(report);
  } catch (error) {
    console.error('Conversion campaigns error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

export default router;
