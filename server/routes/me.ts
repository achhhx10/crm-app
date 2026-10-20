import { Router, Response } from 'express';
import { z } from 'zod';
import { and, asc, desc, eq, gte, inArray, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { meetings, repPresence, repTargets, contacts, calls, deals, users } from '../db/schema.js';
import { authMiddleware, AuthRequest } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import { buildToday } from '../utils/today.js';
import { emitEvent } from '../utils/events.js';
import { parseId } from '../utils/paramId.js';
import { getPersonalKpiSummary, getPersonalKpis, isKpiPeriod, KPI_PERIODS } from '../services/kpis.js';

/**
 * « Ma journée » (cahier des charges §3, P2) — espace du rep :
 * file de priorité, présence, rendez-vous, objectif du mois.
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
      .orderBy(asc(meetings.at))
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
    if (!['planifie', 'honore', 'annule', 'manque'].includes(status)) {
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
    const [row] = await db.update(meetings).set({ status }).where(eq(meetings.id, id)).returning();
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