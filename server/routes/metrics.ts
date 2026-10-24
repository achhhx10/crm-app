import { Router, Response } from 'express';
import { authMiddleware, AuthRequest } from '../middleware/auth.js';
import { getContactMetrics } from '../services/metrics.js';

/**
 * Contrat de métriques unique pour le front.
 *
 * GET /api/metrics/contacts
 *   → totaux + répartition par étape + exclusions, pour le périmètre du jeton.
 *
 * Aucun paramètre de filtre : les métriques décrivent le PORTEFEUILLE. Les
 * écrans qui filtrent (Prospects, Pipeline) gardent leurs propres compteurs de
 * lignes filtrées, mais le chiffre de référence — celui qui doit être identique
 * partout — vient d'ici. Un admin voit tout ; un agent ne voit que ses fiches.
 */
const router = Router();

router.get('/contacts', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const metrics = await getContactMetrics(req.user!);
    res.json(metrics);
  } catch (error) {
    console.error('Contact metrics error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

export default router;
