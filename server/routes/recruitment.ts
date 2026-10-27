import { Router, type Response } from 'express';
import { z } from 'zod';
import { authMiddleware, requireRole, type AuthRequest } from '../middleware/auth.js';
import { trainingGateMiddleware } from '../middleware/trainingGate.js';
import { validate } from '../middleware/validate.js';
import { parseId } from '../utils/paramId.js';
import { recruitmentInviteLimiter, recruitmentPublicLimiter } from '../middleware/rateLimit.js';
import {
  RecruitmentError,
  cancelAgentInvitation,
  confirmInvitation,
  createAgentInvitation,
  decideCandidate,
  getCandidateLink,
  getInvitationInfo,
  getSetPasswordInfo,
  listAdminCandidates,
  agentInvitationOverview,
  requestPublicAccess,
  setPassword,
} from '../services/recruitment.js';

function sendError(res: Response, error: unknown): void {
  if (error instanceof RecruitmentError) {
    res.status(error.status).json({ error: error.message, code: error.code });
    return;
  }
  console.error('Recruitment error:', error);
  res.status(500).json({ error: 'Erreur serveur' });
}

function tokenOr404(req: AuthRequest, res: Response): string | null {
  const token = String(req.params.token ?? '').trim();
  if (!/^[a-f0-9]{64}$/.test(token)) {
    res.status(404).json({ error: 'Lien invalide ou expiré', code: 'token_invalid' });
    return null;
  }
  return token;
}

/* ------------------------------------------------------------------ *
 * Public — demande d'accès, confirmation d'invitation, mot de passe
 * ------------------------------------------------------------------ */

export const recruitmentPublicRouter = Router();
recruitmentPublicRouter.use(recruitmentPublicLimiter);

const publicRequestSchema = z.object({
  name: z.string().trim().min(2).max(120),
  email: z.string().trim().email().max(200),
  phone: z.string().trim().min(6).max(50),
  city: z.string().trim().min(2).max(120),
  message: z.string().trim().max(1000).optional().nullable(),
  consent: z.boolean(),
  website: z.string().max(200).optional(),
});

recruitmentPublicRouter.post('/request-access', async (req, res) => {
  try {
    const parsed = publicRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        error: parsed.error.errors.map((issue) => issue.message).join(', '),
        code: 'invalid_request',
      });
      return;
    }
    if (parsed.data.website) {
      // Honeypot : on répond comme si tout s'était bien passé, sans écrire.
      res.status(201).json({ ok: true });
      return;
    }
    await requestPublicAccess(parsed.data);
    res.status(201).json({ ok: true });
  } catch (error) {
    sendError(res, error);
  }
});

recruitmentPublicRouter.get('/invitation/:token', async (req, res) => {
  const token = tokenOr404(req, res);
  if (!token) return;
  try {
    res.json(await getInvitationInfo(token));
  } catch (error) {
    sendError(res, error);
  }
});

const confirmSchema = z.object({
  name: z.string().trim().min(2).max(120),
  phone: z.string().trim().min(6).max(50),
  city: z.string().trim().min(2).max(120),
  consent: z.boolean(),
});

recruitmentPublicRouter.post('/invitation/:token/confirm', async (req, res) => {
  const token = tokenOr404(req, res);
  if (!token) return;
  try {
    const parsed = confirmSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        error: parsed.error.errors.map((issue) => issue.message).join(', '),
        code: 'invalid_confirmation',
      });
      return;
    }
    res.json(await confirmInvitation(token, parsed.data));
  } catch (error) {
    sendError(res, error);
  }
});

recruitmentPublicRouter.get('/set-password/:token', async (req, res) => {
  const token = tokenOr404(req, res);
  if (!token) return;
  try {
    res.json(await getSetPasswordInfo(token));
  } catch (error) {
    sendError(res, error);
  }
});

const passwordSchema = z.object({
  password: z.string().min(8, 'Le mot de passe doit contenir au moins 8 caractères').max(200),
});

recruitmentPublicRouter.post('/set-password/:token', async (req, res) => {
  const token = tokenOr404(req, res);
  if (!token) return;
  try {
    const parsed = passwordSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        error: parsed.error.errors.map((issue) => issue.message).join(', '),
        code: 'weak_password',
      });
      return;
    }
    res.json(await setPassword(token, parsed.data.password));
  } catch (error) {
    sendError(res, error);
  }
});

/* ------------------------------------------------------------------ *
 * Agent N1 — inviter, suivre et annuler ses invitations
 * ------------------------------------------------------------------ */

export const recruitmentAgentRouter = Router();
recruitmentAgentRouter.use(authMiddleware, requireRole('agent'));

const inviteSchema = z.object({
  email: z.string().trim().email('Email invalide').max(200),
});

recruitmentAgentRouter.get('/mine', async (req: AuthRequest, res) => {
  try {
    res.json(await agentInvitationOverview(req.user!.userId));
  } catch (error) {
    sendError(res, error);
  }
});

recruitmentAgentRouter.post(
  '/invite',
  recruitmentInviteLimiter,
  trainingGateMiddleware(),
  validate(inviteSchema),
  async (req: AuthRequest, res) => {
    try {
      const body = req.body as z.infer<typeof inviteSchema>;
      const result = await createAgentInvitation(req.user!.userId, body.email);
      res.status(result.replayed ? 200 : 201).json({
        candidate: {
          id: result.candidate.id,
          email: result.candidate.email,
          status: result.candidate.status,
          createdAt: result.candidate.createdAt,
        },
        emailQueued: result.emailQueued,
        replayed: result.replayed,
      });
    } catch (error) {
      sendError(res, error);
    }
  },
);

recruitmentAgentRouter.post('/:id/cancel', async (req: AuthRequest, res) => {
  const id = parseId(req.params.id);
  if (id === null) {
    res.status(404).json({ error: 'Invitation introuvable' });
    return;
  }
  try {
    await cancelAgentInvitation(req.user!.userId, id);
    res.json({ ok: true });
  } catch (error) {
    sendError(res, error);
  }
});

/* ------------------------------------------------------------------ *
 * Admin — demandes publiques et invitations confirmées
 * ------------------------------------------------------------------ */

export const recruitmentAdminRouter = Router();
recruitmentAdminRouter.use(authMiddleware, requireRole('admin'));

recruitmentAdminRouter.get('/', async (req: AuthRequest, res) => {
  try {
    const status = typeof req.query.status === 'string' ? req.query.status : null;
    res.json({ candidates: await listAdminCandidates(status) });
  } catch (error) {
    sendError(res, error);
  }
});

const decideSchema = z.object({
  note: z.string().trim().max(1000).optional().nullable(),
});

async function decide(req: AuthRequest, res: Response, approve: boolean): Promise<void> {
  const id = parseId(req.params.id);
  if (id === null) {
    res.status(404).json({ error: 'Demande introuvable' });
    return;
  }
  try {
    const body = decideSchema.parse(req.body ?? {});
    const result = await decideCandidate(req.user!.userId, id, approve, body.note ?? null);
    res.json({
      candidate: {
        id: result.candidate.id,
        email: result.candidate.email,
        name: result.candidate.name,
        phone: result.candidate.phone,
        city: result.candidate.city,
        status: result.candidate.status,
        adminNote: result.candidate.adminNote,
        decidedAt: result.candidate.decidedAt?.toISOString() ?? null,
      },
      setPasswordLink: result.setPasswordLink,
      emailQueued: result.emailQueued,
    });
  } catch (error) {
    sendError(res, error);
  }
}

recruitmentAdminRouter.post('/:id/approve', (req, res) => void decide(req, res, true));
recruitmentAdminRouter.post('/:id/reject', (req, res) => void decide(req, res, false));

recruitmentAdminRouter.post('/:id/link', async (req: AuthRequest, res) => {
  const id = parseId(req.params.id);
  if (id === null) {
    res.status(404).json({ error: 'Demande introuvable' });
    return;
  }
  try {
    res.json(await getCandidateLink(id));
  } catch (error) {
    sendError(res, error);
  }
});
