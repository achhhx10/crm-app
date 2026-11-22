import { Router, type Request, type Response } from 'express';
import { ipKeyGenerator } from 'express-rate-limit';
import multer from 'multer';
import { z } from 'zod';
import { authMiddleware, requireRole, type AuthRequest } from '../middleware/auth.js';
import { createLimiter } from '../middleware/rateLimit.js';
import { parseId } from '../utils/paramId.js';
import { completeOnboardingStep } from '../services/onboarding.js';
import {
  CHAT_ATTACHMENT_MAX,
  CHAT_ATTACHMENT_UPLOAD_MAX_BYTES,
  CHAT_NOTIFY_LEVELS,
  ChatError,
  assertAttachmentUploadQuota,
  cancelLeaveRequest,
  createAttachment,
  createCustomChannel,
  decideLeaveRequest,
  deleteMessage,
  editMessage,
  forwardMessage,
  getAttachmentForUser,
  getChannelForUser,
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
  markThreadRead,
  normalizeForwardTargets,
  replaceCustomChannelMembers,
  requestChannelLeave,
  sendMessage,
  toggleReaction,
  unreadSummary,
  updateCustomChannel,
  upsertChannelPrefs,
  type ChatActor,
} from '../services/chat.js';
import { deleteDraft, getDraft, upsertDraft } from '../services/chatDrafts.js';
import { getChannelReceipts, signalTyping } from '../services/chatPresence.js';
import { searchChatMessages } from '../services/chatSearch.js';
import { listBookmarks, toggleBookmark } from '../services/chatBookmarks.js';
import { listPins, pinMessage, unpinMessage } from '../services/chatPins.js';
import {
  CHAT_REPORT_NOTE_MAX,
  CHAT_REPORT_REASONS,
  createReport,
  dismissReport,
  listReports,
  resolveReport,
  tombstoneReportedMessage,
} from '../services/chatReports.js';
import {
  ChatStorageConfigurationError,
  ChatStorageNotFoundError,
  ChatStorageUnavailableError,
} from '../services/chatStorage.js';

/**
 * API du chat interne (P2.1, étendu V2 Lot 4).
 *
 *   GET  /api/chat/channels                  → canaux accessibles + non-lu
 *   GET  /api/chat/search                    → recherche transverse (périmètre utilisateur)
 *   GET  /api/chat/channels/:id/messages     → messages racines (curseur `before`)
 *   POST /api/chat/channels/:id/messages     → écrire + mentions + parent de fil
+ *   GET  /api/chat/bookmarks                 → signets personnels (curseur composite)
+ *   POST /api/chat/messages/:id/bookmark     → toggle signet (idempotent)
+ *   GET  /api/chat/channels/:id/pins         → épingles du canal
+ *   POST/DELETE /channels/:id/pins/:messageId→ épingler/désépingler une racine
 *   GET  /api/chat/channels/:id/draft        → brouillon du canal ou du fil
 *   PUT  /api/chat/channels/:id/draft        → upsert (corps vide = suppression)
 *   DELETE /api/chat/channels/:id/draft      → supprime le brouillon
 *   POST /api/chat/messages/:id/report       → signale un message (10 / 15 min)
 *   POST /api/chat/messages/:id/forward      → transfère le texte vers 1..5 canaux (24 / 15 min)
 *   GET  /api/chat/messages/:id/replies      → fil : racine + réponses (curseur)
 *   POST /api/chat/messages/:id/read         → marque le fil lu (curseur id)
 *   POST /api/chat/messages/:id/reactions    → toggle réaction (rate-limited)
 *   POST /api/chat/channels/:id/attachments  → upload image/audio (2 Mio) ou PDF/ZIP (10 Mio)
 *   GET  /api/chat/attachments/:id           → octets authentifiés (inline ou téléchargement)
 *   POST /api/chat/channels/:id/read         → avancer le curseur
 *   GET  /api/chat/unread                    → total + détail par canal
 *   GET  /api/chat/people                    → personnes joignables en direct
 *   POST /api/chat/direct                    → ouvre/retrouve le fil 1:1
 *
 *   POST /api/admin/chat/channels            → crée un canal custom
 *   PATCH /api/admin/chat/channels/:id       → renomme / archive un custom
 *   PUT  /api/admin/chat/channels/:id/members→ remplace les membres explicites
 *   GET  /api/admin/chat/directs             → métadonnées des fils directs
 *   GET  /api/admin/chat/reports             → file de signalements (curseur)
 *   POST /api/admin/chat/reports/:id/resolve → clôt un signalement
 *   POST /api/admin/chat/reports/:id/dismiss → rejette un signalement
 *   POST /api/admin/chat/reports/:id/tombstone → supprime le message signalé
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
    if (error.retryAfterSeconds !== undefined) {
      res.setHeader('Retry-After', String(Math.max(1, Math.ceil(error.retryAfterSeconds))));
    }
    res.status(error.status).json({ error: error.message, code: error.code });
    return;
  }
  if (error instanceof ChatStorageNotFoundError) {
    res.status(404).json({ error: 'Pièce jointe introuvable', code: 'attachment_not_found' });
    return;
  }
  if (
    error instanceof ChatStorageUnavailableError ||
    error instanceof ChatStorageConfigurationError
  ) {
    res.status(503).json({
      error: 'Stockage des pièces jointes indisponible',
      code: 'attachment_storage_unavailable',
    });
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

/**
 * Recherche : 120 requêtes / 15 min / (IP + utilisateur). Une frappe lente
 * déclenche au plus une requête par pause ; 120 borne une boucle automatisée
 * sans gêner un utilisateur qui cherche plusieurs termes à la suite.
 */
const chatSearchLimiter = createLimiter({
  limit: 120,
  message: 'Trop de recherches, veuillez réessayer dans 15 minutes',
  keyGenerator: cleUtilisateur,
});

/**
 * Frappe : 240 signaux / 15 min / (IP + utilisateur).
 *
 * Un client émet au plus un signal toutes les 2,5 s (throttle du hook), soit
 * ~24 signaux pour 15 minutes de frappe CONTINUE. 240 laisse une marge de dix
 * fois supérieure (plusieurs onglets, corrections, réseau lent) tout en fermant
 * la boucle de script. La réponse est 204 : aucun corps à parser côté client.
 */
const chatTypingLimiter = createLimiter({
  limit: 240,
  message: 'Trop de signaux de frappe, veuillez réessayer dans 15 minutes',
  keyGenerator: cleUtilisateur,
});

/**
 * Signalements : 10 / 15 min / (IP + utilisateur).
 *
 * Un signalement est un geste rare et réfléchi. Dix suffisent largement pour
 * une session de modération ordinaire (plusieurs messages problématiques) tout
 * en fermant la boucle de script qui voudrait remplir la file admin.
 */
const chatReportLimiter = createLimiter({
  limit: 10,
  message: 'Trop de signalements, veuillez réessayer dans 15 minutes',
  keyGenerator: cleUtilisateur,
});

/**
 * Transferts : 24 / 15 min / (IP + utilisateur).
 *
 * Un transfert est un geste délibéré mais peut légitimement se répéter
 * (relayer plusieurs messages vers plusieurs canaux). Vingt-quatre couvre une
 * session réelle tout en fermant la boucle de script qui recopierait un canal
 * entier. Un transfert peut créer jusqu'à cinq copies : le quota borne donc
 * aussi la charge d'écriture par trente secondes.
 */
const chatForwardLimiter = createLimiter({
  limit: 24,
  message: 'Trop de transferts, veuillez réessayer dans 15 minutes',
  keyGenerator: cleUtilisateur,
});

/**
 * Upload : memoryStorage UNIQUEMENT — aucun fichier temporaire ne touche le
 * disque. Le plafond dur multer est celui des documents (10 Mio) ; les bornes
 * plus fines (2 Mio image/audio, 10 Mio document) sont appliquées par le
 * service après le sniffing, car elles dépendent du TYPE RÉEL.
 */
const chatAttachmentUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: CHAT_ATTACHMENT_UPLOAD_MAX_BYTES, files: 1 },
});

/**
 * `authMiddleware` + accès au canal + archivage + quota passent AVANT multer :
 * un appelant non autorisé, un canal archivé ou un quota épuisé ne fait jamais
 * parser de multipart.
 */
function requireWritableChannel(req: AuthRequest, res: Response, next: () => void): void {
  const channelId = parseId(req.params.id);
  if (!channelId) {
    res.status(400).json({ error: 'Identifiant de canal invalide', code: 'invalid_channel_id' });
    return;
  }
  void getChannelForUser(actorOf(req), channelId)
    .then((channel) => {
      if (channel.isArchived) {
        throw new ChatError(409, 'channel_archived', 'Ce canal est archivé : upload refusé');
      }
      next();
    })
    .catch((error) => sendError(res, error));
}

/** Pré-contrôle du quota avant parsing : le service revalide sous verrou. */
function requireAttachmentQuota(req: AuthRequest, res: Response, next: () => void): void {
  void assertAttachmentUploadQuota(actorOf(req))
    .then(() => next())
    .catch((error) => sendError(res, error));
}

/** Multer -> JSON stable : 413 pour la taille, 400 pour le reste. */
function uploadSingleAttachment(req: AuthRequest, res: Response, next: () => void): void {
  chatAttachmentUpload.single('file')(req, res, (error: any) => {
    if (!error) {
      next();
      return;
    }
    if (error?.code === 'LIMIT_FILE_SIZE') {
      res.status(413).json({
        error: 'Pièce jointe trop volumineuse (10 Mio maximum)',
        code: 'attachment_too_large',
      });
      return;
    }
    res.status(400).json({
      error: error?.message || 'Fichier invalide',
      code: 'invalid_attachment',
    });
  });
}

const sendMessageSchema = z
  .object({
    // Le corps est optionnel IFF au moins une pièce jointe accompagne l'envoi.
    body: z
      .string()
      .trim()
      .max(2000, 'Le message dépasse 2000 caractères')
      .optional(),
    mentions: z.array(z.number().int().positive()).max(50).optional(),
    /** Réponse de fil : identifiant du message racine, un seul niveau. */
    parentMessageId: z.number().int().positive().optional(),
    /** Pièces jointes déjà uploadées, rattachées transactionnellement. */
    attachmentIds: z
      .array(z.number().int().positive())
      .max(CHAT_ATTACHMENT_MAX, 'Trop de pièces jointes (3 maximum par message)')
      .optional(),
  })
  .refine(
    (value) =>
      (value.body?.length ?? 0) > 0 || (value.attachmentIds?.length ?? 0) > 0,
    { message: 'Le message ne peut pas être vide', path: ['body'] },
  );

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

/**
 * Signets : pagination keyset composite. `before` est l'horodatage ISO du
 * dernier signet reçu, `beforeId` son message_id (départage les créations dans
 * la même milliseconde). Les deux sont optionnels pour la première page.
 */
const bookmarksQuerySchema = z.object({
  before: z
    .string()
    .trim()
    .min(1)
    .refine((value) => !Number.isNaN(Date.parse(value)), {
      message: 'Curseur de signets invalide',
    })
    .optional(),
  beforeId: z.coerce.number().int().positive().optional(),
  limit: z.coerce.number().int().positive().max(100).optional(),
});

/**
 * Frappe : le parent est OPTIONNEL (composeur du canal) mais, s'il est fourni,
 * doit être un entier positif. Le service revalide qu'il s'agit d'une RACINE
 * du même canal : la route ne fait jamais confiance au typage seul.
 */
const typingSchema = z.object({
  parentMessageId: z.number().int().positive().optional(),
});

/** Accusés : un message précis et obligatoire. */
const receiptsQuerySchema = z.object({
  messageId: z.coerce.number().int().positive('Identifiant de message invalide'),
});

/**
 * Brouillon : `parentMessageId` absent/null/chaîne vide désigne le composeur du
 * canal ; un entier positif désigne le fil. Le service revalide que c'est une
 * racine du même canal (un seul niveau).
 */
const draftParentSchema = z.preprocess(
  (value) => (value === '' || value === null ? undefined : value),
  z.coerce.number().int().positive().optional(),
);

const draftQuerySchema = z.object({
  parentMessageId: draftParentSchema,
});

/** Un corps vide est valide : il SUPPRIME le brouillon (contrat PUT). */
const draftBodySchema = z.object({
  body: z.string({
    required_error: 'Le brouillon est obligatoire',
    invalid_type_error: 'Le brouillon doit être un texte',
  }),
  parentMessageId: draftParentSchema,
});

/**
 * Recherche transverse. Le corps du message n'apparaît JAMAIS dans un log :
 * seuls `q`, `before`, `limit` et les filtres avancés sont validés puis passés
 * au service.
 *
 * Les dates sont contrôlées au format `AAAA-MM-JJ` ici ; leur validité réelle
 * et l'ordre `from <= to` sont revalidés par le service, qui renvoie
 * `invalid_date_range` pour une plage inversée.
 */
const searchDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'La date doit être au format AAAA-MM-JJ')
  .optional();

const searchQuerySchema = z.object({
  q: z.string().trim().min(2, 'La recherche doit contenir au moins 2 caractères').max(
    100,
    'La recherche dépasse 100 caractères',
  ),
  before: z.coerce.number().int().positive().optional(),
  limit: z.coerce.number().int().positive().max(50).optional(),
  channelId: z.coerce.number().int().positive().optional(),
  authorId: z.coerce.number().int().positive().optional(),
  from: searchDateSchema,
  to: searchDateSchema,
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
 * Préférences personnelles. Les clés sont optionnelles mais un corps vide est
 * refusé : PATCH doit modifier quelque chose. Les booléens sont stricts (pas de
 * coercition de `"true"`), le service revalide.
 *
 * `notifyLevel` (0039) et l'alias legacy `muted` sont mutuellement exclusifs :
 * les envoyer ensemble renvoie 400 `invalid_prefs` plutôt que de choisir une
 * précédence implicite.
 */
const prefsSchema = z
  .object({
    pinned: z.boolean().optional(),
    muted: z.boolean().optional(),
    archived: z.boolean().optional(),
    notifyLevel: z.enum(CHAT_NOTIFY_LEVELS).optional(),
  })
  .refine(
    (value) =>
      value.pinned !== undefined ||
      value.muted !== undefined ||
      value.archived !== undefined ||
      value.notifyLevel !== undefined,
    { message: 'Aucune préférence demandée' },
  )
  .refine((value) => !(value.notifyLevel !== undefined && value.muted !== undefined), {
    message: 'notifyLevel et muted ne peuvent pas être envoyés ensemble',
    path: ['notifyLevel'],
  });

const listChannelsQuerySchema = z.object({
  includeArchived: z
    .enum(['true', 'false', '1', '0'])
    .optional()
    .transform((value) => value === 'true' || value === '1'),
});

/**
 * Signalement : motif fermé + note libre optionnelle (500 caractères max).
 * Le service revalide : la route est une porte, pas la seule barrière.
 */
const reportSchema = z.object({
  reason: z.enum(CHAT_REPORT_REASONS),
  note: z.string().trim().max(CHAT_REPORT_NOTE_MAX).optional(),
});

/** Note de résolution commune à resolve / dismiss / tombstone. */
const reportResolutionSchema = z.object({
  resolutionNote: z.string().trim().max(CHAT_REPORT_NOTE_MAX).optional(),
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

/**
 * Recherche dans les messages accessibles. Le périmètre vient du service
 * (`listChannels`), jamais d'un identifiant de canal fourni par le client.
 * `q` est obligatoire et borné ; le motif LIKE est échappé côté service.
 */
router.get(
  '/search',
  chatSearchLimiter,
  handle(async (req, res) => {
    const parsed = searchQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({
        error: parsed.error.errors.map((issue) => issue.message).join(', '),
        code: 'invalid_query',
      });
      return;
    }
    res.json(await searchChatMessages(actorOf(req), parsed.data));
  }),
);

/**
 * Signets personnels de l'appelant. Aucun paramètre de périmètre : le service
 * filtre via `listChannels`, donc un signet d'un canal quitté n'apparaît pas.
 * Les tombstones sortent sans corps (`body: null`, `deleted: true`).
 */
router.get(
  '/bookmarks',
  handle(async (req, res) => {
    const parsed = bookmarksQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({
        error: parsed.error.errors.map((issue) => issue.message).join(', '),
        code: 'invalid_query',
      });
      return;
    }
    res.json(await listBookmarks(actorOf(req), parsed.data));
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

/**
 * Upload d'une image. Le multipart n'est parsé qu'APRÈS auth + accès + contrôle
 * d'archivage. Le service revalide tout (taille, signature binaire) : multer ne
 * décide jamais du format.
 */
router.post(
  '/channels/:id/attachments',
  chatSendLimiter,
  requireWritableChannel,
  requireAttachmentQuota,
  uploadSingleAttachment,
  handle(async (req, res) => {
    const channelId = parseId(req.params.id);
    if (!channelId) {
      res.status(400).json({ error: 'Identifiant de canal invalide', code: 'invalid_channel_id' });
      return;
    }
    if (!req.file) {
      res.status(400).json({ error: 'Fichier obligatoire', code: 'invalid_attachment' });
      return;
    }
    const attachment = await createAttachment(actorOf(req), channelId, req.file);
    res.status(201).json({ attachment });
  }),
);

/**
 * Sert les octets d'une pièce jointe. Aucune URL publique, aucun
 * `express.static` : l'accès est revérifié à chaque lecture (uploader seul tant
 * que la pièce n'est pas rattachée, puis périmètre du canal).
 */
router.get(
  '/attachments/:id',
  handle(async (req, res) => {
    const attachmentId = parseId(req.params.id);
    if (!attachmentId) {
      res.status(400).json({ error: 'Identifiant de pièce jointe invalide', code: 'invalid_attachment_id' });
      return;
    }
    const attachment = await getAttachmentForUser(actorOf(req), attachmentId);
    // Repli ASCII pour les clients anciens + filename* UTF-8 pour les accents.
    // `encodeURIComponent` n'encode pas `'`, interdit dans filename* RFC 5987.
    const asciiName = attachment.filename.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '');
    const encodedName = encodeURIComponent(attachment.filename).replace(
      /['()*]/g,
      (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
    );
    // Image et audio s'affichent/lectent en ligne ; un document est TOUJOURS
    // téléchargé (`attachment`), même si son Content-Type est correct.
    const disposition = attachment.kind === 'file' ? 'attachment' : 'inline';
    res.setHeader('Content-Type', attachment.mime);
    res.setHeader('Content-Length', String(attachment.size));
    res.setHeader(
      'Content-Disposition',
      `${disposition}; filename="${asciiName}"; filename*=UTF-8''${encodedName}`,
    );
    // Le navigateur ne doit jamais renifler un autre type ni exécuter un SVG
    // déguisé : la signature binaire est la seule source du Content-Type.
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'");
    res.setHeader('Cache-Control', 'private, no-store');
    res.status(200);

    // S3 : le flux signé est PIPE vers la réponse (aucune URL présignée).
    if (attachment.stream) {
      attachment.stream.on('error', (error) => {
        // Les en-têtes sont déjà partis : on coupe la connexion, sans fuite de
        // contenu ni promesse d'une réponse complète.
        console.error('[chat] flux de pièce jointe interrompu:', error);
        res.destroy(error instanceof Error ? error : new Error('Flux interrompu'));
      });
      attachment.stream.pipe(res);
      return;
    }

    if (!attachment.data) {
      res.status(404).json({ error: 'Pièce jointe introuvable', code: 'attachment_not_found' });
      return;
    }
    res.end(attachment.data);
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

/**
 * Épingles d'un canal. Lecture ouverte à tout membre (même sur un canal
 * archivé) ; le service applique le périmètre via `getChannelForUser`.
 */
router.get(
  '/channels/:id/pins',
  handle(async (req, res) => {
    const channelId = parseId(req.params.id);
    if (!channelId) {
      res.status(400).json({ error: 'Identifiant de canal invalide', code: 'invalid_channel_id' });
      return;
    }
    res.json(await listPins(actorOf(req), channelId));
  }),
);

/**
 * Accusés de lecture d'un message.
 *
 * Le service applique le périmètre du canal AVANT de lire le message, puis
 * n'expose qu'un pair (direct) ou un agrégat (groupe). Aucun curseur par membre
 * n'est renvoyé pour un canal de groupe : le contrat est volontairement borné.
 */
router.get(
  '/channels/:id/receipts',
  handle(async (req, res) => {
    const channelId = parseId(req.params.id);
    if (!channelId) {
      res.status(400).json({ error: 'Identifiant de canal invalide', code: 'invalid_channel_id' });
      return;
    }
    const parsed = receiptsQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({ error: 'Identifiant de message invalide', code: 'invalid_message_id' });
      return;
    }
    res.json(await getChannelReceipts(actorOf(req), channelId, parsed.data.messageId));
  }),
);

/**
 * Signal de frappe éphémère. 204 sans corps : le client n'attend aucun état,
 * seulement la diffusion SSE aux autres membres. Le quota est appliqué AVANT
 * l'accès au canal pour qu'un script ne puisse pas sonder les 403/404 en boucle.
 */
router.post(
  '/channels/:id/typing',
  chatTypingLimiter,
  handle(async (req, res) => {
    const channelId = parseId(req.params.id);
    if (!channelId) {
      res.status(400).json({ error: 'Identifiant de canal invalide', code: 'invalid_channel_id' });
      return;
    }
    const parsed = typingSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: 'Message parent invalide', code: 'invalid_parent' });
      return;
    }
    await signalTyping(actorOf(req), channelId, parsed.data.parentMessageId ?? null);
    res.status(204).end();
  }),
);

/**
 * Brouillon du composeur (canal ou fil). La lecture est personnelle : le
 * service ne joint la ligne que de l'appelant. Un brouillon de fil est validé
 * contre la racine réelle du canal, jamais contre un identifiant deviné.
 */
router.get(
  '/channels/:id/draft',
  handle(async (req, res) => {
    const channelId = parseId(req.params.id);
    if (!channelId) {
      res.status(400).json({ error: 'Identifiant de canal invalide', code: 'invalid_channel_id' });
      return;
    }
    const parsed = draftQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({ error: 'Message parent invalide', code: 'invalid_parent' });
      return;
    }
    const draft = await getDraft(actorOf(req), channelId, parsed.data.parentMessageId ?? null);
    res.json({ draft });
  }),
);

/**
 * Enregistre le brouillon. Un corps vide supprime la ligne et renvoie
 * `{ draft: null }` : l'appelant n'a pas besoin de connaître cet état.
 */
router.put(
  '/channels/:id/draft',
  handle(async (req, res) => {
    const channelId = parseId(req.params.id);
    if (!channelId) {
      res.status(400).json({ error: 'Identifiant de canal invalide', code: 'invalid_channel_id' });
      return;
    }
    const parsed = draftBodySchema.safeParse(req.body);
    if (!parsed.success) {
      const parentInvalid = parsed.error.issues.some((issue) => issue.path[0] === 'parentMessageId');
      res.status(400).json({
        error: parsed.error.errors.map((issue) => issue.message).join(', '),
        code: parentInvalid ? 'invalid_parent' : 'invalid_body',
      });
      return;
    }
    const draft = await upsertDraft(
      actorOf(req),
      channelId,
      parsed.data.body,
      parsed.data.parentMessageId ?? null,
    );
    res.json({ draft });
  }),
);

/** Suppression explicite (le PUT vide fait déjà le ménage). */
router.delete(
  '/channels/:id/draft',
  handle(async (req, res) => {
    const channelId = parseId(req.params.id);
    if (!channelId) {
      res.status(400).json({ error: 'Identifiant de canal invalide', code: 'invalid_channel_id' });
      return;
    }
    const parsed = draftQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({ error: 'Message parent invalide', code: 'invalid_parent' });
      return;
    }
    await deleteDraft(actorOf(req), channelId, parsed.data.parentMessageId ?? null);
    res.json({ deleted: true });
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

/**
 * Marque un fil comme lu. Le client ne fournit AUCUN id de réponse : le
 * serveur calcule `MAX(reply.id)` et applique un `GREATEST` avec le curseur
 * existant, donc deux lectures concurrentes ne peuvent pas le faire reculer.
 * La racine doit être une racine accessible ; une réponse est refusée en 400.
 */
router.post(
  '/messages/:id/read',
  handle(async (req, res) => {
    const messageId = parseId(req.params.id);
    if (!messageId) {
      res.status(400).json({ error: 'Identifiant de message invalide', code: 'invalid_message_id' });
      return;
    }
    res.json(await markThreadRead(actorOf(req), messageId));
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
      // Codes stables : parent de fil, pièces jointes, corps. L'interface peut
      // distinguer un refus de taille (`too_many_attachments`) d'une liste mal
      // typée sans lire le message serveur.
      const issues = parsed.error.issues;
      const firstPath = issues[0]?.path[0];
      let code = 'body_required';
      if (firstPath === 'parentMessageId') {
        code = 'invalid_parent';
      } else if (firstPath === 'attachmentIds') {
        code = issues.some((issue) => issue.code === 'too_big')
          ? 'too_many_attachments'
          : 'invalid_attachments';
      } else if (firstPath === 'mentions') {
        code = 'invalid_mentions';
      } else if (
        issues.some((issue) => issue.code === 'too_big' || issue.code === 'invalid_type')
      ) {
        // Corps trop long ou d'un autre type : ce n'est pas « vide », c'est
        // invalide — le code historique `invalid_body` reste exact.
        code = 'invalid_body';
      }
      res.status(400).json({
        error: parsed.error.errors.map((issue) => issue.message).join(', '),
        code,
      });
      return;
    }
    const message = await sendMessage(actorOf(req), channelId, parsed.data);
    if (req.user!.role === 'agent') {
      void completeOnboardingStep(req.user!.userId, 'chat', 'auto_server', {
        channelId,
        messageId: message.id,
      }).catch(() => undefined);
    }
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
 * Signale un message à la modération.
 *
 * 201 `{ report }` avec `{ id, messageId, status: 'pending', createdAt }`.
 * Refus métier : 400 `cannot_report_own`, 409 `message_deleted`, 409
 * `already_reported`, 403 `channel_forbidden`, 404 `message_not_found`.
 * Le corps du message n'est jamais lu par le service.
 */
router.post(
  '/messages/:id/report',
  chatReportLimiter,
  handle(async (req, res) => {
    const messageId = parseId(req.params.id);
    if (!messageId) {
      res.status(400).json({ error: 'Identifiant de message invalide', code: 'invalid_message_id' });
      return;
    }
    const parsed = reportSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        error: parsed.error.errors.map((issue) => issue.message).join(', '),
        code: 'invalid_report',
      });
      return;
    }
    const report = await createReport(actorOf(req), messageId, parsed.data);
    res.status(201).json({ report });
  }),
);

/**
 * Transfère le TEXTE d'un message vers 1 à 5 canaux (Lot 4c).
 *
 * 201 `{ messages }` : une copie par canal cible, dans l'ordre demandé. Le
 * corps n'est jamais copié dans le journal d'audit ni dans le payload SSE.
 * Refus métier : 400 `invalid_forward` / `too_many_forward_targets` /
 * `forward_empty_body`, 403 `channel_forbidden`, 404 `message_not_found`,
 * 409 `message_deleted` / `channel_archived`.
 *
 * La normalisation (déduplication + borne 1..5) est faite ICI pour exposer un
 * code stable `invalid_forward` même quand la liste est absente ou mal typée ;
 * le service revalide de toute façon avant la moindre écriture.
 */
router.post(
  '/messages/:id/forward',
  chatForwardLimiter,
  handle(async (req, res) => {
    const messageId = parseId(req.params.id);
    if (!messageId) {
      res.status(400).json({ error: 'Identifiant de message invalide', code: 'invalid_message_id' });
      return;
    }
    let channelIds: number[];
    try {
      channelIds = normalizeForwardTargets((req.body ?? {}).channelIds);
    } catch (error) {
      if (error instanceof ChatError) {
        res.status(error.status).json({
          error: error.message,
          code:
            error.code === 'invalid_forward_targets' ? 'invalid_forward' : error.code,
        });
        return;
      }
      throw error;
    }
    const messages = await forwardMessage(actorOf(req), messageId, { channelIds });
    res.status(201).json({ messages });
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

/**
 * Signet personnel : toggle idempotent, aucune notification. Le service
 * revérifie l'accès au canal du message avant l'écriture.
 */
router.post(
  '/messages/:id/bookmark',
  chatReactionLimiter,
  handle(async (req, res) => {
    const messageId = parseId(req.params.id);
    if (!messageId) {
      res.status(400).json({ error: 'Identifiant de message invalide', code: 'invalid_message_id' });
      return;
    }
    res.json(await toggleBookmark(actorOf(req), messageId));
  }),
);

/**
 * Épingler un message racine. Tout membre du canal peut le faire ; le service
 * refuse les réponses (400 `pin_requires_root`), les canaux archivés (409) et
 * le 51e message (409 `pin_limit`). L'audit et l'événement SSE sont émis par le
 * service, jamais par la route.
 */
router.post(
  '/channels/:id/pins/:messageId',
  chatReactionLimiter,
  handle(async (req, res) => {
    const channelId = parseId(req.params.id);
    const messageId = parseId(req.params.messageId);
    if (!channelId) {
      res.status(400).json({ error: 'Identifiant de canal invalide', code: 'invalid_channel_id' });
      return;
    }
    if (!messageId) {
      res.status(400).json({ error: 'Identifiant de message invalide', code: 'invalid_message_id' });
      return;
    }
    res.status(201).json(await pinMessage(actorOf(req), channelId, messageId));
  }),
);

/** Retirer une épingle. Idempotent : une épingle absente renvoie `pinned:false`. */
router.delete(
  '/channels/:id/pins/:messageId',
  chatReactionLimiter,
  handle(async (req, res) => {
    const channelId = parseId(req.params.id);
    const messageId = parseId(req.params.messageId);
    if (!channelId) {
      res.status(400).json({ error: 'Identifiant de canal invalide', code: 'invalid_channel_id' });
      return;
    }
    if (!messageId) {
      res.status(400).json({ error: 'Identifiant de message invalide', code: 'invalid_message_id' });
      return;
    }
    res.json(await unpinMessage(actorOf(req), channelId, messageId));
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

/**
 * File de modération.
 *
 * `status` vaut `pending` (défaut), `resolved`, `dismissed` ou `all`.
 * `cursor` est le `nextCursor` opaque de la page précédente (created_at|id).
 * La réponse porte toujours les compteurs des trois statuts.
 *
 * Confidentialité : le service ne sélectionne jamais le corps d'un message
 * direct ; `messagePreview` reste `null` pour un DM, même pour un admin.
 */
adminChatRouter.get(
  '/reports',
  handle(async (req, res) => {
    res.json(
      await listReports(actorOf(req), {
        status: req.query.status,
        cursor: req.query.cursor,
        limit: req.query.limit,
      }),
    );
  }),
);

adminChatRouter.post(
  '/reports/:id/resolve',
  handle(async (req, res) => {
    const reportId = parseId(req.params.id);
    if (!reportId) {
      res.status(400).json({ error: 'Identifiant de signalement invalide', code: 'invalid_report_id' });
      return;
    }
    const parsed = reportResolutionSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        error: parsed.error.errors.map((issue) => issue.message).join(', '),
        code: 'invalid_resolution',
      });
      return;
    }
    const report = await resolveReport(actorOf(req), reportId, parsed.data);
    res.json({ report });
  }),
);

adminChatRouter.post(
  '/reports/:id/dismiss',
  handle(async (req, res) => {
    const reportId = parseId(req.params.id);
    if (!reportId) {
      res.status(400).json({ error: 'Identifiant de signalement invalide', code: 'invalid_report_id' });
      return;
    }
    const parsed = reportResolutionSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        error: parsed.error.errors.map((issue) => issue.message).join(', '),
        code: 'invalid_resolution',
      });
      return;
    }
    const report = await dismissReport(actorOf(req), reportId, parsed.data);
    res.json({ report });
  }),
);

/**
 * Modération par tombstone depuis un signalement PENDING.
 *
 * Contrairement à `DELETE /api/chat/messages/:id`, un admin NON PARTICIPANT
 * peut modérer un message direct signalé : le service ne passe pas par la
 * garde d'accès du canal. L'audit du message ne contient jamais son corps.
 */
adminChatRouter.post(
  '/reports/:id/tombstone',
  handle(async (req, res) => {
    const reportId = parseId(req.params.id);
    if (!reportId) {
      res.status(400).json({ error: 'Identifiant de signalement invalide', code: 'invalid_report_id' });
      return;
    }
    const parsed = reportResolutionSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        error: parsed.error.errors.map((issue) => issue.message).join(', '),
        code: 'invalid_resolution',
      });
      return;
    }
    res.json(await tombstoneReportedMessage(actorOf(req), reportId, parsed.data));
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
