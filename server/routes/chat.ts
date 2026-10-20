import { Router, type Response } from 'express';
import { z } from 'zod';
import { authMiddleware, type AuthRequest } from '../middleware/auth.js';
import { parseId } from '../utils/paramId.js';
import {
  ChatError,
  listChannels,
  listMessages,
  markChannelRead,
  sendMessage,
  unreadSummary,
  type ChatActor,
} from '../services/chat.js';

/**
 * API du chat interne (P2.1).
 *
 *   GET  /api/chat/channels                  → canaux accessibles + non-lu
 *   GET  /api/chat/channels/:id/messages     → messages (curseur `before`)
 *   POST /api/chat/channels/:id/messages     → écrire + mentions
 *   POST /api/chat/channels/:id/read         → avancer le curseur
 *   GET  /api/chat/unread                    → total + détail par canal
 *
 * `globalApiAuth` protège déjà /api ; `authMiddleware` est posé ici pour que le
 * routeur reste sûr même monté dans un autre contexte (tests, futur mobile).
 * Aucune route ne fait confiance à un identifiant d'utilisateur transmis par
 * le client : l'acteur est TOUJOURS `req.user`.
 */
const router = Router();
router.use(authMiddleware);

function actorOf(req: AuthRequest): ChatActor {
  return {
    userId: req.user!.userId,
    role: req.user!.role,
    teamId: req.user!.teamId ?? null,
  };
}

function sendError(res: Response, error: unknown): void {
  if (error instanceof ChatError) {
    res.status(error.status).json({ error: error.message, code: error.code });
    return;
  }
  console.error('[chat] erreur inattendue:', error);
  res.status(500).json({ error: 'Erreur serveur' });
}

/** Enveloppe une route async : aucune rejection non gérée ne tue le process. */
function handle(fn: (req: AuthRequest, res: Response) => Promise<void>) {
  return (req: AuthRequest, res: Response): void => {
    void fn(req, res).catch((error) => sendError(res, error));
  };
}

const sendMessageSchema = z.object({
  body: z.string().trim().min(1, 'Le message ne peut pas être vide').max(2000, 'Le message dépasse 2000 caractères'),
  mentions: z.array(z.number().int().positive()).max(50).optional(),
});

const messagesQuerySchema = z.object({
  before: z.coerce.number().int().positive().optional(),
  limit: z.coerce.number().int().positive().max(100).optional(),
});

router.get(
  '/channels',
  handle(async (req, res) => {
    const channels = await listChannels(actorOf(req));
    res.json({ channels });
  }),
);

router.get(
  '/unread',
  handle(async (req, res) => {
    res.json(await unreadSummary(actorOf(req)));
  }),
);

router.get(
  '/channels/:id/messages',
  handle(async (req, res) => {
    const channelId = parseId(req.params.id);
    if (!channelId) {
      res.status(400).json({ error: 'Identifiant de canal invalide', code: 'invalid_channel_id' });
      return;
    }
    const parsed = messagesQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({
        error: parsed.error.errors.map((issue) => issue.message).join(', '),
        code: 'invalid_query',
      });
      return;
    }
    const result = await listMessages(actorOf(req), channelId, parsed.data);
    res.json(result);
  }),
);

router.post(
  '/channels/:id/messages',
  handle(async (req, res) => {
    const channelId = parseId(req.params.id);
    if (!channelId) {
      res.status(400).json({ error: 'Identifiant de canal invalide', code: 'invalid_channel_id' });
      return;
    }
    const parsed = sendMessageSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: parsed.error.errors.map((issue) => issue.message).join(', '),
        code: 'invalid_body',
      });
      return;
    }
    const message = await sendMessage(actorOf(req), channelId, parsed.data);
    res.status(201).json({ message });
  }),
);

router.post(
  '/channels/:id/read',
  handle(async (req, res) => {
    const channelId = parseId(req.params.id);
    if (!channelId) {
      res.status(400).json({ error: 'Identifiant de canal invalide', code: 'invalid_channel_id' });
      return;
    }
    res.json(await markChannelRead(actorOf(req), channelId));
  }),
);

export default router;
