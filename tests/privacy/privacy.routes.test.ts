import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import { hashPassword } from '../../server/utils/password.js';
import { AGENT_CONTACT_FIELDS, AGENT_FORBIDDEN_CONTACT_FIELDS } from '../../server/middleware/fieldPolicy.js';

/**
 * P1.5 — privacy DTO agent et KPI personnels, sur l'application Express
 * RÉELLE et une base PGlite.
 *
 * Scénario : un admin, deux agents (A, B), des prospects distincts, des
 * appels/claims distincts, et un prospect non assigné claimé par A. On vérifie
 * à la fois le CONTENU (champs) et le PÉRIMÈTRE (aucune fuite croisée).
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

const PASSWORD = 'privacy-routes-password';

let app: any;
let pg: PGlite;
let db: any;

let adminToken = '';
let agentAToken = '';
let agentBToken = '';
let adminId = 0;
let agentAId = 0;
let agentBId = 0;

let contactA1 = 0;
let contactA2 = 0;
let contactB1 = 0;
let contactShared = 0;
let campaignId = 0;
let itemShared = 0;
let itemB = 0;
let contactSeq = 0;

const auth = (req: request.Test, token = adminToken) => req.set('Authorization', `Bearer ${token}`);

async function insertUser(name: string, email: string, role: string) {
  const [row] = await db
    .insert(schema.users)
    .values({ name, email, password: await hashPassword(PASSWORD), role })
    .returning();
  return row.id as number;
}

async function insertContact(businessName: string, overrides: Record<string, unknown> = {}) {
  contactSeq += 1;
  const [row] = await db
    .insert(schema.contacts)
    .values({
      businessName,
      contactName: `Contact ${businessName}`,
      phone: `+4122${String(contactSeq).padStart(7, '0')}`,
      email: `${businessName.toLowerCase().replace(/[^a-z0-9]+/g, '-')}@privacy.test`,
      city: 'Lausanne',
      activity: 'menuiserie',
      source: 'google_maps',
      hasSite: 'pas_de_site',
      siteUrl: null,
      googleRating: 4.5,
      googleReviews: 30,
      stage: 'contacte',
      language: 'fr',
      notes: 'Note de prospection',
      objection: 'Objection interne',
      dncReason: null,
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

  adminId = await insertUser('Admin Privacy', 'admin-privacy@routes.test', 'admin');
  agentAId = await insertUser('Agent A Privacy', 'agent-a@privacy.test', 'agent');
  agentBId = await insertUser('Agent B Privacy', 'agent-b@privacy.test', 'agent');

  contactA1 = await insertContact('Alpha A1', { assignedTo: agentAId });
  contactA2 = await insertContact('Alpha A2', { assignedTo: agentAId });
  contactB1 = await insertContact('Bravo B1', { assignedTo: agentBId });
  contactShared = await insertContact('Partage Sans Proprietaire', { assignedTo: null });

  const [campaign] = await db
    .insert(schema.campaigns)
    .values({ name: 'Campagne Privacy', status: 'active', createdBy: adminId })
    .returning();
  campaignId = campaign.id;

  const [sharedItem] = await db
    .insert(schema.queueItems)
    .values({ campaignId, contactId: contactShared, status: 'claimed' })
    .returning();
  itemShared = sharedItem.id;

  const [bItem] = await db
    .insert(schema.queueItems)
    .values({ campaignId, contactId: contactB1, status: 'claimed' })
    .returning();
  itemB = bItem.id;

  const now = new Date();
  const future = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
  await db.insert(schema.queueClaims).values([
    { queueItemId: itemShared, userId: agentAId, claimedAt: now, expiresAt: future },
    { queueItemId: itemB, userId: agentBId, claimedAt: now, expiresAt: future },
  ]);

  const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000);

  // Appels d'A : 3 aujourd'hui. Le dernier appel du prospect A1 porte une
  // relance échue, mais l'affaire d'A1 est SIGNÉE : la définition unique des
  // relances exclut les affaires closes. La relance ne doit donc pas compter
  // (voir l'assertion `dueFollowUps: 0` plus bas).
  await db.insert(schema.calls).values([
    { contactId: contactA1, userId: agentAId, date: now, duration: 120, result: 'rdv_obtenu', nextStepAt: null },
    { contactId: contactA1, userId: agentAId, date: now, duration: 90, result: 'interesse', nextStepAt: yesterday },
    { contactId: contactA2, userId: agentAId, date: now, duration: 30, result: 'pas_decroche', nextStepAt: null },
    // Appel de B : ne doit jamais apparaître dans les compteurs d'A.
    { contactId: contactB1, userId: agentBId, date: now, duration: 60, result: 'rdv_obtenu', nextStepAt: now },
  ]);

  // Sessions P1.2 : la durée de référence d'A est 100 s, celle de B 200 s.
  await db.insert(schema.callSessions).values([
    {
      contactId: contactA1,
      userId: agentAId,
      state: 'ended',
      startedAt: new Date(now.getTime() - 110_000),
      connectedAt: new Date(now.getTime() - 100_000),
      endedAt: now,
      durationSeconds: 100,
      disposition: 'rdv_obtenu',
      nextStep: 'Préparer le rendez-vous',
    },
    {
      contactId: contactB1,
      userId: agentBId,
      state: 'ended',
      startedAt: new Date(now.getTime() - 210_000),
      connectedAt: new Date(now.getTime() - 200_000),
      endedAt: now,
      durationSeconds: 200,
      disposition: 'rdv_obtenu',
      nextStep: 'Préparer le rendez-vous',
    },
  ]);

  await db.insert(schema.deals).values([
    { contactId: contactA1, amount: 5_000, status: 'signe', assignedTo: agentAId, signedAt: now },
    { contactId: contactB1, amount: 9_000, status: 'signe', assignedTo: agentBId, signedAt: now },
  ]);

  const mod: any = await import('../../server/index.js');
  app = mod.default ?? mod.app;

  adminToken = await login('admin-privacy@routes.test');
  agentAToken = await login('agent-a@privacy.test');
  agentBToken = await login('agent-b@privacy.test');
}, 60_000);

afterAll(async () => {
  await pg?.close();
});

describe('P1.5 — projection des prospects', () => {
  it('ne renvoie à un agent que les champs utiles à l’appel', async () => {
    const res = await auth(request(app).get('/api/contacts?limit=100'), agentAToken);
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(2);
    expect(res.body.contacts.map((c: any) => c.id).sort()).toEqual([contactA1, contactA2].sort());

    for (const contact of res.body.contacts) {
      expect(Object.keys(contact).sort()).toEqual([...AGENT_CONTACT_FIELDS].sort());
      for (const forbidden of AGENT_FORBIDDEN_CONTACT_FIELDS) {
        expect(contact, `champ interdit présent : ${forbidden}`).not.toHaveProperty(forbidden);
      }
      // Champs hors liste blanche (source, audit, agrégats).
      expect(contact.hasSite).toBe('pas_de_site');
      expect(contact).toHaveProperty('siteUrl');
      expect(contact.contactName).toBe(`Contact ${contact.businessName}`);
      expect(contact).not.toHaveProperty('source');
      expect(contact).not.toHaveProperty('objection');
      expect(contact).not.toHaveProperty('createdAt');
      expect(contact).not.toHaveProperty('lastCallResult');
      expect(contact).not.toHaveProperty('callCount');
    }
  });

  it('renvoie 200 sur son prospect et 404 sur celui d’un pair', async () => {
    const own = await auth(request(app).get(`/api/contacts/${contactA1}`), agentAToken);
    expect(own.status).toBe(200);
    expect(own.body.businessName).toBe('Alpha A1');
    expect(own.body.siteUrl).toBeNull();
    expect(own.body.contactName).toBe('Contact Alpha A1');
    expect(own.body.lastCallAt).toBeTruthy();

    const foreign = await auth(request(app).get(`/api/contacts/${contactB1}`), agentAToken);
    expect(foreign.status).toBe(404);
    expect(foreign.body).not.toHaveProperty('businessName');
  });

  it('autorise un prospect non assigné couvert par un claim actif de l’agent', async () => {
    const claimed = await auth(request(app).get(`/api/contacts/${contactShared}`), agentAToken);
    expect(claimed.status).toBe(200);
    expect(claimed.body.id).toBe(contactShared);
    expect(claimed.body.assignedTo).toBeNull();

    const notClaimedByB = await auth(request(app).get(`/api/contacts/${contactShared}`), agentBToken);
    expect(notClaimedByB.status).toBe(404);
  });

  it('projette aussi la réponse d’une mise à jour faite par un agent', async () => {
    const res = await auth(request(app).put(`/api/contacts/${contactA1}`), agentAToken).send({
      contactName: 'Claire Morel',
      email: 'claire.morel@privacy.test',
      hasSite: 'site_vetuste',
      siteUrl: 'https://alpha-a1.example',
      notes: 'Préfère être appelée le matin.',
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({
      contactName: 'Claire Morel',
      email: 'claire.morel@privacy.test',
      hasSite: 'site_vetuste',
      siteUrl: 'https://alpha-a1.example',
    });
    // Même politique que la lecture : la ligne brute ne revient pas à l'agent.
    expect(Object.keys(res.body).sort()).toEqual([...AGENT_CONTACT_FIELDS].sort());
    expect(res.body).not.toHaveProperty('source');
    expect(res.body).not.toHaveProperty('dealValue');
  });

  it('laisse le payload admin complet et global', async () => {
    const res = await auth(request(app).get('/api/contacts?limit=100&dnc=include'));
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(4);

    const b = res.body.contacts.find((c: any) => c.id === contactB1);
    expect(b).toBeDefined();
    expect(b.hasSite).toBe('pas_de_site');
    expect(b.source).toBe('google_maps');
    expect(b.contactName).toBe('Contact Bravo B1');
    expect(b).toHaveProperty('createdAt');

    const detail = await auth(request(app).get(`/api/contacts/${contactB1}`));
    expect(detail.status).toBe(200);
    expect(detail.body.source).toBe('google_maps');
  });
});

describe('P1.5 — appels et file scopés', () => {
  it('ne liste que les appels de l’agent et refuse le userId d’un pair', async () => {
    const own = await auth(request(app).get('/api/calls?limit=100'), agentAToken);
    expect(own.status).toBe(200);
    expect(own.body.total).toBe(3);
    expect(own.body.calls.every((c: any) => c.userId === agentAId)).toBe(true);

    const foreign = await auth(request(app).get(`/api/calls?userId=${agentBId}`), agentAToken);
    expect(foreign.status).toBe(403);
  });

  it('permet à l’admin de voir tous les appels ou de filtrer un agent', async () => {
    const all = await auth(request(app).get('/api/calls?limit=100'));
    expect(all.status).toBe(200);
    expect(all.body.total).toBe(4);

    const onlyB = await auth(request(app).get(`/api/calls?userId=${agentBId}&limit=100`));
    expect(onlyB.status).toBe(200);
    expect(onlyB.body.total).toBe(1);
    expect(onlyB.body.calls[0].userId).toBe(agentBId);

    const onlyA = await auth(request(app).get(`/api/calls?userId=${agentAId}&limit=100`));
    expect(onlyA.status).toBe(200);
    expect(onlyA.body.total).toBe(3);
  });

  it('ne renvoie à un agent que ses propres claims', async () => {
    const mine = await auth(request(app).get('/api/queue/mine'), agentAToken);
    expect(mine.status).toBe(200);
    expect(mine.body.claims).toHaveLength(1);
    expect(mine.body.claims[0].claim.userId).toBe(agentAId);
    expect(mine.body.claims[0].contact.id).toBe(contactShared);
    // Projection agent aussi dans la file de travail : les champs de pitch
    // sont là, la source et l'objection restent hors périmètre.
    expect(mine.body.claims[0].contact.siteUrl).toBeNull();
    expect(mine.body.claims[0].contact.hasSite).toBe('pas_de_site');
    expect(mine.body.claims[0].contact).not.toHaveProperty('source');

    const foreign = await auth(request(app).get(`/api/queue/mine?userId=${agentBId}`), agentAToken);
    expect(foreign.status).toBe(403);
  });

  it('donne à l’admin tous les claims actifs', async () => {
    const all = await auth(request(app).get('/api/queue/mine'));
    expect(all.status).toBe(200);
    expect(all.body.claims).toHaveLength(2);
    expect(all.body.claims.map((c: any) => c.claim.userId).sort()).toEqual([agentAId, agentBId].sort());

    const onlyA = await auth(request(app).get(`/api/queue/mine?userId=${agentAId}`));
    expect(onlyA.status).toBe(200);
    expect(onlyA.body.claims).toHaveLength(1);
    expect(onlyA.body.claims[0].claim.userId).toBe(agentAId);
  });
});

describe('P1.5 — KPI personnels', () => {
  it('ne compte que les chiffres de l’agent A', async () => {
    const res = await auth(request(app).get('/api/me/kpis?period=today'), agentAToken);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      period: 'today',
      calls: 3,
      connected: 2,
      conversations: 2,
      rdv: 1,
      deals: 1,
      conversionRate: expect.closeTo(1 / 3, 6),
      // L'affaire d'A1 est SIGNÉE : la définition unique des relances exclut
      // les affaires closes. Le prospect n'est donc plus « à relancer » même
      // si son dernier appel portait une date dépassée.
      dueFollowUps: 0,
      avgDurationSeconds: 100,
    });
    expect(res.body.conversionRate).toBeGreaterThanOrEqual(0);
    expect(res.body.conversionRate).toBeLessThanOrEqual(1);
  });

  it('applique les mêmes chiffres sur week et month', async () => {
    for (const period of ['week', 'month']) {
      const res = await auth(request(app).get(`/api/me/kpis?period=${period}`), agentAToken);
      expect(res.status).toBe(200);
      expect(res.body.period).toBe(period);
      expect(res.body.calls).toBe(3);
      expect(res.body.rdv).toBe(1);
      expect(res.body.deals).toBe(1);
    }
  });

  it('refuse le userId d’un pair, même pour un admin, et valide period', async () => {
    const agentForeign = await auth(
      request(app).get(`/api/me/kpis?userId=${agentBId}`),
      agentAToken,
    );
    expect(agentForeign.status).toBe(403);

    const adminForeign = await auth(
      request(app).get(`/api/me/kpis?userId=${agentAId}`),
      adminToken,
    );
    expect(adminForeign.status).toBe(403);

    const adminSelf = await auth(
      request(app).get(`/api/me/kpis?userId=${adminId}&period=today`),
      adminToken,
    );
    expect(adminSelf.status).toBe(200);
    expect(adminSelf.body.calls).toBe(0);
    expect(adminSelf.body.deals).toBe(0);

    const invalid = await auth(request(app).get('/api/me/kpis?period=year'), agentAToken);
    expect(invalid.status).toBe(400);
  });

  it('renvoie un résumé strictement personnel', async () => {
    const res = await auth(request(app).get('/api/me/summary'), agentAToken);
    expect(res.status).toBe(200);
    expect(res.body.user.id).toBe(agentAId);
    expect(res.body.user).not.toHaveProperty('password');
    expect(res.body.kpis.today.calls).toBe(3);

    const foreign = await auth(
      request(app).get(`/api/me/summary?userId=${agentBId}`),
      agentAToken,
    );
    expect(foreign.status).toBe(403);
  });
});
