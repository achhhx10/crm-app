import { Router, Response } from 'express';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { and, asc, desc, eq, gte, inArray, isNull, lt, or, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { contacts, meetings, quoteLinks, quoteViews, scripts } from '../db/schema.js';
import { authMiddleware, requireRole, AuthRequest } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import { buildToday } from '../utils/today.js';
import { emitEvent } from '../utils/events.js';
import { parseId } from '../utils/paramId.js';

/**
 * Terrain (cahier des charges §10, P5) :
 * - /field/bootstrap : charge utile compacte pour l'usage hors-ligne ;
 * - /scripts : argumentaires par langue (lecture rep, gestion admin) ;
 * - /agenda : rendez-vous sur une plage, avec adresse et itinéraire ;
 * - /quotes : lien de devis partageable + journal des vues.
 */
const router = Router();

/**
 * Bootstrap hors-ligne : tout ce dont le rep a besoin pour travailler sans
 * réseau, en UNE requête groupée. Volontairement compact (le cache mobile est
 * compté) : file du jour + scripts + rendez-vous du jour.
 */
router.get('/field/bootstrap', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.user!.userId;
    const isAdmin = req.user!.role === 'admin';
    const [today, scriptRows, meetingRows] = await Promise.all([
      buildToday(userId, isAdmin),
      db.select({
        id: scripts.id, language: scripts.language, kind: scripts.kind,
        title: scripts.title, body: scripts.body, position: scripts.position,
      })
        .from(scripts)
        .where(eq(scripts.active, 1))
        .orderBy(asc(scripts.language), asc(scripts.position))
        .limit(80),
      db.select({
        id: meetings.id, at: meetings.at, mode: meetings.mode, address: meetings.address,
        status: meetings.status, contactId: meetings.contactId,
        businessName: contacts.businessName, city: contacts.city,
      })
        .from(meetings)
        .leftJoin(contacts, eq(contacts.id, meetings.contactId))
        .where(and(eq(meetings.userId, userId), gte(meetings.at, sql`date_trunc('day', now())`)))
        .orderBy(asc(meetings.at))
        .limit(30),
    ]);

    res.json({
      generatedAt: new Date().toISOString(),
      items: today.items.slice(0, 40),
      done: today.done,
      scripts: scriptRows,
      meetings: meetingRows,
    });
  } catch (error) {
    console.error('Field bootstrap error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

// ---------- Argumentaires par langue ----------

router.get('/scripts', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const language = req.query.language ? String(req.query.language) : null;
    const kind = req.query.kind ? String(req.query.kind) : null;
    const conditions = [eq(scripts.active, 1)];
    if (language) conditions.push(eq(scripts.language, language));
    if (kind) conditions.push(eq(scripts.kind, kind));
    const rows = await db.select().from(scripts)
      .where(and(...conditions))
      .orderBy(asc(scripts.language), asc(scripts.position))
      .limit(200);
    res.json({ scripts: rows });
  } catch (error) {
    console.error('Scripts list error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

const scriptSchema = z.object({
  language: z.string().min(2).max(5),
  // Déclaré explicitement : sans lui, zod STRIPPE `active` du body (clé inconnue)
  // et une désactivation partait sans effet.
  active: z.boolean().optional(),
  kind: z.enum(['appel', 'relance', 'rdv', 'objection']).default('appel'),
  title: z.string().min(1, 'Titre requis').max(160),
  body: z.string().min(1, 'Texte requis').max(4000),
  position: z.number().int().min(0).max(999).default(0),
});

router.post('/scripts', authMiddleware, requireRole('admin'), validate(scriptSchema), async (req: AuthRequest, res: Response) => {
  try {
    const b = req.body as z.infer<typeof scriptSchema>;
    const [row] = await db.insert(scripts).values({
      language: b.language, kind: b.kind, title: b.title, body: b.body,
      position: b.position, updatedBy: req.user!.userId,
    }).returning();
    await emitEvent({ req, kind: 'contact.updated', summary: `Argumentaire « ${b.title} » ajouté`, payload: { scriptId: row.id } });
    res.status(201).json(row);
  } catch (error) {
    // Unicité (language, kind, title) : on met à jour plutôt que d'échouer.
    if ((error as any)?.code === '23505') {
      res.status(409).json({ error: 'Un argumentaire porte déjà ce titre dans cette langue' });
      return;
    }
    console.error('Script create error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

router.put('/scripts/:id', authMiddleware, requireRole('admin'), validate(scriptSchema.partial()), async (req: AuthRequest, res: Response) => {
  try {
    const id = parseId(req.params.id);
    if (id === null) {
      res.status(404).json({ error: 'Argumentaire introuvable' });
      return;
    }
    const allowed: Record<string, unknown> = {};
    for (const k of ['language', 'kind', 'title', 'body', 'position'] as const) {
      if (k in req.body) allowed[k] = req.body[k];
    }
    if ('active' in req.body) allowed.active = req.body.active ? 1 : 0;
    const [row] = await db.update(scripts).set({ ...allowed, updatedBy: req.user!.userId, updatedAt: new Date() })
      .where(eq(scripts.id, id)).returning();
    if (!row) {
      res.status(404).json({ error: 'Argumentaire introuvable' });
      return;
    }
    res.json(row);
  } catch (error) {
    if ((error as any)?.code === '23505') {
      res.status(409).json({ error: 'Un argumentaire porte déjà ce titre dans cette langue' });
      return;
    }
    console.error('Script update error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

// ---------- Agenda / itinéraire ----------

router.get('/agenda', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const from = req.query.from ? new Date(String(req.query.from)) : new Date(Date.now() - 86_400_000);
    const to = req.query.to ? new Date(String(req.query.to)) : new Date(Date.now() + 7 * 86_400_000);
    if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) {
      res.status(400).json({ error: 'Plage de dates invalide' });
      return;
    }
    const conditions = [gte(meetings.at, from), lt(meetings.at, to)];
    if (req.user!.role !== 'admin') conditions.push(eq(meetings.userId, req.user!.userId));
    const rows = await db
      .select({
        id: meetings.id, at: meetings.at, mode: meetings.mode, address: meetings.address,
        notes: meetings.notes, status: meetings.status,
        contactId: meetings.contactId,
        businessName: contacts.businessName, city: contacts.city, phone: contacts.phone,
        latitude: contacts.latitude, longitude: contacts.longitude,
      })
      .from(meetings)
      .leftJoin(contacts, eq(contacts.id, meetings.contactId))
      .where(and(...conditions))
      .orderBy(asc(meetings.at))
      .limit(200);
    res.json({ meetings: rows, from: from.toISOString(), to: to.toISOString() });
  } catch (error) {
    console.error('Agenda error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

// ---------- Devis partageables ----------

const quoteSchema = z.object({
  dealId: z.number().int().positive().optional().nullable(),
  contactId: z.number().int().positive().optional().nullable(),
  label: z.string().max(200).optional().nullable(),
  amount: z.number().optional().nullable(),
  expiresInDays: z.number().int().min(1).max(365).default(30),
});

router.post('/quotes', authMiddleware, validate(quoteSchema), async (req: AuthRequest, res: Response) => {
  try {
    const b = req.body as z.infer<typeof quoteSchema>;
    if (!b.dealId && !b.contactId) {
      res.status(400).json({ error: 'dealId ou contactId requis' });
      return;
    }
    // Token opaque (24 octets) : rien d'énumérable dans l'URL du client.
    const token = randomBytes(24).toString('base64url');
    const [row] = await db.insert(quoteLinks).values({
      dealId: b.dealId ?? null,
      contactId: b.contactId ?? null,
      token,
      label: b.label || 'Devis',
      amount: b.amount ?? null,
      expiresAt: new Date(Date.now() + b.expiresInDays * 86_400_000),
      createdBy: req.user!.userId,
    }).returning();
    res.status(201).json({ ...row, url: `/q/${row.token}` });
  } catch (error) {
    console.error('Quote create error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

router.get('/quotes', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const rows = await db.select({
      id: quoteLinks.id, token: quoteLinks.token, label: quoteLinks.label, amount: quoteLinks.amount,
      expiresAt: quoteLinks.expiresAt, views: quoteLinks.views, createdAt: quoteLinks.createdAt,
      businessName: contacts.businessName,
    })
      .from(quoteLinks)
      .leftJoin(contacts, eq(contacts.id, quoteLinks.contactId))
      .orderBy(desc(quoteLinks.createdAt))
      .limit(100);
    res.json({ quotes: rows });
  } catch (error) {
    console.error('Quote list error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

/** Vue publique du devis (le client l'ouvre) — PAS d'auth, PAS de coordonnées. */
router.get('/q/:token', async (req: AuthRequest, res: Response) => {
  try {
    const row = (await db.select().from(quoteLinks).where(eq(quoteLinks.token, String(req.params.token))))[0];
    if (!row) {
      res.status(404).send('Devis introuvable ou expiré.');
      return;
    }
    if (row.expiresAt && new Date(row.expiresAt).getTime() < Date.now()) {
      res.status(410).send('Ce devis a expiré. Demandez-en un nouveau.');
      return;
    }
    // Journal de consultation + compteur.
    await db.insert(quoteViews).values({ quoteId: row.id });
    await db.update(quoteLinks).set({ views: Number(row.views ?? 0) + 1 }).where(eq(quoteLinks.id, row.id));
    res.json({
      label: row.label,
      amount: row.amount,
      expiresAt: row.expiresAt,
      views: Number(row.views ?? 0) + 1,
    });
  } catch (error) {
    console.error('Quote view error:', error);
    res.status(500).send('Erreur');
  }
});

/** Journal des consultations (admin / rep du deal). */
router.get('/quotes/:id/views', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const id = parseId(req.params.id);
    if (id === null) {
      res.status(404).json({ error: 'Devis introuvable' });
      return;
    }
    const rows = await db.select({ viewedAt: quoteViews.viewedAt })
      .from(quoteViews).where(eq(quoteViews.quoteId, id))
      .orderBy(desc(quoteViews.viewedAt)).limit(50);
    res.json({ views: rows });
  } catch (error) {
    console.error('Quote views error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

export default router;