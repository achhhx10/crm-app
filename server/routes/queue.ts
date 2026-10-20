import { Router, Response } from 'express';
import { z } from 'zod';
import {
  ASSIGNMENT_STRATEGIES,
  CAMPAIGN_STATUSES,
  QUEUE_ITEM_STATUSES,
  QueueError,
  claimItem,
  claimNext,
  completeItem,
  createCampaign,
  deleteCampaign,
  deleteQuota,
  distributeCampaign,
  enqueueContacts,
  getCampaignDetail,
  listAgentClaims,
  listCampaignItems,
  listCampaigns,
  listCampaignsForAgent,
  listQuotas,
  queueStats,
  reassignItem,
  releaseItem,
  reorderCampaignItems,
  setCampaignStatus,
  skipItem,
  updateCampaign,
  upsertAssignmentRule,
  upsertQuota,
  type ClaimResult,
  type ContactFilters,
} from '../services/queue.js';
import { authMiddleware, requireAdmin, requireRole, type AuthRequest } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import { parseId } from '../utils/paramId.js';
import { db } from '../db/index.js';
import { and, asc, eq, isNull, sql } from 'drizzle-orm';
import { campaigns, contacts, queueClaims, queueItems } from '../db/schema.js';
import { projectContact } from '../middleware/fieldPolicy.js';

/**
 * API de la file de travail (P1.1).
 *
 * DEUX SURFACES, UN SEUL ROUTEUR :
 *   agent → /next, /mine, /:id/claim|release|skip|complete
 *   admin → /campaigns/*, /stats, /quotas, /items/:id
 *
 * Le périmètre agent est appliqué par `services/queue.ts` (ownership du claim,
 * réservation, équipe), pas seulement par ce routeur : une route oubliée ne
 * peut pas élargir l'accès. Les routes admin sont explicitement protégées par
 * `requireAdmin` (middleware/policy.ts), et la protection globale de /api
 * (globalAuth) s'applique en amont.
 */
const router = Router();
router.use(authMiddleware);

const isAdmin = (req: AuthRequest): boolean => req.user?.role === 'admin';

function sendError(res: Response, error: unknown): void {
  if (error instanceof QueueError) {
    res.status(error.status).json({ error: error.message, code: error.code });
    return;
  }
  console.error('[queue] erreur inattendue:', error);
  res.status(500).json({ error: 'Erreur serveur' });
}

/** Enveloppe une route async sans laisser une rejection tuer le process. */
function handle(fn: (req: AuthRequest, res: Response) => Promise<void>) {
  return (req: AuthRequest, res: Response): void => {
    void fn(req, res).catch((error) => sendError(res, error));
  };
}

const dateInput = z.union([z.string(), z.date(), z.null()]).optional();

function toDate(value: string | Date | null | undefined, label: string): Date | null | undefined {
  if (value === undefined) return undefined;
  if (value === null || value === '') return null;
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) throw new QueueError(400, 'invalid_date', `${label} invalide`);
  return date;
}

const filtersSchema = z.object({
  city: z.string().max(120).optional(),
  activity: z.string().max(120).optional(),
  source: z.string().max(80).optional(),
  minRating: z.number().min(0).max(5).optional(),
  maxRating: z.number().min(0).max(5).optional(),
  hasSite: z.string().max(20).optional(),
  stage: z.string().max(40).optional(),
  search: z.string().max(120).optional(),
  onlyUnassigned: z.boolean().optional(),
  createdBefore: dateInput,
  createdAfter: dateInput,
});

function toContactFilters(raw: z.infer<typeof filtersSchema> | undefined): ContactFilters | undefined {
  if (!raw) return undefined;
  return {
    ...raw,
    createdBefore: toDate(raw.createdBefore, 'createdBefore') ?? undefined,
    createdAfter: toDate(raw.createdAfter, 'createdAfter') ?? undefined,
  };
}

const createCampaignSchema = z.object({
  name: z.string().min(1).max(200),
  description: z.string().max(4_000).optional().nullable(),
  status: z.enum(CAMPAIGN_STATUSES).optional(),
  startAt: dateInput,
  endAt: dateInput,
  priority: z.number().int().min(-1_000).max(1_000).optional(),
  scoringConfig: z.record(z.unknown()).optional().nullable(),
  teamId: z.number().int().positive().optional().nullable(),
  strategy: z.enum(ASSIGNMENT_STRATEGIES).optional(),
});

const updateCampaignSchema = createCampaignSchema.partial();

/**
 * Réponse d'un claim réussi — contrat stable pour le front et P1.2.
 *
 * P1.5 — le contact suit la projection agent, exactement comme `/mine` et
 * `/contacts` : `result.contact` est la LIGNE COMPLÈTE lue par le service, et
 * la renvoyer telle quelle exposait `siteUrl`, `source`, `objection`,
 * `archivedBy`, les horodatages d'audit et, demain, tout champ financier ajouté
 * à `contacts`. L'admin garde le payload complet si la route venait à
 * l'autoriser (`projectContact` rend la ligne inchangée pour lui).
 */
function sendClaim(req: AuthRequest, res: Response, result: ClaimResult): void {
  if (result.ok) {
    res.json({
      item: result.item,
      contact: projectContact(result.contact as unknown as Record<string, unknown>, req.user),
      campaign: result.campaign,
      claim: result.claim,
    });
    return;
  }

  if (result.reason === 'disabled') {
    res.status(403).json({ error: 'Compte désactivé ou non commercial', reason: result.reason });
    return;
  }
  // 204 : « rien à prendre maintenant ». Le motif voyage dans un en-tête pour
  // que le front distingue une file vide d'un quota atteint sans parser un corps
  // (204 interdit par la RFC 9110).
  res.status(204).set('X-Queue-Reason', result.reason).end();
}

function sendItemFailure(res: Response, reason: string | undefined): void {
  if (reason === 'not_available') {
    res.status(409).json({ error: 'Cette fiche n’est plus disponible', reason });
    return;
  }
  if (reason === 'quota_concurrent' || reason === 'quota_daily_calls' || reason === 'quota_daily_rdv') {
    res.status(409).json({ error: 'Quota atteint', reason });
    return;
  }
  // not_found / not_owned : même réponse pour ne pas révéler l'existence d'une
  // fiche appartenant à un pair.
  res.status(404).json({ error: 'Fiche introuvable', reason: reason ?? 'not_found' });
}

// ---------------------------------------------------------------------------
// AGENT — tirage et prise en charge
// ---------------------------------------------------------------------------

/**
 * `GET /api/queue/next?campaignId=` — tire la prochaine fiche.
 *
 * 200 : fiche prise (item + contact + campaign + claim).
 * 204 : rien à prendre (`X-Queue-Reason` : no_items | manual | quota_*).
 * 403 : compte désactivé.
 *
 * ATOMIQUE : deux appels concurrents ne peuvent pas renvoyer le même item.
 */
router.get(
  '/next',
  requireRole('agent'),
  handle(async (req, res) => {
    const campaignId = req.query.campaignId === undefined ? null : parseId(req.query.campaignId);
    if (req.query.campaignId !== undefined && campaignId === null) {
      throw new QueueError(400, 'invalid_campaign', 'campaignId invalide');
    }
    const ttl = req.query.ttlSeconds === undefined ? undefined : Number(req.query.ttlSeconds);
    const result = await claimNext(req.user!.userId, {
      campaignId,
      ttlSeconds: Number.isFinite(ttl) ? ttl : undefined,
    });
    sendClaim(req, res, result);
  }),
);

/** Prise en charge d'une fiche réservée (lien direct, distribution manuelle). */
router.post(
  '/:id/claim',
  requireRole('agent'),
  handle(async (req, res) => {
    const id = parseId(req.params.id);
    if (id === null) throw new QueueError(404, 'item_not_found', 'Fiche introuvable');
    const result = await claimItem(req.user!.userId, id, {});
    if (!result.ok && result.reason !== 'disabled') {
      sendItemFailure(res, result.reason);
      return;
    }
    sendClaim(req, res, result);
  }),
);

/** Libère la fiche : elle redevient disponible pour les autres agents. */
router.post(
  '/:id/release',
  handle(async (req, res) => {
    const id = parseId(req.params.id);
    if (id === null) throw new QueueError(404, 'item_not_found', 'Fiche introuvable');
    const result = await releaseItem(req.user!.userId, id, { admin: isAdmin(req) });
    if (!result.ok) {
      sendItemFailure(res, result.reason);
      return;
    }
    res.json({ ok: true, item: result.item });
  }),
);

/** Skip : la fiche sort de la campagne (elle ne revient pas toute seule). */
router.post(
  '/:id/skip',
  handle(async (req, res) => {
    const id = parseId(req.params.id);
    if (id === null) throw new QueueError(404, 'item_not_found', 'Fiche introuvable');
    const result = await skipItem(req.user!.userId, id, { admin: isAdmin(req) });
    if (!result.ok) {
      sendItemFailure(res, result.reason);
      return;
    }
    res.json({ ok: true, item: result.item });
  }),
);

const completeSchema = z.object({
  /** Résultat de l'appel, repris dans queue_items.last_outcome. */
  outcome: z.string().max(120).optional().nullable(),
});

/**
 * CONTRAT P1.2 — `POST /api/queue/:id/complete`
 *
 * P1.2 (journal d'appels) appelle cette route après avoir enregistré l'appel :
 *   POST /api/queue/:id/complete  { "outcome": "rdv_obtenu" }
 *
 * Réponses :
 *   200 { ok: true, item }                    — terminé (ou déjà terminé) ;
 *   404                                       — fiche inconnue / pas à l'agent ;
 *   409                                       — fiche déjà skippée.
 *
 * Idempotent : un rejeu (double-clic, retry réseau) ne crée pas de second
 * événement et ne rouvre pas la fiche.
 */
router.post(
  '/:id/complete',
  validate(completeSchema),
  handle(async (req, res) => {
    const id = parseId(req.params.id);
    if (id === null) throw new QueueError(404, 'item_not_found', 'Fiche introuvable');
    const body = req.body as { outcome?: string | null };
    const result = await completeItem(req.user!.userId, id, {
      outcome: body.outcome ?? null,
      admin: isAdmin(req),
    });
    if (!result.ok) {
      sendItemFailure(res, result.reason);
      return;
    }
    res.json({ ok: true, item: result.item, alreadyCompleted: Boolean(result.alreadyCompleted) });
  }),
);

/**
 * Tous les claims actifs, toutes personnes confondues (admin uniquement).
 *
 * `services/queue.ts` n'expose que `listAgentClaims(userId)` : le périmètre
 * agent est une garantie du service. Pour l'admin, la lecture globale est
 * faite ici, avec exactement les mêmes prédicats d'activité (claim non
 * libéré, non expiré) et la même forme de réponse — sans élargir la fonction
 * agent que d'autres routes utilisent.
 */
async function listAllActiveClaims() {
  return db
    .select({ claim: queueClaims, item: queueItems, contact: contacts, campaign: campaigns })
    .from(queueClaims)
    .innerJoin(queueItems, eq(queueClaims.queueItemId, queueItems.id))
    .innerJoin(contacts, eq(queueItems.contactId, contacts.id))
    .innerJoin(campaigns, eq(queueItems.campaignId, campaigns.id))
    .where(
      and(
        isNull(queueClaims.releasedAt),
        sql`${queueClaims.expiresAt} > NOW()`,
      ),
    )
    .orderBy(asc(queueClaims.expiresAt));
}

/** Travail en cours de l'agent (claims actifs non expirés). */
router.get(
  '/mine',
  handle(async (req, res) => {
    const rawUserId = req.query.userId;
    let requested: number | null = null;
    if (rawUserId !== undefined && rawUserId !== '') {
      requested = parseId(rawUserId);
      if (requested === null) {
        throw new QueueError(400, 'invalid_agent', 'userId invalide');
      }
    }

    if (isAdmin(req)) {
      // Admin : tous les claims actifs, ou ceux d'un agent donné.
      const claims = requested !== null ? await listAgentClaims(requested) : await listAllActiveClaims();
      res.json({ claims });
      return;
    }

    // Agent : ses claims, point. Demander explicitement ceux d'un pair est un
    // refus explicite (403) et non un filtre silencieusement ignoré.
    if (requested !== null && requested !== req.user!.userId) {
      res.status(403).json({ error: 'Accès interdit' });
      return;
    }
    const claims = await listAgentClaims(req.user!.userId);
    // P1.5 — le contact embarqué suit la projection agent : pas de champs
    // financiers ni d'activité d'un pair dans la file de travail.
    res.json({
      claims: claims.map((claim) => ({
        ...claim,
        contact: projectContact(claim.contact as unknown as Record<string, unknown>, req.user),
      })),
    });
  }),
);

// ---------------------------------------------------------------------------
// CAMPAGNES — lecture agent / CRUD admin
// ---------------------------------------------------------------------------

router.get(
  '/campaigns',
  handle(async (req, res) => {
    if (isAdmin(req)) {
      const status = req.query.status as string | undefined;
      if (status !== undefined && !CAMPAIGN_STATUSES.includes(status as never)) {
        throw new QueueError(400, 'invalid_status', 'Statut invalide');
      }
      const includeClosed = req.query.includeClosed === 'true';
      const campaigns = await listCampaigns({
        status: status as (typeof CAMPAIGN_STATUSES)[number] | undefined,
        includeClosed,
      });
      res.json({ campaigns });
      return;
    }
    const campaigns = await listCampaignsForAgent(req.user!.userId);
    res.json({ campaigns });
  }),
);

router.post(
  '/campaigns',
  requireAdmin,
  validate(createCampaignSchema),
  handle(async (req, res) => {
    const body = req.body as z.infer<typeof createCampaignSchema>;
    const { campaign, rule } = await createCampaign({
      name: body.name,
      description: body.description ?? null,
      status: body.status,
      startAt: toDate(body.startAt, 'startAt'),
      endAt: toDate(body.endAt, 'endAt'),
      priority: body.priority,
      scoringConfig: body.scoringConfig ?? null,
      teamId: body.teamId ?? null,
      createdBy: req.user!.userId,
      strategy: body.strategy,
    });
    res.status(201).json({ campaign, rule });
  }),
);

router.get(
  '/campaigns/:id',
  requireAdmin,
  handle(async (req, res) => {
    const id = parseId(req.params.id);
    if (id === null) throw new QueueError(404, 'campaign_not_found', 'Campagne introuvable');
    const detail = await getCampaignDetail(id);
    res.json(detail);
  }),
);

router.patch(
  '/campaigns/:id',
  requireAdmin,
  validate(updateCampaignSchema),
  handle(async (req, res) => {
    const id = parseId(req.params.id);
    if (id === null) throw new QueueError(404, 'campaign_not_found', 'Campagne introuvable');
    const body = req.body as z.infer<typeof updateCampaignSchema>;
    const campaign = await updateCampaign(id, {
      ...(body.name !== undefined ? { name: body.name } : {}),
      ...(body.description !== undefined ? { description: body.description ?? null } : {}),
      ...(body.status !== undefined ? { status: body.status } : {}),
      ...(body.startAt !== undefined ? { startAt: toDate(body.startAt, 'startAt') ?? null } : {}),
      ...(body.endAt !== undefined ? { endAt: toDate(body.endAt, 'endAt') ?? null } : {}),
      ...(body.priority !== undefined ? { priority: body.priority } : {}),
      ...(body.scoringConfig !== undefined ? { scoringConfig: body.scoringConfig ?? null } : {}),
      ...(body.teamId !== undefined ? { teamId: body.teamId ?? null } : {}),
    });
    res.json({ campaign });
  }),
);

router.delete(
  '/campaigns/:id',
  requireAdmin,
  handle(async (req, res) => {
    const id = parseId(req.params.id);
    if (id === null) throw new QueueError(404, 'campaign_not_found', 'Campagne introuvable');
    await deleteCampaign(id);
    res.json({ ok: true });
  }),
);

router.post(
  '/campaigns/:id/pause',
  requireAdmin,
  handle(async (req, res) => {
    const id = parseId(req.params.id);
    if (id === null) throw new QueueError(404, 'campaign_not_found', 'Campagne introuvable');
    res.json({ campaign: await setCampaignStatus(id, 'paused') });
  }),
);

router.post(
  '/campaigns/:id/resume',
  requireAdmin,
  handle(async (req, res) => {
    const id = parseId(req.params.id);
    if (id === null) throw new QueueError(404, 'campaign_not_found', 'Campagne introuvable');
    res.json({ campaign: await setCampaignStatus(id, 'active') });
  }),
);

router.post(
  '/campaigns/:id/close',
  requireAdmin,
  handle(async (req, res) => {
    const id = parseId(req.params.id);
    if (id === null) throw new QueueError(404, 'campaign_not_found', 'Campagne introuvable');
    res.json({ campaign: await setCampaignStatus(id, 'closed') });
  }),
);

const enqueueSchema = z
  .object({
    filters: filtersSchema.optional(),
    contactIds: z.array(z.number().int().positive()).max(5_000).optional(),
    limit: z.number().int().min(1).max(5_000).optional(),
  })
  .refine((value) => (value.contactIds?.length ?? 0) > 0 || Boolean(value.filters), {
    message: 'Indiquez des contactIds ou des filtres',
  });

/** Ajout en masse par filtres (ville, activité, note, source…). */
router.post(
  '/campaigns/:id/contacts',
  requireAdmin,
  validate(enqueueSchema),
  handle(async (req, res) => {
    const id = parseId(req.params.id);
    if (id === null) throw new QueueError(404, 'campaign_not_found', 'Campagne introuvable');
    const body = req.body as z.infer<typeof enqueueSchema>;
    const result = await enqueueContacts(id, {
      filters: toContactFilters(body.filters),
      contactIds: body.contactIds,
      limit: body.limit,
    });
    res.status(201).json(result);
  }),
);

router.post(
  '/campaigns/:id/distribute',
  requireAdmin,
  handle(async (req, res) => {
    const id = parseId(req.params.id);
    if (id === null) throw new QueueError(404, 'campaign_not_found', 'Campagne introuvable');
    const limit = req.body?.limit === undefined ? undefined : Number(req.body.limit);
    const result = await distributeCampaign(id, { limit: Number.isFinite(limit) ? limit : undefined });
    res.json(result);
  }),
);

const reorderSchema = z.object({
  itemIds: z.array(z.number().int().positive()).max(5_000),
});

router.post(
  '/campaigns/:id/reorder',
  requireAdmin,
  validate(reorderSchema),
  handle(async (req, res) => {
    const id = parseId(req.params.id);
    if (id === null) throw new QueueError(404, 'campaign_not_found', 'Campagne introuvable');
    const body = req.body as z.infer<typeof reorderSchema>;
    res.json(await reorderCampaignItems(id, body.itemIds));
  }),
);

const ruleSchema = z.object({
  strategy: z.enum(ASSIGNMENT_STRATEGIES),
  config: z.record(z.unknown()).optional(),
  enabled: z.boolean().optional(),
});

router.put(
  '/campaigns/:id/rules',
  requireAdmin,
  validate(ruleSchema),
  handle(async (req, res) => {
    const id = parseId(req.params.id);
    if (id === null) throw new QueueError(404, 'campaign_not_found', 'Campagne introuvable');
    const body = req.body as z.infer<typeof ruleSchema>;
    const rule = await upsertAssignmentRule(id, {
      strategy: body.strategy,
      config: body.config,
      enabled: body.enabled,
    });
    res.json({ rule });
  }),
);

router.get(
  '/campaigns/:id/items',
  requireAdmin,
  handle(async (req, res) => {
    const id = parseId(req.params.id);
    if (id === null) throw new QueueError(404, 'campaign_not_found', 'Campagne introuvable');
    const status = req.query.status as string | undefined;
    if (status !== undefined && !QUEUE_ITEM_STATUSES.includes(status as never)) {
      throw new QueueError(400, 'invalid_status', 'Statut d’item invalide');
    }
    const assignedTo =
      req.query.assignedTo === undefined
        ? undefined
        : req.query.assignedTo === 'null'
          ? null
          : parseId(req.query.assignedTo);
    if (assignedTo === null && req.query.assignedTo !== 'null') {
      throw new QueueError(400, 'invalid_agent', 'assignedTo invalide');
    }
    const order = req.query.order as 'position' | 'score' | 'recent' | undefined;
    if (order !== undefined && !['position', 'score', 'recent'].includes(order)) {
      throw new QueueError(400, 'invalid_order', 'order invalide');
    }
    const result = await listCampaignItems(id, {
      status: status as (typeof QUEUE_ITEM_STATUSES)[number] | undefined,
      assignedTo,
      limit: req.query.limit === undefined ? undefined : Number(req.query.limit),
      offset: req.query.offset === undefined ? undefined : Number(req.query.offset),
      order,
    });
    res.json(result);
  }),
);

// ---------------------------------------------------------------------------
// ADMIN — statistiques, réaffectation, quotas
// ---------------------------------------------------------------------------

router.get(
  '/stats',
  requireAdmin,
  handle(async (req, res) => {
    const campaignId = req.query.campaignId === undefined ? null : parseId(req.query.campaignId);
    if (req.query.campaignId !== undefined && campaignId === null) {
      throw new QueueError(400, 'invalid_campaign', 'campaignId invalide');
    }
    res.json(await queueStats(campaignId));
  }),
);

const reassignSchema = z.object({
  assignedTo: z.number().int().positive().nullable(),
});

router.patch(
  '/items/:id',
  requireAdmin,
  validate(reassignSchema),
  handle(async (req, res) => {
    const id = parseId(req.params.id);
    if (id === null) throw new QueueError(404, 'item_not_found', 'Fiche introuvable');
    const body = req.body as z.infer<typeof reassignSchema>;
    const item = await reassignItem(id, body.assignedTo, req.user!.userId);
    res.json({ item });
  }),
);

const quotaSchema = z.object({
  campaignId: z.number().int().positive().nullable().optional(),
  dailyCalls: z.number().int().min(0).nullable().optional(),
  dailyRdv: z.number().int().min(0).nullable().optional(),
  maxConcurrent: z.number().int().min(0).nullable().optional(),
});

router.get(
  '/quotas',
  requireAdmin,
  handle(async (_req, res) => {
    res.json({ quotas: await listQuotas() });
  }),
);

router.put(
  '/quotas/:userId',
  requireAdmin,
  validate(quotaSchema),
  handle(async (req, res) => {
    const userId = parseId(req.params.userId);
    if (userId === null) throw new QueueError(404, 'user_not_found', 'Agent introuvable');
    const body = req.body as z.infer<typeof quotaSchema>;
    const quota = await upsertQuota({
      userId,
      campaignId: body.campaignId ?? null,
      dailyCalls: body.dailyCalls ?? null,
      dailyRdv: body.dailyRdv ?? null,
      maxConcurrent: body.maxConcurrent ?? null,
    });
    res.json({ quota });
  }),
);

router.delete(
  '/quotas/:quotaId',
  requireAdmin,
  handle(async (req, res) => {
    const quotaId = parseId(req.params.quotaId);
    if (quotaId === null) throw new QueueError(404, 'quota_not_found', 'Quota introuvable');
    await deleteQuota(quotaId);
    res.json({ ok: true });
  }),
);

export default router;
