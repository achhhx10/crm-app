import { Router, Response } from 'express';
import { z } from 'zod';
import { db } from '../db/index.js';
import { referrals, contacts } from '../db/schema.js';
import { eq, desc, count, sql, and, inArray } from 'drizzle-orm';
import { authMiddleware, AuthRequest } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import { parseId } from '../utils/paramId.js';
import { emitEvent } from '../utils/events.js';
import {
  canWriteContact,
  canReadContact,
  CONTACT_WRITE_REFUSALS,
  type ContactWriteBlock,
} from '../utils/ownership.js';

const referralSchema = z.object({
  sourceContactId: z.number().int().positive(),
  referredName: z.string().min(1, 'Le nom est requis'),
  referredPhone: z.string().optional().nullable(),
  referredEmail: z.string().email().optional().or(z.literal('')).nullable()
});

// One vocabulary for referrals. The web wrote 'convertie'/'perdue' while mobile
// wrote 'signe'/'perdu', and the counters only ever matched 'signe', so a referral
// converted on the web was counted nowhere and one marked on mobile rendered as
// the raw string 'signe'.
const REFERRAL_STATUSES = ['contacte', 'en_attente', 'signe', 'perdu'] as const;

// Accepts the legacy French vocabulary and stores the canonical one.
const LEGACY_STATUS_MAP: Record<string, string> = {
  convertie: 'signe',
  perdue: 'perdu',
};

function normaliseStatus(value: unknown): string | null {
  if (typeof value !== 'string' || value === '') return null;
  const mapped = LEGACY_STATUS_MAP[value] ?? value;
  return (REFERRAL_STATUSES as readonly string[]).includes(mapped) ? mapped : null;
}

const router = Router();

function isAdmin(req: AuthRequest): boolean {
  return req.user?.role === 'admin';
}

const REFERRAL_UPDATE_FIELDS = ['status', 'referredName', 'referredPhone', 'referredEmail', 'referredContactId'];

/**
 * Refus d'écriture sur le prospect, dans le format canonique.
 *
 * Code et message viennent de `CONTACT_WRITE_REFUSALS` : le refus doit être
 * identique quelle que soit la sous-ressource écrite (note, RDV, appel,
 * recommandation), sinon le front ne peut ni le traiter uniformément ni le
 * distinguer d'une panne.
 */
function denyWrite(res: Response, reason: ContactWriteBlock): void {
  const refusal = CONTACT_WRITE_REFUSALS[reason];
  // Le client avale l'erreur de plusieurs écritures (`catch {}`) : sans trace
  // serveur, un refus est indiagnosticable.
  console.warn(`[referrals] écriture refusée (${reason}) — HTTP ${refusal.status}`);
  res.status(refusal.status).json({ error: refusal.message });
}

async function userContactIds(userId: number): Promise<number[]> {
  const rows = await db.select({ id: contacts.id }).from(contacts)
    .where(eq(contacts.assignedTo, userId));
  return rows.map((r) => r.id);
}

router.get('/', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.max(1, Math.min(100, Number(req.query.limit) || 20));
    const offset = (page - 1) * limit;

    let allReferrals: (typeof referrals.$inferSelect)[];
    let totalResult: number;
    if (isAdmin(req)) {
      allReferrals = await db.select().from(referrals).orderBy(desc(referrals.createdAt)).limit(limit).offset(offset);
      totalResult = (await db.select({ value: count() }).from(referrals))[0]?.value ?? 0;
    } else {
      const ids = await userContactIds(req.user!.userId);
      if (ids.length === 0) {
        allReferrals = [];
        totalResult = 0;
      } else {
        const contactFilter = inArray(referrals.sourceContactId, ids);
        allReferrals = await db.select().from(referrals)
          .where(contactFilter)
          .orderBy(desc(referrals.createdAt)).limit(limit).offset(offset);
        totalResult = (await db.select({ value: count() }).from(referrals).where(contactFilter))[0]?.value ?? 0;
      }
    }
    res.json({ referrals: allReferrals, total: totalResult, page, limit });
  } catch (error) {
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

router.get('/contact/:contactId', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const contactId = parseId(req.params.contactId);
    if (contactId === null) {
      res.status(404).json({ error: 'Prospect non trouvé' });
      return;
    }
    // LECTURE, pas écriture : c'est bien la règle de visibilité — un rep ne voit
    // que SES recommandations, et l'archivage ne ferme PAS la lecture (la fusion
    // de doublons archive une fiche dont l'historique doit rester auditable).
    //
    // La copie locale testait `assigned_to IS NOT NULL AND ≠ moi`, ce qui
    // laissait la file partagée ouverte à tous les reps : durcir la liste des
    // prospects n'aurait pas empêché de lire les recommandations d'un prospect
    // non assigné. `canReadContact` (`utils/ownership.ts`) est désormais la
    // source unique : la file partagée n'est lisible que par l'admin.
    if (!isAdmin(req)) {
      const contact = (await db.select().from(contacts).where(eq(contacts.id, contactId)))[0];
      if (!contact || !canReadContact(req.user, contact)) {
        res.status(403).json({ error: 'Accès interdit' });
        return;
      }
    }
    const contactReferrals = await db.select().from(referrals)
      .where(eq(referrals.sourceContactId, contactId))
      .orderBy(desc(referrals.createdAt));

    const total = contactReferrals.length;
    const signed = contactReferrals.filter(r => normaliseStatus(r.status) === 'signe').length;

    res.json({ referrals: contactReferrals, total, signed });
  } catch (error) {
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

router.get('/stats', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    let totalReferrals, signedReferrals;

    if (isAdmin(req)) {
      totalReferrals = (await db.select({ value: count() }).from(referrals))[0]?.value ?? 0;
      signedReferrals = (await db.select({ value: count() }).from(referrals)
        .where(inArray(referrals.status, ['signe', 'convertie'])))[0]?.value ?? 0;
    } else {
      const ids = await userContactIds(req.user!.userId);
      if (ids.length === 0) {
        totalReferrals = 0;
        signedReferrals = 0;
      } else {
        const contactFilter = inArray(referrals.sourceContactId, ids);
        totalReferrals = (await db.select({ value: count() }).from(referrals).where(contactFilter))[0]?.value ?? 0;
        signedReferrals = (await db.select({ value: count() }).from(referrals)
          .where(and(contactFilter, inArray(referrals.status, ['signe', 'convertie']))))[0]?.value ?? 0;
      }
    }

    res.json({
      total: totalReferrals,
      signed: signedReferrals,
      conversionRate: totalReferrals > 0 ? Math.round((signedReferrals / totalReferrals) * 100) : 0,
    });
  } catch (error) {
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

router.post('/', authMiddleware, validate(referralSchema), async (req: AuthRequest, res: Response) => {
  try {
    const { sourceContactId, referredName, referredPhone, referredEmail } = req.body;

    if (!sourceContactId || !referredName) {
      res.status(400).json({ error: 'sourceContactId et referredName requis' });
      return;
    }

    // --- Contrôle d'accès, à l'entrée --------------------------------------
    //
    // La règle N'EST PAS rejouée ici : elle est dans `canWriteContact`
    // (`utils/ownership.ts`), celle qu'appliquent déjà les notes internes et les
    // rendez-vous. L'ancien test local ne regardait que `assigned_to`, si bien
    // qu'une recommandation pouvait être enregistrée sur un prospect ARCHIVÉ —
    // la même écriture sur une note est refusée en 409, sur une recommandation
    // elle passait en 200. Le prospect gelé réapparaissait ainsi dans
    // l'historique et les statistiques, et l'application se comportait
    // différemment selon le type d'écriture.
    //
    // La fiche est chargée pour TOUT le monde, admin compris : il doit voir
    // l'archivage, et un `sourceContactId` inexistant doit répondre 404 plutôt
    // que de laisser PostgreSQL rejeter l'INSERT (clé étrangère → 500).
    //
    // Le gel d'archive n'a pas d'exception admin, c'est le choix explicite de
    // `canWriteContact` et le seul qui rende « archivé = gelé » vrai : l'admin
    // reste libre partout ailleurs, et le contre-passement est
    // `POST /api/contacts/:id/restore`.
    const contact = (await db
      .select({
        id: contacts.id,
        assignedTo: contacts.assignedTo,
        // Lu, mais jamais testé par l'ancienne version : c'était le trou.
        archivedAt: contacts.archivedAt,
      })
      .from(contacts)
      .where(eq(contacts.id, Number(sourceContactId))))[0];
    if (!contact) {
      res.status(404).json({ error: 'Prospect non trouvé' });
      return;
    }

    const decision = canWriteContact(req.user, contact);
    // `shared_not_started` n'est pas appliqué, comme partout ailleurs : la
    // réservation de la file partagée attend que le front affiche le refus
    // (drapeau ENFORCE_SHARED_QUEUE_WRITE, contactExtras.ts). Le comportement
    // d'avant — recommandation possible sur un prospect non assigné, qui est la
    // file de prospects à traiter — est donc conservé à l'identique.
    if (!decision.ok && decision.reason !== 'shared_not_started') {
      denyWrite(res, decision.reason);
      return;
    }

    const [referral] = await db.insert(referrals).values({
      sourceContactId: Number(sourceContactId),
      referredName,
      referredPhone: referredPhone || null,
      referredEmail: referredEmail || null,
    }).returning();
    const source = (await db.select({ businessName: contacts.businessName })
      .from(contacts).where(eq(contacts.id, referral.sourceContactId!)))[0];
    await emitEvent({
      req,
      kind: 'referral.created',
      contactIds: [referral.sourceContactId],
      summary: `Recommandation : ${referral.referredName} — via « ${source?.businessName ?? `#${referral.sourceContactId}`} »`,
      payload: { referralId: referral.id },
    });
    res.json(referral);
  } catch (error) {
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

router.put('/:id', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const id = parseId(req.params.id);
    if (id === null) {
      res.status(404).json({ error: 'Recommandation non trouvée' });
      return;
    }
    const existing = (await db.select().from(referrals).where(eq(referrals.id, id)))[0];
    if (!existing) {
      res.status(404).json({ error: 'Recommandation non trouvée' });
      return;
    }

    // Le prospect SOURCE est chargé pour tout le monde, admin compris : c'est
    // lui qui est archivé ou non, et lui seul — le gel d'archive doit rendre
    // toute écriture impossible, pas seulement celle des reps. Même règle que
    // pour les notes, les RDV et les appels : `canWriteContact`
    // (`utils/ownership.ts`).
    const source = existing.sourceContactId == null
      ? undefined
      : (await db
          .select({ assignedTo: contacts.assignedTo, archivedAt: contacts.archivedAt })
          .from(contacts).where(eq(contacts.id, existing.sourceContactId)))[0];

    // Comportement d'avant, conservé tel quel : recommandation sans prospect
    // source, ou prospect d'un collègue → 403 pour un rep (l'admin n'a jamais
    // été soumis à ce test et le reste).
    if (!isAdmin(req)
      && (!source || (source.assignedTo !== null && source.assignedTo !== req.user!.userId))) {
      res.status(403).json({ error: 'Accès interdit' });
      return;
    }

    if (source) {
      const decision = canWriteContact(req.user, source);
      // `shared_not_started` reste ouvert : la réservation de la file partagée
      // n'est pas appliquée (drapeau ENFORCE_SHARED_QUEUE_WRITE,
      // contactExtras.ts) et le prospect non assigné était modifiable avant ce
      // correctif.
      if (!decision.ok && decision.reason !== 'shared_not_started') {
        denyWrite(res, decision.reason);
        return;
      }
    }

    const updates: Record<string, any> = {};
    for (const f of REFERRAL_UPDATE_FIELDS) {
      if (f in req.body) updates[f] = req.body[f];
    }
    if (updates.referredContactId !== undefined && updates.referredContactId !== null) {
      updates.referredContactId = Number(updates.referredContactId);
    }
    if ('status' in updates) {
      const canonical = normaliseStatus(updates.status);
      if (!canonical) {
        res.status(400).json({ error: `Statut invalide. Attendu: ${REFERRAL_STATUSES.join(', ')}` });
        return;
      }
      updates.status = canonical;
    }

    const [referral] = await db.update(referrals).set(updates).where(eq(referrals.id, id)).returning();
    res.json(referral);
  } catch (error) {
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

// Referrals are traceability: only an admin may remove one.
router.delete('/:id', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const id = parseId(req.params.id);
    if (id === null) {
      res.status(404).json({ error: 'Recommandation non trouvée' });
      return;
    }
    if (!isAdmin(req)) {
      res.status(403).json({ error: 'Accès interdit' });
      return;
    }
    const [deleted] = await db.delete(referrals).where(eq(referrals.id, id)).returning();
    if (!deleted) {
      res.status(404).json({ error: 'Recommandation non trouvée' });
      return;
    }
    res.json(deleted);
  } catch (error) {
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

export default router;
