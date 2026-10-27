import { Router, type Response } from 'express';
import { z } from 'zod';
import { authMiddleware, type AuthRequest } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import { parseId } from '../utils/paramId.js';
import {
  ProspectingSessionError,
  coachingAxes,
  endProspectingSession,
  getOpenProspectingSession,
  getLastProspectingObjectives,
  getProspectingSessionDebrief,
  getProspectingSessionStats,
  listProspectingSessionHistory,
  pauseProspectingSession,
  recordProspectingSkip,
  resumeProspectingSession,
  startProspectingSession,
  updateProspectingObjectives,
  type ProspectingQueueSource,
} from '../services/prospectingSessions.js';

/**
 * SESSIONS DE PROSPECTION — routes personnelles de l'agent.
 *
 * Aucune route n'accepte un `userId` : une session appartient à l'agent
 * authentifié. Le manager/admin n'a pas encore de surface dédiée ici ; elle
 * viendra avec la supervision, sans élargir ces routes personnelles.
 */
const router = Router();
router.use(authMiddleware);

const startSchema = z.object({
  objectiveCalls: z.number().int().min(0).max(500).optional(),
  objectiveRdv: z.number().int().min(0).max(100).optional(),
  queueSource: z.enum(['queue', 'portfolio', 'mixed']).optional(),
  campaignId: z.number().int().positive().nullable().optional(),
  language: z.string().max(12).nullable().optional(),
});

const objectivesSchema = z.object({
  objectiveCalls: z.number().int().min(0).max(500),
  objectiveRdv: z.number().int().min(0).max(100),
});

const skipSchema = z.object({
  contactId: z.number().int().positive(),
  reason: z.enum(['dnc', 'missing_phone']),
});

function sendError(res: Response, error: unknown): void {
  if (error instanceof ProspectingSessionError) {
    res.status(error.status).json({ error: error.message, code: error.code });
    return;
  }
  console.error('Prospecting session error:', error);
  res.status(500).json({ error: 'Erreur serveur' });
}

function sessionIdOr404(req: AuthRequest, res: Response): number | null {
  const id = parseId(req.params.id);
  if (id === null) {
    res.status(404).json({ error: 'Session de prospection introuvable', code: 'session_not_found' });
    return null;
  }
  return id;
}

/**
 * Session ouverte + compteurs live.
 *
 * `session: null` est un état normal (première visite, session terminée) : le
 * cockpit affiche alors la carte de démarrage, jamais une erreur.
 */
router.get('/current', async (req: AuthRequest, res: Response) => {
  try {
    const session = await getOpenProspectingSession(req.user!.userId);
    if (!session) {
      res.json({
        session: null,
        stats: null,
        coaching: [],
        lastObjectives: await getLastProspectingObjectives(req.user!.userId),
      });
      return;
    }
    const stats = await getProspectingSessionStats(session);
    res.json({ session, stats, coaching: coachingAxes(stats) });
  } catch (error) {
    sendError(res, error);
  }
});

router.get('/history', async (req: AuthRequest, res: Response) => {
  try {
    const limit = Number(req.query.limit ?? 20);
    res.json({
      sessions: await listProspectingSessionHistory(
        req.user!.userId,
        Number.isFinite(limit) ? limit : 20,
      ),
    });
  } catch (error) {
    sendError(res, error);
  }
});

router.post('/start', validate(startSchema), async (req: AuthRequest, res: Response) => {
  try {
    const body = req.body as z.infer<typeof startSchema>;
    const result = await startProspectingSession(req.user!.userId, {
      objectiveCalls: body.objectiveCalls,
      objectiveRdv: body.objectiveRdv,
      queueSource: body.queueSource as ProspectingQueueSource | undefined,
      campaignId: body.campaignId ?? null,
      language: body.language ?? null,
    });
    const stats = await getProspectingSessionStats(result.session);
    res.status(result.replayed ? 200 : 201).json({
      session: result.session,
      stats,
      coaching: coachingAxes(stats),
      replayed: result.replayed,
    });
  } catch (error) {
    sendError(res, error);
  }
});

router.patch('/:id/objectives', validate(objectivesSchema), async (req: AuthRequest, res: Response) => {
  const id = sessionIdOr404(req, res);
  if (id === null) return;
  try {
    const body = req.body as z.infer<typeof objectivesSchema>;
    const session = await updateProspectingObjectives(req.user!.userId, id, body);
    const stats = await getProspectingSessionStats(session);
    res.json({ session, stats, coaching: coachingAxes(stats) });
  } catch (error) {
    sendError(res, error);
  }
});

router.post('/:id/skip', validate(skipSchema), async (req: AuthRequest, res: Response) => {
  const id = sessionIdOr404(req, res);
  if (id === null) return;
  try {
    const body = req.body as z.infer<typeof skipSchema>;
    const session = await recordProspectingSkip(
      req.user!.userId,
      id,
      body.contactId,
      body.reason,
    );
    const stats = await getProspectingSessionStats(session);
    res.json({ session, stats, coaching: coachingAxes(stats) });
  } catch (error) {
    sendError(res, error);
  }
});

router.post('/:id/pause', async (req: AuthRequest, res: Response) => {  const id = sessionIdOr404(req, res);
  if (id === null) return;
  try {
    const result = await pauseProspectingSession(req.user!.userId, id);
    const stats = await getProspectingSessionStats(result.session);
    res.json({
      session: result.session,
      stats,
      coaching: coachingAxes(stats),
      replayed: result.replayed,
    });
  } catch (error) {
    sendError(res, error);
  }
});

router.post('/:id/resume', async (req: AuthRequest, res: Response) => {
  const id = sessionIdOr404(req, res);
  if (id === null) return;
  try {
    const result = await resumeProspectingSession(req.user!.userId, id);
    const stats = await getProspectingSessionStats(result.session);
    res.json({
      session: result.session,
      stats,
      coaching: coachingAxes(stats),
      replayed: result.replayed,
    });
  } catch (error) {
    sendError(res, error);
  }
});

router.post('/:id/end', async (req: AuthRequest, res: Response) => {
  const id = sessionIdOr404(req, res);
  if (id === null) return;
  try {
    const result = await endProspectingSession(req.user!.userId, id);
    const stats = await getProspectingSessionStats(result.session);
    res.json({
      session: result.session,
      stats,
      coaching: coachingAxes(stats),
      replayed: result.replayed,
    });
  } catch (error) {
    sendError(res, error);
  }
});

router.get('/:id/debrief', async (req: AuthRequest, res: Response) => {
  const id = sessionIdOr404(req, res);
  if (id === null) return;
  try {
    const debrief = await getProspectingSessionDebrief(req.user!.userId, id);
    res.json(debrief);
  } catch (error) {
    sendError(res, error);
  }
});

export { router as prospectingSessionsRoutes };
