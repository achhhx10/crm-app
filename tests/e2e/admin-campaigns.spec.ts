import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import { hashPassword } from '../../server/utils/password.js';
import { certifyLegacyAgents } from '../helpers/training.js';

/**
 * P1.4 — administration des campagnes et de la file (contrat de
 * `src/pages/admin/CampaignsPage.tsx` et des composants `src/components/queue/*`).
 *
 * L'application Express RÉELLE est exercée contre PGlite : les tests figent ce
 * que l'écran admin consomme réellement — CRUD campagne + dates/priorité,
 * stratégie de distribution, ajout en masse par filtres, statistiques,
 * réordonnancement, réaffectation/libération d'un claim, quotas par agent et
 * interdictions agent. Aucun réseau, aucune base de production.
 *
 * Ce fichier est un `.spec.ts` : il ne s'exécute qu'avec
 * `npm run test:e2e` (vitest.e2e.config.ts), pas avec `npm test`.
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

const PASSWORD = 'admin-campaigns-password';

let app: any;
let pg: PGlite;
let db: any;

let adminToken = '';
let agent1Token = '';
let agent2Token = '';
let agent1Id = 0;
let agent2Id = 0;

let campaignId = 0;
let contact1 = 0;
let contact2 = 0;
let contact3 = 0;
let contact4 = 0;
let contact5 = 0;
let dncContact = 0;

const auth = (req: request.Test, token = adminToken) => req.set('Authorization', `Bearer ${token}`);

async function login(email: string): Promise<string> {
  const res = await request(app).post('/api/auth/login').send({ email, password: PASSWORD });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.token;
}

async function insertUser(name: string, email: string, role: string) {
  const [row] = await db
    .insert(schema.users)
    .values({ name, email, password: await hashPassword(PASSWORD), role })
    .returning();
  return row.id as number;
}

async function insertContact(businessName: string, overrides: Record<string, unknown> = {}) {
  const [row] = await db
    .insert(schema.contacts)
    .values({
      businessName,
      city: 'Lausanne',
      activity: 'menuiserie',
      source: 'google_maps',
      googleRating: 4.5,
      googleReviews: 30,
      stage: 'identifie',
      ...overrides,
    })
    .returning();
  return row.id as number;
}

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

  await insertUser('Admin Campagnes', 'admin-campaigns@test.ch', 'admin');
  agent1Id = await insertUser('Agent Campagnes Un', 'agent1-campaigns@test.ch', 'agent');
  agent2Id = await insertUser('Agent Campagnes Deux', 'agent2-campaigns@test.ch', 'agent');
  // Gate de formation (V2 lot 2) : la N1 conditionne la prise de fiche et
  // le démarrage d'appel. Ces agents sont en activité : certification legacy.
  await certifyLegacyAgents(db, [agent1Id, agent2Id]);

  contact1 = await insertContact('Menuiserie Alpha', { source: 'google_maps', googleRating: 4.8 });
  contact2 = await insertContact('Plomberie Beta', { activity: 'plomberie', source: 'google_maps', googleRating: 4.2 });
  contact3 = await insertContact('Menuiserie Gamma', { city: 'Genève', source: 'internet', googleRating: 4.9 });
  contact4 = await insertContact('Menuiserie Delta', { source: 'internet', googleRating: 4.6 });
  contact5 = await insertContact('Menuiserie Epsilon', { source: 'demo', googleRating: 2.1 });
  dncContact = await insertContact('Menuiserie Opt-out', { googleRating: 5, dnc: 1 });
  await insertContact('Menuiserie Archivée', { googleRating: 5, archivedAt: new Date() });
  await insertContact('Menuiserie Fusionnée', { googleRating: 5, mergedInto: contact1, archivedAt: new Date() });

  const mod: any = await import('../../server/index.js');
  app = mod.default ?? mod.app;

  adminToken = await login('admin-campaigns@test.ch');
  agent1Token = await login('agent1-campaigns@test.ch');
  agent2Token = await login('agent2-campaigns@test.ch');
});

afterAll(async () => {
  await pg?.close();
});

describe('P1.4 admin campagnes — création, édition, cycle de vie', () => {
  it('un agent ne peut pas créer une campagne (403)', async () => {
    const res = await auth(request(app).post('/api/queue/campaigns').send({ name: 'Interdite' }), agent1Token);
    expect(res.status).toBe(403);
  });

  it('crée une campagne datée, priorisée, avec stratégie de distribution', async () => {
    const res = await auth(request(app).post('/api/queue/campaigns')).send({
      name: 'Campagne P1.4',
      description: 'Contrat de l’écran admin',
      priority: 7,
      startAt: '2026-01-01T08:00:00.000Z',
      endAt: '2026-12-31T18:00:00.000Z',
      strategy: 'scoring',
    });

    expect(res.status, JSON.stringify(res.body)).toBe(201);
    campaignId = res.body.campaign.id;
    expect(res.body.campaign).toMatchObject({
      name: 'Campagne P1.4',
      status: 'draft',
      priority: 7,
    });
    expect(res.body.campaign.startAt).toBeTruthy();
    expect(res.body.campaign.endAt).toBeTruthy();
    expect(res.body.rule.strategy).toBe('scoring');

    const list = await auth(request(app).get('/api/queue/campaigns?includeClosed=true'));
    expect(list.status).toBe(200);
    const listed = list.body.campaigns.find((campaign: any) => campaign.id === campaignId);
    expect(listed).toMatchObject({ strategy: 'scoring', priority: 7, status: 'draft' });
  });

  it('modifie nom, priorité et dates ; la stratégie passe par la règle', async () => {
    const updated = await auth(request(app).patch(`/api/queue/campaigns/${campaignId}`)).send({
      name: 'Campagne P1.4 — v2',
      priority: 9,
      endAt: '2026-12-30T18:00:00.000Z',
    });
    expect(updated.status, JSON.stringify(updated.body)).toBe(200);
    expect(updated.body.campaign).toMatchObject({ name: 'Campagne P1.4 — v2', priority: 9 });

    const rule = await auth(request(app).put(`/api/queue/campaigns/${campaignId}/rules`)).send({
      strategy: 'round_robin',
    });
    expect(rule.status).toBe(200);
    expect(rule.body.rule.strategy).toBe('round_robin');

    const detail = await auth(request(app).get(`/api/queue/campaigns/${campaignId}`));
    expect(detail.status).toBe(200);
    expect(detail.body.campaign.name).toBe('Campagne P1.4 — v2');
    expect(detail.body.rule.strategy).toBe('round_robin');
    expect(detail.body.stats.total).toBe(0);
  });

  it('activation, pause, reprise, et refus des routes admin pour un agent', async () => {
    const activated = await auth(request(app).patch(`/api/queue/campaigns/${campaignId}`)).send({
      status: 'active',
    });
    expect(activated.status, JSON.stringify(activated.body)).toBe(200);
    expect(activated.body.campaign.status).toBe('active');

    const paused = await auth(request(app).post(`/api/queue/campaigns/${campaignId}/pause`));
    expect(paused.status).toBe(200);
    expect(paused.body.campaign.status).toBe('paused');

    const resumed = await auth(request(app).post(`/api/queue/campaigns/${campaignId}/resume`));
    expect(resumed.status).toBe(200);
    expect(resumed.body.campaign.status).toBe('active');

    const forbidden = [
      request(app).patch(`/api/queue/campaigns/${campaignId}`).send({ priority: 1 }),
      request(app).post(`/api/queue/campaigns/${campaignId}/pause`),
      request(app).put(`/api/queue/campaigns/${campaignId}/rules`).send({ strategy: 'manual' }),
      request(app).post(`/api/queue/campaigns/${campaignId}/contacts`).send({ contactIds: [contact1] }),
      request(app).post(`/api/queue/campaigns/${campaignId}/distribute`).send({}),
      request(app).get('/api/queue/stats'),
      request(app).get('/api/queue/quotas'),
    ];
    for (const req of forbidden) {
      const res = await auth(req, agent1Token);
      expect(res.status, `${req.method} ${req.url}`).toBe(403);
    }
  });
});

describe('P1.4 admin campagnes — ajout en masse par filtres', () => {
  it('filtre ville + activité + note + source, sans jamais ajouter un opt-out', async () => {
    const google = await auth(request(app).post(`/api/queue/campaigns/${campaignId}/contacts`)).send({
      filters: { city: 'Lausanne', activity: 'menuiserie', minRating: 4, source: 'google_maps' },
    });
    expect(google.status, JSON.stringify(google.body)).toBe(201);
    // Alpha uniquement : Delta est "internet", Epsilon est sous 4, l'opt-out est exclu.
    expect(google.body).toMatchObject({ added: 1, skipped: 0, total: 1 });

    const internet = await auth(request(app).post(`/api/queue/campaigns/${campaignId}/contacts`)).send({
      filters: { city: 'Lausanne', activity: 'menuiserie', minRating: 4, source: 'internet' },
    });
    expect(internet.status).toBe(201);
    expect(internet.body).toMatchObject({ added: 1, skipped: 0, total: 2 });

    // Sans source, les deux fiches déjà présentes sont des doublons : aucun ajout.
    const broad = await auth(request(app).post(`/api/queue/campaigns/${campaignId}/contacts`)).send({
      filters: { city: 'Lausanne', activity: 'menuiserie', minRating: 4 },
    });
    expect(broad.status).toBe(201);
    expect(broad.body).toMatchObject({ added: 0, skipped: 2, total: 2 });

    // Identifiants explicites : l'opt-out reste exclu même demandé.
    const byIds = await auth(request(app).post(`/api/queue/campaigns/${campaignId}/contacts`)).send({
      contactIds: [contact2, contact3, dncContact],
    });
    expect(byIds.status).toBe(201);
    expect(byIds.body).toMatchObject({ added: 2, skipped: 0, total: 4 });

    const detail = await auth(request(app).get(`/api/queue/campaigns/${campaignId}`));
    expect(detail.body.stats).toMatchObject({ total: 4, pending: 4, claimed: 0 });
  });

  it('refuse un ajout sans filtre ni identifiant (400)', async () => {
    const res = await auth(request(app).post(`/api/queue/campaigns/${campaignId}/contacts`)).send({});
    expect(res.status).toBe(400);
  });
});

describe('P1.4 admin campagnes — distribution, ordre et réaffectation', () => {
  it('distribue les fiches pending entre les agents actifs', async () => {
    const res = await auth(request(app).post(`/api/queue/campaigns/${campaignId}/distribute`)).send({});
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.strategy).toBe('round_robin');
    expect(res.body.assigned).toBe(4);
    expect(res.body.agents).toHaveLength(2);
    expect(res.body.agents.reduce((sum: number, agent: any) => sum + agent.assigned, 0)).toBe(4);

    const items = await auth(request(app).get(`/api/queue/campaigns/${campaignId}/items?order=position&limit=10`));
    expect(items.status).toBe(200);
    expect(items.body.total).toBe(4);
    expect(items.body.items.every((row: any) => row.item.assignedTo !== null)).toBe(true);
    expect(items.body.items.map((row: any) => row.item.position)).toEqual([1, 2, 3, 4]);
  });

  it('réordonne toute la file et refuse un identifiant hors campagne', async () => {
    const before = await auth(request(app).get(`/api/queue/campaigns/${campaignId}/items?order=position&limit=10`));
    const ids = before.body.items.map((row: any) => row.item.id);
    const reversed = [...ids].reverse();

    const reordered = await auth(request(app).post(`/api/queue/campaigns/${campaignId}/reorder`)).send({
      itemIds: reversed,
    });
    expect(reordered.status).toBe(200);
    expect(reordered.body.reordered).toBe(4);

    const after = await auth(request(app).get(`/api/queue/campaigns/${campaignId}/items?order=position&limit=10`));
    expect(after.body.items.map((row: any) => row.item.id)).toEqual(reversed);

    const foreign = await auth(request(app).post(`/api/queue/campaigns/${campaignId}/reorder`)).send({
      itemIds: [999_999],
    });
    expect(foreign.status).toBe(400);
    expect(foreign.body.code).toBe('item_not_in_campaign');
  });

  it('un agent réclame une fiche ; le moniteur admin la voit (agent, prospect, expiration)', async () => {
    const claim = await auth(request(app).get('/api/queue/next'), agent1Token);
    expect(claim.status, JSON.stringify(claim.body)).toBe(200);
    const claimedItemId = claim.body.item.id;
    expect(claim.body.claim.userId).toBe(agent1Id);
    expect(claim.body.contact.businessName).toBeTruthy();
    expect(claim.body.claim.expiresAt).toBeTruthy();

    const stats = await auth(request(app).get(`/api/queue/stats?campaignId=${campaignId}`));
    expect(stats.status).toBe(200);
    expect(stats.body).toMatchObject({
      campaignId,
      total: 4,
      pending: 3,
      claimed: 1,
      activeAgents: 1,
      activeClaims: 1,
    });
    expect(stats.body.claimRate).toBeGreaterThan(0);

    const claimed = await auth(request(app).get(`/api/queue/campaigns/${campaignId}/items?status=claimed&limit=10`));
    expect(claimed.status).toBe(200);
    expect(claimed.body.total).toBe(1);
    expect(claimed.body.items[0].item.id).toBe(claimedItemId);
    expect(claimed.body.items[0].item.claimExpiresAt).toBeTruthy();
    expect(claimed.body.items[0].item.assignedTo).toBe(agent1Id);

    // Même donnée par la route utilisée comme repli : claims d'un agent (admin).
    const mine = await auth(request(app).get(`/api/queue/mine?userId=${agent1Id}`));
    expect(mine.status).toBe(200);
    expect(mine.body.claims).toHaveLength(1);
    expect(mine.body.claims[0].claim.queueItemId).toBe(claimedItemId);
    expect(mine.body.claims[0].contact.businessName).toBeTruthy();

    const global = await auth(request(app).get('/api/queue/stats'));
    expect(global.status).toBe(200);
    expect(global.body.total).toBeGreaterThanOrEqual(4);
    expect(global.body.activeClaims).toBeGreaterThanOrEqual(1);
  });

  it('réaffecte un claim actif : l’ancien claim est libéré, la fiche réservée au nouvel agent', async () => {
    const mine = await auth(request(app).get(`/api/queue/mine?userId=${agent1Id}`));
    const claimedItemId = mine.body.claims[0].claim.queueItemId;

    const reassigned = await auth(request(app).patch(`/api/queue/items/${claimedItemId}`)).send({
      assignedTo: agent2Id,
    });
    expect(reassigned.status, JSON.stringify(reassigned.body)).toBe(200);
    expect(reassigned.body.item).toMatchObject({
      id: claimedItemId,
      assignedTo: agent2Id,
      status: 'pending',
      claimExpiresAt: null,
    });

    const formerOwner = await auth(request(app).get(`/api/queue/mine?userId=${agent1Id}`));
    expect(formerOwner.body.claims).toHaveLength(0);

    const pending = await auth(request(app).get(`/api/queue/campaigns/${campaignId}/items?status=pending&limit=10`));
    const row = pending.body.items.find((entry: any) => entry.item.id === claimedItemId);
    expect(row).toBeTruthy();
    expect(row.item.assignedTo).toBe(agent2Id);
  });

  it('libère une fiche tenue par un agent (action admin)', async () => {
    const claim = await auth(request(app).get('/api/queue/next'), agent2Token);
    expect(claim.status, JSON.stringify(claim.body)).toBe(200);
    const itemId = claim.body.item.id;

    const released = await auth(request(app).post(`/api/queue/${itemId}/release`));
    expect(released.status, JSON.stringify(released.body)).toBe(200);
    expect(released.body.item).toMatchObject({
      id: itemId,
      status: 'pending',
      assignedTo: null,
      claimExpiresAt: null,
    });

    const mine = await auth(request(app).get(`/api/queue/mine?userId=${agent2Id}`));
    expect(mine.body.claims).toHaveLength(0);
  });
});

describe('P1.4 admin campagnes — quotas par agent', () => {
  it('crée, met à jour, liste et supprime un quota de campagne et un quota global', async () => {
    const campaignQuota = await auth(request(app).put(`/api/queue/quotas/${agent1Id}`)).send({
      campaignId,
      dailyCalls: 25,
      dailyRdv: 5,
      maxConcurrent: 2,
    });
    expect(campaignQuota.status, JSON.stringify(campaignQuota.body)).toBe(200);
    expect(campaignQuota.body.quota).toMatchObject({
      userId: agent1Id,
      campaignId,
      dailyCalls: 25,
      dailyRdv: 5,
      maxConcurrent: 2,
    });

    const globalQuota = await auth(request(app).put(`/api/queue/quotas/${agent1Id}`)).send({
      dailyCalls: 10,
      maxConcurrent: 1,
    });
    expect(globalQuota.status).toBe(200);
    expect(globalQuota.body.quota.campaignId).toBeNull();

    // Rejouer l'upsert met à jour la même ligne au lieu d'en créer une seconde.
    const updated = await auth(request(app).put(`/api/queue/quotas/${agent1Id}`)).send({
      campaignId,
      dailyCalls: 30,
      dailyRdv: 6,
      maxConcurrent: 3,
    });
    expect(updated.body.quota.id).toBe(campaignQuota.body.quota.id);

    const list = await auth(request(app).get('/api/queue/quotas'));
    expect(list.status).toBe(200);
    expect(list.body.quotas).toHaveLength(2);

    const invalid = await auth(request(app).put(`/api/queue/quotas/${agent1Id}`)).send({
      campaignId,
      dailyCalls: -1,
    });
    expect(invalid.status).toBe(400);

    const deleted = await auth(request(app).delete(`/api/queue/quotas/${campaignQuota.body.quota.id}`));
    expect(deleted.status).toBe(200);

    const after = await auth(request(app).get('/api/queue/quotas'));
    expect(after.body.quotas).toHaveLength(1);
    expect(after.body.quotas[0].campaignId).toBeNull();
  });
});

describe('P1.4 admin campagnes — fermeture et suppression', () => {
  it('ferme la campagne, refuse le réordonnancement, puis la supprime', async () => {
    const closed = await auth(request(app).post(`/api/queue/campaigns/${campaignId}/close`));
    expect(closed.status).toBe(200);
    expect(closed.body.campaign.status).toBe('closed');

    const reorder = await auth(request(app).post(`/api/queue/campaigns/${campaignId}/reorder`)).send({
      itemIds: [1],
    });
    expect(reorder.status).toBe(409);
    expect(reorder.body.code).toBe('campaign_closed');

    const deleted = await auth(request(app).delete(`/api/queue/campaigns/${campaignId}`));
    expect(deleted.status).toBe(200);

    const gone = await auth(request(app).get(`/api/queue/campaigns/${campaignId}`));
    expect(gone.status).toBe(404);

    const list = await auth(request(app).get('/api/queue/campaigns?includeClosed=true'));
    expect(list.body.campaigns.find((campaign: any) => campaign.id === campaignId)).toBeUndefined();
  });

  it('refuse de supprimer une campagne qui a encore du travail en cours', async () => {
    const created = await auth(request(app).post('/api/queue/campaigns')).send({ name: 'Campagne non fermée' });
    expect(created.status).toBe(201);
    const id = created.body.campaign.id;
    await auth(request(app).patch(`/api/queue/campaigns/${id}`)).send({ status: 'active' });

    const refused = await auth(request(app).delete(`/api/queue/campaigns/${id}`));
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('campaign_in_progress');

    await auth(request(app).post(`/api/queue/campaigns/${id}/close`));
    const deleted = await auth(request(app).delete(`/api/queue/campaigns/${id}`));
    expect(deleted.status).toBe(200);
  });
});

describe('P1.4 admin campagnes — aperçu client de l’ajout en masse', () => {
  it('applique la source sans tenir compte de la casse et exclut les fiches fusionnées', async () => {
    // `previewContacts` vit dans src/lib/api.ts : on mocke fetch pour figer le
    // contrat exact consommé par BulkEnqueuePanel (source client-side + fusion).
    const { api } = await import('../../src/lib/api');
    const rows = [
      { id: 1, businessName: 'Alpha', source: 'internet', mergedInto: null },
      { id: 2, businessName: 'Beta', source: 'google_maps', mergedInto: null },
      { id: 3, businessName: 'Gamma', source: 'internet', mergedInto: 1 },
      { id: 4, businessName: 'Delta', source: 'Internet', mergedInto: null },
    ];
    const fetchMock = vi.fn(async (input: any) => {
      const url = String(input);
      expect(url).toContain('/api/contacts?');
      return {
        status: 200,
        ok: true,
        json: async () => ({ contacts: rows, total: rows.length }),
      } as any;
    });

    const originalFetch = globalThis.fetch;
    vi.stubGlobal('fetch', fetchMock);
    try {
      const preview = await api.queue.previewContacts({ city: 'Lausanne', source: 'internet' });
      expect(preview).toEqual({ total: 2, scanned: 4, complete: true, eligibleTotal: 4 });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(String(fetchMock.mock.calls[0][0])).toContain('city=Lausanne');
      expect(String(fetchMock.mock.calls[0][0])).toContain('limit=500');
    } finally {
      vi.stubGlobal('fetch', originalFetch);
    }
  });

  it('compte tous les prospects éligibles quand aucune source n’est demandée', async () => {
    const { api } = await import('../../src/lib/api');
    const rows = [
      { id: 1, businessName: 'Alpha', source: 'internet', mergedInto: null },
      { id: 2, businessName: 'Beta', source: 'google_maps', mergedInto: null },
      { id: 3, businessName: 'Gamma', source: 'internet', mergedInto: 1 },
    ];
    const fetchMock = vi.fn(async () => ({
      status: 200,
      ok: true,
      json: async () => ({ contacts: rows, total: rows.length }),
    }) as any);
    const originalFetch = globalThis.fetch;
    vi.stubGlobal('fetch', fetchMock);
    try {
      const preview = await api.queue.previewContacts({ city: 'Lausanne' });
      expect(preview).toEqual({ total: 2, scanned: 3, complete: true, eligibleTotal: 3 });
    } finally {
      vi.stubGlobal('fetch', originalFetch);
    }
  });
});
