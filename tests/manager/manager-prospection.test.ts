import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import { hashPassword } from '../../server/utils/password.js';
import { certifyLegacyAgents } from '../helpers/training.js';

/**
 * MP-1 — PROSPECTION MANAGER (PORTEFEUILLE PERSONNEL).
 *
 * Décision produit figée ici :
 *   • un manager prospecte UNIQUEMENT les contacts que l'admin lui a assignés ;
 *   • il ne sélectionne ni ne claim JAMAIS un item de campagne (403 sur
 *     POST /queue/:id/claim) ;
 *   • « mes prospects » (`GET /contacts`) ne contient que SES contacts ; le
 *     scope équipe existant (`GET /manager/contacts`) reste en lecture seule ;
 *   • un manager est une cible d'attribution valide (validation + aperçu),
 *     jamais un admin ;
 *   • les quotas `agent_quotas` s'appliquent aux managers comme aux agents.
 *
 * Base WASM jetable : aucune connexion externe, aucun `.env` lu.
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

const PASSWORD = 'manager-prospection-password';

let app: any;
let pg: PGlite;
let db: any;

let adminId = 0;
let managerOneId = 0;
let managerTwoId = 0;
let agentTeamId = 0;
let agentOtherId = 0;

let salesChId = 0;
let salesFrId = 0;

let managerOneToken = '';
let managerTwoToken = '';
let adminToken = '';
let agentTeamToken = '';

let contactManagerOneId = 0;
let contactManagerTwoId = 0;
let contactManagerOneCampaignId = 0;
let contactAgentTeamId = 0;
let contactAgentOtherId = 0;
let contactSharedId = 0;
let contactAttributionId = 0;
let campaignId = 0;
let campaignItemSharedId = 0;
let campaignItemManagerOneId = 0;

const auth = (req: request.Test, token = managerOneToken) =>
  req.set('Authorization', `Bearer ${token}`);

async function insertUser(
  name: string,
  email: string,
  role: string,
  departmentId: number | null,
  country: string | null,
): Promise<number> {
  const [row] = await db
    .insert(schema.users)
    .values({
      name,
      email,
      password: await hashPassword(PASSWORD),
      role,
      departmentId,
      country,
    })
    .returning();
  return row.id as number;
}

async function insertContact(
  businessName: string,
  overrides: Record<string, unknown> = {},
): Promise<number> {
  const [row] = await db
    .insert(schema.contacts)
    .values({
      businessName,
      city: 'Lausanne',
      country: 'CH',
      activity: 'menuiserie',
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
      query: (text: string, params?: readonly unknown[]) =>
        pg.query(text, params === undefined ? undefined : [...params]) as never,
      exec: (text: string) => pg.exec(text),
    },
    { lock: false },
  );
  db = drizzle(pg, { schema });
  state.db = db;

  const [salesCh] = await db.insert(schema.departments).values({ name: 'Ventes CH MP1' }).returning();
  const [salesFr] = await db.insert(schema.departments).values({ name: 'Ventes FR MP1' }).returning();
  salesChId = salesCh.id;
  salesFrId = salesFr.id;

  adminId = await insertUser('Admin MP1', 'admin-mp1@test.ch', 'admin', null, 'CH');
  managerOneId = await insertUser('Manager Un MP1', 'manager-one-mp1@test.ch', 'manager', salesChId, 'CH');
  // Même département et même pays : l'isolation testée est bien celle des
  // PORTEFEUILLES, pas un simple effet du scope géographique.
  managerTwoId = await insertUser('Manager Deux MP1', 'manager-two-mp1@test.ch', 'manager', salesChId, 'CH');
  agentTeamId = await insertUser('Agent Équipe MP1', 'agent-team-mp1@test.ch', 'agent', salesChId, 'CH');
  agentOtherId = await insertUser('Agent Hors MP1', 'agent-other-mp1@test.ch', 'agent', salesFrId, 'FR');

  // L'agent qui doit conserver le comportement historique passe le gate de
  // formation comme un commercial déjà en activité (N1 legacy).
  await certifyLegacyAgents(db, [agentTeamId]);

  contactManagerOneId = await insertContact('Portefeuille Manager Un', {
    assignedTo: managerOneId,
  });
  contactManagerTwoId = await insertContact('Portefeuille Manager Deux', {
    assignedTo: managerTwoId,
  });
  contactManagerOneCampaignId = await insertContact('Portefeuille Manager Un (campagne)', {
    assignedTo: managerOneId,
  });
  contactAgentTeamId = await insertContact('Portefeuille Agent Équipe', {
    assignedTo: agentTeamId,
  });
  contactAgentOtherId = await insertContact('Portefeuille Agent Hors', {
    assignedTo: agentOtherId,
  });
  contactSharedId = await insertContact('Prospect de la file partagée');
  contactAttributionId = await insertContact('Cible attribution manager');

  const [campaign] = await db
    .insert(schema.campaigns)
    .values({
      name: 'Campagne MP1',
      status: 'active',
      priority: 10,
      createdBy: adminId,
    })
    .returning();
  campaignId = campaign.id;

  const [itemShared] = await db
    .insert(schema.queueItems)
    .values({
      campaignId,
      contactId: contactSharedId,
      status: 'pending',
    })
    .returning();
  campaignItemSharedId = itemShared.id;

  const [itemManagerOne] = await db
    .insert(schema.queueItems)
    .values({
      campaignId,
      contactId: contactManagerOneCampaignId,
      assignedTo: managerOneId,
      status: 'pending',
    })
    .returning();
  campaignItemManagerOneId = itemManagerOne.id;

  const mod: any = await import('../../server/index.js');
  app = mod.default ?? mod.app;

  adminToken = await login('admin-mp1@test.ch');
  managerOneToken = await login('manager-one-mp1@test.ch');
  managerTwoToken = await login('manager-two-mp1@test.ch');
  agentTeamToken = await login('agent-team-mp1@test.ch');
});

afterAll(async () => {
  await pg?.close();
});

describe('MP-1 — prospection portefeuille du manager', () => {
  it('sert le portefeuille personnel et ne claim aucun item de campagne', async () => {
    const res = await auth(request(app).get('/api/queue/next'));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.source).toBe('portfolio');
    expect(res.body.item).toMatchObject({ id: 0, campaignId: 0 });
    expect(res.body.campaign).toMatchObject({ id: 0 });
    expect(res.body.claim).toMatchObject({ id: 0 });
    // Les deux contacts du manager sont éligibles ; le choix exact dépend de
    // l'ordre du portefeuille (updated_at DESC). Ce qui compte : c'est UN
    // contact du manager, jamais la fiche de campagne partagée.
    expect([contactManagerOneId, contactManagerOneCampaignId]).toContain(res.body.contact.id);
    expect(res.body.contact.id).not.toBe(contactSharedId);

    const items = await db
      .select()
      .from(schema.queueItems)
      .where(eq(schema.queueItems.campaignId, campaignId));
    expect(items).toHaveLength(2);
    for (const item of items) {
      expect(item.status).toBe('pending');
      expect(item.attempts).toBe(0);
    }
    const reservedToManager = items.find((item) => item.id === campaignItemManagerOneId);
    expect(reservedToManager?.assignedTo).toBe(managerOneId);
    // Aucun claim de file n'a été créé par le passage du manager.
    const claims = await db.select().from(schema.queueClaims);
    expect(claims).toHaveLength(0);
  });

  it('ouvre un contact de son portefeuille par deep link, même s’il a un item de campagne', async () => {
    const res = await auth(
      request(app).get(`/api/queue/next?contactId=${contactManagerOneCampaignId}`),
    );
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.source).toBe('portfolio');
    expect(res.body.item.id).toBe(0);
    expect(res.body.contact.id).toBe(contactManagerOneCampaignId);

    // Le deep link vers le portefeuille d'un autre manager reste un 204 muet.
    const isolated = await auth(
      request(app).get(`/api/queue/next?contactId=${contactManagerTwoId}`),
    );
    expect(isolated.status).toBe(204);
    expect(isolated.headers['x-queue-reason']).toBe('no_items');
  });

  it('refuse le claim d’une fiche de campagne avec un 403', async () => {
    // Les deux cas tentants : une fiche partagée, et une fiche que l'admin a
    // explicitement RÉSERVÉE au manager. Aucune ne doit être claimable.
    for (const itemId of [campaignItemSharedId, campaignItemManagerOneId]) {
      const res = await auth(request(app).post(`/api/queue/${itemId}/claim`));
      expect(res.status, `item ${itemId} : le manager ne claim jamais`).toBe(403);
    }

    const items = await db
      .select()
      .from(schema.queueItems)
      .where(eq(schema.queueItems.campaignId, campaignId));
    for (const item of items) {
      expect(item.status).toBe('pending');
      expect(item.attempts).toBe(0);
    }
    expect(items.find((item) => item.id === campaignItemSharedId)?.assignedTo).toBeNull();
    expect(items.find((item) => item.id === campaignItemManagerOneId)?.assignedTo).toBe(managerOneId);
    const claims = await db.select().from(schema.queueClaims);
    expect(claims).toHaveLength(0);
  });

  it('garde l’aperçu de la file inchangé pour admin/agent', async () => {
    const res = await auth(request(app).get('/api/queue/preview'), adminToken);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.counts.queue).toBe(1);
    expect(res.body.queue.map((row: any) => row.contact.id)).toEqual([contactSharedId]);
  });

  it('ne montre dans l’aperçu que le portefeuille, jamais la file', async () => {
    const res = await auth(request(app).get('/api/queue/preview'));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.queue).toEqual([]);
    expect(res.body.counts.queue).toBe(0);
    const portfolioIds = res.body.portfolio.map((contact: any) => contact.id);
    expect(portfolioIds).toContain(contactManagerOneId);
    expect(portfolioIds).toContain(contactManagerOneCampaignId);
    expect(portfolioIds).not.toContain(contactSharedId);
    expect(portfolioIds).not.toContain(contactManagerTwoId);
  });

  it('ne liste que ses propres contacts dans « mes prospects »', async () => {
    const list = await auth(request(app).get('/api/contacts?limit=100'));
    expect(list.status).toBe(200);
    const ids = list.body.contacts.map((contact: any) => contact.id).sort((a: number, b: number) => a - b);
    expect(ids).toEqual([contactManagerOneId, contactManagerOneCampaignId].sort((a, b) => a - b));
    expect(ids).not.toContain(contactAgentTeamId);
    expect(ids).not.toContain(contactManagerTwoId);
    expect(ids).not.toContain(contactSharedId);

    const me = await auth(request(app).get('/api/contacts?assignedTo=me&limit=100'));
    expect(me.status).toBe(200);
    expect(me.body.contacts.map((contact: any) => contact.id).sort((a: number, b: number) => a - b))
      .toEqual(ids);

    // Les filtres « équipe » ne fuient pas dans « mes prospects ».
    const teammate = await auth(
      request(app).get(`/api/contacts?assignedTo=${agentTeamId}&limit=100`),
    );
    expect(teammate.status).toBe(200);
    expect(teammate.body.contacts).toEqual([]);

    const otherManager = await auth(
      request(app).get(`/api/contacts?assignedTo=${managerTwoId}&limit=100`),
    );
    expect(otherManager.status).toBe(200);
    expect(otherManager.body.contacts).toEqual([]);
  });

  it('voit les contacts de son équipe en LECTURE via le scope manager existant', async () => {
    const res = await auth(request(app).get('/api/manager/contacts'));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const ids = res.body.contacts.map((contact: any) => contact.id);
    expect(ids).toContain(contactAgentTeamId);
    expect(ids).not.toContain(contactAgentOtherId);
    expect(ids).not.toContain(contactManagerOneId);
    expect(ids).not.toContain(contactManagerTwoId);

    const scoped = await auth(
      request(app).get(`/api/manager/contacts?agentId=${agentTeamId}`),
    );
    expect(scoped.status).toBe(200);
    expect(scoped.body.contacts.map((contact: any) => contact.id)).toEqual([contactAgentTeamId]);

    const outOfScope = await auth(
      request(app).get(`/api/manager/contacts?agentId=${agentOtherId}`),
    );
    expect(outOfScope.status).toBe(404);
  });

  it('isole les portefeuilles entre deux managers du même département', async () => {
    const next = await auth(request(app).get('/api/queue/next'), managerTwoToken);
    expect(next.status, JSON.stringify(next.body)).toBe(200);
    expect(next.body.source).toBe('portfolio');
    expect(next.body.contact.id).toBe(contactManagerTwoId);
    expect(next.body.contact.id).not.toBe(contactManagerOneId);

    const list = await auth(request(app).get('/api/contacts?limit=100'), managerTwoToken);
    expect(list.status).toBe(200);
    expect(list.body.contacts.map((contact: any) => contact.id)).toEqual([contactManagerTwoId]);
  });

  it('ne renvoie jamais le portefeuille d’un autre manager via assignedTo=me', async () => {
    // Isolation explicitement demandée par le brief : « mes prospects » est
    // calculé à partir du jeton, jamais d'un filtre fourni par le client.
    const one = await auth(
      request(app).get('/api/contacts?assignedTo=me&limit=100'),
      managerOneToken,
    );
    expect(one.status, JSON.stringify(one.body)).toBe(200);
    const oneIds = one.body.contacts.map((contact: any) => contact.id).sort((a: number, b: number) => a - b);
    expect(oneIds).toEqual([contactManagerOneId, contactManagerOneCampaignId].sort((a, b) => a - b));
    expect(oneIds).not.toContain(contactManagerTwoId);
    expect(oneIds).not.toContain(contactAgentTeamId);

    const two = await auth(
      request(app).get('/api/contacts?assignedTo=me&limit=100'),
      managerTwoToken,
    );
    expect(two.status, JSON.stringify(two.body)).toBe(200);
    const twoIds = two.body.contacts.map((contact: any) => contact.id).sort((a: number, b: number) => a - b);
    expect(twoIds).toEqual([contactManagerTwoId]);
    expect(twoIds).not.toContain(contactManagerOneId);
    expect(twoIds).not.toContain(contactManagerOneCampaignId);

    // Un manager ne peut pas non plus lire le portefeuille d'un pair en
    // passant son id : la portée « moi » reste posée avant le filtre.
    const forged = await auth(
      request(app).get(`/api/contacts?assignedTo=${managerTwoId}&limit=100`),
      managerOneToken,
    );
    expect(forged.status).toBe(200);
    expect(forged.body.contacts).toEqual([]);
  });

  it('ne dérive jamais vers un item de campagne, même sur des tirages répétés', async () => {
    // Deux items `pending` existent dans la campagne (dont un réservé au
    // manager) : aucun ne doit être servi ni consommé par `/next`.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const res = await auth(request(app).get('/api/queue/next'), managerOneToken);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body.source).toBe('portfolio');
      expect(res.body.item).toMatchObject({ id: 0, campaignId: 0 });
      expect(res.body.claim).toMatchObject({ id: 0 });
      expect([contactManagerOneId, contactManagerOneCampaignId]).toContain(res.body.contact.id);
      expect(res.body.contact.id).not.toBe(contactSharedId);
    }

    const items = await db
      .select()
      .from(schema.queueItems)
      .where(eq(schema.queueItems.campaignId, campaignId));
    expect(items.filter((item) => item.status === 'pending')).toHaveLength(2);
    expect(items.every((item) => item.attempts === 0)).toBe(true);
    const claims = await db.select().from(schema.queueClaims);
    expect(claims).toHaveLength(0);
  });

  it('accepte un manager actif comme cible d’attribution (aperçu + application)', async () => {
    const preview = await auth(
      request(app).post('/api/contacts/bulk-assign/filter/preview'),
      adminToken,
    ).send({ assignedTo: managerOneId, filters: {} });
    expect(preview.status, JSON.stringify(preview.body)).toBe(200);
    expect(preview.body.target).toMatchObject({ id: managerOneId, name: 'Manager Un MP1' });

    const applied = await auth(
      request(app).put('/api/contacts/bulk-assign'),
      adminToken,
    ).send({ ids: [contactAttributionId], assignedTo: managerOneId });
    expect(applied.status, JSON.stringify(applied.body)).toBe(200);
    expect(applied.body.assignedTo).toBe(managerOneId);

    const [assigned] = await db
      .select({ assignedTo: schema.contacts.assignedTo })
      .from(schema.contacts)
      .where(eq(schema.contacts.id, contactAttributionId));
    expect(assigned.assignedTo).toBe(managerOneId);

    // L'aperçu de répartition (lecture seule) voit aussi le portefeuille du
    // manager : sinon le total « assignés » ne serait plus réconciliable.
    const distribution = await auth(
      request(app).get('/api/admin/distribution'),
      adminToken,
    );
    expect(distribution.status, JSON.stringify(distribution.body)).toBe(200);
    expect(distribution.body.agents.some((agent: any) => agent.id === managerOneId)).toBe(true);

    // L'admin reste exclu des cibles : la décision ne l'a pas élargi.
    const adminTarget = await auth(
      request(app).post('/api/contacts/bulk-assign/filter/preview'),
      adminToken,
    ).send({ assignedTo: adminId, filters: {} });
    expect(adminTarget.status).toBe(400);
  });

  it('accepte une ligne de quota pour un manager et l’applique à son portefeuille', async () => {
    const created = await auth(
      request(app).put(`/api/queue/quotas/${managerOneId}`),
      adminToken,
    ).send({ dailyCalls: 50, maxConcurrent: 2 });
    expect(created.status, JSON.stringify(created.body)).toBe(200);
    expect(created.body.quota).toMatchObject({
      userId: managerOneId,
      dailyCalls: 50,
      maxConcurrent: 2,
    });

    const listed = await auth(request(app).get('/api/queue/quotas'), adminToken);
    expect(listed.status).toBe(200);
    expect(listed.body.quotas.some((quota: any) => quota.userId === managerOneId)).toBe(true);

    // Même règle qu'un agent : un plafond à 0 arrête le portefeuille.
    const blocked = await auth(
      request(app).put(`/api/queue/quotas/${managerOneId}`),
      adminToken,
    ).send({ dailyCalls: 0, maxConcurrent: 2 });
    expect(blocked.status, JSON.stringify(blocked.body)).toBe(200);

    const next = await auth(request(app).get('/api/queue/next'));
    expect(next.status).toBe(204);
    expect(next.headers['x-queue-reason']).toBe('quota_daily_calls');
  });

  /**
   * NON-RÉGRESSION MP-3 — le manager est une EXTENSION, pas un remplacement.
   *
   * Un agent doit continuer à voir les deux surfaces : la file de campagne
   * d'abord (claim réel), puis son portefeuille personnel quand la file est
   * épuisée. La décision manager ne doit rien avoir changé pour lui.
   */
  it('un agent conserve son comportement : campagne puis portefeuille', async () => {
    // Aperçu : l'agent voit la file ET son portefeuille avant tout claim.
    const preview = await auth(request(app).get('/api/queue/preview'), agentTeamToken);
    expect(preview.status, JSON.stringify(preview.body)).toBe(200);
    expect(preview.body.counts.queue).toBe(1);
    expect(preview.body.queue.map((row: any) => row.contact.id)).toContain(contactSharedId);
    expect(preview.body.portfolio.map((contact: any) => contact.id)).toContain(contactAgentTeamId);

    // 1) CAMPAGNE — le premier tirage sert un vrai item de file et crée un
    // claim au nom de l'agent.
    const campaign = await auth(request(app).get('/api/queue/next'), agentTeamToken);
    expect(campaign.status, JSON.stringify(campaign.body)).toBe(200);
    expect(campaign.body.source).toBe('queue');
    expect(campaign.body.item.id).toBe(campaignItemSharedId);
    expect(campaign.body.contact.id).toBe(contactSharedId);
    expect(campaign.body.claim.userId).toBe(agentTeamId);

    const [claimedItem] = await db
      .select()
      .from(schema.queueItems)
      .where(eq(schema.queueItems.id, campaignItemSharedId));
    expect(claimedItem.status).toBe('claimed');
    expect(claimedItem.assignedTo).toBe(agentTeamId);

    // 2) PORTEFEUILLE — file épuisée pour cet agent, son contact assigné est
    // servi hors campagne, sans second claim de file.
    const portfolio = await auth(request(app).get('/api/queue/next'), agentTeamToken);
    expect(portfolio.status, JSON.stringify(portfolio.body)).toBe(200);
    expect(portfolio.body.source).toBe('portfolio');
    expect(portfolio.body.contact.id).toBe(contactAgentTeamId);
    expect(portfolio.body.item).toMatchObject({ id: 0, campaignId: 0 });
    expect(portfolio.body.claim).toMatchObject({ id: 0 });

    const claims = await db.select().from(schema.queueClaims);
    expect(claims).toHaveLength(1);
    expect(claims[0].userId).toBe(agentTeamId);

    // L'item réservé au manager n'a pas bougé : l'agent n'a pas élargi son
    // périmètre en passant par la même route.
    const [managerItem] = await db
      .select()
      .from(schema.queueItems)
      .where(eq(schema.queueItems.id, campaignItemManagerOneId));
    expect(managerItem.status).toBe('pending');
    expect(managerItem.assignedTo).toBe(managerOneId);
  });
});
