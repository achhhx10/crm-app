import { Router, Response } from 'express';
import { z } from 'zod';
import { and, asc, desc, eq, gte, inArray, isNull, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import {
  activityEvents, adminRequests, briefAcks, briefs, calls, contacts, emailOutbox,
  notifications, repTargets, users,
} from '../db/schema.js';
import { authMiddleware, requireRole, AuthRequest } from '../middleware/auth.js';
import { digestSendLimiter } from '../middleware/rateLimit.js';
import { validate } from '../middleware/validate.js';
import { emitEvent, notify } from '../utils/events.js';
import { parseId } from '../utils/paramId.js';
import { buildDigestHtml, queueDigest } from '../utils/digest.js';

/**
 * Boucle de communication (cahier des charges §5, P3) :
 * demande rep → admin → réponse notifiée, briefs avec acquittement,
 * notifications in-app, digest quotidien.
 */
const router = Router();

const REASONS = ['lead_fraude', 'recherche_technique', 'refus_appel', 'autre'] as const;
const REASON_LABELS: Record<string, string> = {
  lead_fraude: 'Lead douteux / fraude',
  recherche_technique: 'Recherche technique',
  refus_appel: 'Refus d\'être appelé',
  autre: 'Autre',
};

// ---------- Demandes rep → admin ----------

const requestSchema = z.object({
  contactId: z.number().int().positive().optional().nullable(),
  reasonCode: z.enum(REASONS).default('autre'),
  message: z.string().max(1000).optional().nullable(),
});

router.post('/requests', authMiddleware, validate(requestSchema), async (req: AuthRequest, res: Response) => {
  try {
    const { contactId, reasonCode, message } = req.body as { contactId?: number | null; reasonCode: string; message?: string | null };
    if (contactId) {
      const c = (await db.select({ id: contacts.id }).from(contacts).where(eq(contacts.id, contactId)))[0];
      if (!c) {
        res.status(404).json({ error: 'Prospect non trouvé' });
        return;
      }
    }
    const [row] = await db.insert(adminRequests).values({
      contactId: contactId ?? null,
      requestedBy: req.user!.userId,
      reasonCode,
      message: message || null,
    }).returning();

    // L'admin reçoit l'alerte en temps réel (notif + événement).
    const admins = await db.select({ id: users.id }).from(users).where(eq(users.role, 'admin'));
    for (const a of admins) {
      await notify({
        userId: a.id,
        kind: 'request.opened',
        severity: 'warn',
        title: `Demande de ${req.user!.email} — ${REASON_LABELS[reasonCode] ?? reasonCode}`,
        body: message || null,
        link: contactId ? `/contacts/${contactId}` : '/admin/live',
        dedupeKey: `request.open:${row.id}:${a.id}`,
      });
    }
    await emitEvent({
      req,
      kind: 'request.opened',
      contactIds: contactId ? [contactId] : [],
      summary: `Demande à l'admin — ${REASON_LABELS[reasonCode] ?? reasonCode}`,
      payload: { requestId: row.id, reasonCode },
    });
    res.status(201).json(row);
  } catch (error) {
    console.error('Create request error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

// Mes demandes (rep) ou toutes (admin).
router.get('/requests', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    // L'admin travaille une FILE (ouvertes) ; le rep SUIT ses demandes (toutes).
    const status = String(req.query.status || (req.user!.role === 'admin' ? 'open' : 'all'));
    const conditions = [];
    if (status !== 'all') conditions.push(eq(adminRequests.status, status));
    if (req.user!.role !== 'admin') conditions.push(eq(adminRequests.requestedBy, req.user!.userId));
    const rows = await db
      .select({
        id: adminRequests.id,
        contactId: adminRequests.contactId,
        contactName: contacts.businessName,
        reasonCode: adminRequests.reasonCode,
        message: adminRequests.message,
        status: adminRequests.status,
        answer: adminRequests.answer,
        openedAt: adminRequests.openedAt,
        answeredAt: adminRequests.answeredAt,
        requestedBy: adminRequests.requestedBy,
        requestedByName: users.name,
      })
      .from(adminRequests)
      .leftJoin(contacts, eq(adminRequests.contactId, contacts.id))
      .leftJoin(users, eq(adminRequests.requestedBy, users.id))
      .where(conditions.length > 0 ? and(...conditions) : undefined)
      .orderBy(desc(adminRequests.openedAt))
      .limit(100);
    res.json({ requests: rows, reasons: REASON_LABELS });
  } catch (error) {
    console.error('Requests list error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

router.post('/requests/:id/answer', authMiddleware, requireRole('admin'), validate(z.object({ answer: z.string().min(1, 'La réponse est requise').max(2000) })), async (req: AuthRequest, res: Response) => {
  try {
    const id = parseId(req.params.id);
    if (id === null) {
      res.status(404).json({ error: 'Demande introuvable' });
      return;
    }
    const existing = (await db.select().from(adminRequests).where(eq(adminRequests.id, id)))[0];
    if (!existing) {
      res.status(404).json({ error: 'Demande introuvable' });
      return;
    }
    const [row] = await db.update(adminRequests)
      .set({ answer: req.body.answer, status: 'answered', answeredAt: new Date(), answeredBy: req.user!.userId })
      .where(eq(adminRequests.id, id))
      .returning();

    if (existing.requestedBy) {
      await notify({
        userId: existing.requestedBy,
        kind: 'request.answered',
        severity: 'info',
        title: 'L\'admin a répondu à ta demande',
        body: req.body.answer.slice(0, 160),
        link: existing.contactId ? `/contacts/${existing.contactId}` : '/today',
        dedupeKey: `request.answered:${id}:${existing.requestedBy}`,
      });
    }
    await emitEvent({
      req,
      kind: 'request.answered',
      contactIds: existing.contactId ? [existing.contactId] : [],
      summary: 'Demande traitée par l\'admin',
      payload: { requestId: id },
    });
    res.json(row);
  } catch (error) {
    console.error('Request answer error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

router.post('/requests/:id/close', authMiddleware, requireRole('admin'), async (req: AuthRequest, res: Response) => {
  try {
    const id = parseId(req.params.id);
    if (id === null) {
      res.status(404).json({ error: 'Demande introuvable' });
      return;
    }
    const existing = (await db.select().from(adminRequests).where(eq(adminRequests.id, id)))[0];
    if (!existing) {
      res.status(404).json({ error: 'Demande introuvable' });
      return;
    }
    const [row] = await db.update(adminRequests).set({ status: 'closed' }).where(eq(adminRequests.id, id)).returning();
    res.json(row);
  } catch (error) {
    console.error('Request close error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

// ---------- Briefs admin → rep(s) ----------

const briefSchema = z.object({
  title: z.string().min(1, 'Titre requis').max(120),
  body: z.string().max(2000).optional().nullable(),
  userIds: z.array(z.number().int().positive()).optional().nullable(), // vide/absent = toute l'équipe
});

router.post('/briefs', authMiddleware, requireRole('admin'), validate(briefSchema), async (req: AuthRequest, res: Response) => {
  try {
    const { title, body, userIds } = req.body as { title: string; body?: string | null; userIds?: number[] | null };
    const targets = Array.isArray(userIds) && userIds.length > 0
      ? userIds
      : (await db.select({ id: users.id }).from(users).where(eq(users.role, 'demarcheur'))).map((u) => u.id);

    const [brief] = await db.insert(briefs).values({
      title,
      body: body || null,
      targetUserIds: targets,
      createdBy: req.user!.userId,
    }).returning();

    for (const userId of targets) {
      await notify({
        userId,
        kind: 'brief.published',
        severity: 'info',
        title: `Brief : ${title}`,
        body: body || null,
        link: '/today',
        dedupeKey: `brief:${brief.id}:${userId}`,
      });
    }
    await emitEvent({
      req,
      kind: 'brief.published',
      summary: `Brief publié : ${title}`,
      payload: { briefId: brief.id, targets: targets.length },
    });
    res.status(201).json(brief);
  } catch (error) {
    console.error('Brief create error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

router.get('/briefs', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const rows = await db
      .select({
        id: briefs.id,
        title: briefs.title,
        body: briefs.body,
        targetUserIds: briefs.targetUserIds,
        createdAt: briefs.createdAt,
        createdByName: users.name,
      })
      .from(briefs)
      .leftJoin(users, eq(briefs.createdBy, users.id))
      .orderBy(desc(briefs.createdAt))
      .limit(30);
    // Un rep ne voit que les briefs qui le ciblent (ou « toute l'équipe »).
    const mine = rows.filter(
      (b) => req.user!.role === 'admin' || !b.targetUserIds || b.targetUserIds.includes(req.user!.userId),
    );
    const acks = await db.select().from(briefAcks);
    res.json({
      briefs: mine.map((b) => ({
        ...b,
        acked: acks.some((a) => a.briefId === b.id && a.userId === req.user!.userId),
        ackedBy: acks.filter((a) => a.briefId === b.id).length,
      })),
    });
  } catch (error) {
    console.error('Briefs list error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

router.post('/briefs/:id/ack', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const id = parseId(req.params.id);
    if (id === null) {
      res.status(404).json({ error: 'Brief introuvable' });
      return;
    }
    const brief = (await db.select().from(briefs).where(eq(briefs.id, id)))[0];
    if (!brief) {
      res.status(404).json({ error: 'Brief introuvable' });
      return;
    }
    if (brief.targetUserIds && brief.targetUserIds.length > 0 && !brief.targetUserIds.includes(req.user!.userId)) {
      res.status(403).json({ error: 'Brief non destiné à cet utilisateur' });
      return;
    }
    await db.insert(briefAcks).values({ briefId: id, userId: req.user!.userId }).onConflictDoNothing();
    await db.update(notifications)
      .set({ readAt: new Date(), actedAt: new Date() })
      .where(and(
        eq(notifications.userId, req.user!.userId),
        eq(notifications.kind, 'brief.published'),
        sql`${notifications.link} = '/today'`,
      ));
    res.json({ briefId: id, acked: true });
  } catch (error) {
    console.error('Brief ack error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

// ---------- Notifications ----------

router.get('/notifications', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const unreadOnly = req.query.unread === '1';
    const rows = await db
      .select({
        id: notifications.id,
        kind: notifications.kind,
        severity: notifications.severity,
        title: notifications.title,
        body: notifications.body,
        link: notifications.link,
        readAt: notifications.readAt,
        createdAt: notifications.createdAt,
      })
      .from(notifications)
      .where(and(
        eq(notifications.userId, req.user!.userId),
        unreadOnly ? isNull(notifications.readAt) : undefined,
      ))
      .orderBy(desc(notifications.createdAt))
      .limit(unreadOnly ? 20 : 50);
    const unread = (await db.select({ value: sql<number>`count(*)::int` }).from(notifications)
      .where(and(eq(notifications.userId, req.user!.userId), isNull(notifications.readAt))))[0];
    res.json({ notifications: rows, unread: Number(unread?.value ?? 0) });
  } catch (error) {
    console.error('Notifications list error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

router.post('/notifications/:id/read', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const id = parseId(req.params.id);
    if (id === null) {
      res.status(404).json({ error: 'Notification introuvable' });
      return;
    }
    const [row] = await db.update(notifications)
      .set({ readAt: new Date() })
      .where(and(eq(notifications.id, id), eq(notifications.userId, req.user!.userId)))
      .returning({ id: notifications.id });
    if (!row) {
      res.status(404).json({ error: 'Notification introuvable' });
      return;
    }
    res.json(row);
  } catch (error) {
    console.error('Notification read error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

// ---------- Digest quotidien (admin) ----------

router.post('/admin/digest/preview', authMiddleware, requireRole('admin'), async (req: AuthRequest, res: Response) => {
  try {
    const { html } = await buildDigestHtml();
    res.json({ html });
  } catch (error) {
    console.error('Digest preview error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

// Quota ciblé (10 / 15 min, clé IP + admin) : cette route adresse un e-mail à
// TOUS les reps. C'est l'action la plus visible et la plus facile à rejouer de
// toute la boucle ; le plafond bloque la boucle (double-clic, script) sans
// gêner l'usage réel, qui est d'envoier le digest une fois par jour.
router.post('/admin/digest/send', authMiddleware, requireRole('admin'), digestSendLimiter, async (req: AuthRequest, res: Response) => {
  try {
    const result = await queueDigest(req.user!.userId);
    res.json(result);
  } catch (error) {
    console.error('Digest send error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

router.get('/admin/outbox', authMiddleware, requireRole('admin'), async (_req: AuthRequest, res: Response) => {
  try {
    const rows = await db.select().from(emailOutbox).orderBy(desc(emailOutbox.createdAt)).limit(20);
    res.json({ outbox: rows });
  } catch (error) {
    console.error('Outbox list error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

export default router;