import { Router, type Response } from 'express';
import { z } from 'zod';
import {
  CANDIDATE_TEST_DECISIONS,
  CandidateTestError,
  createCandidateTest,
  decideCandidateTest,
  listCandidateTests,
  releaseCandidateCooldowns,
} from '../services/candidateTests.js';
import { authMiddleware, requireRole, type AuthRequest } from '../middleware/auth.js';
import { audit } from '../utils/audit.js';
import { parseId } from '../utils/paramId.js';

/**
 * TESTS CANDIDATS — API admin (D16/D17).
 *
 * Aucune route agent : le candidat travaille via les routes de file normales
 * (`/queue/next`, `/queue/:id/claim`, appels). La décision reste manuelle et
 * réservée à l'admin.
 */
const router = Router();
router.use(authMiddleware, requireRole('admin'));

function sendError(res: Response, error: unknown): void {
  if (error instanceof CandidateTestError) {
    res.status(error.status).json({ error: error.message, code: error.code });
    return;
  }
  console.error('[candidate-tests] erreur inattendue:', error);
  res.status(500).json({ error: 'Erreur serveur' });
}

const createSchema = z.object({
  candidateUserId: z.number().int().positive(),
  /** 100 par défaut ; la borne haute est celle de la file. */
  targetProspects: z.number().int().min(1).max(5_000).optional(),
});

const decisionSchema = z.object({
  decision: z.enum(CANDIDATE_TEST_DECISIONS),
  note: z.string().max(4_000).optional().nullable(),
});

router.get('/', async (_req: AuthRequest, res: Response) => {
  try {
    res.json({ tests: await listCandidateTests() });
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
        code: 'invalid_candidate_test',
      });
      return;
    }
    const result = await createCandidateTest({
      candidateUserId: parsed.data.candidateUserId,
      targetProspects: parsed.data.targetProspects,
      createdBy: req.user!.userId,
    });
    await audit({
      entity: 'candidate_test',
      entityId: result.test.id,
      action: 'create',
      actorUserId: req.user!.userId,
      before: null,
      after: {
        candidateUserId: result.test.candidateUserId,
        campaignId: result.test.campaignId,
        targetProspects: result.test.targetProspects,
        prospectsTotal: result.test.prospectsTotal,
      },
    });
    res.status(201).json(result);
  } catch (error) {
    sendError(res, error);
  }
});

router.post('/:id/decision', async (req: AuthRequest, res: Response) => {
  try {
    const id = parseId(req.params.id);
    if (id === null) {
      res.status(404).json({ error: 'Test candidat introuvable', code: 'candidate_test_not_found' });
      return;
    }
    const parsed = decisionSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        error: parsed.error.errors.map((issue) => issue.message).join(', '),
        code: 'invalid_decision',
      });
      return;
    }
    const result = await decideCandidateTest({
      testId: id,
      decision: parsed.data.decision,
      actorId: req.user!.userId,
      note: parsed.data.note,
    });
    await audit({
      entity: 'candidate_test',
      entityId: id,
      action: parsed.data.decision === 'accepted' ? 'accept' : 'reject',
      actorUserId: req.user!.userId,
      before: { status: 'active' },
      after: {
        status: result.test.status,
        note: result.test.decisionNote,
        candidateDisabled: result.candidateDisabled,
        unworkedReturned: result.unworkedReturned,
        workedCooled: result.workedCooled,
      },
    });
    // La désactivation du compte est une décision de gouvernance distincte :
    // elle est tracée aussi sur l'entité `users`.
    if (result.candidateDisabled) {
      await audit({
        entity: 'users',
        entityId: result.test.candidateUserId,
        action: 'disable',
        actorUserId: req.user!.userId,
        before: { candidateTestId: id, status: 'active' },
        after: { candidateTestId: id, status: 'rejected' },
      });
    }
    res.json(result);
  } catch (error) {
    sendError(res, error);
  }
});

router.post('/:id/release-cooldowns', async (req: AuthRequest, res: Response) => {
  try {
    const id = parseId(req.params.id);
    if (id === null) {
      res.status(404).json({ error: 'Test candidat introuvable', code: 'candidate_test_not_found' });
      return;
    }
    const result = await releaseCandidateCooldowns({ testId: id, actorId: req.user!.userId });
    await audit({
      entity: 'candidate_test',
      entityId: id,
      action: 'release_cooldowns',
      actorUserId: req.user!.userId,
      before: { cooldownActive: result.test.cooldownActive + result.released },
      after: { cooldownActive: result.test.cooldownActive, released: result.released },
    });
    res.json(result);
  } catch (error) {
    sendError(res, error);
  }
});

export default router;
