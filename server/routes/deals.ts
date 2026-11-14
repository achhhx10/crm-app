import { Router, Response } from 'express';
import { z } from 'zod';
import { db } from '../db/index.js';
import { deals, contacts, dealLineItems, offers } from '../db/schema.js';
import { eq, desc, sql, count, and } from 'drizzle-orm';
import { authMiddleware, requireRole, AuthRequest } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import { resolveRange } from '../utils/dateRange.js';
import { parseId } from '../utils/paramId.js';
import { emitEvent } from '../utils/events.js';
import {
  canWriteContact,
  CONTACT_WRITE_REFUSALS,
  type ContactOwnershipRow,
  type ContactWriteBlock,
} from '../utils/ownership.js';
import { evaluateCloseDeal } from '../services/training.js';
import {
  applyDealStatusChange,
  applyDealTransition,
  DealTransitionError,
} from '../services/deals.js';
import {
  allowedDealEvents,
  DEAL_EVENTS,
  DEAL_STATES,
  findDealTransition,
  isTerminalDealState,
  type DealEvent,
  type DealState,
} from '../domain/deal.machine.js';
import { audit } from '../utils/audit.js';

// Même vocabulaire que la contrainte CHECK deals_status_check (0004) : un
// statut inconnu est refusé en 400 par la validation, pas en 500 par PostgreSQL.
const DEAL_STATUSES = DEAL_STATES;

const dealSchema = z.object({
  contactId: z.number().int().positive(),
  amount: z.number().positive().optional().nullable(),
  siteType: z.string().optional(),
  status: z.enum(DEAL_STATUSES).optional()
});

const dealUpdateSchema = dealSchema.partial();

/**
 * Corps de `POST /api/deals/:id/transitions`.
 *
 * `expectedFrom` est OBLIGATOIRE : c'est la protection contre deux onglets
 * ouverts sur la même affaire. Un client qui ne sait pas dans quel état il est
 * doit relire l'affaire avant d'agir, pas envoyer une transition à l'aveugle.
 */
const dealTransitionSchema = z.object({
  event: z.enum(DEAL_EVENTS),
  expectedFrom: z.enum(DEAL_STATES),
  reason: z.string().trim().max(2_000).optional().nullable(),
  idempotencyKey: z.string().trim().min(1).max(200).optional().nullable(),
});

/** Réponse uniforme des refus de machine : l'UI peut se resynchroniser. */
function sendDealTransitionError(res: Response, error: DealTransitionError): void {
  res.status(error.status).json({
    error: error.message,
    code: error.code,
    current: error.current,
    allowedEvents: error.allowedEvents,
  });
}

const router = Router();

function isAdmin(req: AuthRequest): boolean {
  return req.user?.role === 'admin';
}

const DEAL_UPDATE_FIELDS = ['contactId', 'amount', 'siteType', 'status'];

// ---------------------------------------------------------------------------
// ÉCRITURE : un deal s'écrit SUR un prospect, donc la règle d'ownership des
// sous-ressources s'applique. Elle vit dans `utils/ownership.ts`
// (`canWriteContact`) ; cette route la rejouait en local et la dégradait :
// `db.select()` ramenait bien `archived_at`, mais aucun test ne le regardait.
// Un deal pouvait donc être créé ou modifié sur un prospect archivé, alors que
// la MÊME écriture sur une note interne ou un rendez-vous était refusée en 409
// (`contactExtras.ts`). Même opération, deux verdicts selon le type d'écriture :
// c'est le défaut corrigé ici.
//
// Les refus sont repris tels quels de `CONTACT_WRITE_REFUSALS` (409 pour un
// prospect archivé, 403 sinon) au lieu d'être réinventés route par route.
// ---------------------------------------------------------------------------

/**
 * Même réglage que `contactExtras.ts` : la réservation de la file partagée
 * (`assigned_to IS NULL` réservé à celui qui l'a déjà travaillé) est
 * implémentée dans `canWriteContact` mais PAS appliquée ici, parce que le
 * client avale ces refus. La création de deal sur un prospect non attribué
 * reste donc ouverte à tous les rep, comme elle l'est déjà — ce qui était le
 * comportement d'avant ce correctif, à une exception près : le gel d'archive.
 */
const ENFORCE_SHARED_QUEUE_WRITE = false;

/** Colonnes minimales d'un prospect pour trancher une écriture de deal. */
async function loadDealContact(contactId: number): Promise<ContactOwnershipRow | null> {
  const row = (await db.select({
    assignedTo: contacts.assignedTo,
    // Lu, mais jamais testé par la version précédente : c'était le trou.
    archivedAt: contacts.archivedAt,
  }).from(contacts).where(eq(contacts.id, contactId)))[0];
  return row ?? null;
}

function denyDealWrite(res: Response, reason: ContactWriteBlock): void {
  const refusal = CONTACT_WRITE_REFUSALS[reason];
  // Trace serveur : sans elle, un refus d'écriture est indiagnosticable.
  console.warn(`[deals] écriture refusée (${reason}) — HTTP ${refusal.status}`);
  res.status(refusal.status).json({ error: refusal.message });
}

/** Renvoie `false` après avoir répondu si l'appelant ne peut pas écrire ici. */
function allowDealWrite(req: AuthRequest, contact: ContactOwnershipRow, res: Response): boolean {
  const decision = canWriteContact(req.user, contact);
  if (decision.ok) return true;
  if (decision.reason === 'shared_not_started' && !ENFORCE_SHARED_QUEUE_WRITE) return true;
  denyDealWrite(res, decision.reason);
  return false;
}

/**
 * DROIT DE CONCLURE — `can_close` + capacité `close_deal`.
 *
 * L'admin reste un superutilisateur pour les opérations de gestion, mais un
 * agent doit réunir les deux conditions. Le refus est un 403 métier lisible,
 * pas une panne : l'UI peut afficher la marche à suivre.
 */
async function allowDealClose(
  req: AuthRequest,
  res: Response,
  context?: { current?: string | null; allowedEvents?: DealEvent[] },
): Promise<boolean> {
  if (isAdmin(req)) return true;
  const decision = await evaluateCloseDeal(req.user!.userId);
  if (decision.allowed) return true;
  const failed = decision.barriers.filter((barrier) => !barrier.ok);
  res.status(403).json({
    error: 'Droit de conclure non accordé. Une certification couvrant « close_deal », le flag can_close et (si un programme V2 est publié) les examens finaux sont requis.',
    code: 'close_deal_required',
    // Détail additif : la console et les tests peuvent afficher la barrière
    // exacte qui manque, sans lire un message libre.
    barriers: failed,
    blockReason: failed.map((barrier) => barrier.label).join(' · '),
    // Contexte de machine, quand l'appelant le connaît : l'UI n'a pas à
    // deviner l'état courant après un refus.
    ...(context?.current !== undefined ? { current: context.current } : {}),
    ...(context?.allowedEvents !== undefined ? { allowedEvents: context.allowedEvents } : {}),
  });
  return false;
}

/**
 * Charge une affaire et applique l'ownership : admin = tout, agent = seulement
 * ses affaires. Un id inaccessible reste un 404 pour ne pas révéler l'existence.
 */
async function loadDealForUser(
  id: number,
  req: AuthRequest,
  res: Response,
): Promise<typeof deals.$inferSelect | null> {
  const [deal] = await db.select().from(deals).where(eq(deals.id, id)).limit(1);
  if (!deal) {
    res.status(404).json({ error: 'Deal non trouvé' });
    return null;
  }
  if (!isAdmin(req) && deal.assignedTo !== null && deal.assignedTo !== req.user!.userId) {
    res.status(404).json({ error: 'Deal non trouvé' });
    return null;
  }
  return deal;
}

/** Recalcule le montant de l'affaire à partir de ses lignes. */
async function recomputeDealLines(tx: any, dealId: number) {
  const rows = await tx
    .select({ quantity: dealLineItems.quantity, unitPrice: dealLineItems.unitPrice })
    .from(dealLineItems)
    .where(eq(dealLineItems.dealId, dealId));
  const total = rows.reduce(
    (sum: number, row: { quantity: number; unitPrice: number }) =>
      sum + Number(row.quantity) * Number(row.unitPrice),
    0,
  );
  const amount = rows.length === 0 ? null : Math.round(total * 100) / 100;
  await tx.update(deals).set({ amount }).where(eq(deals.id, dealId));
  const lines = await tx
    .select()
    .from(dealLineItems)
    .where(eq(dealLineItems.dealId, dealId))
    .orderBy(dealLineItems.position, dealLineItems.id);
  return { amount, lines };
}

const lineCreateSchema = z.object({
  offerId: z.number().int().positive().optional().nullable(),
  label: z.string().trim().max(200).optional(),
  description: z.string().max(2_000).optional().nullable(),
  quantity: z.number().positive().max(100_000).optional(),
  unitPrice: z.number().min(0).max(10_000_000).optional(),
});

const lineUpdateSchema = z.object({
  label: z.string().trim().min(1).max(200).optional(),
  description: z.string().max(2_000).optional().nullable(),
  quantity: z.number().positive().max(100_000).optional(),
  unitPrice: z.number().min(0).max(10_000_000).optional(),
});

router.get('/', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.max(1, Math.min(100, Number(req.query.limit) || 20));
    const offset = (page - 1) * limit;

    // Optional per-contact filter (contact detail page). A rep asking for a
    // contact they don't own still only ever sees deals assigned to them.
    const contactIdParam = req.query.contactId != null && req.query.contactId !== '' ? Number(req.query.contactId) : null;
    if (contactIdParam !== null && (!Number.isInteger(contactIdParam) || contactIdParam <= 0)) {
      return res.status(400).json({ error: 'ID de contact invalide' });
    }
    const contactFilter = contactIdParam ? eq(deals.contactId, contactIdParam) : undefined;

    // LEFT JOIN so the client never has to resolve names from a capped contact list.
    const dealColumns = {
      id: deals.id,
      contactId: deals.contactId,
      amount: deals.amount,
      siteType: deals.siteType,
      status: deals.status,
      assignedTo: deals.assignedTo,
      createdAt: deals.createdAt,
      signedAt: deals.signedAt,
      contactName: contacts.businessName,
      contactCity: contacts.city,
      // ÉTAPE commerciale du prospect : `deals.status` ne décrit que l'état du
      // devis (en cours/signé/perdu). L'écran Ventes affiche cette étape réelle
      // et la déplace via l'API contacts ; le champ est en LECTURE seule ici.
      contactStage: contacts.stage,
    };

    let allDeals, totalResult;
    if (isAdmin(req)) {
      allDeals = await db.select(dealColumns).from(deals)
        .leftJoin(contacts, eq(deals.contactId, contacts.id))
        .where(contactFilter)
        .orderBy(desc(deals.createdAt)).limit(limit).offset(offset);
      totalResult = (await db.select({ value: count() }).from(deals).where(contactFilter))[0]?.value ?? 0;
    } else {
      const ownerFilter = eq(deals.assignedTo, req.user!.userId);
      allDeals = await db.select(dealColumns).from(deals)
        .leftJoin(contacts, eq(deals.contactId, contacts.id))
        .where(contactFilter ? and(ownerFilter, contactFilter) : ownerFilter)
        .orderBy(desc(deals.createdAt)).limit(limit).offset(offset);
      totalResult = (await db.select({ value: count() }).from(deals).where(contactFilter ? and(ownerFilter, contactFilter) : ownerFilter))[0]?.value ?? 0;
    }
    res.json({ deals: allDeals, total: totalResult, page, limit });
  } catch (error) {
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

router.get('/stats', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const range = resolveRange(req.query as Record<string, unknown>);
    const uid = req.user!.userId;
    const isAdminUser = isAdmin(req);
    const owner = isAdminUser ? sql`1=1` : sql`${deals.assignedTo} = ${uid}`;

    const createdInRange = sql`${deals.createdAt} >= ${range.from} AND ${deals.createdAt} <= ${range.to}`;
    const signedInRange = sql`${deals.signedAt} >= ${range.from} AND ${deals.signedAt} <= ${range.to}`;

    const totalDeals = (await db.select({ value: count() }).from(deals)
      .where(and(owner, createdInRange)))[0]?.value ?? 0;

    const signedDeals = (await db.select({ value: count() }).from(deals)
      .where(and(owner, createdInRange, eq(deals.status, 'signe'))))[0]?.value ?? 0;

    // All-time signed revenue: a lifetime figure, never date-filtered.
    const totalRevenue = (await db.select({ value: sql<number>`COALESCE(SUM(${deals.amount}), 0)` }).from(deals)
      .where(and(owner, eq(deals.status, 'signe'))))[0]?.value ?? 0;

    // Revenue of the period, attributed on signature date.
    const periodRevenue = (await db.select({ value: sql<number>`COALESCE(SUM(${deals.amount}), 0)` }).from(deals)
      .where(and(owner, eq(deals.status, 'signe'), signedInRange)))[0]?.value ?? 0;

    // Open pipeline: money still in flight, which nothing summed before.
    const openPipeline = (await db.select({ value: sql<number>`COALESCE(SUM(${deals.amount}), 0)` }).from(deals)
      .where(and(owner, eq(deals.status, 'en_cours'))))[0]?.value ?? 0;

    res.json({
      range,
      total: totalDeals,
      signed: signedDeals,
      totalRevenue: Number(totalRevenue),
      periodRevenue: Number(periodRevenue),
      openPipeline: Number(openPipeline),
      closingRate: totalDeals > 0 ? Math.round((signedDeals / totalDeals) * 100) : 0,
    });
  } catch (error) {
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

router.post('/', authMiddleware, validate(dealSchema), async (req: AuthRequest, res: Response) => {
  try {
    const { contactId, amount, siteType, status } = req.body;

    if (!contactId) {
      res.status(400).json({ error: 'contactId requis' });
      return;
    }

    // Un deal ne peut être créé que sur un prospect visible par l'appelant
    // (assigned_to à lui ou non attribué) ; l'admin voit tout.
    // Sans ce contrôle, un commercial peut créer un devis sur le prospect d'un
    // collègue : le deal est crédité à lui (assigned_to) et le prévisionnel de
    // la direction (quality.ts, GROUP BY d.assigned_to) lui attribue la vente
    // d'un prospect qu'il ne possède pas. Même règle que calls.ts:256-262.
    //
    // La décision est désormais déléguée à `canWriteContact` au lieu d'être
    // rejouée en local : le test d'avant ne regardait pas `archived_at`, donc un
    // deal pouvait être créé sur un prospect archivé, alors que la même écriture
    // sur une note ou un RDV y était refusée en 409. Le gel d'archive est
    // désormais appliqué ici comme partout ailleurs, admin compris.
    //
    // Le périmètre couvert est sinon STRICTEMENT celui d'avant : assigné à moi
    // ou non attribué = autorisé ; assigné à un collègue = 403 ; admin =
    // autorisé (hors archivé). Seule l'archive change le verdict, et un
    // prospect inexistant passe de « 500 sur violation de clé étrangère » à 403.
    const contact = await loadDealContact(Number(contactId));
    if (!contact) {
      res.status(403).json({ error: 'Accès interdit' });
      return;
    }
    if (!allowDealWrite(req, contact, res)) return;

    // B — La CRÉATION ne peut pas mint un état terminal.
    //
    // Avant ce correctif, `POST /api/deals { status: 'signe' }` écrivait
    // directement `deals.status='signe'` (et, pour un agent, passait même par
    // le guard de signature) : `signed_at` restait NULL, aucune ligne
    // `deal_transitions` n'existait, et le chiffre d'affaires était compté
    // sans qu'une signature ait jamais eu lieu. Une affaire naît TOUJOURS
    // « en cours » ; `signe`/`perdu` s'obtiennent uniquement par
    // `POST /api/deals/:id/transitions`, qui écrit l'horodatage, l'historique
    // et l'audit dans la même transaction.
    if (status === 'signe' || status === 'perdu') {
      res.status(400).json({
        error:
          `Une affaire se crée toujours « en_cours » : « ${status} » est un état terminal. ` +
          'Utilisez POST /api/deals/:id/transitions avec event « sign » ou « lose ».',
        code: 'invalid_initial_status',
        allowedInitialStatuses: ['en_cours'],
      });
      return;
    }

    const [deal] = await db.insert(deals).values({
      contactId: Number(contactId),
      amount: amount ?? null,
      siteType: siteType || 'vitrine_simple',
      status: 'en_cours',
      assignedTo: req.user!.userId,
    }).returning();
    const c = (await db.select({ businessName: contacts.businessName })
      .from(contacts).where(eq(contacts.id, deal.contactId!)))[0];
    const money = deal.amount != null ? ` · ${deal.amount} EUR` : '';
    await emitEvent({
      req,
      kind: 'deal.created',
      contactIds: [deal.contactId],
      dealId: deal.id,
      summary: `Devis créé — « ${c?.businessName ?? `#${deal.contactId}`} »${money}`,
      payload: { amount: deal.amount ?? null, status: deal.status },
    });
    res.json(deal);
  } catch (error) {
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

router.put('/:id', authMiddleware, validate(dealUpdateSchema), async (req: AuthRequest, res: Response) => {
  try {
    const id = parseId(req.params.id);
    if (id === null) {
      res.status(404).json({ error: 'Deal non trouvé' });
      return;
    }
    const existing = (await db.select().from(deals).where(eq(deals.id, id)))[0];
    if (!existing) {
      res.status(404).json({ error: 'Deal non trouvé' });
      return;
    }

    if (!isAdmin(req) && existing.assignedTo !== null && existing.assignedTo !== req.user!.userId) {
      res.status(403).json({ error: 'Accès interdit' });
      return;
    }

    const updates: Record<string, any> = {};
    for (const f of DEAL_UPDATE_FIELDS) {
      if (f in req.body) updates[f] = req.body[f];
    }

    // Cible de l'écriture : le prospect sur lequel le deal va se retrouver.
    //
    // `contactId` fait partie de DEAL_UPDATE_FIELDS et la boucle ci-dessus le
    // recopie tel quel. Or le seul contrôle de la route portait sur
    // `existing.assignedTo`, c'est-à-dire sur le DEAL, jamais sur le
    // `contactId` NOUVEAU : un rep pouvait donc déplacer son deal vers le
    // prospect d'un collègue. `assigned_to` ne bouge pas (ce n'est pas un vol
    // de chiffre d'affaires direct), mais le deal apparaissait sur la fiche de
    // l'autre et le prévisionnel de la direction (quality.ts) le pondérait avec
    // le stage de ce prospect d'autrui — une fausse attribution commerciale.
    const moves = updates.contactId !== undefined;
    const targetContactId = moves ? Number(updates.contactId) : existing.contactId ?? null;

    if (targetContactId !== null && Number.isInteger(targetContactId)) {
      const target = await loadDealContact(targetContactId);
      if (!target) {
        // On n'écrit pas un deal dans le vide : l'UPDATE aurait levé une
        // violation de clé étrangère, respondue en 500.
        res.status(404).json({ error: 'Prospect non trouvé' });
        return;
      }
      if (moves) {
        // Ownership complet, sur la NOUVELLE cible — y compris le gel d'archive.
        if (!allowDealWrite(req, target, res)) return;
      } else if (target.archivedAt) {
        // Le deal ne change pas de prospect : on n'exige donc PAS la propriété
        // de la fiche (un deal survit à un transfert de prospect, et exiger la
        // propriété ici verrouillerait des deals que l'appelant possède déjà).
        // Seul le gel d'archive s'applique : toute écriture sur un prospect
        // archivé est refusée, y compris pour l'admin, comme sur une note ou
        // un RDV. Avant ce correctif, un PUT sur un deal de prospect archivé
        // passait.
        denyDealWrite(res, 'archived');
        return;
      }
    }

    const requestedStatus = updates.status as string | undefined;
    const statusChanged = requestedStatus !== undefined && requestedStatus !== existing.status;

    // Tout changement de statut passe par la machine — jamais par un UPDATE
    // direct. Un état terminal n'a AUCUNE transition sortante : un PUT qui
    // tenterait de rouvrir une vente signée/perdue est refusé en 409, sans
    // appliquer les autres champs de la requête (écriture tout-ou-rien).
    let transitionedDeal: typeof deals.$inferSelect | null = null;
    if (statusChanged) {
      if (isTerminalDealState(existing.status)) {
        res.status(409).json({
          error: `Une vente « ${existing.status} » est terminale : aucune réouverture n’est possible.`,
          code: 'invalid_transition',
          current: existing.status,
          allowedEvents: [],
        });
        return;
      }
      if (requestedStatus === 'signe') {
        if (
          !(await allowDealClose(req, res, {
            current: existing.status,
            allowedEvents: allowedDealEvents(existing.status as DealState),
          }))
        ) {
          return;
        }
      }
      try {
        const transition = await applyDealStatusChange({
          dealId: id,
          status: requestedStatus,
          actorId: req.user!.userId,
          expectedFrom: existing.status ?? '',
        });
        transitionedDeal = transition.deal;
      } catch (error) {
        if (error instanceof DealTransitionError) {
          sendDealTransitionError(res, error);
          return;
        }
        throw error;
      }
      // Le statut est déjà écrit par la machine ; ne pas le réécrire.
      delete updates.status;
    } else if (updates.status !== undefined) {
      // Statut identique : aucune transition à jouer, et aucune écriture inutile.
      delete updates.status;
    }

    let deal = transitionedDeal ?? existing;
    if (Object.keys(updates).length > 0) {
      [deal] = await db.update(deals).set(updates).where(eq(deals.id, id)).returning();
    }

    // La machine émet déjà l'événement de transition. On n'émet ici que pour
    // une modification de champs hors statut, afin de ne pas doubler le fil.
    if (!statusChanged && Object.keys(updates).length > 0) {
      const c = (await db.select({ businessName: contacts.businessName })
        .from(contacts).where(eq(contacts.id, deal.contactId!)))[0];
      await emitEvent({
        req,
        kind: 'deal.updated',
        contactIds: [deal.contactId],
        dealId: deal.id,
        summary: `Deal mis à jour — « ${c?.businessName ?? `#${deal.contactId}`} »`,
        payload: { amount: deal.amount ?? null, status: deal.status ?? null },
      });
    }
    res.json(deal);
  } catch (error) {
    if (error instanceof DealTransitionError) {
      sendDealTransitionError(res, error);
      return;
    }
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

/**
 * POST /api/deals/:id/transitions — l'API dédiée de la machine.
 *
 * Contrat :
 *   body  { event: 'sign'|'lose', expectedFrom, reason?, idempotencyKey? }
 *   200   { deal, transition, replayed, current, allowedEvents }
 *   403   { code: 'close_deal_required', current, allowedEvents, barriers }
 *   409   { code: 'stale_state'|'invalid_transition'|'idempotency_conflict',
 *           current, allowedEvents }
 *
 * L'ownership est celui du deal (admin = tout, agent = ses affaires). Une
 * affaire inaccessible reste un 404, jamais un 403 qui révélerait son existence.
 */
router.post(
  '/:id/transitions',
  authMiddleware,
  validate(dealTransitionSchema),
  async (req: AuthRequest, res: Response) => {
    try {
      const id = parseId(req.params.id);
      if (id === null) {
        res.status(404).json({ error: 'Deal non trouvé' });
        return;
      }
      const existing = await loadDealForUser(id, req, res);
      if (!existing) return;

      const body = req.body as z.infer<typeof dealTransitionSchema>;
      const currentStatus = existing.status as DealState;
      // Le 409 (état périmé / transition impossible) prime sur le 403 : on ne
      // demande le droit de conclure que si la transition est réellement
      // jouable. Sinon un terminal renverrait 403 au lieu du 409 attendu.
      const playable =
        body.expectedFrom === existing.status && findDealTransition(currentStatus, body.event) !== null;
      if (body.event === 'sign' && playable) {
        // Le service rejoue ce guard dans sa transaction ; l'appel ici permet
        // de renvoyer le détail des barrières à l'UI sans requête supplémentaire.
        if (
          !(await allowDealClose(req, res, {
            current: existing.status ?? null,
            allowedEvents: allowedDealEvents(currentStatus),
          }))
        ) {
          return;
        }
      }

      const result = await applyDealTransition({
        dealId: id,
        event: body.event,
        actorId: req.user!.userId,
        expectedFrom: body.expectedFrom,
        reason: body.reason ?? null,
        idempotencyKey: body.idempotencyKey ?? null,
      });

      const current = result.deal.status as DealState;
      res.json({
        deal: result.deal,
        transition: result.transition,
        replayed: result.replayed,
        current,
        allowedEvents: allowedDealEvents(current),
      });
    } catch (error) {
      if (error instanceof DealTransitionError) {
        sendDealTransitionError(res, error);
        return;
      }
      res.status(500).json({ error: 'Erreur serveur' });
    }
  },
);

// ---------------------------------------------------------------------------
// LIGNES DE DEVIS / CATALOGUE (P06)
// ---------------------------------------------------------------------------

router.get('/:id/lines', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const id = parseId(req.params.id);
    if (id === null) {
      res.status(404).json({ error: 'Deal non trouvé' });
      return;
    }
    const deal = await loadDealForUser(id, req, res);
    if (!deal) return;
    const lines = await db
      .select()
      .from(dealLineItems)
      .where(eq(dealLineItems.dealId, id))
      .orderBy(dealLineItems.position, dealLineItems.id);
    res.json({ lines, amount: deal.amount });
  } catch (error) {
    console.error('Deal lines list error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

router.post('/:id/lines', authMiddleware, validate(lineCreateSchema), async (req: AuthRequest, res: Response) => {
  try {
    const id = parseId(req.params.id);
    if (id === null) {
      res.status(404).json({ error: 'Deal non trouvé' });
      return;
    }
    const deal = await loadDealForUser(id, req, res);
    if (!deal) return;

    const body = req.body as z.infer<typeof lineCreateSchema>;
    let label = body.label?.trim();
    let description = body.description ?? null;
    let unitPrice = body.unitPrice;
    if (body.offerId != null) {
      const [offer] = await db
        .select()
        .from(offers)
        .where(and(eq(offers.id, body.offerId), eq(offers.active, true)))
        .limit(1);
      if (!offer) {
        res.status(400).json({ error: 'Offre introuvable ou inactive', code: 'offer_not_found' });
        return;
      }
      label = label || offer.name;
      description = description ?? offer.description;
      unitPrice = unitPrice ?? offer.unitPrice;
    }
    if (!label) {
      res.status(400).json({ error: 'Le libellé de la ligne est requis', code: 'line_label_required' });
      return;
    }
    if (unitPrice === undefined) {
      res.status(400).json({ error: 'Le prix unitaire est requis pour une ligne libre', code: 'line_price_required' });
      return;
    }

    const result = await db.transaction(async (tx) => {
      const [maxRow] = await tx
        .select({ maxPosition: sql<number>`COALESCE(MAX(${dealLineItems.position}), 0)` })
        .from(dealLineItems)
        .where(eq(dealLineItems.dealId, id));
      const [created] = await tx
        .insert(dealLineItems)
        .values({
          dealId: id,
          offerId: body.offerId ?? null,
          label,
          description,
          quantity: body.quantity ?? 1,
          unitPrice,
          position: Number(maxRow?.maxPosition ?? 0) + 1,
          updatedAt: new Date(),
        })
        .returning();
      const computed = await recomputeDealLines(tx, id);
      return { created, ...computed };
    });

    await audit({
      entity: 'deal',
      entityId: id,
      action: 'line_add',
      actorUserId: req.user!.userId,
      before: null,
      after: { line: result.created, amount: result.amount },
    });
    res.status(201).json({ lines: result.lines, amount: result.amount, line: result.created });
  } catch (error) {
    console.error('Deal line create error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

router.put('/:id/lines/:lineId', authMiddleware, validate(lineUpdateSchema), async (req: AuthRequest, res: Response) => {
  try {
    const id = parseId(req.params.id);
    const lineId = parseId(req.params.lineId);
    if (id === null || lineId === null) {
      res.status(404).json({ error: 'Ligne introuvable' });
      return;
    }
    const deal = await loadDealForUser(id, req, res);
    if (!deal) return;
    const [before] = await db
      .select()
      .from(dealLineItems)
      .where(and(eq(dealLineItems.id, lineId), eq(dealLineItems.dealId, id)))
      .limit(1);
    if (!before) {
      res.status(404).json({ error: 'Ligne introuvable' });
      return;
    }
    const body = req.body as z.infer<typeof lineUpdateSchema>;
    const result = await db.transaction(async (tx) => {
      const [updated] = await tx
        .update(dealLineItems)
        .set({
          ...(body.label !== undefined ? { label: body.label } : {}),
          ...(body.description !== undefined ? { description: body.description } : {}),
          ...(body.quantity !== undefined ? { quantity: body.quantity } : {}),
          ...(body.unitPrice !== undefined ? { unitPrice: body.unitPrice } : {}),
          updatedAt: new Date(),
        })
        .where(and(eq(dealLineItems.id, lineId), eq(dealLineItems.dealId, id)))
        .returning();
      const computed = await recomputeDealLines(tx, id);
      return { updated, ...computed };
    });
    await audit({
      entity: 'deal',
      entityId: id,
      action: 'line_update',
      actorUserId: req.user!.userId,
      before: before,
      after: { line: result.updated, amount: result.amount },
    });
    res.json({ lines: result.lines, amount: result.amount, line: result.updated });
  } catch (error) {
    console.error('Deal line update error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

router.delete('/:id/lines/:lineId', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const id = parseId(req.params.id);
    const lineId = parseId(req.params.lineId);
    if (id === null || lineId === null) {
      res.status(404).json({ error: 'Ligne introuvable' });
      return;
    }
    const deal = await loadDealForUser(id, req, res);
    if (!deal) return;
    const [before] = await db
      .select()
      .from(dealLineItems)
      .where(and(eq(dealLineItems.id, lineId), eq(dealLineItems.dealId, id)))
      .limit(1);
    if (!before) {
      res.status(404).json({ error: 'Ligne introuvable' });
      return;
    }
    const result = await db.transaction(async (tx) => {
      await tx
        .delete(dealLineItems)
        .where(and(eq(dealLineItems.id, lineId), eq(dealLineItems.dealId, id)));
      return recomputeDealLines(tx, id);
    });
    await audit({
      entity: 'deal',
      entityId: id,
      action: 'line_remove',
      actorUserId: req.user!.userId,
      before: before,
      after: { amount: result.amount },
    });
    res.json({ lines: result.lines, amount: result.amount });
  } catch (error) {
    console.error('Deal line delete error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

router.delete('/:id', authMiddleware, requireRole('admin'), async (req, res) => {
  try {
    const targetId = parseId(req.params.id);
    if (targetId === null) {
      res.status(404).json({ error: 'Deal non trouvé' });
      return;
    }
    const deleted = await db.delete(deals).where(eq(deals.id, targetId)).returning({ id: deals.id });
    if (deleted.length === 0) {
      res.status(404).json({ error: 'Deal non trouvé' });
      return;
    }
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

export default router;
