import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import { hashPassword } from '../../server/utils/password.js';
import { certifyLegacyAgent, certifyLegacyAgents } from '../helpers/training.js';

/**
 * P1.1 — API /api/queue exercée sur l'application Express RÉELLE, avec PGlite.
 *
 * Aucun port ouvert, aucune base externe : `NODE_ENV=test` empêche `start()`,
 * et `server/db/index.js` est remplacé par un Proxy vers la base PGlite.
 * On valide les contrats HTTP (codes, périmètres admin/agent, 204 + motif) et
 * pas seulement les fonctions du service.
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

const PASSWORD = 'queue-routes-password';

let app: any;
let pg: PGlite;
let db: any;

let adminToken = '';
let agent1Token = '';
let agent2Token = '';
let agent3Token = '';
let adminId = 0;
let agent1Id = 0;
let agent2Id = 0;
let agent3Id = 0;

let campaignId = 0;
let contact1 = 0;
let contact2 = 0;
let contact3 = 0;
let contact4 = 0;
let contact5 = 0;

/** Items tirés dans le premier test de tirage, réutilisés par les suivants. */
let claimedIds = { first: 0, second: 0, third: 0 };

const auth = (req: request.Test, token = adminToken) => req.set('Authorization', `Bearer ${token}`);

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
      ...overrides,
    })
    .returning();
  return row.id as number;
}

async function login(email: string): Promise<string> {
  const res = await request(app).post('/api/auth/login').send({ email, password: PASSWORD });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.token;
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

  adminId = await insertUser('Admin Queue Routes', 'admin-queue@routes.test', 'admin');
  agent1Id = await insertUser('Agent Un', 'agent1@routes.test', 'agent');
  agent2Id = await insertUser('Agent Deux', 'agent2@routes.test', 'agent');
  agent3Id = await insertUser('Agent Trois', 'agent3@routes.test', 'agent');

  // Gate de formation (V2 lot 2) : la N1 est OBLIGATOIRE pour phoner. Ces
  // agents sont des commerciaux « déjà en activité » : ils reçoivent la
  // certification legacy, exactement comme la migration 0013 l'a faite pour
  // les comptes existants. Le gate n'est JAMAIS affaibli pour un test.
  await certifyLegacyAgents(db, [agent1Id, agent2Id, agent3Id]);

  contact1 = await insertContact('Routage Alpha', { city: 'Lausanne', activity: 'menuiserie', googleRating: 4.9 });
  contact2 = await insertContact('Routage Beta', { city: 'lausanne', activity: 'plomberie', googleRating: 4.1 });
  contact3 = await insertContact('Routage Gamma', { city: 'Genève', activity: 'menuiserie', googleRating: 3.2 });
  contact4 = await insertContact('Routage Delta', { city: 'Sion', activity: 'électricité' });
  contact5 = await insertContact('Routage Epsilon', { city: 'Sion', activity: 'menuiserie' });
  // Exclus par éligibilité : jamais ajoutés, même par filtre.
  await insertContact('Routage DNC', { city: 'Lausanne', dnc: 1, googleRating: 5 });
  await insertContact('Routage Archivé', { city: 'Lausanne', archivedAt: new Date() });
  await insertContact('Routage Fusionné', { city: 'Lausanne', mergedInto: contact1, archivedAt: new Date() });

  const mod: any = await import('../../server/index.js');
  app = mod.default ?? mod.app;

  adminToken = await login('admin-queue@routes.test');
  agent1Token = await login('agent1@routes.test');
  agent2Token = await login('agent2@routes.test');
  agent3Token = await login('agent3@routes.test');
});

afterAll(async () => {
  await pg?.close();
});

describe('P1.1 API — sécurité et campagnes', () => {
  it('refuse une requête sans jeton', async () => {
    const res = await request(app).get('/api/queue/next');
    expect(res.status).toBe(401);
  });

  it('réserve la création de campagne aux admins', async () => {
    const res = await auth(
      request(app).post('/api/queue/campaigns').send({ name: 'Interdit' }),
      agent1Token,
    );
    expect(res.status).toBe(403);
  });

  it('un admin crée une campagne, la passe en active et ajoute des prospects par filtres', async () => {
    const created = await auth(request(app).post('/api/queue/campaigns')).send({
      name: 'Campagne HTTP',
      description: 'Prospects de test',
      priority: 5,
      scoringConfig: { ratingWeight: 2, ageWeight: 0 },
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    campaignId = created.body.campaign.id;
    expect(created.body.rule.strategy).toBe('round_robin');

    const activated = await auth(request(app).patch(`/api/queue/campaigns/${campaignId}`)).send({
      status: 'active',
    });
    expect(activated.status).toBe(200);
    expect(activated.body.campaign.status).toBe('active');

    // Filtre ville : DNC/archivé/fusionné sont exclus même s'ils matchent.
    const bulk = await auth(request(app).post(`/api/queue/campaigns/${campaignId}/contacts`)).send({
      filters: { city: 'Lausanne' },
    });
    expect(bulk.status, JSON.stringify(bulk.body)).toBe(201);
    expect(bulk.body.added).toBe(2); // Alpha + Beta seulement
    expect(bulk.body.total).toBe(2);

    const more = await auth(request(app).post(`/api/queue/campaigns/${campaignId}/contacts`)).send({
      contactIds: [contact3],
    });
    expect(more.status).toBe(201);
    expect(more.body.added).toBe(1);
    expect(more.body.total).toBe(3);

    const detail = await auth(request(app).get(`/api/queue/campaigns/${campaignId}`));
    expect(detail.status).toBe(200);
    expect(detail.body.stats.total).toBe(3);
    expect(detail.body.stats.pending).toBe(3);
  });

  it('refuse les filtres vides', async () => {
    const res = await auth(request(app).post(`/api/queue/campaigns/${campaignId}/contacts`)).send({});
    expect(res.status).toBe(400);
  });

  it('liste la campagne active pour un agent et laisse l’admin utiliser la file', async () => {
    const list = await auth(request(app).get('/api/queue/campaigns'), agent1Token);
    expect(list.status).toBe(200);
    expect(list.body.campaigns.map((campaign: any) => campaign.id)).toContain(campaignId);

    // C6 — l'admin utilise le cockpit de phoning comme un agent (test et
    // supervision) : /next et /:id/claim ne sont plus réservés au rôle agent.
    const adminNext = await auth(request(app).get('/api/queue/next'));
    expect(adminNext.status, JSON.stringify(adminNext.body)).toBe(200);
    expect(adminNext.body.item.status).toBe('claimed');
    expect(adminNext.body.claim.userId).toBe(adminId);

    const itemId = adminNext.body.item.id;
    // Le claim admin ne vole rien : on le rend pour que le tirage agent qui
    // suit retrouve ses trois fiches intactes.
    const released = await auth(request(app).post(`/api/queue/${itemId}/release`));
    expect(released.status, JSON.stringify(released.body)).toBe(200);

    // Prise en charge par lien direct : le même item, rendu puis réclamé.
    const adminClaim = await auth(request(app).post(`/api/queue/${itemId}/claim`));
    expect(adminClaim.status, JSON.stringify(adminClaim.body)).toBe(200);
    expect(adminClaim.body.claim.userId).toBe(adminId);

    const releasedAgain = await auth(request(app).post(`/api/queue/${itemId}/release`));
    expect(releasedAgain.status).toBe(200);
  });

  it('réordonne les items de la campagne', async () => {
    const items = await auth(request(app).get(`/api/queue/campaigns/${campaignId}/items`));
    expect(items.status).toBe(200);
    const ids = items.body.items.map((row: any) => row.item.id);
    const reordered = await auth(request(app).post(`/api/queue/campaigns/${campaignId}/reorder`)).send({
      itemIds: [...ids].reverse(),
    });
    expect(reordered.status, JSON.stringify(reordered.body)).toBe(200);
    expect(reordered.body.reordered).toBe(ids.length);
  });
});

describe('P1.1 API — tirage agent', () => {
  it('sert trois fiches distinctes puis 204', async () => {
    const first = await auth(request(app).get('/api/queue/next'), agent1Token);
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body.item.status).toBe('claimed');
    expect(first.body.contact.assignedTo).toBe(agent1Id);

    const second = await auth(request(app).get('/api/queue/next'), agent2Token);
    expect(second.status).toBe(200);
    expect(second.body.item.id).not.toBe(first.body.item.id);

    const third = await auth(request(app).get('/api/queue/next'), agent3Token);
    expect(third.status).toBe(200);
    expect(third.body.item.id).not.toBe(first.body.item.id);
    expect(third.body.item.id).not.toBe(second.body.item.id);

    const empty = await auth(request(app).get('/api/queue/next'), agent1Token);
    expect(empty.status).toBe(204);
    expect(empty.headers['x-queue-reason']).toBe('no_items');

    const mine = await auth(request(app).get('/api/queue/mine'), agent1Token);
    expect(mine.status).toBe(200);
    expect(mine.body.claims).toHaveLength(1);
    expect(mine.body.claims[0].item.id).toBe(first.body.item.id);

    // Mémorise pour la suite.
    claimedIds = {
      first: first.body.item.id,
      second: second.body.item.id,
      third: third.body.item.id,
    };
  });

  it('un agent ne peut pas libérer la fiche d’un pair', async () => {
    const ids = claimedIds;
    const res = await auth(request(app).post(`/api/queue/${ids.first}/release`), agent2Token);
    expect(res.status).toBe(404);
  });

  it('complete répond au contrat P1.2 et reste idempotent', async () => {
    const ids = claimedIds;
    const completed = await auth(request(app).post(`/api/queue/${ids.first}/complete`), agent1Token).send({
      outcome: 'rdv_obtenu',
    });
    expect(completed.status, JSON.stringify(completed.body)).toBe(200);
    expect(completed.body.item.status).toBe('done');
    expect(completed.body.item.lastOutcome).toBe('rdv_obtenu');

    const replay = await auth(request(app).post(`/api/queue/${ids.first}/complete`), agent1Token).send({
      outcome: 'rdv_obtenu',
    });
    expect(replay.status).toBe(200);
    expect(replay.body.alreadyCompleted).toBe(true);

    const foreign = await auth(request(app).post(`/api/queue/${ids.first}/complete`), agent2Token).send({});
    expect(foreign.status).toBe(404);
  });

  it('skip retire la fiche de la campagne', async () => {
    const ids = claimedIds;
    const res = await auth(request(app).post(`/api/queue/${ids.second}/skip`), agent2Token);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.item.status).toBe('skipped');
  });

  it('les statistiques admin reflètent les états', async () => {
    const res = await auth(request(app).get('/api/queue/stats').query({ campaignId }));
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(3);
    expect(res.body.done).toBe(1);
    expect(res.body.skipped).toBe(1);
    expect(res.body.claimed).toBe(1); // le 3e agent l'a encore en main
    expect(res.body.pending).toBe(0);
    expect(res.body.activeClaims).toBe(1);
    expect(res.body.completionRate).toBeCloseTo(1 / 3, 4);
  });

  it('réaffecte une fiche tenue par un agent, libère son claim, puis le nouveau la réclame', async () => {
    const ids = claimedIds;
    const reassign = await auth(request(app).patch(`/api/queue/items/${ids.third}`)).send({
      assignedTo: agent2Id,
    });
    expect(reassign.status, JSON.stringify(reassign.body)).toBe(200);
    expect(reassign.body.item.assignedTo).toBe(agent2Id);
    expect(reassign.body.item.status).toBe('pending');

    // Le claim de l'agent 3 a bien été libéré : il ne peut plus compléter.
    const oldOwner = await auth(request(app).post(`/api/queue/${ids.third}/complete`), agent3Token).send({});
    expect(oldOwner.status).toBe(404);

    const claim = await auth(request(app).post(`/api/queue/${ids.third}/claim`), agent2Token);
    expect(claim.status, JSON.stringify(claim.body)).toBe(200);
    expect(claim.body.item.id).toBe(ids.third);

    const released = await auth(request(app).post(`/api/queue/${ids.third}/release`), agent2Token);
    expect(released.status).toBe(200);
  });
});

describe('P1.1 API — distribution, pause, quotas', () => {
  it('distribue les fiches non réservées puis s’arrête', async () => {
    const added = await auth(request(app).post(`/api/queue/campaigns/${campaignId}/contacts`)).send({
      contactIds: [contact4],
    });
    expect(added.status).toBe(201);

    const distribution = await auth(request(app).post(`/api/queue/campaigns/${campaignId}/distribute`)).send({});
    expect(distribution.status, JSON.stringify(distribution.body)).toBe(200);
    expect(distribution.body.strategy).toBe('round_robin');
    expect(distribution.body.assigned).toBeGreaterThanOrEqual(1);

    const again = await auth(request(app).post(`/api/queue/campaigns/${campaignId}/distribute`)).send({});
    expect(again.body.assigned).toBe(0);
  });

  it('passe en manuel : la distribution n’attribue plus rien', async () => {
    await auth(request(app).post(`/api/queue/campaigns/${campaignId}/contacts`)).send({ contactIds: [contact5] });

    const rule = await auth(request(app).put(`/api/queue/campaigns/${campaignId}/rules`)).send({
      strategy: 'manual',
      enabled: true,
    });
    expect(rule.status).toBe(200);
    expect(rule.body.rule.strategy).toBe('manual');

    const distribution = await auth(request(app).post(`/api/queue/campaigns/${campaignId}/distribute`)).send({});
    expect(distribution.body.assigned).toBe(0);
    expect(distribution.body.reason).toBe('manual');

    await auth(request(app).put(`/api/queue/campaigns/${campaignId}/rules`)).send({ strategy: 'round_robin' });
  });

  it('pause suspend le service, resume le rétablit', async () => {
    const paused = await auth(request(app).post(`/api/queue/campaigns/${campaignId}/pause`));
    expect(paused.status).toBe(200);
    expect(paused.body.campaign.status).toBe('paused');

    const blocked = await auth(request(app).get('/api/queue/next'), agent1Token);
    expect(blocked.status).toBe(204);

    const resumed = await auth(request(app).post(`/api/queue/campaigns/${campaignId}/resume`));
    expect(resumed.status).toBe(200);

    const served = await auth(request(app).get('/api/queue/next'), agent1Token);
    expect(served.status, JSON.stringify(served.body)).toBe(200);
    await auth(request(app).post(`/api/queue/${served.body.item.id}/release`), agent1Token);
  });

  it('un quota maxConcurrent à 0 bloque avec un motif explicite, puis se supprime', async () => {
    const put = await auth(request(app).put(`/api/queue/quotas/${agent1Id}`)).send({ maxConcurrent: 0 });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    expect(put.body.quota.maxConcurrent).toBe(0);

    const blocked = await auth(request(app).get('/api/queue/next'), agent1Token);
    expect(blocked.status).toBe(204);
    expect(blocked.headers['x-queue-reason']).toBe('quota_concurrent');

    const quotaId = put.body.quota.id;
    const deleted = await auth(request(app).delete(`/api/queue/quotas/${quotaId}`));
    expect(deleted.status).toBe(200);

    const served = await auth(request(app).get('/api/queue/next'), agent1Token);
    expect(served.status).toBe(200);
  });

  it('un agent ne voit ni les quotas ni les stats', async () => {
    expect((await auth(request(app).get('/api/queue/quotas'), agent1Token)).status).toBe(403);
    expect((await auth(request(app).get('/api/queue/stats'), agent1Token)).status).toBe(403);
  });

  it('retourne 404 sur une campagne inconnue et 400 sur un identifiant invalide', async () => {
    expect((await auth(request(app).get('/api/queue/campaigns/999999'))).status).toBe(404);
    expect((await auth(request(app).get('/api/queue/next?campaignId=abc'), agent1Token)).status).toBe(400);
  });

  it('supprime une campagne jamais démarrée', async () => {
    const created = await auth(request(app).post('/api/queue/campaigns')).send({ name: 'Brouillon jetable' });
    const id = created.body.campaign.id;
    const deleted = await auth(request(app).delete(`/api/queue/campaigns/${id}`));
    expect(deleted.status).toBe(200);

    const activeDelete = await auth(request(app).delete(`/api/queue/campaigns/${campaignId}`));
    expect(activeDelete.status).toBe(409);
  });
});

describe('P1.1 API — visibilité assignée et deep link', () => {
  it('sert le prospect exact via ?contactId= même sans item de campagne', async () => {
    // Gate de formation : cet agent est un commercial en activité, il reçoit
    // donc la certification legacy. Sans elle, le gate refuserait la prise
    // de fiche — ce qui n'est pas ce que ce test vérifie.
    const agentId = await insertUser('Agent Deep Link', 'agent-deeplink@routes.test', 'agent');
    await certifyLegacyAgent(db, agentId);
    const contactId = await insertContact('Deep Link SA', { assignedTo: agentId });
    const token = await login('agent-deeplink@routes.test');

    const res = await auth(request(app).get('/api/queue/next').query({ contactId }), token);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.source).toBe('portfolio');
    expect(res.body.contact.id).toBe(contactId);
    expect(res.body.item.id).toBe(0);
    expect(res.body.campaign.id).toBe(0);
  });

  it('ne confirme pas l’existence du prospect d’un pair et valide contactId', async () => {
    // Gate de formation : cet agent est un commercial en activité, il reçoit
    // donc la certification legacy. Sans elle, le gate refuserait la prise
    // de fiche — ce qui n'est pas ce que ce test vérifie.
    const ownerId = await insertUser('Agent Deep Link Pair', 'agent-deeplink-owner@routes.test', 'agent');
    await certifyLegacyAgent(db, ownerId);
    const otherContact = await insertContact('Deep Link Pair SA', { assignedTo: ownerId });

    const agentId = await insertUser('Agent Deep Link Autre', 'agent-deeplink-other@routes.test', 'agent');
    await certifyLegacyAgent(db, agentId);
    const token = await login('agent-deeplink-other@routes.test');
    await insertContact('Deep Link Autre SA', { assignedTo: agentId });

    const foreign = await auth(request(app).get('/api/queue/next').query({ contactId: otherContact }), token);
    expect(foreign.status).toBe(204);
    expect(foreign.headers['x-queue-reason']).toBe('no_items');
    // CONTRAT DE NON-DIVULGATION : une fiche hors périmètre répond 204 sans
    // item, jamais 403 `prospect_out_of_scope` (qui confirmerait l'existence
    // du prospect). En mode legacy, le gate n'ajoute donc PAS la barrière
    // prospect (D39) ; c'est la route qui filtre silencieusement.

    const invalid = await auth(request(app).get('/api/queue/next').query({ contactId: 'abc' }), token);
    expect(invalid.status).toBe(400);
  });

  it('marque source=queue pour un claim de campagne réel', async () => {
    // Le premier tirage de la suite a déjà exercé ce chemin, mais on fige le
    // champ additif dans le contrat HTTP : un client antérieur l'ignore.
    expect(claimedIds.first).toBeGreaterThan(0);
    // Gate de formation : cet agent est un commercial en activité, il reçoit
    // donc la certification legacy. Sans elle, le gate refuserait la prise
    // de fiche — ce qui n'est pas ce que ce test vérifie.
    const agentId = await insertUser('Agent Source Queue', 'agent-source-queue@routes.test', 'agent');
    await certifyLegacyAgent(db, agentId);
    const campaign = await auth(request(app).post('/api/queue/campaigns')).send({
      name: 'Campagne Source Queue',
      status: 'active',
    });
    const campaignId2 = campaign.body.campaign.id;
    const contactId = await insertContact('Source Queue SA');
    await auth(request(app).post(`/api/queue/campaigns/${campaignId2}/contacts`)).send({
      contactIds: [contactId],
    });
    const token = await login('agent-source-queue@routes.test');

    const res = await auth(
      request(app).get('/api/queue/next').query({ contactId }),
      token,
    );
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.source).toBe('queue');
    expect(res.body.contact.id).toBe(contactId);
    expect(res.body.item.id).toBeGreaterThan(0);
    expect(res.body.contact.assignedTo).toBe(agentId);
  });
});
