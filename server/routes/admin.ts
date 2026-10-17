import { Router, Response } from 'express';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { alerts, alertRules, users } from '../db/schema.js';
import { authMiddleware, requireRole, AuthRequest } from '../middleware/auth.js';
import { parseId } from '../utils/paramId.js';
import { evaluateAlerts } from '../utils/alerts.js';

/**
 * Poste de commandement (cahier des charges §4 A-P0-1 / §8, P1).
 * Tout est en lecture/admin : 3 requêtes agrégées max pour le tableau d'équipe,
 * jamais de N+1 (Principe 4 — le dashboard ne ment jamais).
 */
const router = Router();
const admin = [authMiddleware, requireRole('admin')] as const;

/** Tableau d'équipe : activité du jour, deals, CA du mois, retards. */
router.get('/teams/live', ...admin, async (_req: AuthRequest, res: Response) => {
  try {
    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);
    const monthStart = new Date(todayStart.getFullYear(), todayStart.getMonth(), 1);

    const members = await db
      .select({ id: users.id, name: users.name, email: users.email })
      .from(users)
      .where(eq(users.role, 'demarcheur'))
      .orderBy(users.name);

    const [callsAgg, dealsAgg, lastActivity, overdueAgg] = await Promise.all([
      db.execute(sql`
        SELECT user_id,
               count(*) FILTER (WHERE date >= ${todayStart})::int AS calls_today,
               count(*) FILTER (WHERE date >= ${todayStart} AND result = 'rdv_obtenu')::int AS rdv_today
        FROM calls WHERE date >= ${todayStart} GROUP BY user_id`),
      db.execute(sql`
        SELECT assigned_to,
               count(*) FILTER (WHERE status = 'en_cours')::int AS deals_open,
               COALESCE(sum(amount) FILTER (WHERE status = 'en_cours'), 0) AS open_amount,
               count(*) FILTER (WHERE status = 'signe' AND signed_at >= ${monthStart})::int AS deals_signed,
               COALESCE(sum(amount) FILTER (WHERE status = 'signe' AND signed_at >= ${monthStart}), 0) AS revenue
        FROM deals GROUP BY assigned_to`),
      db.execute(sql`
        SELECT actor_user_id, max(created_at) AS last_at
        FROM activity_events GROUP BY actor_user_id`),
      db.execute(sql`
        WITH last_next AS (
          SELECT DISTINCT ON (contact_id) contact_id, next_step_at
          FROM calls WHERE next_step_at IS NOT NULL
          ORDER BY contact_id, next_step_at DESC
        )
        SELECT c.assigned_to, count(*)::int AS n
        FROM last_next l
        JOIN contacts c ON c.id = l.contact_id
        WHERE l.next_step_at < now() AND c.archived_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM calls c2 WHERE c2.contact_id = l.contact_id AND c2.date > l.next_step_at)
        GROUP BY c.assigned_to`),
    ]);

    const rows = (r: unknown) => (r as { rows?: any[] })?.rows ?? [];
    const callsBy = new Map(rows(callsAgg).map((r: any) => [r.user_id, r]));
    const dealsBy = new Map(rows(dealsAgg).map((r: any) => [r.assigned_to, r]));
    const lastBy = new Map(rows(lastActivity).map((r: any) => [r.actor_user_id, r.last_at]));
    const overdueBy = new Map(rows(overdueAgg).map((r: any) => [r.assigned_to, r.n]));

    const now = Date.now();
    const payload = members.map((m) => {
      const lastAt = lastBy.get(m.id) ? new Date(lastBy.get(m.id)).getTime() : 0;
      const minutes = lastAt ? Math.round((now - lastAt) / 60_000) : Infinity;
      return {
        userId: m.id,
        name: m.name,
        email: m.email,
        // Statut dérivé de l'activité réelle (rep_presence arrive en P2).
        status: minutes <= 30 ? 'actif' : minutes <= 24 * 60 ? 'inactif' : 'hors ligne',
        lastActivityAt: lastAt ? new Date(lastAt).toISOString() : null,
        callsToday: Number(callsBy.get(m.id)?.calls_today ?? 0),
        rdvToday: Number(callsBy.get(m.id)?.rdv_today ?? 0),
        dealsOpen: Number(dealsBy.get(m.id)?.deals_open ?? 0),
        openAmount: Number(dealsBy.get(m.id)?.open_amount ?? 0),
        dealsSigned: Number(dealsBy.get(m.id)?.deals_signed ?? 0),
        revenue: Number(dealsBy.get(m.id)?.revenue ?? 0),
        overdue: Number(overdueBy.get(m.id) ?? 0),
      };
    });
    payload.sort((a, b) => b.callsToday - a.callsToday || a.name.localeCompare(b.name));
    res.json({ members: payload, generatedAt: new Date().toISOString() });
  } catch (error) {
    console.error('Teams live error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

router.get('/admin/alerts', ...admin, async (req: AuthRequest, res: Response) => {
  try {
    const status = String(req.query.status || 'open');
    const conditions = status === 'all' ? undefined : eq(alerts.status, status);
    const rows = await db
      .select({
        id: alerts.id,
        ruleCode: alerts.ruleCode,
        contactId: alerts.contactId,
        userId: alerts.userId,
        openedAt: alerts.openedAt,
        ackedAt: alerts.ackedAt,
        ackedBy: alerts.ackedBy,
        status: alerts.status,
        summary: alerts.summary,
      })
      .from(alerts)
      .where(conditions)
      .orderBy(desc(alerts.openedAt))
      .limit(100);
    res.json({ alerts: rows });
  } catch (error) {
    console.error('Alerts list error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

router.post('/admin/alerts/:id/ack', ...admin, async (req: AuthRequest, res: Response) => {
  try {
    const id = parseId(req.params.id);
    if (id === null) {
      res.status(404).json({ error: 'Alerte introuvable' });
      return;
    }
    const [row] = await db
      .update(alerts)
      .set({ status: 'acked', ackedAt: new Date(), ackedBy: req.user!.userId })
      .where(eq(alerts.id, id))
      .returning();
    if (!row) {
      res.status(404).json({ error: 'Alerte introuvable' });
      return;
    }
    res.json(row);
  } catch (error) {
    console.error('Alert ack error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

router.get('/admin/alerts/rules', ...admin, async (_req: AuthRequest, res: Response) => {
  try {
    const rules = await db.select().from(alertRules).orderBy(alertRules.label);
    res.json({ rules });
  } catch (error) {
    console.error('Alert rules error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

router.put('/admin/alerts/rules/:code', ...admin, async (req: AuthRequest, res: Response) => {
  try {
    const { enabled } = req.body ?? {};
    if (typeof enabled !== 'boolean') {
      res.status(400).json({ error: 'enabled (boolean) requis' });
      return;
    }
    const [row] = await db
      .update(alertRules)
      .set({ enabled: enabled ? 1 : 0 })
      .where(eq(alertRules.code, String(req.params.code)))
      .returning();
    if (!row) {
      res.status(404).json({ error: 'Règle inconnue' });
      return;
    }
    res.json(row);
  } catch (error) {
    console.error('Alert rule update error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

/** Évaluation à la demande (« Vérifier maintenant ») : idempotent. */
router.post('/admin/alerts/evaluate', ...admin, async (_req: AuthRequest, res: Response) => {
  try {
    const result = await evaluateAlerts();
    res.json(result);
  } catch (error) {
    console.error('Alert evaluation error:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

export default router;