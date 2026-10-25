import { Router, type Response } from 'express';
import { z } from 'zod';
import { authMiddleware, requireAdmin, type AuthRequest } from '../middleware/auth.js';
import { parseId } from '../utils/paramId.js';
import {
  ComplianceError,
  anonymizeContact,
  buildContactExport,
} from '../services/compliance.js';

/**
 * CONFORMITÉ PAR PROSPECT — admin uniquement.
 *
 * Monté sous `/api/admin/compliance`. Le routeur pose lui-même
 * `authMiddleware` et `requireAdmin` sur TOUTES ses routes : une route ajoutée
 * demain hérite du contrôle sans qu'on ait à y penser. Le montage après
 * `globalApiAuth` (server/index.ts) est une seconde barrière, pas la seule.
 *
 *   GET  /api/admin/compliance/contacts/:id/export     → JSON attaché
 *   POST /api/admin/compliance/contacts/:id/anonymize  → effacement irréversible
 *
 * L'export existant `/api/admin/compliance/optouts.csv` reste servi par
 * `routes/quality.ts` : ce routeur-ci ne revendique que `/contacts/...`.
 */
const router = Router();

router.use(authMiddleware, requireAdmin);

const anonymizeSchema = z
  .object({
    // Littéral : `confirm: false`, `"true"` ou l'absence de clé sont refusés.
    // Une suppression irréversible ne se déclenche pas sur une valeur ambiguë.
    confirm: z.literal(true, {
      errorMap: () => ({ message: 'Confirmation explicite requise (confirm: true)' }),
    }),
    reason: z
      .string({ required_error: 'Le motif est requis' })
      .trim()
      .min(5, 'Le motif doit contenir au moins 5 caractères')
      .max(300, 'Le motif ne doit pas dépasser 300 caractères'),
  })
  .strict();

function sendError(res: Response, error: unknown): void {
  if (error instanceof ComplianceError) {
    res.status(error.status).json({ error: error.message, code: error.code });
    return;
  }
  console.error('[compliance] erreur inattendue:', error);
  res.status(500).json({ error: 'Erreur serveur' });
}

function handle(fn: (req: AuthRequest, res: Response) => Promise<void>) {
  return (req: AuthRequest, res: Response): void => {
    void fn(req, res).catch((error) => sendError(res, error));
  };
}

/**
 * GET /api/admin/compliance/contacts/:id/export
 *
 * Réponse JSON attachée. `Cache-Control: no-store` est indispensable : le
 * fichier contient des coordonnées personnelles et ne doit survivre ni dans un
 * cache navigateur ni dans un proxy d'entreprise.
 */
router.get(
  '/contacts/:id/export',
  handle(async (req, res) => {
    const contactId = parseId(req.params.id);
    if (contactId === null) {
      res.status(404).json({ error: 'Prospect non trouvé', code: 'contact_not_found' });
      return;
    }

    const payload = await buildContactExport(contactId, { userId: req.user!.userId });
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="prospect-${contactId}-rgpd.json"`,
    );
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json(payload);
  }),
);

/**
 * POST /api/admin/compliance/contacts/:id/anonymize
 *
 * `{ confirm: true, reason: "..." }`. Réponses :
 *   400 payload invalide ; 404 inconnu ; 409 doublon fusionné ;
 *   200 succès, y compris pour une seconde demande (idempotence).
 */
router.post(
  '/contacts/:id/anonymize',
  handle(async (req, res) => {
    const contactId = parseId(req.params.id);
    if (contactId === null) {
      res.status(404).json({ error: 'Prospect non trouvé', code: 'contact_not_found' });
      return;
    }

    const parsed = anonymizeSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        error: parsed.error.issues.map((issue) => issue.message).join(', '),
        code: 'invalid_payload',
      });
      return;
    }

    const result = await anonymizeContact(
      contactId,
      { userId: req.user!.userId },
      parsed.data.reason,
    );
    res.status(200).json(result);
  }),
);

export default router;
