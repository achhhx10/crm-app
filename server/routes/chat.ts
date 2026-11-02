import { Router, type Request, type Response } from 'express';
import { ipKeyGenerator } from 'express-rate-limit';
import { z } from 'zod';
import { authMiddleware, requireRole, type AuthRequest } from '../middleware/auth.js';
import { createLimiter } from '../middleware/rateLimit.js';
import { parseId } from '../utils/paramId.js';
import {
  ChatError,
  cancelLeaveRequest,
  createCustomChannel,
  decideLeaveRequest,
  deleteMessage,
  editMessage,
  getOrCreateDirect,
  leaveChannel,
  listArchivedCustomChannels,
  listChannels,
  listLeaveRequests,
  listDirectMetadata,
  listMessages,
  listPeople,
  listReplies,
  markChannelRead,
  markChannelUnread,
  replaceCustomChannelMembers,
  requestChannelLeave,
  sendMessage,
  toggleReaction,
  unreadSummary,
  updateCustomChannel,
  upsertChannelPrefs,
  type ChatActor,
} from '../services/chat.js';

/**
 * API du chat interne (P2.1, étendu V2 Lot 4).
 *
 *   GET  /api/chat/channels                  → canaux accessibles + non-lu
 *   GET  /api/chat/channels/:id/messages     → messages racines (curseur `before`)
 *   POST /api/chat/channels/:id/messages     → écrire + mentions + parent de fil
 *   GET  /api/chat/messages/:id/replies      → fil : racine + réponses (curseur)
 *   POST /api/chat/messages/:id/reactions    → toggle réaction (rate-limited)
 *   POST /api/chat/channels/:id/read         → avancer le curseur
 *   GET  /api/chat/unread                    → total + détail par canal
 *   GET  /api/chat/people                    → personnes joignables en direct
 *   POST /api/chat/direct                    → ouvre/retrouve le fil 1:1
 *
 *   POST /api/admin/chat/channels            → crée un canal custom
 *   PATCH /api/admin/chat/channels/:id       → renomme / archive un custom
 *   PUT  /api/admin/chat/channels/:id/members→ remplace les membres explicites
 *   GET  /api/admin/chat/directs             → métadonnées des fils directs
 *
 * `globalApiAuth` protège déjà /api ; `authMiddleware` est posé ici pour que le
 * routeur reste sûr même monté dans un autre contexte (tests, futur mobile).
 * Aucune route ne fait confiance à un identifiant d'utilisateur transmis par
 * le client : l'acteur est TOUJOURS `req.user`.
 *
 * L'administration des canaux est un SECOND routeur monté sous
 * `/api/admin/chat` : `requireRole('admin')` y est posé au niveau du routeur,
 * donc un agent ne peut ni créer, ni renommer, ni archiver, ni repeupler un
 * canal — même en connaissant l'URL.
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

/**
 * Quota d'écriture : 120 messages / 15 min / (IP + utilisateur).
 *
 * Le chat est le seul endpoint où un client écrit en boucle « humaine ». 120
 * laisse largement la place à une conversation soutenue (8 messages/minute en
 * moyenne) tout en fermant la boucle de script et le double-clic pathologique.
 * La clé inclut l'utilisateur : un bureau derrière la même IP ne partage pas
 * le quota d'un collègue.
 */
const cleUtilisateur = (req: Request): string =>
  `${ipKeyGenerator(req.ip ?? '')}#${(req as AuthRequest).user?.userId ?? ''}`;

const chatSendLimiter = createLimiter({
  limit: 120,
  message: 'Trop de messages envoyés, veuillez réessayer dans 15 minutes',
  keyGenerator: cleUtilisateur,
});

/**
 * Quota de réactions : même budget que l'écriture (120 / 15 min / IP +
 * utilisateur). Un toggle est un clic humain, pas une rafale ; le quota ferme
 * la boucle de script et le double-clic pathologique sans gêner l'usage réel.
 */
const chatReactionLimiter = createLimiter({
  limit: 120,
  message: 'Trop de réactions envoyées, veuillez réessayer dans 15 minutes',
  keyGenerator: cleUtilisateur,
});

const sendMessageSchema = z.object({
  body: z.string().trim().min(1, 'Le message ne peut pas être vide').max(2000, 'Le message dépasse 2000 caractères'),
  mentions: z.array(z.number().int().positive()).max(50).optional(),
  /** Réponse de fil : identifiant du message racine, un seul niveau. */
  parentMessageId: z.number().int().positive().optional(),
});

const editMessageSchema = z.object({
  body: z.string().trim().min(1, 'Le message ne peut pas être vide').max(2000, 'Le message dépasse 2000 caractères'),
});

const reactionSchema = z.object({
  reaction: z.enum(['thumbs_up', 'heart', 'laugh', 'tada', 'eyes', 'check'], {
    errorMap: () => ({ message: 'Réaction invalide' }),
  }),
});

const directSchema = z.object({
  userId: z.number().int().positive('Destinataire invalide'),
});

const messagesQuerySchema = z.object({
  before: z.coerce.number().int().positive().optional(),
  limit: z.coerce.number().int().positive().max(100).optional(),
});

const memberIdsSchema = z.array(z.number().int().positive()).max(200);

const createChannelSchema = z.object({
  name: z.string().trim().min(1, 'Le nom du canal est obligatoire').max(80, 'Nom trop long'),
  memberIds: memberIdsSchema.default([]),
});

const updateChannelSchema = z
  .object({
    name: z.string().trim().min(1, 'Le nom du canal est obligatoire').max(80, 'Nom trop long').optional(),
    archived: z.boolean().optional(),
  })
  .refine((value) => value.name !== undefined || value.archived !== undefined, {
    message: 'Aucune modification demandée',
  });

const replaceMembersSchema = z.object({
  memberIds: memberIdsSchema,
});

/**
 * Préférences personnelles. Les trois clés sont optionnelles mais un corps
 * vide est refusé : PATCH doit modifier quelque chose. Les booléens sont
 * stricts (pas de coercition de `"true"`), le service revalide.
 */
const prefsSchema = z
  .object({
    pinned: z.boolean().optional(),
    muted: z.boolean().optional(),
    archived: z.boolean().optional(),
  })
  .refine(
    (value) => value.pinned !== undefined || value.muted !== undefined || value.archived !== undefined,
    { message: 'Aucune préférence demandée' },
  );

const listChannelsQuerySchema = z.object({
  includeArchived: z
    .enum(['true', 'false', '1', '0'])
    .optional()
    .transform((value) => value === 'true' || value === '1'),
});

router.get(
  '/channels',
  handle(async (req, res) => {
    const parsed = listChannelsQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({ error: 'Paramètre includeArchived invalide', code: 'invalid_query' });
      return;
    }
    const channels = await listChannels(actorOf(req), {
      includeArchived: parsed.data.includeArchived ?? false,
    });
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
  '/people',
  handle(async (req, res) => {
    res.json({ people: await listPeople(actorOf(req)) });
  }),
);

router.post(
  '/direct',
  handle(async (req, res) => {
    const parsed = directSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: parsed.error.errors.map((issue) => issue.message).join(', '),
        code: 'invalid_user_id',
      });
      return;
    }
    const channel = await getOrCreateDirect(actorOf(req), parsed.data.userId);
    res.status(201).json({ channel });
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

router.get(
  '/messages/:id/replies',
  handle(async (req, res) => {
    const messageId = parseId(req.params.id);
    if (!messageId) {
      res.status(400).json({ error: 'Identifiant de message invalide', code: 'invalid_message_id' });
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
    res.json(await listReplies(actorOf(req), messageId, parsed.data));
  }),
);

router.post(
  '/channels/:id/messages',
  chatSendLimiter,
  handle(async (req, res) => {
    const channelId = parseId(req.params.id);
    if (!channelId) {
      res.status(400).json({ error: 'Identifiant de canal invalide', code: 'invalid_channel_id' });
      return;
    }
    const parsed = sendMessageSchema.safeParse(req.body);
    if (!parsed.success) {
      // Un parent mal typé a son propre code : l'interface peut distinguer un
      // corps invalide d'un fil invalide sans lire le message serveur.
      const invalidParent = parsed.error.issues.some(
        (issue) => issue.path[0] === 'parentMessageId',
      );
      res.status(400).json({
        error: parsed.error.errors.map((issue) => issue.message).join(', '),
        code: invalidParent ? 'invalid_parent' : 'invalid_body',
      });
      return;
    }
    const message = await sendMessage(actorOf(req), channelId, parsed.data);
    res.status(201).json({ message });
  }),
);

router.patch(
  '/messages/:id',
  chatSendLimiter,
  handle(async (req, res) => {
    const messageId = parseId(req.params.id);
    if (!messageId) {
      res.status(400).json({ error: 'Identifiant de message invalide', code: 'invalid_message_id' });
      return;
    }
    const parsed = editMessageSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: parsed.error.errors.map((issue) => issue.message).join(', '),
        code: 'invalid_body',
      });
      return;
    }
    const message = await editMessage(actorOf(req), messageId, parsed.data.body);
    res.json({ message });
  }),
);

router.delete(
  '/messages/:id',
  handle(async (req, res) => {
    const messageId = parseId(req.params.id);
    if (!messageId) {
      res.status(400).json({ error: 'Identifiant de message invalide', code: 'invalid_message_id' });
      return;
    }
    const message = await deleteMessage(actorOf(req), messageId);
    res.json({ message });
  }),
);

/**
 * Réagir / retirer sa réaction. Le corps est un CODE STABLE, jamais un emoji :
 * la route refuse l'Unicode arbitraire (400 `invalid_reaction`) et le service
 * revalide. Le résultat contient l'agrégat complet, pour que l'UI remplace son
 * état optimiste par la vérité serveur (compteurs des autres inclus).
 */
router.post(
  '/messages/:id/reactions',
  chatReactionLimiter,
  handle(async (req, res) => {
    const messageId = parseId(req.params.id);
    if (!messageId) {
      res.status(400).json({ error: 'Identifiant de message invalide', code: 'invalid_message_id' });
      return;
    }
    const parsed = reactionSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: parsed.error.errors.map((issue) => issue.message).join(', '),
        code: 'invalid_reaction',
      });
      return;
    }
    res.json(await toggleReaction(actorOf(req), messageId, parsed.data.reaction));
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

router.post(
  '/channels/:id/unread',
  handle(async (req, res) => {
    const channelId = parseId(req.params.id);
    if (!channelId) {
      res.status(400).json({ error: 'Identifiant de canal invalide', code: 'invalid_channel_id' });
      return;
    }
    res.json(await markChannelUnread(actorOf(req), channelId));
  }),
);

router.patch(
  '/channels/:id/prefs',
  handle(async (req, res) => {
    const channelId = parseId(req.params.id);
    if (!channelId) {
      res.status(400).json({ error: 'Identifiant de canal invalide', code: 'invalid_channel_id' });
      return;
    }
    const parsed = prefsSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: parsed.error.errors.map((issue) => issue.message).join(', '),
        code: 'invalid_prefs',
      });
      return;
    }
    const prefs = await upsertChannelPrefs(actorOf(req), channelId, parsed.data);
    res.json({ prefs });
  }),
);

router.post(
  '/channels/:id/leave',
  handle(async (req, res) => {
    const channelId = parseId(req.params.id);
    if (!channelId) {
      res.status(400).json({ error: 'Identifiant de canal invalide', code: 'invalid_channel_id' });
      return;
    }
    res.json(await leaveChannel(actorOf(req), channelId));
  }),
);

router.delete(
  '/channels/:id/leave-request',
  handle(async (req, res) => {
    const channelId = parseId(req.params.id);
    if (!channelId) {
      res.status(400).json({ error: 'Identifiant de canal invalide', code: 'invalid_channel_id' });
      return;
    }
    res.json(await cancelLeaveRequest(actorOf(req), channelId));
  }),
);

router.post(
  '/channels/:id/leave-request',
  handle(async (req, res) => {
    const channelId = parseId(req.params.id);
    if (!channelId) {
      res.status(400).json({ error: 'Identifiant de canal invalide', code: 'invalid_channel_id' });
      return;
    }
    const request = await requestChannelLeave(actorOf(req), channelId);
    res.status(201).json({ request });
  }),
);

// ---------------------------------------------------------------------------
// Administration — routeur séparé, protégé ENTIÈREMENT par requireRole('admin')
// ---------------------------------------------------------------------------

export const adminChatRouter = Router();
adminChatRouter.use(authMiddleware, requireRole('admin'));

adminChatRouter.get(
  '/leave-requests',
  handle(async (req, res) => {
    res.json({ requests: await listLeaveRequests(req.user!.userId) });
  }),
);

adminChatRouter.post(
  '/leave-requests/:id/approve',
  handle(async (req, res) => {
    const id = parseId(req.params.id);
    if (!id) {
      res.status(400).json({ error: 'Identifiant de demande invalide', code: 'invalid_request_id' });
      return;
    }
    res.json(await decideLeaveRequest(actorOf(req), id, true));
  }),
);

adminChatRouter.post(
  '/leave-requests/:id/reject',
  handle(async (req, res) => {
    const id = parseId(req.params.id);
    if (!id) {
      res.status(400).json({ error: 'Identifiant de demande invalide', code: 'invalid_request_id' });
      return;
    }
    res.json(await decideLeaveRequest(actorOf(req), id, false));
  }),
);

adminChatRouter.get(
  '/directs',
  handle(async (_req, res) => {
    res.json({ directs: await listDirectMetadata() });
  }),
);

adminChatRouter.post(
  '/channels',
  handle(async (req, res) => {
    const parsed = createChannelSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: parsed.error.errors.map((issue) => issue.message).join(', '),
        code: 'invalid_channel',
      });
      return;
    }
    const channel = await createCustomChannel(actorOf(req), parsed.data);
    res.status(201).json({ channel });
  }),
);

adminChatRouter.patch(
  '/channels/:id',
  handle(async (req, res) => {
    const channelId = parseId(req.params.id);
    if (!channelId) {
      res.status(400).json({ error: 'Identifiant de canal invalide', code: 'invalid_channel_id' });
      return;
    }
    const parsed = updateChannelSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: parsed.error.errors.map((issue) => issue.message).join(', '),
        code: 'invalid_channel',
      });
      return;
    }
    const channel = await updateCustomChannel(actorOf(req), channelId, parsed.data);
    res.json({ channel });
  }),
);

adminChatRouter.get(
  '/channels/archived',
  handle(async (req, res) => {
    res.json({ channels: await listArchivedCustomChannels(actorOf(req)) });
  }),
);

adminChatRouter.put(
  '/channels/:id/members',
  handle(async (req, res) => {
    const channelId = parseId(req.params.id);
    if (!channelId) {
      res.status(400).json({ error: 'Identifiant de canal invalide', code: 'invalid_channel_id' });
      return;
    }
    const parsed = replaceMembersSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: parsed.error.errors.map((issue) => issue.message).join(', '),
        code: 'invalid_members',
      });
      return;
    }
    const members = await replaceCustomChannelMembers(actorOf(req), channelId, parsed.data.memberIds);
    res.json({ members });
  }),
);

export default router;
