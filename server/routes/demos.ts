import { Router, Response } from 'express';
import { z } from 'zod';
import { authMiddleware, requireRole, AuthRequest } from '../middleware/auth.js';
import { canAgentAccessContact } from '../middleware/fieldPolicy.js';
import { validate } from '../middleware/validate.js';
import { parseId } from '../utils/paramId.js';
import {
  DEMO_EVENTS,
  DEMO_STATES,
  type DemoEvent,
  type DemoState,
} from '../domain/demo.machine.js';
import {
  DemoError,
  createDemoRequest,
  getDemoRequest,
  getLatestDemoForContact,
  listDemoRequests,
  transitionDemoRequest,
  type DemoRequestView,
} from '../services/demos.js';

/**
 * DÉMONSTRATIONS PRODUIT — ROUTES HTTP
 *
 * Contrat :
 *   POST /api/demos                       rep ou admin (accès prospect)
 *   GET  /api/demos?status=active|all     admin uniquement
 *   GET  /api/demos/contact/:contactId    rep (accès prospect) ou admin
 *   POST /api/demos/:id/transitions       admin, ou demandeur pour `cancel`
 *
 * SÉCURITÉ : un agent sans accès au prospect reçoit 404, jamais 403 — un 403
 * confirmerait l'existence de la fiche et permettrait d'énumérer le
 * portefeuille des autres (même décision que `canAgentAccessContact`).
 * L'admin est superutilisateur : il crée et liste sans restriction de
 * portefeuille.
 *
 * L'état et les permissions de transition sont décidés par le SERVICE, pas par
 * la route : la route ne fait que traduire `DemoError` en HTTP stable.
 */

const router = Router();

const createSchema = z.object({
  contactId: z.number().int().positive(),
  note: z.string().max(1000).optional().nullable(),
  callSessionId: z.number().int().positive().optional().nullable(),
});

const transitionSchema = z.object({
  event: z.enum(DEMO_EVENTS),
  expectedFrom: z.enum(DEMO_STATES).optional().nullable(),
});

function sendDemoError(res: Response, error: unknown, context: string): boolean {
  if (error instanceof DemoError) {
    res.status(error.status).json({ error: error.message, ...error.toJSON() });
    return true;
  }
  console.error(`${context} error:`, error);
  res.status(500).json({ error: 'Erreur serveur' });
  return false;
}

/** L'admin voit tout ; un agent doit posséder la fiche ou détenir un claim actif. */
async function canReachContact(req: AuthRequest, contactId: number): Promise<boolean> {
  if (req.user!.role === 'admin') return true;
  return canAgentAccessContact(contactId, req.user!.userId);
}

router.post('/', authMiddleware, validate(createSchema), async (req: AuthRequest, res: Response) => {
  try {
    const { contactId, note, callSessionId } = req.body as {
      contactId: number;
      note?: string | null;
      callSessionId?: number | null;
    };

    if (!(await canReachContact(req, contactId))) {
      // 404 volontaire : ne pas révéler l'existence d'une fiche d'un pair.
      res.status(404).json({ error: 'Prospect introuvable' });
      return;
    }

    const { request, replayed } = await createDemoRequest({
      contactId,
      requestedBy: req.user!.userId,
      note,
      callSessionId,
    });
    res.status(201).json({ request, replayed });
  } catch (error) {
    sendDemoError(res, error, 'Demo create');
  }
});

router.get('/', authMiddleware, requireRole('admin'), async (req: AuthRequest, res: Response) => {
  try {
    const status = req.query.status === 'all' ? 'all' : 'active';
    const requestedLimit = Number(req.query.limit ?? 50);
    const requests = await listDemoRequests({
      status,
      limit: Number.isFinite(requestedLimit) ? requestedLimit : 50,
    });
    res.json({ requests });
  } catch (error) {
    sendDemoError(res, error, 'Demo list');
  }
});

router.get('/contact/:contactId', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const contactId = parseId(req.params.contactId);
    if (contactId === null) {
      res.status(404).json({ error: 'Prospect introuvable' });
      return;
    }
    if (!(await canReachContact(req, contactId))) {
      res.status(404).json({ error: 'Prospect introuvable' });
      return;
    }
    const request: DemoRequestView | null = await getLatestDemoForContact(contactId);
    res.json({ request });
  } catch (error) {
    sendDemoError(res, error, 'Demo by contact');
  }
});

router.post('/:id/transitions', authMiddleware, validate(transitionSchema), async (req: AuthRequest, res: Response) => {
  try {
    const demoId = parseId(req.params.id);
    if (demoId === null) {
      res.status(404).json({ error: 'Demande de démo introuvable' });
      return;
    }

    const { event, expectedFrom } = req.body as {
      event: DemoEvent;
      expectedFrom?: DemoState | null;
    };

    // L'accès au prospect est revérifié AVANT la transition : un agent ne doit
    // pas pouvoir annuler une demande sur une fiche qu'il ne voit plus.
    const existing = await getDemoRequest(demoId);
    if (!(await canReachContact(req, existing.contactId))) {
      res.status(404).json({ error: 'Demande de démo introuvable' });
      return;
    }

    const { request } = await transitionDemoRequest({
      demoId,
      event,
      actorId: req.user!.userId,
      actorRole: req.user!.role ?? null,
      expectedFrom: expectedFrom ?? null,
    });
    res.json({ request });
  } catch (error) {
    sendDemoError(res, error, 'Demo transition');
  }
});

export default router;
