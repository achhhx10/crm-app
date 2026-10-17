import { Router, Response } from 'express';
import { z } from 'zod';
import { desc, eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import { contactNotes, contacts, meetings, repTargets, users } from '../db/schema.js';
import { authMiddleware, requireRole, AuthRequest } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import { emitEvent } from '../utils/events.js';
import { parseId } from '../utils/paramId.js';

/**
 * P2 — sous-ressources du rep sur un prospect : rendez-vous et notes internes,
 * plus les objectifs mensuels (posés par l'admin).
 *
 * Même règle de visibilité que la fiche (`/:id`) : un rep voit les prospects
 * qui lui sont assignés ou non assignés ; jamais ceux d'un collègue.
 */
const router = Router();

type ContactVisibility =
  | { ok: true; contact: { id: number; businessName: string; assignedTo: number | null } }
  | { ok: false; error: 403 | 404 };

/** Renvoie le prospect si l'utilisateur a le droit de le voir, sinon le refus. */
async function loadVisibleContact(req: AuthRequest, id: number): Promise<ContactVisibility> {
  const contact = (await db.select({
    id: contacts.id,
    businessName: contacts.businessName,
    assignedTo: contacts.assignedTo,
  }).from(contacts).where(eq(contacts.id, id)))[0];
  if (!contact) return { ok: false, error: 404 };
  if (req.user!.role !== 'admin' && contact.assignedTo !== null && contact.assignedTo !== req.user!.userId) {
    return { ok: false, error: 403 };
  }
  return { ok: true, contact };
}

function deny(res: Response, error: number) {
  res.status(error).json({ error: error === 403 ? 'Accès interdit' : 'Prospect non trouvé' });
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
    const visible = await loadVisibleContact(req, id);
    if (!visible.ok) { deny(res, visible.error); return; }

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
      summary: `Rendez-vous planifié — « ${visible.contact.businessName} »`,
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
    const visible = await loadVisibleContact(req, id);
    if (!visible.ok) { deny(res, visible.error); return; }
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
    const visible = await loadVisibleContact(req, id);
    if (!visible.ok) { deny(res, visible.error); return; }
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
    const visible = await loadVisibleContact(req, id);
    if (!visible.ok) { deny(res, visible.error); return; }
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
      summary: `Note${tags.length ? ` #${tags[0]}` : ''} — « ${visible.contact.businessName} »`,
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