import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { and, eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import { hashPassword } from '../../server/utils/password.js';
import { buildDigestHtml } from '../../server/utils/digest.js';
import { evaluateAlerts } from '../../server/utils/alerts.js';
import { AgentPerformanceTable } from '../../src/components/dashboard/AgentPerformanceTable';
import { TrainingBlock } from '../../src/pages/AdminPilotagePage';

/**
 * F0.2/F0.3 — non-régression des filtres de rôle après `demarcheur` → `agent`.
 *
 * La migration de données réécrit `users.role = 'demarcheur'` en `'agent'`.
 * Cinq modules interrogeaient encore l'ancien libellé en SQL : après migration,
 * leurs listes se vidaient sans erreur (équipe vide, digest à 0 commercial,
 * aucun destinataire de brief, aucune alerte d'inactivité, objectifs vides).
 *
 * Chaque test ci-dessous vérifie qu'un compte `agent` CANONIQUE et un compte
 * `demarcheur` HISTORIQUE (base restaurée, seed exécuté après la migration)
 * sont tous les deux vus par le module concerné. Le compte admin sert de
 * témoin négatif : il ne doit pas être compté comme commercial.
 *
 * L'application Express réelle est exercée contre PGlite : aucun accès réseau,
 * aucune base de production.
 */
const state = vi.hoisted(() => ({ db: undefined as any }));

vi.mock('../../server/db/index.js', () => {
  const lazyDb: any = new Proxy(
    {},
    {
      get(_target, prop) {
        const real = state.db;
        if (!real) throw new Error('test database not initialised');
        const value = (real as any)[prop];
        return typeof value === 'function' ? value.bind(real) : value;
      },
    },
  );
  return {
    db: lazyDb,
    dbReady: Promise.resolve(),
    pool: { end: vi.fn(), on: vi.fn(), query: vi.fn(), connect: vi.fn() },
    default: lazyDb,
  };
});

const PASSWORD = 'role-filters-password';

let app: any;
let pg: PGlite;
let db: any;
/** Hash réutilisé par les jeux de données E1.2 (créés plus bas). */
let passwordHash = '';

let adminToken = '';
let agentToken = '';
let adminId = 0;
let agentId = 0;
let legacyId = 0;

beforeAll(async () => {
  pg = new PGlite();
  await pg.waitReady;
  await runMigrations(
    {
      query: (sql: string, params?: readonly unknown[]) =>
        pg.query(sql, params === undefined ? undefined : [...params]) as never,
      exec: (sql: string) => pg.exec(sql),
    },
    { lock: false },
  );

  db = drizzle(pg, { schema });
  state.db = db;

  const hash = await hashPassword(PASSWORD);
  passwordHash = hash;
  const [admin] = await db
    .insert(schema.users)
    .values({ name: 'Admin', email: 'admin@role-filters.test', password: hash, role: 'admin' })
    .returning();
  const [agent] = await db
    .insert(schema.users)
    .values({ name: 'Agent Canonique', email: 'agent@role-filters.test', password: hash, role: 'agent' })
    .returning();
  // Ligne historique : la migration 0003 la convertirait, mais un seed ou une
  // restauration peut en réintroduire après coup. Les filtres doivent la voir.
  const [legacy] = await db
    .insert(schema.users)
    .values({ name: 'Agent Historique', email: 'legacy@role-filters.test', password: hash, role: 'demarcheur' })
    .returning();

  adminId = admin.id;
  agentId = agent.id;
  legacyId = legacy.id;

  const mod: any = await import('../../server/index.js');
  app = mod.default ?? mod.app;

  const login = await request(app)
    .post('/api/auth/login')
    .send({ email: 'admin@role-filters.test', password: PASSWORD });
  expect(login.status, JSON.stringify(login.body)).toBe(200);
  adminToken = login.body.token;
});

afterAll(async () => {
  await pg?.close();
});

const auth = (req: request.Test) => req.set('Authorization', `Bearer ${adminToken}`);

describe('F0.2 — filtres de rôle legacy (demarcheur → agent)', () => {
  it('GET /api/teams/live liste l’agent canonique ET le démarcheur historique, jamais l’admin', async () => {
    const res = await auth(request(app).get('/api/teams/live'));

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const ids = res.body.members.map((m: any) => m.userId);
    expect(ids).toContain(agentId);
    expect(ids).toContain(legacyId);
    expect(ids).not.toContain(adminId);
  });

  it('GET /api/admin/reps/overview (sélecteur de reps) voit les deux rôles et garde l’admin', async () => {
    const res = await auth(request(app).get('/api/admin/reps/overview'));

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const ids = res.body.reps.map((r: any) => r.userId);
    expect(ids).toContain(agentId);
    expect(ids).toContain(legacyId);
    // Le roster admin reste volontairement inclus (file partagée du SuperAdmin).
    expect(ids).toContain(adminId);
    const legacy = res.body.reps.find((r: any) => r.userId === legacyId);
    expect(legacy.role).toBe('demarcheur');
  });

  it('le digest compte les deux rôles comme commerciaux', async () => {
    const { data } = await buildDigestHtml();
    expect(data.activeReps).toBe(2);
  });

  it('un brief sans destinataires explicites part vers les deux rôles, pas vers l’admin', async () => {
    const res = await auth(request(app).post('/api/briefs')).send({
      title: 'Consigne équipe',
      body: 'Merci de relancer vos prospects froids.',
    });

    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const targets: number[] = res.body.targetUserIds;
    expect(targets).toContain(agentId);
    expect(targets).toContain(legacyId);
    expect(targets).not.toContain(adminId);
    expect(targets).toHaveLength(2);
  });

  it('GET /api/admin/targets/board (console qualité) affiche les deux rôles', async () => {
    const res = await auth(request(app).get('/api/admin/targets/board'));

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const ids = res.body.rows.map((r: any) => r.userId);
    expect(ids).toContain(agentId);
    expect(ids).toContain(legacyId);
    expect(ids).not.toContain(adminId);
  });

  it('l’évaluation des alertes détecte l’inactivité des deux rôles', async () => {
    await evaluateAlerts();

    const raised = await db
      .select({ userId: schema.alerts.userId, ruleCode: schema.alerts.ruleCode })
      .from(schema.alerts)
      .where(eq(schema.alerts.ruleCode, 'repos_sans_activite'));
    const userIds = raised.map((a: any) => a.userId);

    expect(userIds).toContain(agentId);
    expect(userIds).toContain(legacyId);
    expect(userIds).not.toContain(adminId);

    // Une alerte sans notification reste invisible pour un admin qui ne
    // consulte pas /admin/alerts.
    const adminAlerts = await db
      .select({ id: schema.notifications.id })
      .from(schema.notifications)
      .where(and(
        eq(schema.notifications.userId, adminId),
        eq(schema.notifications.kind, 'alert.triggered'),
      ));
    expect(adminAlerts.length).toBeGreaterThan(0);
  });
});

/* ------------------------------------------------------------------ *
 * E1.2 — LE PILOTAGE ADMIN EST UN ÉCRAN DE DÉCISION
 *
 * Le pilotage (`/admin/pilotage`) est l'accueil de l'admin. Il doit :
 *   - montrer les données D'ÉQUIPE (funnel global, KPI par agent,
 *     campagnes, qualité des données) ;
 *   - se réconcilier avec le CONTRAT de métriques (`/api/metrics/contacts`)
 *     pour le MÊME périmètre ;
 *   - ne JAMAIS livrer de données d'équipe à un agent, quel que soit
 *     l'endpoint du dashboard ;
 *   - lier chaque agent vers sa vue lecture seule `/admin/agents/:id` ;
 *   - ne PAS dupliquer la formation dans le résumé : la console
 *     `/admin/formation` est la source unique, et le bloc croisé
 *     `trainingPerformance` est calculé côté serveur pour l'admin seul.
 *
 * Les données sont créées ICI, dans le `beforeAll` de ce bloc, et pas dans
 * celui du fichier : les tests F0.2 plus haut comptent les commerciaux
 * INACTIFS (alerte « repos sans activité », digest, briefs). Un agent qui
 * aurait déjà appelé ne déclencherait plus son alerte et le test échouerait
 * pour une raison étrangère à son objet.
 * ------------------------------------------------------------------ */
describe('E1.2 — pilotage admin : décision, périmètre et honnêteté', () => {
  let agentContactId = 0;
  let campaignId = 0;

  beforeAll(async () => {
    // 1. Un agent qui a TRAVAILLÉ : ses KPI personnels doivent être non nuls.
    const [contact] = await db
      .insert(schema.contacts)
      .values({
        businessName: 'Prospect Pilotage',
        contactName: 'Contact Pilotage',
        phone: '+41211234567',
        city: 'Lausanne',
        stage: 'contacte',
        assignedTo: agentId,
      })
      .returning();
    agentContactId = contact.id;

    await db.insert(schema.contacts).values([
      // DNC : hors portefeuille, mais compté par la qualité des données.
      { businessName: 'DNC Pilotage', phone: '+41211234568', stage: 'contacte', assignedTo: agentId, dnc: 1 },
      // Sans téléphone : hors portefeuille, compté comme tel.
      { businessName: 'Sans telephone Pilotage', phone: null, stage: 'contacte', assignedTo: agentId },
      // Archivé récemment : visible par le compteur « archivés (30 j) ».
      {
        businessName: 'Prospect archive',
        phone: '+41211234572',
        stage: 'contacte',
        assignedTo: agentId,
        archivedAt: new Date(),
      },
      // File réservée à l'admin : sans propriétaire.
      { businessName: 'Prospect non assigne', phone: '+41211234573', stage: 'contacte', assignedTo: null },
      // Prospect de l'admin : hors périmètre de l'agent.
      { businessName: 'Prospect admin', phone: '+41211234574', stage: 'contacte', assignedTo: adminId },
    ]);

    await db.insert(schema.calls).values([
      { contactId: agentContactId, userId: agentId, result: 'rdv_obtenu', date: new Date(), duration: 120 },
      { contactId: agentContactId, userId: agentId, result: 'pas_decroche', date: new Date(), duration: 0 },
      // Un appel de l'admin : le total d'appels n'est pas le même selon le rôle.
      { contactId: agentContactId, userId: adminId, result: 'interesse', date: new Date(), duration: 90 },
    ]);

    await db.insert(schema.deals).values({
      contactId: agentContactId,
      amount: 1000,
      status: 'signe',
      assignedTo: agentId,
      signedAt: new Date(),
    });

    // 2. Une campagne avec un lead et des appels : le bloc « campagnes » a de
    //    vraies mesures, pas des zéros.
    const [campaign] = await db
      .insert(schema.campaigns)
      .values({ name: 'Campagne Pilotage', status: 'active' })
      .returning();
    campaignId = campaign.id;
    await db
      .insert(schema.queueItems)
      .values({ campaignId, contactId: agentContactId, assignedTo: agentId });
    await db.update(schema.calls).set({ campaignId }).where(eq(schema.calls.contactId, agentContactId));

    // 3. Un compte DÉSACTIVÉ qui possède encore un prospect : c'est un
    //    CONFLIT DE PROPRIÉTÉ, un compteur que seul l'admin voit.
    const [disabled] = await db
      .insert(schema.users)
      .values({
        name: 'Agent Desactive',
        email: 'disabled@role-filters.test',
        password: passwordHash,
        role: 'agent',
        disabledAt: new Date(),
      })
      .returning();
    await db.insert(schema.contacts).values({
      businessName: 'Prospect orphelin',
      phone: '+41211234575',
      stage: 'contacte',
      assignedTo: disabled.id,
    });

    // 4. Un script au catalogue : l'état des scripts est mesurable, leur
    //    conversion ne l'est pas.
    await db
      .insert(schema.scripts)
      .values({ title: 'Script d’ouverture', body: 'Bonjour…', kind: 'appel', active: true });

    // 5. Session agent : c'est elle qui doit ne RIEN recevoir de l'équipe.
    const login = await request(app)
      .post('/api/auth/login')
      .send({ email: 'agent@role-filters.test', password: PASSWORD });
    expect(login.status, JSON.stringify(login.body)).toBe(200);
    agentToken = login.body.token;
  });

  const asAgent = (req: request.Test) => req.set('Authorization', `Bearer ${agentToken}`);

  it('l’admin voit les données d’équipe : funnel, KPI par agent, campagnes, formation', async () => {
    const [res, agentsRes] = await Promise.all([
      auth(request(app).get('/api/dashboard/summary')),
      auth(request(app).get('/api/dashboard/agent-performance')),
    ]);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(agentsRes.status, JSON.stringify(agentsRes.body)).toBe(200);

    // Le périmètre est celui de l'admin, explicitement.
    expect(res.body.funnel.scope).toBe('admin');
    expect(res.body.dataQuality.scope).toBe('admin');

    // Le funnel global a SES quatre étages, nommés.
    expect(res.body.funnel.stages.map((s: any) => s.key)).toEqual(['prospects', 'calls', 'rdv', 'deals']);
    expect(res.body.funnel.calls).toBe(3);

    // Les KPI par agent : ce sont ceux de l'AGENT, pas un agrégat recompté.
    // Vague 4 : ils sont servis par `/dashboard/agent-performance` (admin only).
    const ids: number[] = agentsRes.body.agents.map((a: any) => a.userId);
    expect(ids).toContain(agentId);
    expect(ids).toContain(legacyId);
    expect(ids).not.toContain(adminId);

    const row = agentsRes.body.agents.find((a: any) => a.userId === agentId);
    expect(row.kpis.month.calls).toBe(2);
    expect(row.kpis.month.connected).toBe(1);
    expect(row.kpis.month.rdv).toBe(1);
    expect(row.kpis.month.deals).toBe(1);
    expect(row.kpis.month.conversionRate).toBeCloseTo(0.5);

    // Les campagnes : des mesures réelles sur la période.
    expect(res.body.campaigns).not.toBeNull();
    const campaign = res.body.campaigns.campaigns.find((c: any) => c.id === campaignId);
    expect(campaign).toBeDefined();
    expect(campaign.leads).toBe(1);
    expect(campaign.calls).toBe(3);
    expect(campaign.rdv).toBe(1);
    expect(campaign.deals).toBe(1);

    // Les scripts : l'état du catalogue est mesuré, la conversion ne l'est pas.
    expect(res.body.scripts.total).toBeGreaterThan(0);
    expect(res.body.scripts.performanceMeasurable).toBe(false);
    expect(res.body.scripts.reason).toContain('script_id');

    // La formation n'est PLUS dupliquée dans le résumé. Le bloc « Formation »
    // du pilotage lit `/api/admin/training/overview` (la console), et le bloc
    // « Formation × performance » croise cette source avec les KPI.
    expect(res.body).not.toHaveProperty('training');
    expect(res.body.trainingPerformance.scope).toBe('admin');
    expect(Array.isArray(res.body.trainingPerformance.cohorts)).toBe(true);
  });

  it('un agent ne reçoit AUCUNE donnée d’équipe, quel que soit l’endpoint du dashboard', async () => {
    const [summary, performance, activity, objections, funnel] = await Promise.all([
      asAgent(request(app).get('/api/dashboard/summary')),
      asAgent(request(app).get('/api/dashboard/performance')),
      asAgent(request(app).get('/api/dashboard/activity')),
      asAgent(request(app).get('/api/dashboard/objections')),
      asAgent(request(app).get('/api/dashboard/funnel')),
    ]);

    for (const res of [summary, performance, activity, objections, funnel]) {
      expect(res.status, JSON.stringify(res.body)).toBe(200);
    }

    // Le périmètre est celui de l'agent, et il est DÉCLARÉ.
    expect(summary.body.funnel.scope).toBe('agent');
    expect(summary.body.dataQuality.scope).toBe('agent');

    // Aucune liste d'agents, aucun rapport de campagnes, aucune cohorte.
    expect(summary.body.agents).toEqual([]);
    expect(summary.body.campaigns).toBeNull();
    expect(summary.body.trainingPerformance.scope).toBe('agent');
    expect(summary.body.trainingPerformance.cohorts).toEqual([]);
    expect(summary.body.trainingPerformance.totals.agents).toBe(0);

    // Les flux de l'agent ne contiennent que LUI : 2 appels, pas les 3 de
    // l'équipe (le 3e appel est celui de l'admin).
    expect(summary.body.calls.total).toBe(2);
    expect(summary.body.funnel.calls).toBe(2);

    // Les autres endpoints du dashboard ne livrent pas davantage.
    expect(performance.body.performance.map((p: any) => p.userId)).toEqual([agentId]);
    expect(activity.body.activity.every((a: any) => a.userName === 'Agent Canonique')).toBe(true);
    expect(funnel.body.metrics.scope.kind).toBe('agent');
    expect(funnel.body.metrics.totals.all).toBeLessThan(10);
  });

  it('les totaux du pilotage se réconcilient avec le contrat de métriques', async () => {
    const [adminSummary, adminMetrics, agentSummary, agentMetrics] = await Promise.all([
      auth(request(app).get('/api/dashboard/summary')),
      auth(request(app).get('/api/metrics/contacts')),
      asAgent(request(app).get('/api/dashboard/summary')),
      asAgent(request(app).get('/api/metrics/contacts')),
    ]);

    // --- périmètre admin -------------------------------------------------
    const totals = adminMetrics.body.totals;
    expect(adminSummary.body.contacts.total).toBe(totals.portfolio);
    expect(adminSummary.body.contacts.pipeline).toBe(totals.pipeline);
    expect(adminSummary.body.contacts.terminal).toBe(totals.terminal);
    // Le premier étage du funnel EST le portefeuille du contrat.
    expect(adminSummary.body.funnel.prospects).toBe(totals.portfolio);
    // Les compteurs de qualité des données reprennent le contrat sans le
    // recalculer : DNC et téléphone manquant ont une définition unique.
    expect(adminSummary.body.dataQuality.dnc).toBe(totals.dnc);
    expect(adminSummary.body.dataQuality.missingPhone).toBe(totals.missingPhone);
    expect(adminSummary.body.dataQuality.portfolio).toBe(totals.portfolio);
    // Les compteurs propres à l'admin : file non répartie et conflits.
    expect(adminSummary.body.dataQuality.unassigned).toBe(1);
    expect(adminSummary.body.dataQuality.ownershipConflicts).toBe(1);
    expect(adminSummary.body.dataQuality.recentlyArchived).toBe(1);

    // --- périmètre agent : mêmes règles, chiffres différents -------------
    const agentTotals = agentMetrics.body.totals;
    expect(agentSummary.body.contacts.total).toBe(agentTotals.portfolio);
    expect(agentSummary.body.funnel.prospects).toBe(agentTotals.portfolio);
    expect(agentSummary.body.dataQuality.dnc).toBe(agentTotals.dnc);
    expect(agentSummary.body.dataQuality.missingPhone).toBe(agentTotals.missingPhone);
    // Un agent n'a ni file non répartie ni conflit de propriété dans SON
    // périmètre : les compteurs d'équipe sont à zéro, pas à « null ».
    expect(agentSummary.body.dataQuality.unassigned).toBe(0);
    expect(agentSummary.body.dataQuality.ownershipConflicts).toBe(0);
    // Et son portefeuille est plus petit que celui de l'admin.
    expect(agentTotals.portfolio).toBeLessThan(totals.portfolio);
  });

  it('le tableau par agent ouvre la vue lecture seule /admin/agents/:id', async () => {
    const res = await auth(request(app).get('/api/dashboard/agent-performance'));
    expect(res.status, JSON.stringify(res.body)).toBe(200);

    const row = res.body.agents.find((a: any) => a.userId === agentId);
    expect(row.workspacePath).toBe(`/admin/agents/${agentId}`);

    // Le composant de table rend un lien vers cette vue : on le vérifie sur
    // le HTML produit, pas sur une intention de code.
    const html = renderToString(
      createElement(
        MemoryRouter,
        null,
        createElement(AgentPerformanceTable, {
          rows: [
            {
              userId: agentId,
              name: 'Agent Canonique',
              disabled: false,
              workspacePath: `/admin/agents/${agentId}`,
              kpis: {
                today: { period: 'today', calls: 1, connected: 1, conversations: 1, rdv: 1, deals: 0, conversionRate: 1, dueFollowUps: 0, avgDurationSeconds: 120 },
                week: { period: 'week', calls: 2, connected: 1, conversations: 1, rdv: 1, deals: 1, conversionRate: 0.5, dueFollowUps: 0, avgDurationSeconds: 120 },
                month: { period: 'month', calls: 2, connected: 1, conversations: 1, rdv: 1, deals: 1, conversionRate: 0.5, dueFollowUps: 0, avgDurationSeconds: 120 },
              },
            },
          ],
        }),
      ),
    );

    expect(html).toContain(`href="/admin/agents/${agentId}"`);
    expect(html).toContain('Agent Canonique');
    // La ligne affiche les KPI DU commercial, pas un total recalculé.
    expect(html).toContain('50');
  });

  it('la formation affiche les chiffres RÉELS de l’aperçu, pas un emplacement vide', async () => {
    // V2 lot 2 : la console de formation est livrée. Le bloc du pilotage
    // affiche les chiffres DU SERVEUR (l'aperçu `/admin/training/overview`),
    // et renvoie vers la console.
    const overview = await auth(request(app).get('/api/admin/training/overview'));
    expect(overview.status, JSON.stringify(overview.body)).toBe(200);

    const html = renderToString(
      createElement(
        MemoryRouter,
        null,
        createElement(TrainingBlock, {
          overview: {
            generatedAt: new Date().toISOString(),
            contentVersion: 'fr-v1',
            level: 'N1',
            global: {
              agents: 4,
              certified: 3,
              blocked: 1,
              completionRate: 0.75,
              modulesCompletionRate: 0.5,
              averageModulesCompleted: 3,
              pendingRoleplays: 2,
              revokedCertifications: 1,
            },
            agents: [],
            blockingList: [],
            revoked: [],
          },
        }),
      ),
    );

    // Les compteurs du serveur, affichés tels quels.
    expect(html).toContain('Certifiés');
    expect(html).toContain('Bloqués');
    expect(html).toContain('75%');
    // Le lien vers la console de formation.
    expect(html).toContain('href="/admin/formation"');
    expect(html).toContain('Ouvrir la console de formation');
  });

  it('la formation dit « indisponible » plutôt que d’inventer des zéros', () => {
    const html = renderToString(
      createElement(
        MemoryRouter,
        null,
        createElement(TrainingBlock, {
          overview: null,
          error: 'Service de formation injoignable',
        }),
      ),
    );

    expect(html).toContain('Chiffres de formation indisponibles');
    expect(html).toContain('Service de formation injoignable');
    // Aucun compteur de formation n'est rendu : pas de « 0 certifié ».
    expect(html).not.toContain('certifié');
  });
});
