import { Router, Response } from 'express';
import { z } from 'zod';
import { and, desc, eq, exists, or, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { calls, contactNotes, contacts, meetings, repTargets, users } from '../db/schema.js';
import { authMiddleware, requireRole, AuthRequest } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import { emitEvent } from '../utils/events.js';
import { parseId } from '../utils/paramId.js';
import {
  canWriteContact,
  isAdmin,
  CONTACT_WRITE_REFUSALS,
  type ContactWriteBlock,
} from '../utils/ownership.js';

/**
 * P2 — sous-ressources du rep sur un prospect : rendez-vous et notes internes,
 * plus les objectifs mensuels (posés par l'admin).
 *
 * VISIBILITÉ (inchangée) : un rep voit les prospects qui lui sont assignés ou
 * non assignés ; jamais ceux d'un collègue.
 *
 * ÉCRITURE (corrigée) : la visibilité ne vaut pas autorisation. Un prospect
 * ARCHIVÉ n'est plus modifiable — ni par un rep, ni par l'admin, ni par son
 * assigné : il est gelé jusqu'à restauration explicite. Un prospect NON ASSIGNÉ
 * reste lisible par tous (c'est la file de prospects à traiter) mais son
 * écriture est réservée à celui qui l'a déjà travaillé.
 *
 * La règle elle-même vit dans `utils/ownership.ts` (`canWriteContact`) : elle
 * est partagée avec les autres routes qui rejouaient le même test en local
 * (`calls.ts`, `deals.ts`, `referrals.ts`, `field.ts`) et le dégradaient.
 */
const router = Router();

/**
 * Durcissement « écriture réservée sur la file partagée », livré mais NON
 * appliqué par défaut.
 *
 * Pourquoi ne pas l'activer : `ContactDetailPage.tsx` avale l'erreur des deux
 * appels concernés — `catch {}` avec le commentaire « le formulaire reste
 * rempli pour réessayer » (lignes 124-145) — et `api.ts` ne remonte rien
 * d'autre qu'une exception. Un refus y serait donc totalement muet : le rep
 * saisit sa note, clique « Ajouter », et la saisie est perdue sans le moindre
 * message. Activer ce drapeau avant que le front affiche le refus reviendrait
 * à perdre des notes de terrain en silence — régression plus grave que le
 * trou qu'il ferme.
 *
 * À passer à `true` le jour où le client affiche le 403 (toast sur
 * `addNote` / `scheduleMeeting`), et non avant. La règle, elle, est déjà
 * implémentée et testable : voir `canWriteContact` dans `utils/ownership.ts`.
 */
const ENFORCE_SHARED_QUEUE_WRITE = false;

type ContactAccess =
  | {
      ok: true;
      contact: { id: number; businessName: string; assignedTo: number | null; archivedAt: Date | null };
    }
  | { ok: false; error: 403 | 404 | 409; reason: ContactWriteBlock | null };

/**
 * Charge le prospect et applique la règle correspondant au mode.
 *
 * `mode: 'read'`  → visibilité seule (l'archivage ne ferme pas la lecture :
 *                    la fusion de doublons archive une fiche dont l'historique
 *                    doit rester auditable).
 * `mode: 'write'` → en plus le gel d'archive et la réservation de la file
 *                    partagée, via `canWriteContact`.
 *
 * Un seul aller-retour : `archived_at` et la revendication sont Lus dans la
 * même requête que la fiche. Les trois EXISTS sont indexés
 * (idx_calls_contact, idx_contact_notes_contact, idx_meetings_contact) et la
 * requête porte sur une clé primaire, donc le surcoût est négligeable.
 */
async function loadContactAccess(
  req: AuthRequest,
  id: number,
  mode: 'read' | 'write',
): Promise<ContactAccess> {
  const uid = req.user!.userId;
  // « J'ai déjà travaillé ce prospect » : une trace à mon nom, elle existe déjà
  // ou elle est en train d'être écrite (premier rep arrivé sur la file).
  // `or()` est typé « SQL | undefined » (signature variadique) alors qu'il rend
  // toujours une SQL ici : le repli ci-dessous ne sert qu'au typage.
  const workedByMe = or(
    exists(
      db.select({ one: sql`1` })
        .from(calls)
        .where(and(eq(calls.contactId, contacts.id), eq(calls.userId, uid))),
    ),
    exists(
      db.select({ one: sql`1` })
        .from(contactNotes)
        .where(and(eq(contactNotes.contactId, contacts.id), eq(contactNotes.authorId, uid))),
    ),
    exists(
      db.select({ one: sql`1` })
        .from(meetings)
        .where(and(eq(meetings.contactId, contacts.id), eq(meetings.userId, uid))),
    ),
  ) ?? sql`false`;

  const contact = (await db.select({
    id: contacts.id,
    businessName: contacts.businessName,
    assignedTo: contacts.assignedTo,
    // Lu, mais jamais testé par l'ancienne version : c'est le trou.
    archivedAt: contacts.archivedAt,
    workedByMe,
  }).from(contacts).where(eq(contacts.id, id)))[0];

  if (!contact) return { ok: false, error: 404, reason: null };

  // Lecture : la règle de visibilité historique, celle de la fiche (`/:id`).
  // Un rep ne voit pas les prospects d'un collègue.
  if (!isAdmin(req.user) && contact.assignedTo !== null && contact.assignedTo !== uid) {
    return { ok: false, error: 403, reason: null };
  }

  // `workedByMe` ne sert qu'à la décision d'écriture : il n'a aucun intérêt
  // hors serveur, il ne sort donc jamais du chargeur.
  const row = {
    id: contact.id,
    businessName: contact.businessName,
    assignedTo: contact.assignedTo,
    archivedAt: contact.archivedAt,
  };

  if (mode === 'read') {
    return { ok: true, contact: row };
  }

  const decision = canWriteContact(req.user, row, { hasWorkedIt: Boolean(contact.workedByMe) });
  if (!decision.ok && !(decision.reason === 'shared_not_started' && !ENFORCE_SHARED_QUEUE_WRITE)) {
    return { ok: false, error: CONTACT_WRITE_REFUSALS[decision.reason].status, reason: decision.reason };
  }

  return { ok: true, contact: row };
}

function deny(res: Response, error: 403 | 404 | 409, reason: ContactWriteBlock | null = null) {
  if (reason) {
    // Le client avale le refus (`ContactDetailPage.tsx` : `catch {}`) : sans
    // trace serveur, un refus d'écriture est indiagnosticable.
    console.warn(`[contactExtras] écriture refusée (${reason}) — HTTP ${error}`);
  }
  const message = reason
    ? CONTACT_WRITE_REFUSALS[reason].message
    : error === 403 ? 'Accès interdit' : 'Prospect non trouvé';
  res.status(error).json({ error: message });
  return;
}

// --- Rendez-vous ---

const meetingSchema = z.object({
  at: z.string().min(10, 'Date et heure requis'),
  mode: z.enum(['visite', 'visio', 'telephone']).optional(),
  address: z.string().max(300).optional().nullable(),
  notes: z.string().max(1000).optional().nullable(),
});

router.post('/contacts/:id/meetings', authMiddleware, validate(meetingSchema), async (req: AuthRequest, res: Response) => {
  try {
    const id = parseId(req.params.id);
    if (id === null) { res.status(404).json({ error: 'Prospect non trouvé' }); return; }
    // Écriture : gel d'archive + réservation de la file partagée.
    const access = await loadContactAccess(req, id, 'write');
    if (!access.ok) { deny(res, access.error, access.reason); return; }

    // Un jour seul (« 2026-03-04 ») devient 10 h : un RDV du matin, pas minuit.
    const at = new Date(req.body.at.length === 10 ? `${req.body.at}T10:00:00` : req.body.at);
    if (Number.isNaN(at.getTime())) {
      res.status(400).json({ error: 'Date invalide' });
      return;
    }
    const [meeting] = await db.insert(meetings).values({
      contactId: id,
      userId: req.user!.userId,
      at,
      mode: req.body.mode || 'visite',
      address: req.body.address || null,
      notes: req.body.notes || null,
    }).returning();
    await emitEvent({
      req,
      kind: 'meeting.scheduled',
      contactIds: [id],
      summary: `Rendez-vous planifié — « ${access.contact.businessName} »`,
      payload: { meetingId: meeting.id, at: at.toISOString(), mode: meeting.mode },
    });
    res.status(201).json(meeting);
  } catch (error) {
    console.error('Create meeting error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

router.get('/contacts/:id/meetings', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const id = parseId(req.params.id);
    if (id === null) { res.status(404).json({ error: 'Prospect non trouvé' }); return; }
    const access = await loadContactAccess(req, id, 'read');
    if (!access.ok) { deny(res, access.error, access.reason); return; }
    const rows = await db
      .select({
        id: meetings.id,
        at: meetings.at,
        mode: meetings.mode,
        address: meetings.address,
        notes: meetings.notes,
        status: meetings.status,
        userId: meetings.userId,
        userName: users.name,
      })
      .from(meetings)
      .leftJoin(users, eq(meetings.userId, users.id))
      .where(eq(meetings.contactId, id))
      .orderBy(desc(meetings.at))
      .limit(50);
    res.json({ meetings: rows });
  } catch (error) {
    console.error('Meetings by contact error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

// --- Notes internes ---

router.get('/contacts/:id/notes', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const id = parseId(req.params.id);
    if (id === null) { res.status(404).json({ error: 'Prospect non trouvé' }); return; }
    const access = await loadContactAccess(req, id, 'read');
    if (!access.ok) { deny(res, access.error, access.reason); return; }
    const rows = await db
      .select({
        id: contactNotes.id,
        body: contactNotes.body,
        tags: contactNotes.tags,
        createdAt: contactNotes.createdAt,
        authorId: contactNotes.authorId,
        authorName: users.name,
      })
      .from(contactNotes)
      .leftJoin(users, eq(contactNotes.authorId, users.id))
      .where(eq(contactNotes.contactId, id))
      .orderBy(desc(contactNotes.createdAt))
      .limit(100);
    res.json({ notes: rows });
  } catch (error) {
    console.error('Notes list error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

const noteSchema = z.object({
  body: z.string().min(1, 'Le texte est requis').max(2000),
  tags: z.array(z.string().max(30)).max(5).optional(),
});

router.post('/contacts/:id/notes', authMiddleware, validate(noteSchema), async (req: AuthRequest, res: Response) => {
  try {
    const id = parseId(req.params.id);
    if (id === null) { res.status(404).json({ error: 'Prospect non trouvé' }); return; }
    // Écriture : gel d'archive + réservation de la file partagée.
    const access = await loadContactAccess(req, id, 'write');
    if (!access.ok) { deny(res, access.error, access.reason); return; }
    const tags = (req.body.tags || [])
      .map((t: string) => String(t).trim().replace(/^#/, '').toLowerCase())
      .filter(Boolean)
      .slice(0, 5);
    const [note] = await db.insert(contactNotes).values({
      contactId: id,
      authorId: req.user!.userId,
      body: req.body.body,
      tags,
    }).returning();
    await emitEvent({
      req,
      kind: 'note.added',
      contactIds: [id],
      summary: `Note${tags.length ? ` #${tags[0]}` : ''} — « ${access.contact.businessName} »`,
      payload: { noteId: note.id, tags },
    });
    res.status(201).json(note);
  } catch (error) {
    console.error('Note create error:', error);
    res.status(500).json({ error: 'Erreer serveur'.replace('Erreer', 'Erreur') });
  }
});

// --- Objectifs mensuels (admin les pose, le rep les lit) ---

router.post('/admin/targets', authMiddleware, requireRole('admin'), async (req: AuthRequest, res: Response) => {
  try {
    const { userId, periodStart, calls, rdv, deals: dealsTarget, revenue } = req.body ?? {};
    const targetUser = Number(userId);
    const start = String(periodStart || '').slice(0, 10);
    if (!Number.isInteger(targetUser) || targetUser <= 0 || !/^\d{4}-\d{2}-\d{2}$/.test(start)) {
      res.status(400).json({ error: 'userId et periodStart (YYYY-MM-DD) requis' });
      return;
    }
    const startDate = new Date(`${start}T00:00:00`);
    const end = new Date(startDate.getFullYear(), startDate.getMonth() + 1, 0).toISOString().slice(0, 10);
    const values = {
      calls: Math.max(0, Number(calls) || 0),
      rdv: Math.max(0, Number(rdv) || 0),
      deals: Math.max(0, Number(dealsTarget) || 0),
      revenue: Math.max(0, Number(revenue) || 0),
    };
    const [row] = await db.insert(repTargets)
      .values({ userId: targetUser, periodStart: start, periodEnd: end, createdBy: req.user!.userId, ...values })
      .onConflictDoUpdate({ target: [repTargets.userId, repTargets.periodStart], set: values })
      .returning();
    await emitEvent({
      req,
      kind: 'target.set',
      summary: `Objectif du mois défini (${values.calls} appels, ${values.rdv} RDV)`,
      payload: { userId: targetUser, ...values },
    });
    res.status(201).json(row);
  } catch (error) {
    console.error('Target set error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

router.get('/admin/targets', authMiddleware, requireRole('admin'), async (_req: AuthRequest, res: Response) => {
  try {
    const rows = await db
      .select({
        id: repTargets.id,
        userId: repTargets.userId,
        userName: users.name,
        periodStart: repTargets.periodStart,
        periodEnd: repTargets.periodEnd,
        calls: repTargets.calls,
        rdv: repTargets.rdv,
        deals: repTargets.deals,
        revenue: repTargets.revenue,
      })
      .from(repTargets)
      .leftJoin(users, eq(repTargets.userId, users.id))
      .orderBy(desc(repTargets.periodStart))
      .limit(100);
    res.json({ targets: rows });
  } catch (error) {
    console.error('Targets list error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

export default router;