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
  undoSkippedItem,
  updateCampaign,
  upsertAssignmentRule,
  upsertQuota,
  type ClaimResult,
  type ContactFilters,
  type ItemActionResult,
} from '../services/queue.js';
import { QUEUE_MACHINE_MANIFEST } from '../domain/queue.machine.js';
import { authMiddleware, requireAdmin, requireRole, type AuthRequest } from '../middleware/auth.js';
import { isManagerUser } from '../middleware/policy.js';
import { trainingGateMiddleware, checkTrainingGate } from '../middleware/trainingGate.js';
import { onboardingGateMiddleware } from '../middleware/onboardingGate.js';
import { validate } from '../middleware/validate.js';
import { parseId } from '../utils/paramId.js';
import { zurichDayStartSql } from '../utils/zurichTime.js';
import { db } from '../db/index.js';
import { and, asc, eq, isNull, sql } from 'drizzle-orm';
import { campaigns, contacts, queueClaims, queueItems, repPresence } from '../db/schema.js';
import { projectContact } from '../middleware/fieldPolicy.js';

/**
 * API de la file de travail (P1.1).
 *
 * DEUX SURFACES, UN SEUL ROUTEUR :
 *   agent → /next, /mine, /:id/claim|release|skip|complete
 *   admin → /campaigns/*, /stats, /quotas, /items/:id
 *
 * L'ADMIN PEUT AUSSI UTILISER LE COCKPIT (`/next`, `/:id/claim`, `/preview`,
 * `/:id/undo-skip`) pour tester et superviser la file. C'est une exception de
 * RÔLE, pas un élargissement du périmètre : `services/queue.ts` applique les
 * mêmes règles de claim (item non déjà pris, ownership, quotas, visibilité) à
 * l'admin qu'à l'agent. Seul le filtre d'équipe de la sélection est neutralisé
 * pour l'admin (`claimOnce`), car il n'appartient pas à une équipe commerciale.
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

/**
 * Portefeuille uniquement : un manager prospecte SES contacts, jamais la file
 * de campagne. La décision est prise ici, au bord de l'API, puis portée par le
 * paramètre de service `portfolioOnly` — le service ne rejoue pas le rôle.
 */
const isPortfolioOnlyManager = (req: AuthRequest): boolean => isManagerUser(req.user);

function sendError(res: Response, error: unknown): void {
  if (error instanceof QueueError) {
    res.status(error.status).json({
      error: error.message,
      code: error.code,
      ...(error.details.current !== undefined ? { current: error.details.current } : {}),
      ...(error.details.allowedEvents !== undefined
        ? { allowedEvents: [...error.details.allowedEvents] }
        : {}),
      ...(error.details.recovery !== undefined ? { recovery: error.details.recovery } : {}),
      ...(error.details.sessionId !== undefined ? { sessionId: error.details.sessionId } : {}),
    });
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
      // ADDITIF : `queue` = item de campagne réel, `portfolio` = prospect
      // assigné servi hors campagne (item/campagne/claim synthétiques id 0).
      source: result.source,
      item: result.item,
      contact: projectContact(result.contact as unknown as Record<string, unknown>, req.user),
      campaign: result.campaign,
      claim: result.claim,
      reasoning: result.reasoning,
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

function sendItemFailure(
  res: Response,
  result: Pick<ItemActionResult, 'reason' | 'code' | 'current' | 'allowedEvents' | 'sessionId'>,
): void {
  const reason = result.reason;
  const body = {
    error:
      result.code === 'active_call'
        ? 'Un appel est en cours sur cette fiche. Terminez-le ou annulez-le, ou demandez à un administrateur de forcer la transition (le compte rendu sera conservé).'
        : reason === 'not_available'
          ? 'Cette fiche n’est plus disponible'
          : reason === 'not_found'
            ? 'Fiche introuvable'
            : 'Action impossible sur cette fiche',
    reason,
    ...(result.code ? { code: result.code } : {}),
    ...(result.current !== undefined ? { current: result.current } : {}),
    ...(result.allowedEvents !== undefined
      ? { allowedEvents: [...result.allowedEvents] }
      : {}),
    ...(result.sessionId !== undefined && result.sessionId !== null
      ? { sessionId: result.sessionId }
      : {}),
  };
  if (reason === 'not_available') {
    res.status(409).json(body);
    return;
  }
  if (reason === 'quota_concurrent' || reason === 'quota_daily_calls' || reason === 'quota_daily_rdv') {
    res.status(409).json(body);
    return;
  }
  // not_found / not_owned : même réponse pour ne pas révéler l'existence d'une
  // fiche appartenant à un pair.
  res.status(404).json(body);
}

// ---------------------------------------------------------------------------
// AGENT — tirage et prise en charge
// ---------------------------------------------------------------------------

/**
 * `GET /api/queue/next?campaignId=&contactId=` — tire la prochaine fiche.
 *
 * 200 : fiche prise (source + item + contact + campaign + claim).
 * 204 : rien à prendre (`X-Queue-Reason` : no_items | manual | quota_*).
 * 403 : compte désactivé, OU agent sans certification N1 (voir `trainingGate`).
 *
 * L'ADMIN est accepté par la garde de rôle (cockpit de test/supervision) et
 * n'est jamais bloqué par le gate de formation. La sélection du service reste
 * la même : un item déjà claim par un agent n'est jamais volé.
 *
 * LE MANAGER est accepté UNIQUEMENT EN MODE PORTEFEUILLE. Sa garde passe
 * `portfolioOnly` au service : aucun `queue_item` de campagne n'est sélectionné
 * ni claimé, la fiche servie est un contact `contacts.assigned_to = manager`.
 * C'est une restriction, pas une ouverture de la file partagée ; le gate de
 * formation ne le concerne pas (déjà exempté par `trainingGate`).
 *
 * `contactId` est le deep link `/phoning?contact=<id>` : le service renvoie le
 * claim actif sur CE prospect s'il existe, sinon tente de le claim, sinon le
 * sert depuis le portefeuille de l'agent. Un id inaccessible répond 204
 * (`no_items`) — jamais une erreur qui confirmerait son existence.
 *
 * ATOMIQUE : deux appels concurrents ne peuvent pas renvoyer le même item.
 *
 * GATE DE FORMATION : le contrôle de certification est posé AVANT `claimNext`,
 * donc un agent non certifié ne crée aucun claim, ne réserve aucune fiche et
 * ne déplace aucun ownership. Le refus est un 403 structuré
 * (`training_required`), pas une erreur serveur.
 */
router.get(
  '/next',
  requireRole('agent', 'admin', 'manager'),
  trainingGateMiddleware(),
  handle(async (req, res) => {
    const campaignId = req.query.campaignId === undefined ? null : parseId(req.query.campaignId);
    if (req.query.campaignId !== undefined && campaignId === null) {
      throw new QueueError(400, 'invalid_campaign', 'campaignId invalide');
    }
    const contactId = req.query.contactId === undefined ? null : parseId(req.query.contactId);
    if (req.query.contactId !== undefined && contactId === null) {
      throw new QueueError(400, 'invalid_contact', 'contactId invalide');
    }
    const ttl = req.query.ttlSeconds === undefined ? undefined : Number(req.query.ttlSeconds);
    const excludeContactIds = String(req.query.exclude ?? '')
      .split(',')
      .map((value) => Number(value))
      .filter((value) => Number.isInteger(value) && value > 0);
    // PRÉSENCE — « En pause » suspend réellement la distribution. On ne bloque
    // que la pause explicite : un agent sans ligne de présence (ou hors ligne)
    // garde le comportement historique et peut reprendre la main.
    const presence = (
      await db
        .select({ status: repPresence.status })
        .from(repPresence)
        .where(eq(repPresence.userId, req.user!.userId))
        .limit(1)
    )[0];
    if (presence?.status === 'pause') {
      res.setHeader('X-Queue-Reason', 'paused');
      res.status(204).end();
      return;
    }
    const result = await claimNext(req.user!.userId, {
      campaignId,
      contactId,
      ttlSeconds: Number.isFinite(ttl) ? ttl : undefined,
      excludeContactIds,
      portfolioOnly: isPortfolioOnlyManager(req),
    });
    sendClaim(req, res, result);
  }),
);

/**
 * `GET /api/queue/preview` — APERÇU EN LECTURE SEULE DE LA FILE.
 *
 * POURQUOI CETTE ROUTE EXISTE : un agent en formation doit VOIR ce qui
 * l'attend — la file lui fait comprendre l'enjeu de la certification — sans
 * pouvoir le prendre. Le cockpit appelle donc cette route quand le gate
 * refuse `/next`, et affiche « ce qui vous attend » en lecture seule.
 *
 * AUCUNE ÉCRITURE : la requête est un `SELECT` pur, jamais un `UPDATE`, jamais
 * un `INSERT`, jamais un verrou. Aucun claim n'est créé, aucune fiche n'est
 * réservée, aucun ownership ne bouge, le compteur `attempts` ne change pas.
 * Un agent bloqué qui rafraîchit cette route cent fois ne modifie rien — et
 * les tests le vérifient ligne par ligne.
 *
 * LA SÉLECTION EST LA MÊME QUE `/next`, SANS LA PRISE EN CHARGE : mêmes
 * prédicats d'éligibilité (campagne active, contact non archivé/DNC/fusionné,
 * affectation, équipe, absence de claim actif), même ordre de priorité
 * (affectation prioritaire, priorité de campagne, `priority_score` en
 * stratégie `scoring`, position, échéance, id). Ce qui diffère, c'est le
 * verrou : `/next` verrouille la ligne (`FOR UPDATE SKIP LOCKED`) et la mute ;
 * l'aperçu la lit et la rend.
 *
 * LE PORTEFEUILLE EST FILTRÉ COMME `/next` LUI-MÊME : un prospect attribué à
 * l'agent mais actuellement pris en charge par UN PAIR est exclu de
 * l'aperçu, exactement comme `claimPortfolioLead` l'exclut de la prise en
 * charge. Un aperçu qui montrerait une fiche impossible à prendre serait un
 * mensonge — et un agent en formation ne peut pas vérifier le mensonge, il
 * n'a pas le droit de tirer la file.
 *
 * L'aperçu est accessible à l'agent qu'il soit certifié ou non : c'est un
 * droit de LECTURE sur son propre périmètre, pas une récompense.
 *
 * LES CHAMPS SONT PROJETÉS COMME PARTOUT AILLEURS : l'aperçu passe par
 * `projectContact` (liste blanche agent). Un aperçu n'est pas une voie de
 * contournement de la politique de champs.
 *
 * LES QUOTAS NE SONT PAS ÉVALUÉS ICI, ET C'EST VOLONTAIRE : l'aperçu montre
 * le CONTENU DE LA FILE, pas une promesse de prise en charge. Un agent
 * certifié dont le quota est atteint peut voir des fiches qu'il ne prendra
 * pas — la file est la même pour tout le monde, seule la prise en charge est
 * bornée.
 *
 * MANAGER : aperçu EN MODE PORTEFEUILLE SEUL. `queue` est toujours vide et
 * `portfolio` contient ses contacts assignés, y compris ceux qui ont encore un
 * item de campagne (il ne peut pas prendre l'item, mais il peut travailler son
 * prospect). Le front `/phoning` appelle cette route après chaque fiche :
 * l'écran ne casse pas, il affiche simplement 0 fiche de file.
 */
router.get(
  '/preview',
  requireRole('agent', 'admin', 'manager'),
  handle(async (req, res) => {
    const userId = req.user!.userId;
    const limit = Math.min(Math.max(Number(req.query.limit ?? 20) || 20, 1), 100);
    // Équipe principale de l'agent : elle est lue dans la session
    // (`authMiddleware`), jamais dans la requête — un agent ne doit pas
    // pouvoir élargir son périmètre de file.
    const teamId = req.user!.teamId ?? null;
    // MANAGER — l'aperçu suit exactement ce que `/next` peut servir : son
    // portefeuille, jamais la file de campagne. Sans ce drapeau, l'écran
    // afficherait des fiches que le manager ne pourra jamais prendre.
    const portfolioOnly = isPortfolioOnlyManager(req);

    // L'état de formation accompagne l'aperçu : le cockpit peut ainsi afficher
    // le bandeau « Formation requise » même s'il n'a pas (ou plus) la réponse
    // 403 du gate. On passe par la MÊME décision que les routes gardées :
    // aperçu et refus ne peuvent pas se contredire (mode V2 ou repli legacy).
    const decision = await checkTrainingGate(userId, req.user!.role);
    const gate = decision.payload;

    // La file de campagne n'est même pas interrogée pour un manager : aucune
    // lecture de `queue_items` ne peut donc lui faire croire qu'il peut la
    // prendre. `queue` reste un tableau vide, contrat inchangé pour le front.
    let queueList: Array<Record<string, unknown>> = [];
    if (!portfolioOnly) {
      const queueRows = (await db.execute(sql`
        SELECT qi.id, qi.campaign_id, qi.contact_id, qi.attempts, qi.last_outcome,
               c.name AS campaign_name,
               ct.business_name, ct.city, ct.phone, ct.activity
          FROM queue_items qi
          JOIN campaigns c ON c.id = qi.campaign_id
          JOIN contacts ct ON ct.id = qi.contact_id
          LEFT JOIN assignment_rules ar ON ar.campaign_id = c.id AND ar.enabled = TRUE
         WHERE qi.status = 'pending'
           AND c.status = 'active'
           AND (c.start_at IS NULL OR c.start_at <= NOW())
           AND (c.end_at IS NULL OR c.end_at >= NOW())
           AND COALESCE(ct.dnc, 0) = 0
           AND ct.archived_at IS NULL
           AND ct.merged_into IS NULL
           AND (ct.assigned_to IS NULL OR ct.assigned_to = ${userId} OR qi.assigned_to = ${userId})
           AND (qi.assigned_to IS NULL OR qi.assigned_to = ${userId})
           AND (c.team_id IS NULL
                OR (${teamId}::int IS NOT NULL AND c.team_id = ${teamId}::int)
                OR EXISTS (
                     SELECT 1 FROM team_members tm
                      WHERE tm.user_id = ${userId} AND tm.team_id = c.team_id
                   ))
           AND (COALESCE(ar.strategy, 'round_robin') <> 'manual' OR qi.assigned_to = ${userId})
           AND NOT EXISTS (
                 SELECT 1 FROM queue_claims qc
                  WHERE qc.queue_item_id = qi.id AND qc.released_at IS NULL
               )
         ORDER BY
           CASE WHEN qi.assigned_to = ${userId} THEN 0 ELSE 1 END,
           c.priority DESC,
           CASE WHEN COALESCE(ar.strategy, 'round_robin') = 'scoring'
                THEN qi.priority_score ELSE 0 END DESC,
           qi.position ASC,
           qi.due_at ASC NULLS LAST,
           qi.id ASC
         LIMIT ${limit}
      `)) as { rows?: unknown } | null;

      queueList = Array.isArray(queueRows?.rows)
        ? (queueRows!.rows as Array<Record<string, unknown>>)
        : [];
    }

    // En mode portefeuille pur, un contact encore présent dans une campagne
    // reste visible : l'admin l'a confié au manager, et le manager ne peut pas
    // prendre l'item de campagne. L'exclusion historique ne vaut que pour la
    // file normale, où elle évite de resservir une fiche déjà travaillée.
    const campaignItemExclusion = portfolioOnly
      ? sql``
      : sql`AND NOT EXISTS (
          SELECT 1
            FROM queue_items qi
            JOIN campaigns cp ON cp.id = qi.campaign_id
           WHERE qi.contact_id = ct.id
             AND cp.status <> 'closed'
        )`;

    const portfolioRows = (await db.execute(sql`
      SELECT ct.id, ct.business_name, ct.city, ct.phone, ct.activity
        FROM contacts ct
       WHERE ct.assigned_to = ${userId}
         AND COALESCE(ct.dnc, 0) = 0
         AND ct.archived_at IS NULL
         AND ct.merged_into IS NULL
         AND COALESCE(ct.stage, 'identifie') NOT IN ('signe', 'perdu')
         ${campaignItemExclusion}
         AND NOT EXISTS (
               SELECT 1
                 FROM calls cl
                WHERE cl.contact_id = ct.id
                  AND cl.user_id = ${userId}
                  AND cl.date >= ${zurichDayStartSql}
             )
         AND NOT EXISTS (
               SELECT 1
                 FROM queue_claims qc
                 JOIN queue_items qi2 ON qi2.id = qc.queue_item_id
                WHERE qi2.contact_id = ct.id
                  AND qc.released_at IS NULL
                  AND qc.expires_at > NOW()
                  AND qc.user_id IS DISTINCT FROM ${userId}
             )
       ORDER BY ct.updated_at DESC, ct.id DESC
       LIMIT ${limit}
    `)) as { rows?: unknown } | null;

    const portfolioList = Array.isArray(portfolioRows?.rows)
      ? (portfolioRows!.rows as Array<Record<string, unknown>>)
      : [];

    res.json({
      readOnly: true,
      certified: decision.certified,
      level: gate?.level ?? 'N1',
      missing: gate?.missing ?? { modules: [], quizzes: [], roleplays: 0 },
      resumeUrl: gate?.resumeUrl ?? '/training',
      blockReason: gate?.blockReason ?? null,
      details: gate?.details ?? [],
      barriers: gate?.barriers ?? [],
      programKey: gate?.programKey ?? null,
      locale: gate?.locale ?? null,
      counts: { queue: queueList.length, portfolio: portfolioList.length },
      queue: queueList.map((row) => ({
        item: {
          id: Number(row.id),
          campaignId: Number(row.campaign_id),
          contactId: Number(row.contact_id),
          attempts: Number(row.attempts ?? 0),
          lastOutcome: (row.last_outcome as string | null) ?? null,
        },
        // MÊME PROJECTION QUE LES AUTRES RÉPONSES AGENT : l'aperçu ne doit
        // pas devenir une voie de contournement de la politique de champs.
        // `projectContact` ne garde que la liste blanche agent.
        contact: projectContact(
          {
            id: Number(row.contact_id),
            businessName: (row.business_name as string | null) ?? null,
            city: (row.city as string | null) ?? null,
            phone: (row.phone as string | null) ?? null,
            activity: (row.activity as string | null) ?? null,
          },
          req.user,
        ),
        campaign: {
          id: Number(row.campaign_id),
          name: (row.campaign_name as string | null) ?? '',
        },
      })),
      portfolio: portfolioList.map((row) =>
        projectContact(
          {
            id: Number(row.id),
            businessName: (row.business_name as string | null) ?? null,
            city: (row.city as string | null) ?? null,
            phone: (row.phone as string | null) ?? null,
            activity: (row.activity as string | null) ?? null,
          },
          req.user,
        ),
      ),
    });
  }),
);

router.get(
  '/machine',
  handle(async (_req, res) => {
    // Contrat JSON-safe : l'UI dérive ses boutons de CETTE table, pas d'une
    // copie locale des états. `manualEvents` exclut toujours `expire`.
    res.json({ machine: QUEUE_MACHINE_MANIFEST });
  }),
);

/**
 * Prise en charge d'une fiche réservée (lien direct, distribution manuelle).
 *
 * LE MANAGER RESTE REFUSÉ (403 par la garde de rôle) : il ne claim JAMAIS un
 * item de campagne. Son accès au travail passe exclusivement par `/next` en
 * mode portefeuille (`portfolioOnly`). Ne pas ajouter `manager` ici.
 */
router.post(
  '/:id/claim',
  requireRole('agent', 'admin'),
  // Le contact de la fiche est résolu AVANT le claim : la barrière « prospect
  // éligible » (DNC, archivage, périmètre, cooldown) refuse sans écrire.
  trainingGateMiddleware({ queueItemParam: 'id' }),
  // BARRIÈRE DE PRISE EN MAIN : le claim réel est refusé tant que la visite
  // n'est pas terminée (la spec le promet, l'écran seul ne suffisait pas).
  onboardingGateMiddleware(),
  handle(async (req, res) => {
    const id = parseId(req.params.id);
    if (id === null) throw new QueueError(404, 'item_not_found', 'Fiche introuvable');
    const result = await claimItem(req.user!.userId, id, {});
    if (!result.ok && result.reason !== 'disabled') {
      sendItemFailure(res, result);
      return;
    }
    sendClaim(req, res, result);
  }),
);

/** Options communes des transitions d'item (corps facultatif). */
function queueActionOptions(req: AuthRequest): {
  expectedFrom?: (typeof QUEUE_ITEM_STATUSES)[number];
  idempotencyKey?: string | null;
  force?: boolean;
} {
  const body = (req.body ?? {}) as {
    expectedFrom?: unknown;
    idempotencyKey?: unknown;
    force?: unknown;
  };
  const expectedFrom =
    typeof body.expectedFrom === 'string' && QUEUE_ITEM_STATUSES.includes(body.expectedFrom as never)
      ? (body.expectedFrom as (typeof QUEUE_ITEM_STATUSES)[number])
      : undefined;
  const idempotencyKey =
    typeof body.idempotencyKey === 'string' && body.idempotencyKey.trim()
      ? body.idempotencyKey.trim().slice(0, 128)
      : null;
  // `force` n'est jamais une permission d'agent : il faut le rôle admin. Un
  // corps agent qui l'enverrait est ignoré (la fiche reste protégée).
  const force = isAdmin(req) && body.force === true;
  return { expectedFrom, idempotencyKey, force };
}

/** Libère la fiche : elle redevient disponible pour les autres agents. */
router.post(
  '/:id/release',
  handle(async (req, res) => {
    const id = parseId(req.params.id);
    if (id === null) throw new QueueError(404, 'item_not_found', 'Fiche introuvable');
    const options = queueActionOptions(req);
    const result = await releaseItem(req.user!.userId, id, {
      admin: isAdmin(req),
      expectedFrom: options.expectedFrom,
      idempotencyKey: options.idempotencyKey,
      force: options.force,
    });
    if (!result.ok) {
      sendItemFailure(res, result);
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
    const options = queueActionOptions(req);
    const result = await skipItem(req.user!.userId, id, {
      admin: isAdmin(req),
      expectedFrom: options.expectedFrom,
      idempotencyKey: options.idempotencyKey,
      force: options.force,
    });
    if (!result.ok) {
      sendItemFailure(res, result);
      return;
    }
    res.json({ ok: true, item: result.item });
  }),
);

router.post(
  '/:id/undo-skip',
  requireRole('agent', 'admin'),
  handle(async (req, res) => {
    const id = parseId(req.params.id);
    if (id === null) throw new QueueError(404, 'item_not_found', 'Fiche introuvable');
    const result = await undoSkippedItem(req.user!.userId, id);
    if (!result.ok) {
      sendItemFailure(res, result);
      return;
    }
    res.json({ ok: true, item: result.item });
  }),
);

const completeSchema = z.object({
  /** Résultat de l'appel, repris dans queue_items.last_outcome. */
  outcome: z.string().max(120).optional().nullable(),
  /** État attendu : protège d'une complétion sur une fiche reprise. */
  expectedFrom: z.enum(QUEUE_ITEM_STATUSES).optional(),
  /**
   * Idempotence explicite. Un rejeu avec la MÊME clé répond 200 ; une autre
   * clé sur un item déjà terminé répond 409 `idempotency_conflict`.
   */
  idempotencyKey: z.string().max(128).optional().nullable(),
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
    const body = req.body as {
      outcome?: string | null;
      expectedFrom?: (typeof QUEUE_ITEM_STATUSES)[number];
      idempotencyKey?: string | null;
    };
    const result = await completeItem(req.user!.userId, id, {
      outcome: body.outcome ?? null,
      admin: isAdmin(req),
      expectedFrom: body.expectedFrom,
      idempotencyKey: body.idempotencyKey ?? null,
    });
    if (!result.ok) {
      sendItemFailure(res, result);
      return;
    }
    res.json({
      ok: true,
      item: result.item,
      alreadyCompleted: Boolean(result.alreadyCompleted),
      replayed: Boolean(result.replayed),
    });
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
    }, req.user!.userId);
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
    res.json({ campaign: await setCampaignStatus(id, 'paused', req.user!.userId) });
  }),
);

router.post(
  '/campaigns/:id/resume',
  requireAdmin,
  handle(async (req, res) => {
    const id = parseId(req.params.id);
    if (id === null) throw new QueueError(404, 'campaign_not_found', 'Campagne introuvable');
    res.json({ campaign: await setCampaignStatus(id, 'active', req.user!.userId) });
  }),
);

router.post(
  '/campaigns/:id/close',
  requireAdmin,
  handle(async (req, res) => {
    const id = parseId(req.params.id);
    if (id === null) throw new QueueError(404, 'campaign_not_found', 'Campagne introuvable');
    res.json({ campaign: await setCampaignStatus(id, 'closed', req.user!.userId) });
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
    const result = await distributeCampaign(id, {
      limit: Number.isFinite(limit) ? limit : undefined,
      actorId: req.user!.userId,
    });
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
  /**
   * ADMIN — réaffecter pendant un appel actif. Sans ce drapeau la route
   * répond 409 `active_call` ; avec lui la session est close, son compte
   * rendu factuel est écrit, puis la fiche est réaffectée.
   */
  force: z.boolean().optional(),
});

router.patch(
  '/items/:id',
  requireAdmin,
  validate(reassignSchema),
  handle(async (req, res) => {
    const id = parseId(req.params.id);
    if (id === null) throw new QueueError(404, 'item_not_found', 'Fiche introuvable');
    const body = req.body as z.infer<typeof reassignSchema>;
    const item = await reassignItem(id, body.assignedTo, req.user!.userId, {
      force: body.force === true,
    });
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
