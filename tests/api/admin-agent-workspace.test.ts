import { PGlite } from '@electric-sql/pglite';
import { and, eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/pglite';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import { hashPassword } from '../../server/utils/password.js';
import { certifyLegacyAgent, revokeAgentCertification } from '../helpers/training.js';

/**
 * E0.3 — supervision admin en LECTURE SEULE.
 *
 * Le harnais exerce l'Express réel contre PGlite (aucune base de production) :
 *   - l'admin lit le profil, les KPI, la file et les appels de l'agent ;
 *   - un agent ne peut pas appeler la route admin (403) ;
 *   - la cible doit être un agent (404 pour un admin/inconnu) ;
 *   - chaque consultation écrit une ligne d'audit ;
 *   - la lecture ne modifie ni le portefeuille, ni la file, ni les appels,
 *     ni les événements d'activité (donc aucun KPI pollué).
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

const PASSWORD = 'admin-agent-view-password';

let app: any;
let pg: PGlite;
let db: any;

let adminToken = '';
let agentToken = '';
let adminId = 0;
let agentId = 0;
let otherAdminId = 0;
let campaignId = 0;
let claimedContactId = 0;
let pendingContactId = 0;
let claimedItemId = 0;
let pendingItemId = 0;
let callId = 0;

const auth = (req: request.Test, token = adminToken) =>
  req.set('Authorization', `Bearer ${token}`);

async function insertUser(name: string, email: string, role: string): Promise<number> {
  const [row] = await db
    .insert(schema.users)
    .values({ name, email, password: await hashPassword(PASSWORD), role })
    .returning();
  return row.id as number;
}

async function login(email: string): Promise<string> {
  const res = await request(app)
    .post('/api/auth/login')
    .send({ email, password: PASSWORD });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.token;
}

async function insertContact(businessName: string): Promise<number> {
  const [row] = await db
    .insert(schema.contacts)
    .values({
      businessName,
      city: 'Lausanne',
      activity: 'menuiserie',
      source: 'google_maps',
      assignedTo: agentId,
    })
    .returning();
  return row.id as number;
}

beforeAll(async () => {
  // HORLOGE FIGÉE : les KPI `today` sont calculés par la base sur `now()`.
  // PGlite lit `Date.now()` pour `now()` ; figer Date rend donc déterministes
  // les fixtures (`new Date()`, `now - 1 h`) ET les bornes SQL. Sans cela, une
  // exécution après minuit Zurich faisait sortir l'appel « now - 1 h » du jour
  // courant (échec `kpis.today.calls` du 25/10/2026). 11:00 UTC = midi Zurich.
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-10-25T11:00:00.000Z'));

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

  adminId = await insertUser('Admin Supervision', 'admin-view@test.ch', 'admin');
  otherAdminId = await insertUser('Autre Admin', 'admin2-view@test.ch', 'admin');
  agentId = await insertUser('Agent Observé', 'agent-view@test.ch', 'agent');
  // Gate de formation (V2 lot 2) : la N1 conditionne la prise de fiche et
  // le démarrage d'appel. Ces agents sont des commerciaux en activité :
  // ils reçoivent la certification legacy (comme la migration 0013). Le
  // gate n'est JAMAIS affaibli pour un test.
  await certifyLegacyAgent(db, agentId);

  const [campaign] = await db
    .insert(schema.campaigns)
    .values({ name: 'Campagne Lecture', status: 'active', updatedAt: new Date() })
    .returning();
  campaignId = campaign.id;

  claimedContactId = await insertContact('Fiche Claimée SA');
  pendingContactId = await insertContact('Fiche Assignée SARL');

  const [claimedItem] = await db
    .insert(schema.queueItems)
    .values({
      campaignId,
      contactId: claimedContactId,
      assignedTo: agentId,
      status: 'claimed',
      // Horloge de la BASE, comme `claimOnce` : une Date JS sérialisée par
      // PGlite peut être décalée par le fuseau du processus.
      claimedAt: sql`NOW() - interval '1 minute'` as unknown as Date,
      claimExpiresAt: sql`NOW() + interval '10 minutes'` as unknown as Date,
      updatedAt: new Date(),
    })
    .returning();
  claimedItemId = claimedItem.id;

  await db.insert(schema.queueClaims).values({
    queueItemId: claimedItemId,
    userId: agentId,
    claimedAt: sql`NOW() - interval '1 minute'` as unknown as Date,
    expiresAt: sql`NOW() + interval '10 minutes'` as unknown as Date,
  });

  const [pendingItem] = await db
    .insert(schema.queueItems)
    .values({
      campaignId,
      contactId: pendingContactId,
      assignedTo: agentId,
      status: 'pending',
      updatedAt: new Date(),
    })
    .returning();
  pendingItemId = pendingItem.id;

  const [call] = await db
    .insert(schema.calls)
    .values({
      contactId: claimedContactId,
      userId: agentId,
      userName: 'Agent Observé',
      campaignId,
      date: new Date(),
      duration: 95,
      result: 'rdv_obtenu',
      nextStep: 'Préparer le rendez-vous',
      nextStepAt: new Date(Date.now() + 86_400_000),
    })
    .returning();
  callId = call.id;

  await db.insert(schema.calls).values({
    contactId: pendingContactId,
    userId: agentId,
    userName: 'Agent Observé',
    campaignId,
    date: new Date(Date.now() - 3_600_000),
    duration: 40,
    result: 'pas_decroche',
  });

  await db.insert(schema.callReviews).values({
    callId,
    agentId,
    reviewerId: adminId,
    score: 4,
    strengths: 'Bonne écoute',
    improvements: 'Annoncer le prix plus tôt',
    status: 'published',
    publishedAt: new Date(),
    updatedAt: new Date(),
  });

  const mod: any = await import('../../server/index.js');
  app = mod.default ?? mod.app;

  adminToken = await login('admin-view@test.ch');
  agentToken = await login('agent-view@test.ch');
});

afterAll(async () => {
  await pg?.close();
  vi.useRealTimers();
});

describe('E0.3 — GET /api/admin/agents/:id/workspace', () => {
  it('renvoie une vue complète et explicitement en lecture seule', async () => {
    const res = await auth(request(app).get(`/api/admin/agents/${agentId}/workspace`));

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.readOnly).toBe(true);
    expect(res.body.agent).toMatchObject({
      id: agentId,
      name: 'Agent Observé',
      email: 'agent-view@test.ch',
      role: 'agent',
    });

    // KPI personnels : mêmes définitions que /me/summary.
    expect(res.body.kpis.today.calls).toBe(2);
    expect(res.body.kpis.today.rdv).toBe(1);
    expect(res.body.kpis.today.period).toBe('today');
    expect(res.body.kpis.week.calls).toBe(2);
    expect(res.body.kpis.month.calls).toBe(2);

    // File : un claim actif et une fiche assignée, sans commande de mutation.
    expect(res.body.queue.counts.activeClaims).toBe(1);
    expect(res.body.queue.activeClaims[0]).toMatchObject({
      queueItemId: claimedItemId,
      campaign: { id: campaignId, name: 'Campagne Lecture' },
      contact: { id: claimedContactId, businessName: 'Fiche Claimée SA' },
    });
    expect(res.body.queue.assignedItems).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ queueItemId: pendingItemId, status: 'pending' }),
        expect.objectContaining({ queueItemId: claimedItemId, status: 'claimed' }),
      ]),
    );

    // Appels récents et formation (revue publiée).
    expect(res.body.recentCalls).toHaveLength(2);
    expect(res.body.recentCalls[0]).toMatchObject({
      id: callId,
      result: 'rdv_obtenu',
      contactName: 'Fiche Claimée SA',
      campaignName: 'Campagne Lecture',
    });
    expect(res.body.training).toMatchObject({
      source: 'coaching',
      available: true,
      publishedReviews: 1,
      totalReviews: 1,
      latestScore: 4,
      latestStrengths: 'Bonne écoute',
    });
  });

  it('rapporte la FORMATION N1 réelle, pas seulement les revues d’appels', async () => {
    const res = await auth(request(app).get(`/api/admin/agents/${agentId}/workspace`));

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    // L'agent est certifié LEGACY : la vue le dit, avec la source.
    expect(res.body.n1).toBeDefined();
    expect(res.body.n1.certified).toBe(true);
    expect(res.body.n1.certification).toMatchObject({ level: 'N1', source: 'legacy', status: 'active' });
    // La progression est réelle : cette suite ne publie pas le catalogue de
    // formation, donc le compteur de modules est nul — mais les compteurs
    // demandés par la règle (jeux de rôle publiés) le sont.
    expect(res.body.n1.modules.total).toBe(0);
    expect(res.body.n1.roleplays.required).toBe(3);
    expect(res.body.n1.roleplays.published).toBe(0);
    // Certifié ⇒ rien ne manque, et pas de motif de blocage.
    expect(res.body.n1.missing).toEqual([]);
    expect(res.body.n1.blockReason).toBeNull();
  });

  it('la formation N1 d’un agent dont la certification est révoquée le dit', async () => {
    // Une révocation est un VETO : la supervision doit le montrer, sinon
    // l'admin croirait que le rep peut encore phoner.
    await revokeAgentCertification(db, agentId, 'Formation à reprendre');

    const res = await auth(request(app).get(`/api/admin/agents/${agentId}/workspace`));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.n1.certified).toBe(false);
    expect(res.body.n1.certification).toMatchObject({
      status: 'revoked',
      revokeReason: 'Formation à reprendre',
    });
    expect(res.body.n1.missing.map((m: any) => m.code)).toContain('certification_revoked');
    expect(res.body.n1.blockReason).toBeTruthy();
  });

  it('refuse un agent (403) avant toute lecture', async () => {
    const res = await auth(
      request(app).get(`/api/admin/agents/${agentId}/workspace`),
      agentToken,
    );
    expect(res.status).toBe(403);
  });

  it('renvoie 404 pour un compte admin ou un identifiant inconnu', async () => {
    const adminTarget = await auth(
      request(app).get(`/api/admin/agents/${otherAdminId}/workspace`),
    );
    expect(adminTarget.status).toBe(404);

    const unknown = await auth(request(app).get('/api/admin/agents/999999/workspace'));
    expect(unknown.status).toBe(404);

    const invalid = await auth(request(app).get('/api/admin/agents/not-an-id/workspace'));
    expect(invalid.status).toBe(404);
  });

  it('écrit une ligne d’audit à chaque consultation', async () => {
    await auth(request(app).get(`/api/admin/agents/${agentId}/workspace`));
    await auth(request(app).get(`/api/admin/agents/${agentId}/workspace`));

    const rows = await db
      .select()
      .from(schema.auditLog)
      .where(
        and(
          eq(schema.auditLog.entity, 'agent_workspace'),
          eq(schema.auditLog.entityId, agentId),
          eq(schema.auditLog.action, 'view_readonly'),
        ),
      );

    expect(rows.length).toBeGreaterThanOrEqual(2);
    expect(rows.every((row: any) => row.actorUserId === adminId)).toBe(true);
    expect(rows[0].after).toMatchObject({ targetUserId: agentId, readOnly: true });
  });

  it('ne modifie ni la file, ni les appels, ni l’ownership, ni les événements', async () => {
    const beforeItems = await db.select().from(schema.queueItems);
    const beforeClaims = await db.select().from(schema.queueClaims);
    const beforeCalls = await db.select().from(schema.calls);
    const beforeContacts = await db.select().from(schema.contacts);
    const beforeEvents = await db.select().from(schema.activityEvents);

    const res = await auth(request(app).get(`/api/admin/agents/${agentId}/workspace`));
    expect(res.status).toBe(200);

    const afterItems = await db.select().from(schema.queueItems);
    const afterClaims = await db.select().from(schema.queueClaims);
    const afterCalls = await db.select().from(schema.calls);
    const afterContacts = await db.select().from(schema.contacts);
    const afterEvents = await db.select().from(schema.activityEvents);

    // Aucun claim libéré/consommé, aucune fiche complétée/skippée.
    expect(afterItems.map((item: any) => [item.id, item.status, item.assignedTo])).toEqual(
      beforeItems.map((item: any) => [item.id, item.status, item.assignedTo]),
    );
    expect(afterClaims.map((claim: any) => [claim.id, claim.releasedAt, claim.releaseReason])).toEqual(
      beforeClaims.map((claim: any) => [claim.id, claim.releasedAt, claim.releaseReason]),
    );
    // Aucun appel créé, aucun portefeuille déplacé, aucun événement d'activité.
    expect(afterCalls.length).toBe(beforeCalls.length);
    expect(afterContacts.map((contact: any) => [contact.id, contact.assignedTo])).toEqual(
      beforeContacts.map((contact: any) => [contact.id, contact.assignedTo]),
    );
    expect(afterEvents.length).toBe(beforeEvents.length);
  });

  it('l’admin utilise le cockpit sans voler la fiche d’un agent', async () => {
    // C6 : /next et /:id/claim ne sont plus réservés au rôle agent. En
    // revanche, les règles de périmètre du service restent intactes : les
    // deux fiches sont réservées à l'agent observé, donc l'admin n'obtient
    // rien (204) et ne peut pas claimer la fiche pending (404, pas 403).
    const next = await auth(request(app).get('/api/queue/next'));
    expect(next.status).toBe(204);

    const claim = await auth(request(app).post(`/api/queue/${pendingItemId}/claim`));
    expect(claim.status).toBe(404);
    expect(claim.body.reason).toBe('not_found');

    // La ressource de supervision est en lecture seule : aucune méthode
    // d'écriture n'est montée sur ce chemin.
    const post = await auth(request(app).post(`/api/admin/agents/${agentId}/workspace`));
    expect(post.status).toBe(404);
  });
});
