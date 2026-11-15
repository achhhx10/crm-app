import { Router, Response } from 'express';
import { z } from 'zod';
import { and, desc, eq, isNull, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import {
  activityEvents, adminRequests, calls, contacts, emailOutbox,
  notifications, repTargets, users,
} from '../db/schema.js';
import { authMiddleware, requireRole, AuthRequest } from '../middleware/auth.js';
import { digestSendLimiter } from '../middleware/rateLimit.js';
import { validate } from '../middleware/validate.js';
import { emitEvent, notify } from '../utils/events.js';
import { audit } from '../utils/audit.js';
import { parseId } from '../utils/paramId.js';
import { buildDigestHtml, queueDigest } from '../utils/digest.js';
import {
  acknowledgeBrief,
  BriefForbiddenError,
  BriefNotFoundError,
  BriefTargetError,
  BriefValidationError,
  briefReceipts,
  listBriefsForUser,
  publishBrief,
  unreadBriefCount,
} from '../services/briefs.js';
import { BRIEF_PRIORITIES } from '../services/briefCards.js';
import {
  PASSWORD_RESET_TEMPLATE,
  REDACTED_PASSWORD_RESET_BODY,
} from '../services/passwordReset.js';

/**
 * Boucle de communication (cahier des charges §5, P3) :
 * demande rep → admin → réponse notifiée, briefs avec acquittement,
 * notifications in-app, digest quotidien.
 */
const router = Router();

const REASONS = ['lead_fraude', 'recherche_technique', 'refus_appel', 'bug_report', 'autre'] as const;
const REASON_LABELS: Record<string, string> = {
  lead_fraude: 'Lead douteux / fraude',
  recherche_technique: 'Recherche technique',
  refus_appel: 'Refus d\'être appelé',
  bug_report: 'Bug / anomalie',
  autre: 'Autre',
};

/**
 * Machine à états d'une demande rep → admin (migration 0054).
 *
 *   open --answer--> answered --close--> closed
 *   open --close--> closed              (annulation admin sans réponse)
 *
 * `closed` est terminal : ni réponse ni réouverture. Une demande répondue peut
 * encore être clôturée (archivage), mais une demande clôturée ne peut plus
 * recevoir de réponse — sinon un admin pourrait réécrire une décision déjà
 * visible du rep.
 */
const REQUEST_TRANSITIONS: Record<string, readonly string[]> = {
  open: ['answered', 'closed'],
  answered: ['closed'],
  closed: [],
};

// ---------- Demandes rep → admin ----------

/**
 * Contexte technique d'un signalement (bug report). Chaque champ est borné :
 * `context` est du JSONB libre en base, donc le seul rempart contre une charge
 * involontairement énorme (user-agent, page paramétrée) est ici. `.strict()`
 * refuse les clés inconnues plutôt que de stocker n'importe quoi.
 */
const requestContextSchema = z.object({
  page: z.string().max(200).optional().nullable(),
  role: z.string().max(40).optional().nullable(),
  appVersion: z.string().max(40).optional().nullable(),
  userAgent: z.string().max(300).optional().nullable(),
  contactId: z.number().int().positive().optional().nullable(),
  callSessionId: z.number().int().positive().optional().nullable(),
}).strict();

const requestSchema = z.object({
  contactId: z.number().int().positive().optional().nullable(),
  reasonCode: z.enum(REASONS).default('autre'),
  message: z.string().max(1000).optional().nullable(),
  context: requestContextSchema.optional().nullable(),
});

/** Longueur minimale d'un signalement de bug : « ça marche pas » n'aide pas. */
const BUG_REPORT_MESSAGE_MIN = 5;

router.post('/requests', authMiddleware, validate(requestSchema), async (req: AuthRequest, res: Response) => {
  try {
    const { contactId, reasonCode, message, context } = req.body as {
      contactId?: number | null;
      reasonCode: string;
      message?: string | null;
      context?: {
        page?: string | null;
        role?: string | null;
        appVersion?: string | null;
        userAgent?: string | null;
        contactId?: number | null;
        callSessionId?: number | null;
      } | null;
    };

    const normalizedMessage = typeof message === 'string' ? message.trim() : '';
    if (reasonCode === 'bug_report' && normalizedMessage.length < BUG_REPORT_MESSAGE_MIN) {
      res.status(400).json({
        error: `Décris le problème en ${BUG_REPORT_MESSAGE_MIN} caractères minimum`,
        code: 'message_required',
      });
      return;
    }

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
      message: normalizedMessage || null,
      context: context ?? null,
    }).returning();

    // Trace de la création : le contenu du signalement est dans la ligne ; le
    // journal garde l'intention (motif, prospect) sans dupliquer le texte.
    await audit({
      entity: 'admin_request',
      entityId: row.id,
      action: 'create',
      actorUserId: req.user!.userId,
      after: {
        reasonCode,
        contactId: contactId ?? null,
        hasContext: Boolean(context && Object.keys(context).length > 0),
      },
    });

    // L'admin reçoit l'alerte en temps réel (notif + événement).
    const admins = await db.select({ id: users.id }).from(users).where(eq(users.role, 'admin'));
    for (const a of admins) {
      await notify({
        userId: a.id,
        kind: 'request.opened',
        severity: 'warn',
        title: reasonCode === 'bug_report'
          ? `Problème signalé — ${REASON_LABELS[reasonCode] ?? reasonCode}`
          : `Demande de ${req.user!.email} — ${REASON_LABELS[reasonCode] ?? reasonCode}`,
        body: normalizedMessage || null,
        link: contactId ? `/contacts/${contactId}` : '/admin/live',
        dedupeKey: `request.open:${row.id}:${a.id}`,
      });
    }
    await emitEvent({
      req,
      kind: 'request.opened',
      contactIds: contactId ? [contactId] : [],
      // Tous les admins doivent voir la demande dans le fil de supervision,
      // pas seulement l'acteur qui l'a créée.
      visibleUserIds: [...new Set([req.user!.userId, ...admins.map((admin) => admin.id)])],
      summary: reasonCode === 'bug_report'
        ? `Problème signalé — ${REASON_LABELS[reasonCode] ?? reasonCode}`
        : `Demande à l'admin — ${REASON_LABELS[reasonCode] ?? reasonCode}`,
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
        context: adminRequests.context,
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
    const current = String(existing.status ?? '');
    if (current !== 'open') {
      res.status(409).json({
        error: current === 'closed' ? 'Demande clôturée : réponse impossible' : 'Demande déjà répondue',
        code: current === 'closed' ? 'request_closed' : 'already_answered',
        current,
        allowed: REQUEST_TRANSITIONS[current] ?? [],
      });
      return;
    }

    // Contrôle optimiste : la réponse ne s'écrit que depuis `open`. Deux
    // admins qui répondent en même temps produisent une seule réponse ; le
    // second reçoit 409 au lieu d'écraser la première.
    const [row] = await db.update(adminRequests)
      .set({ answer: req.body.answer, status: 'answered', answeredAt: new Date(), answeredBy: req.user!.userId })
      .where(and(eq(adminRequests.id, id), eq(adminRequests.status, 'open')))
      .returning();
    if (!row) {
      res.status(409).json({ error: 'Demande modifiée entre-temps', code: 'stale_state' });
      return;
    }

    await audit({
      entity: 'admin_request',
      entityId: id,
      action: 'transition',
      actorUserId: req.user!.userId,
      before: { status: 'open' },
      after: { status: 'answered', answeredBy: req.user!.userId },
    });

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
    const current = String(existing.status ?? '');
    // Clore une demande déjà close est idempotent : un double-clic ne crée ni
    // audit ni événement supplémentaire.
    if (current === 'closed') {
      res.json(existing);
      return;
    }
    const allowed = REQUEST_TRANSITIONS[current] ?? [];
    if (!allowed.includes('closed')) {
      res.status(409).json({
        error: 'Transition de demande refusée',
        code: 'invalid_transition',
        current,
        allowed,
      });
      return;
    }
    const [row] = await db.update(adminRequests)
      .set({ status: 'closed' })
      .where(and(eq(adminRequests.id, id), eq(adminRequests.status, current)))
      .returning();
    if (!row) {
      res.status(409).json({ error: 'Demande modifiée entre-temps', code: 'stale_state' });
      return;
    }

    await audit({
      entity: 'admin_request',
      entityId: id,
      action: 'transition',
      actorUserId: req.user!.userId,
      before: { status: current },
      after: { status: 'closed' },
    });
    res.json(row);
  } catch (error) {
    console.error('Request close error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

// ---------- Briefs admin → rep(s) ----------

/** Une rubrique : texte libre, trimmé et borné ; vide = non renseignée. */
const briefSectionText = z.string().max(2000).optional().nullable();

const briefSectionsSchema = z.object({
  objective: briefSectionText,
  action: briefSectionText,
  timing: briefSectionText,
  audience: briefSectionText,
  expected: briefSectionText,
  /** Note complémentaire optionnelle, rendue À PART des cinq rubriques. */
  note: briefSectionText,
});

const briefSchema = z.object({
  title: z.string().min(1, 'Titre requis').max(120),
  /** Texte libre historique — utilisé seulement si `sections` est absent. */
  body: z.string().max(2000).optional().nullable(),
  /**
   * Rubriques structurées (Briefs 2.0). Les cinq clés sont acceptées vides,
   * mais le service exige qu'au moins une soit renseignée : c'est une règle
   * métier (400), pas un simple typage.
   */
  sections: briefSectionsSchema.optional().nullable(),
  priority: z.enum(BRIEF_PRIORITIES).optional(),
  expiresAt: z
    .string()
    .trim()
    .max(64)
    .optional()
    .nullable()
    .refine(
      (value) => value === null || value === undefined || value === '' || !Number.isNaN(Date.parse(value)),
      "Date d'expiration invalide",
    ),
  /**
   * Ciblage (Briefs 2.0) :
   *  - `userIds` : destinataires nominatifs ;
   *  - `teamIds` : tous les membres ACTIFS des équipes ;
   *  - les deux sont combinés (union, dédoublonnée) ;
   *  - aucun des deux (ou tableaux vides) → tous les agents actifs.
   * Les admins et comptes désactivés sont toujours exclus côté service.
   */
  userIds: z.array(z.number().int().positive()).optional().nullable(),
  teamIds: z.array(z.number().int().positive()).optional().nullable(),
});

router.post('/briefs', authMiddleware, requireRole('admin'), validate(briefSchema), async (req: AuthRequest, res: Response) => {
  try {
    const { title, body, sections, priority, expiresAt, userIds, teamIds } = req.body as {
      title: string;
      body?: string | null;
      sections?: {
        objective?: string | null;
        action?: string | null;
        timing?: string | null;
        audience?: string | null;
        expected?: string | null;
        note?: string | null;
      } | null;
      priority?: 'normal' | 'important' | 'urgent';
      expiresAt?: string | null;
      userIds?: number[] | null;
      teamIds?: number[] | null;
    };

    const { brief, targets } = await publishBrief({
      title,
      body: body || null,
      sections: sections ?? null,
      priority: priority ?? null,
      expiresAt: expiresAt ?? null,
      userIds,
      teamIds,
      createdBy: req.user!.userId,
    });

    await emitEvent({
      req,
      kind: 'brief.published',
      summary: `Brief publié : ${title}`,
      payload: { briefId: brief.id, targets: targets.length },
    });
    res.status(201).json(brief);
  } catch (error) {
    if (error instanceof BriefTargetError || error instanceof BriefValidationError) {
      res.status(400).json({ error: error.message });
      return;
    }
    console.error('Brief create error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

/** Compteur du badge « briefs à lire » (agents). */
router.get('/briefs/unread', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const count = await unreadBriefCount(req.user!.userId);
    res.json({ count });
  } catch (error) {
    console.error('Briefs unread error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

router.get('/briefs', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    // `pending=1` : uniquement les briefs non acquittés (bannière globale,
    // carte « Ma journée »). La forme de réponse reste `{ briefs: [...] }`.
    const pendingOnly = req.query.pending === '1' || req.query.pending === 'true';
    const briefs = await listBriefsForUser({
      userId: req.user!.userId,
      role: req.user!.role,
      pendingOnly,
    });
    res.json({ briefs });
  } catch (error) {
    console.error('Briefs list error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

/** Accusés de lecture d'un brief — admin uniquement. */
router.get('/briefs/:id/receipts', authMiddleware, requireRole('admin'), async (req: AuthRequest, res: Response) => {
  try {
    const id = parseId(req.params.id);
    if (id === null) {
      res.status(404).json({ error: 'Brief introuvable' });
      return;
    }
    const receipts = await briefReceipts(id);
    res.json(receipts);
  } catch (error) {
    if (error instanceof BriefNotFoundError) {
      res.status(404).json({ error: error.message });
      return;
    }
    console.error('Brief receipts error:', error);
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
    const result = await acknowledgeBrief(id, req.user!.userId);
    res.json(result);
  } catch (error) {
    if (error instanceof BriefNotFoundError) {
      res.status(404).json({ error: error.message });
      return;
    }
    if (error instanceof BriefForbiddenError) {
      res.status(403).json({ error: error.message });
      return;
    }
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

    // Les e-mails de réinitialisation contiennent le lien complet, donc un
    // jeton utilisable une seule fois. Les renvoyer tels quels à la console
    // admin permettrait à un administrateur — ou à une session admin volée —
    // de réinitialiser le mot de passe de n'importe qui sans accès à la boîte
    // du destinataire. On masque donc le corps ET la clé de déduplication (qui
    // porte l'empreinte du jeton) : l'écran garde la trace de l'envoi, sans le
    // secret rejouable.
    const outbox = rows.map((row) => (
      row.template === PASSWORD_RESET_TEMPLATE
        ? { ...row, bodyHtml: REDACTED_PASSWORD_RESET_BODY, dedupeKey: null }
        : row
    ));

    res.json({ outbox });
  } catch (error) {
    console.error('Outbox list error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

export default router;