import { Router, type NextFunction, type Request, type Response } from 'express';
import { authMiddleware, type AuthRequest } from '../middleware/auth.js';
import { requireManagerOrAdmin, requireRole } from '../middleware/policy.js';
import {
  completeOnboardingStep,
  finishOnboarding,
  getOnboardingDemoLeads,
  getOnboardingOverview,
  getOnboardingState,
  pauseOnboarding,
  resetOnboarding,
  resumeOnboarding,
  submitRulesQuiz,
  submitOnboardingDemoReport,
} from '../services/onboarding.js';

/**
 * ROUTES PRISE EN MAIN.
 *
 *   GET    /api/onboarding/me              état de l'agent connecté
 *   POST   /api/onboarding/steps/:key      valide une étape (idempotent)
 *   POST   /api/onboarding/pause           met en pause sans débloquer
 *   POST   /api/onboarding/resume          reprend la visite
 *   POST   /api/onboarding/rules/quiz      score du quiz des règles
 *   GET    /api/onboarding/overview        manager (son périmètre) / admin
 *   POST   /api/onboarding/reset           admin, avec confirmation côté UI
 *
 * Express 4 n'attrape pas les rejets async : même wrapper que le module
 * portefeuille, pour transformer un `status` métier en réponse propre.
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

router.get(
  '/me',
  requireRole('agent'),
  handle(async (req, res) => {
    res.json(await getOnboardingState(req.user!.userId));
  }),
);

router.post(
  '/steps/:key',
  requireRole('agent'),
  handle(async (req, res) => {
    // La source est décidée par le serveur, jamais par le client : accepter
    // `source: 'auto_server'` depuis un POST HTTP permettait de se déclarer
    // validé par le produit lui-même. Les validations serveur passent par le
    // service directement, pas par cette route.
    const metadata = req.body?.metadata && typeof req.body.metadata === 'object' ? req.body.metadata : undefined;
    const state = await completeOnboardingStep(req.user!.userId, String(req.params.key), 'auto_client', metadata);
    res.json(state);
  }),
);

router.post(
  '/finish',
  requireRole('agent'),
  handle(async (req, res) => {
    res.json(await finishOnboarding(req.user!.userId));
  }),
);

router.post(
  '/pause',
  requireRole('agent'),
  handle(async (req, res) => {
    res.json(await pauseOnboarding(req.user!.userId));
  }),
);

router.post(
  '/resume',
  requireRole('agent'),
  handle(async (req, res) => {
    res.json(await resumeOnboarding(req.user!.userId));
  }),
);

/**
 * Rejouer sa propre prise en main.
 *
 * Le bouton vit dans Réglages. C'est une remise à zéro de SA visite : un
 * agent ne peut pas réinitialiser celle d'un collègue (c'est `/reset`,
 * réservé à l'admin). Les deux actions sont séparées pour que le droit de
 * l'un ne puisse pas être détourné pour l'autre.
 */
router.post(
  '/restart',
  requireRole('agent'),
  handle(async (req, res) => {
    res.json(await resetOnboarding(req.user!.userId));
  }),
);

router.post(
  '/rules/quiz',
  requireRole('agent'),
  handle(async (req, res) => {
    const answers = Array.isArray(req.body?.answers) ? req.body.answers.map(Number) : [];
    res.json(await submitRulesQuiz(req.user!.userId, answers));
  }),
);

router.get(
  '/demo',
  requireRole('agent'),
  handle(async (_req, res) => {
    res.json({ leads: getOnboardingDemoLeads() });
  }),
);

router.post(
  '/demo/report',
  requireRole('agent'),
  handle(async (req, res) => {
    const state = await submitOnboardingDemoReport(req.user!.userId, {
      leadId: String(req.body?.leadId ?? ''),
      disposition: String(req.body?.disposition ?? ''),
      note: typeof req.body?.note === 'string' ? req.body.note : undefined,
      nextStepAt: typeof req.body?.nextStepAt === 'string' ? req.body.nextStepAt : undefined,
    });
    res.json(state);
  }),
);

router.get(
  '/overview',
  requireManagerOrAdmin,
  handle(async (req, res) => {
    res.json({ users: await getOnboardingOverview({ userId: req.user!.userId, role: req.user!.role }) });
  }),
);

router.post(
  '/reset',
  requireRole('admin'),
  handle(async (req, res) => {
    const userId = Number(req.body?.userId);
    if (!Number.isInteger(userId) || userId <= 0) {
      res.status(400).json({ error: 'userId requis' });
      return;
    }
    res.json(await resetOnboarding(userId));
  }),
);

export default router;
