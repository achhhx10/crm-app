import { Router, Response } from 'express';
import { z } from 'zod';
import { and, asc, desc, eq, gte, inArray, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { meetings, repPresence, repTargets, contacts, calls, deals, users, briefAcks } from '../db/schema.js';
import { authMiddleware, AuthRequest } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import { buildToday } from '../utils/today.js';
import { emitEvent } from '../utils/events.js';
import { audit } from '../utils/audit.js';
import { parseId } from '../utils/paramId.js';
import { getPersonalKpiSummary, getPersonalKpis, getPersonalTracking, isKpiPeriod, isTrackingDays, KPI_PERIODS, TRACKING_DAYS } from '../services/kpis.js';
import { listBriefsForUser } from '../services/briefs.js';
import { buildBriefCard, type BriefCard } from '../services/briefCards.js';

/**
 * « Aujourd'hui » — L'ESPACE AGENT (E1.1).
 *
 * Tout ce que l'agent voit de lui-même est servi ici : KPI personnels
 * (fenêtre Zurich), file de priorité, présence, rendez-vous, objectif du mois
 * et SES briefs. Aucun de ces endpoints ne renvoie d'agrégat d'équipe, ni le
 * chiffre d'un pair.
 */
const router = Router();
router.use(authMiddleware);

/**
 * Résout l'utilisateur cible d'un endpoint `/api/me/*`.
 *
 * Le périmètre est le « moi » : un agent ne peut pas demander les chiffres
 * d'un pair (403), et un admin n'obtient pas non plus ceux d'un autre agent
 * ici — ses agrégats globaux vivent dans les routes admin. `?userId=` n'est
 * accepté que s'il désigne la personne authentifiée ; il existe pour les
 * clients qui passent explicitement leur propre identifiant, pas comme un
 * sélecteur de portefeuille.
 *
 * Retourne `null` quand une réponse a déjà été envoyée (400/403).
 */
function resolveSelfUserId(req: AuthRequest, res: Response): number | null {
  const selfId = req.user!.userId;
  const raw = req.query.userId;
  if (raw === undefined || raw === '') return selfId;

  const requested = parseId(raw);
  if (requested === null) {
    res.status(400).json({ error: 'userId invalide' });
    return null;
  }
  if (requested !== selfId) {
    res.status(403).json({ error: 'Accès interdit' });
    return null;
  }
  return selfId;
}

/**
 * GET /api/me/kpis?period=today|week|month
 *
 * KPI PERSONNELS uniquement. Aucune donnée d'un pair, aucun classement,
 * aucun revenu global. Le contrat est figé pour le poste agent P1.3 :
 * `{ period, calls, connected, conversations, rdv, deals, conversionRate,
 *    dueFollowUps, avgDurationSeconds }`.
 */
router.get('/kpis', async (req: AuthRequest, res: Response) => {
  try {
    const userId = resolveSelfUserId(req, res);
    if (userId === null) return;

    const rawPeriod = req.query.period === undefined ? 'today' : String(req.query.period);
    if (!isKpiPeriod(rawPeriod)) {
      res.status(400).json({ error: `period invalide (${KPI_PERIODS.join('|')})` });
      return;
    }

    res.json(await getPersonalKpis(userId, rawPeriod));
  } catch (error) {
    console.error('Personal KPI error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

/**
 * GET /api/me/tracking?days=7|14|30
 *
 * « Mon suivi » — l'HISTORIQUE personnel : série journalière, totaux de la
 * fenêtre, comparaison avec la fenêtre précédente, relances dues et axes de
 * coaching. C'est le passé de l'agent, pas un second accueil : « Aujourd'hui »
 * reste le seul écran du jour.
 *
 * PÉRIMÈTRE : `req.user.userId`, toujours. Contrairement aux autres routes
 * `/api/me/*`, aucun `userId` n'est accepté ici — même égal au sien. Le schéma
 * de requête est `.strict()` : `?userId=` ou `?agentId=` est une ERREUR 400,
 * pas un paramètre ignoré. C'est volontaire : un client qui croit pouvoir
 * demander le suivi d'un pair doit le savoir immédiatement, et un admin qui
 * appelle cette route ne doit jamais obtenir un agrégat d'équipe.
 */
const trackingQuerySchema = z.object({
  days: z.coerce.number().int().optional(),
}).strict();

router.get('/tracking', async (req: AuthRequest, res: Response) => {
  try {
    const parsed = trackingQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      const unknown = parsed.error.errors
        .filter((issue) => issue.code === 'unrecognized_keys')
        .flatMap((issue) => (issue as z.ZodIssue & { keys?: string[] }).keys ?? []);
      res.status(400).json({
        error: unknown.length > 0
          ? `Paramètre non autorisé : ${unknown.join(', ')} (le suivi est strictement personnel)`
          : 'Paramètres de suivi invalides',
      });
      return;
    }

    const days = parsed.data.days ?? 14;
    if (!isTrackingDays(days)) {
      res.status(400).json({ error: `days invalide (${TRACKING_DAYS.join('|')})` });
      return;
    }

    res.json(await getPersonalTracking(req.user!.userId, days));
  } catch (error) {
    console.error('Personal tracking error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

/**
 * GET /api/me/summary — en-tête du poste agent.
 *
 * Résumé strictement personnel : identité, présence et les trois périodes de
 * KPI. Il évite au client trois appels au démarrage sans jamais élargir le
 * périmètre (admin compris, il ne voit que SES chiffres ici).
 */
router.get('/summary', async (req: AuthRequest, res: Response) => {
  try {
    const userId = resolveSelfUserId(req, res);
    if (userId === null) return;

    const [userRows, presenceRows, kpis] = await Promise.all([
      db
        .select({
          id: users.id,
          name: users.name,
          email: users.email,
          role: users.role,
          teamId: users.teamId,
        })
        .from(users)
        .where(eq(users.id, userId))
        .limit(1),
      db.select().from(repPresence).where(eq(repPresence.userId, userId)).limit(1),
      getPersonalKpiSummary(userId),
    ]);

    const user = userRows[0];
    if (!user) {
      res.status(404).json({ error: 'Utilisateur non trouvé' });
      return;
    }

    res.json({
      user,
      presence: presenceRows[0] ?? { status: 'off', note: null, since: null, updatedAt: null },
      kpis,
    });
  } catch (error) {
    console.error('Personal summary error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

/**
 * GET /api/me/briefs — les briefs de l'agent, en CARTE lisible.
 *
 * L'agent ne lit pas un texte libre : l'écran « Aujourd'hui » a besoin de
 * rubriques (objectif, quoi faire, quand, qui, action attendue, accusé de
 * lecture) et d'un lien profond vers le brief. La traduction se fait ICI, côté
 * serveur, à partir du texte publié par l'admin (voir `services/briefCards.ts`).
 *
 * PÉRIMÈTRE — le plus strict du module :
 *   - un agent ne reçoit QUE les briefs qui le ciblent (règle du service
 *     `briefs`), jamais ceux d'un autre agent ;
 *   - `targetCount` et `ackedBy` ne sont PAS renvoyés : ce sont des chiffres
 *     d'ÉQUIPE (« 3 agents ont lu »), interdits dans l'espace agent ;
 *   - seul l'accusé de lecture DU LECTEUR est exposé (`acked`, `ackedAt`) ;
 *   - un admin n'est jamais destinataire d'un brief : il les publie et les
 *     suit dans l'espace d'administration. La réponse est donc vide pour lui.
 *
 * La forme `{ briefs: [...] }` est conservée, comme sur `GET /briefs` : le
 * front lit le même nom de champ, mais des cartes au lieu d'une liste brute.
 */
router.get('/briefs', async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.user!.userId;
    const generatedAt = new Date().toISOString();

    // Un admin ne reçoit aucun brief : il n'en est jamais la cible. On ne lui
    // renvoie surtout pas la liste complète (elle contient les accusés de
    // lecture de toute l'équipe).
    if (req.user!.role === 'admin') {
      res.json({ briefs: [], pending: 0, generatedAt });
      return;
    }

    const rows = await listBriefsForUser({ userId, role: req.user!.role });

    // Date de l'accusé de lecture DU LECTEUR : `listBriefsForUser` ne renvoie
    // que le booléen, et la carte doit dire « lu le … ».
    const briefIds = rows.map((row) => row.id);
    const acks = briefIds.length > 0
      ? await db
          .select({ briefId: briefAcks.briefId, ackedAt: briefAcks.ackedAt })
          .from(briefAcks)
          .where(and(
            inArray(briefAcks.briefId, briefIds),
            eq(briefAcks.userId, userId),
          ))
      : [];
    const ackedAtByBrief = new Map(acks.map((ack) => [ack.briefId, ack.ackedAt]));

    const briefs: BriefCard[] = rows.map((row) => buildBriefCard({
      id: row.id,
      title: row.title,
      body: row.body,
      sections: row.sections,
      priority: row.priority,
      expiresAt: row.expiresAt,
      publishedAt: row.createdAt,
      publishedBy: row.createdByName,
      acked: row.acked,
      ackedAt: ackedAtByBrief.get(row.id) ?? null,
      targetCount: row.targetCount,
    }));

    res.json({
      briefs,
      // Un brief expiré reste dans l'historique (et acquittable) mais ne
      // compte plus comme « à lire ».
      pending: briefs.filter((brief) => !brief.acked && !brief.expired).length,
      generatedAt,
    });
  } catch (error) {
    console.error('Me briefs error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

const PRESENCE_VALUES = ['online', 'pause', 'off'] as const;

router.get('/today', async (req: AuthRequest, res: Response) => {
  try {
    const result = await buildToday(req.user!.userId, req.user!.role === 'admin');
    res.json({ ...result, remaining: result.items.length });
  } catch (error) {
    console.error('Today error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

router.get('/presence', async (req: AuthRequest, res: Response) => {
  try {
    const row = (await db.select().from(repPresence).where(eq(repPresence.userId, req.user!.userId)))[0];
    res.json(row ?? { status: 'off', note: null, since: null, updatedAt: null });
  } catch (error) {
    console.error('Presence get error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

const presenceSchema = z.object({
  status: z.enum(PRESENCE_VALUES),
  note: z.string().max(200).optional().nullable(),
});

router.post('/presence', validate(presenceSchema), async (req: AuthRequest, res: Response) => {
  try {
    const { status, note } = req.body as { status: typeof PRESENCE_VALUES[number]; note?: string | null };
    const now = new Date();
    // Même statut déclaré deux fois : on rafraîchit `since` seulement si ça change
    // (sinon le tableau d'équipe verrait un rep « actif » fantôme).
    const previous = (await db.select().from(repPresence).where(eq(repPresence.userId, req.user!.userId)))[0];
    const row = previous
      ? await db.update(repPresence)
          .set({ status, note: note ?? null, since: previous.status === status ? previous.since : now, updatedAt: now })
          .where(eq(repPresence.userId, req.user!.userId))
          .returning()
      : await db.insert(repPresence).values({ userId: req.user!.userId, status, note: note ?? null }).returning();
    const presence = Array.isArray(row) ? row[0] : row;
    await emitEvent({
      req,
      kind: 'presence.changed',
      summary: `Présence : ${status === 'online' ? 'en poste' : status === 'pause' ? 'en pause' : 'hors ligne'}`,
      payload: { userId: req.user!.userId, status, note: note ?? null },
    });
    res.json(presence);
  } catch (error) {
    console.error('Presence set error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

/**
 * PUT /api/me/preferences — préférences personnelles transverses.
 *
 * Aujourd'hui une seule clé : `chatNotifyDefault` (`all` | `mentions` |
 * `none`). Elle sert de repli aux canaux qui n'ont pas de choix explicite
 * (`chat_channel_prefs.notify_level_explicit = FALSE`) : modifier ce défaut ne
 * réécrit donc AUCUNE préférence de canal déjà personnalisée.
 *
 * `.strict()` : un champ inconnu est une erreur 400, pas un paramètre ignoré.
 * Le corps est strictement personnel — aucun `userId` n'est accepté.
 */
const preferencesSchema = z
  .object({
    chatNotifyDefault: z.enum(['all', 'mentions', 'none'], {
      errorMap: () => ({ message: 'chatNotifyDefault doit valoir all, mentions ou none' }),
    }),
  })
  .strict();

router.put('/preferences', async (req: AuthRequest, res: Response) => {
  try {
    const parsed = preferencesSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        error: parsed.error.errors.map((issue) => issue.message).join(', '),
        code: 'invalid_preferences',
      });
      return;
    }

    const [updated] = await db
      .update(users)
      .set({ chatNotifyDefault: parsed.data.chatNotifyDefault })
      .where(eq(users.id, req.user!.userId))
      .returning({ id: users.id, chatNotifyDefault: users.chatNotifyDefault });

    if (!updated) {
      res.status(404).json({ error: 'Utilisateur non trouvé' });
      return;
    }

    res.json({
      id: updated.id,
      chatNotifyDefault: updated.chatNotifyDefault,
    });
  } catch (error) {
    console.error('Preferences update error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

/**
 * Machine à états d'un rendez-vous (migration 0054).
 *
 * `planifie` est le seul état non terminal : un RDV se conclut une fois
 * (honoré, annulé ou raté). Aucune transition sortante n'existe depuis un état
 * terminal — pas même pour un admin : rouvrir un RDV réécrirait l'historique
 * commercial et fausserait les KPI (`status <> 'annule'`).
 *
 * La même règle est posée en base par `meetings_status_check` ; ce manifeste
 * la rend lisible côté API et permet de répondre 409 avec les actions permises.
 */
const MEETING_STATUSES = ['planifie', 'honore', 'annule', 'manque'] as const;
type MeetingStatus = (typeof MEETING_STATUSES)[number];

const MEETING_TRANSITIONS: Record<MeetingStatus, readonly MeetingStatus[]> = {
  planifie: ['honore', 'annule', 'manque'],
  honore: [],
  annule: [],
  manque: [],
};

const isMeetingStatus = (value: string): value is MeetingStatus =>
  (MEETING_STATUSES as readonly string[]).includes(value);

router.get('/meetings', async (req: AuthRequest, res: Response) => {
  try {
    const from = req.query.from ? new Date(String(req.query.from)) : new Date();
    const rows = await db
      .select({
        id: meetings.id,
        at: meetings.at,
        mode: meetings.mode,
        address: meetings.address,
        notes: meetings.notes,
        status: meetings.status,
        contactId: meetings.contactId,
        businessName: contacts.businessName,
        city: contacts.city,
        phone: contacts.phone,
      })
      .from(meetings)
      .leftJoin(contacts, eq(contacts.id, meetings.contactId))
      .where(and(eq(meetings.userId, req.user!.userId), gte(meetings.at, from)))
      // Tie-breaker `id` : deux RDV à la même heure doivent sortir dans un
      // ordre stable, sinon la liste peut changer entre deux rafraîchissements.
      .orderBy(asc(meetings.at), asc(meetings.id))
      .limit(50);
    res.json({ meetings: rows });
  } catch (error) {
    console.error('Meetings list error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

router.put('/meetings/:id', async (req: AuthRequest, res: Response) => {
  try {
    const id = parseId(req.params.id);
    if (id === null) {
      res.status(404).json({ error: 'Rendez-vous introuvable' });
      return;
    }
    const status = String(req.body?.status || '');
    if (!isMeetingStatus(status)) {
      res.status(400).json({ error: 'Statut invalide' });
      return;
    }
    const existing = (await db.select().from(meetings).where(eq(meetings.id, id)))[0];
    if (!existing) {
      res.status(404).json({ error: 'Rendez-vous introuvable' });
      return;
    }
    if (existing.userId !== null && existing.userId !== req.user!.userId && req.user!.role !== 'admin') {
      res.status(403).json({ error: 'Accès interdit' });
      return;
    }

    const current = String(existing.status ?? '');
    // Rejouer le même statut est idempotent : un double-clic ne doit pas
    // produire un second événement ni une seconde ligne d'audit.
    if (current === status) {
      res.json(existing);
      return;
    }
    const allowed = isMeetingStatus(current) ? MEETING_TRANSITIONS[current] : [];
    if (!allowed.includes(status)) {
      res.status(409).json({
        error: 'Transition de rendez-vous refusée',
        code: 'invalid_transition',
        current: current || null,
        allowed,
      });
      return;
    }

    // Contrôle optimiste : l'UPDATE ne s'applique que si l'état n'a pas changé
    // entre la lecture et l'écriture. Deux onglets concurrents ne peuvent donc
    // pas produire deux transitions depuis le même état.
    const [row] = await db
      .update(meetings)
      .set({ status })
      .where(and(eq(meetings.id, id), eq(meetings.status, current)))
      .returning();
    if (!row) {
      res.status(409).json({
        error: 'Rendez-vous modifié entre-temps',
        code: 'stale_state',
      });
      return;
    }

    await audit({
      entity: 'meeting',
      entityId: id,
      action: 'transition',
      actorUserId: req.user!.userId,
      before: { status: current },
      after: { status },
    });
    await emitEvent({
      req,
      kind: 'meeting.updated',
      contactIds: [existing.contactId],
      summary: `Rendez-vous ${status === 'honore' ? 'honoré' : status === 'annule' ? 'annulé' : status === 'manque' ? 'raté' : 'planifié'}`,
      payload: { meetingId: id, status },
    });
    res.json(row);
  } catch (error) {
    console.error('Meeting update error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

/** Objectif du mois + réalisé (calculé en direct, pas de valeur figée). */
router.get('/target', async (req: AuthRequest, res: Response) => {
  try {
    // Début de mois calculé par la base : l'objectif posé par l'admin (date
    // JS) doit tomber dans la même période que le réalisé compté en SQL.
    const periodRes = await db.execute(sql`SELECT date_trunc('month', now())::date::text AS start`);
    const periodStartStr = ((periodRes as unknown as { rows?: any[] })?.rows?.[0]?.start) as string;
    const target = (await db.select().from(repTargets).where(and(
      eq(repTargets.userId, req.user!.userId),
      eq(repTargets.periodStart, periodStartStr),
    )))[0];

    const progress = await db.execute(sql`
      SELECT
        (SELECT count(*)::int FROM calls WHERE user_id = ${req.user!.userId} AND date >= ${periodStartStr}) AS calls_done,
        (SELECT count(*)::int FROM calls WHERE user_id = ${req.user!.userId} AND date >= ${periodStartStr} AND result = 'rdv_obtenu') AS rdv_done,
        (SELECT count(*)::int FROM deals WHERE assigned_to = ${req.user!.userId} AND status = 'signe' AND signed_at >= ${periodStartStr}) AS deals_done,
        (SELECT COALESCE(sum(amount), 0) FROM deals WHERE assigned_to = ${req.user!.userId} AND status = 'signe' AND signed_at >= ${periodStartStr}) AS revenue_done`);

    const agg = ((progress as unknown as { rows?: any[] })?.rows?.[0]) ?? {};
    res.json({
      periodStart: periodStartStr,
      target: target ?? null,
      progress: {
        calls: Number(agg.calls_done ?? 0),
        rdv: Number(agg.rdv_done ?? 0),
        deals: Number(agg.deals_done ?? 0),
        revenue: Number(agg.revenue_done ?? 0),
      },
    });
  } catch (error) {
    console.error('Target error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

export default router;