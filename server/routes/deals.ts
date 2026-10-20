import { Router, Response } from 'express';
import { z } from 'zod';
import { db } from '../db/index.js';
import { deals, contacts } from '../db/schema.js';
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

// Même vocabulaire que la contrainte CHECK deals_status_check (0004) : un
// statut inconnu est refusé en 400 par la validation, pas en 500 par PostgreSQL.
const DEAL_STATUSES = ['en_cours', 'signe', 'perdu'] as const;

const dealSchema = z.object({
  contactId: z.number().int().positive(),
  amount: z.number().positive().optional().nullable(),
  siteType: z.string().optional(),
  status: z.enum(DEAL_STATUSES).optional()
});

const dealUpdateSchema = dealSchema.partial();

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

    const [deal] = await db.insert(deals).values({
      contactId: Number(contactId),
      amount: amount ?? null,
      siteType: siteType || 'vitrine_simple',
      status: status || 'en_cours',
      assignedTo: req.user!.userId,
    }).returning();
    const c = (await db.select({ businessName: contacts.businessName })
      .from(contacts).where(eq(contacts.id, deal.contactId!)))[0];
    const money = deal.amount != null ? ` · ${deal.amount} CHF` : '';
    await emitEvent({
      req,
      kind: deal.status === 'signe' ? 'deal.signed' : 'deal.created',
      contactIds: [deal.contactId],
      dealId: deal.id,
      summary: `${deal.status === 'signe' ? 'Contrat signé' : 'Devis créé'} — « ${c?.businessName ?? `#${deal.contactId}`} »${money}`,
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

    if (updates.status === 'signe' && existing.status !== 'signe') {
      updates.signedAt = new Date();
    }

    const [deal] = await db.update(deals).set(updates).where(eq(deals.id, id)).returning();
    if (Object.keys(updates).length > 0) {
      const c = (await db.select({ businessName: contacts.businessName })
        .from(contacts).where(eq(contacts.id, deal.contactId!)))[0];
      const justSigned = deal.status === 'signe' && existing.status !== 'signe';
      await emitEvent({
        req,
        kind: justSigned ? 'deal.signed' : 'deal.updated',
        contactIds: [deal.contactId],
        dealId: deal.id,
        summary: justSigned
          ? `Contrat signé — « ${c?.businessName ?? `#${deal.contactId}`} »${deal.amount != null ? ` · ${deal.amount} CHF` : ''}`
          : `Deal mis à jour — « ${c?.businessName ?? `#${deal.contactId}`} »`,
        payload: { amount: deal.amount ?? null, status: deal.status ?? null },
      });
    }
    res.json(deal);
  } catch (error) {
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
