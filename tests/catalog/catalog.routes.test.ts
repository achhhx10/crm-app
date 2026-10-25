import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import { hashPassword } from '../../server/utils/password.js';

/**
 * P06 — CATALOGUE ET LIGNES DE DEVIS.
 *
 * Ce que ces tests figent :
 *   - les offres sont admin-only à l'écriture, actives pour les agents ;
 *   - une ligne vient d'une offre active ou est libre ;
 *   - le montant du deal est recalculé côté serveur à chaque mutation ;
 *   - un agent ne touche que les lignes de SES affaires ;
 *   - désactiver une offre ne casse pas les lignes historiques.
 *
 * Base WASM jetable : aucune connexion à la production, aucun `.env` lu.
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

const PASSWORD = 'catalog-routes-password';
let app: any;
let pg: PGlite;
let db: any;
let adminToken = '';
let aliceToken = '';
let bobToken = '';
let aliceId = 0;
let aliceDealId = 0;
let bobDealId = 0;
let offerId = 0;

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

  await insertUser('Admin Catalogue', 'admin-catalogue@test.ch', 'admin');
  aliceId = await insertUser('Alice Catalogue', 'alice-catalogue@test.ch', 'agent');
  const bobId = await insertUser('Bob Catalogue', 'bob-catalogue@test.ch', 'agent');

  const [contactA] = await db
    .insert(schema.contacts)
    .values({ businessName: 'Client Alice', city: 'Lausanne' })
    .returning();
  const [contactB] = await db
    .insert(schema.contacts)
    .values({ businessName: 'Client Bob', city: 'Genève' })
    .returning();

  const [dealA] = await db
    .insert(schema.deals)
    .values({ contactId: contactA.id, amount: 1000, status: 'en_cours', assignedTo: aliceId })
    .returning();
  const [dealB] = await db
    .insert(schema.deals)
    .values({ contactId: contactB.id, amount: 500, status: 'en_cours', assignedTo: bobId })
    .returning();
  aliceDealId = dealA.id;
  bobDealId = dealB.id;

  const mod: any = await import('../../server/index.js');
  app = mod.default ?? mod.app;
  adminToken = await login('admin-catalogue@test.ch');
  aliceToken = await login('alice-catalogue@test.ch');
  bobToken = await login('bob-catalogue@test.ch');
});

afterAll(async () => {
  await pg?.close();
});

describe('P06 — offres', () => {
  it('réserve l’écriture à l’admin et expose les offres actives aux agents', async () => {
    const agentCreate = await auth(request(app).post('/api/offers'), aliceToken).send({
      name: 'Offre agent',
      unitPrice: 100,
    });
    expect(agentCreate.status).toBe(403);

    const created = await auth(request(app).post('/api/offers')).send({
      name: 'Site vitrine',
      description: 'Offre simple',
      unitPrice: 1200,
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    offerId = created.body.offer.id;
    expect(created.body.offer).toMatchObject({
      name: 'Site vitrine',
      unitPrice: 1200,
      currency: 'EUR',
      active: true,
    });

    const duplicate = await auth(request(app).post('/api/offers')).send({
      name: 'Site vitrine',
      unitPrice: 999,
    });
    expect(duplicate.status).toBe(409);

    const agentList = await auth(request(app).get('/api/offers'), aliceToken);
    expect(agentList.status).toBe(200);
    expect(agentList.body.offers.map((offer: any) => offer.id)).toContain(offerId);
  });

  it('désactive une offre sans casser les lignes historiques', async () => {
    const line = await auth(
      request(app).post(`/api/deals/${aliceDealId}/lines`),
      aliceToken,
    ).send({ offerId, quantity: 1 });
    expect(line.status, JSON.stringify(line.body)).toBe(201);

    const deactivated = await auth(request(app).put(`/api/offers/${offerId}`)).send({ active: false });
    expect(deactivated.status, JSON.stringify(deactivated.body)).toBe(200);

    const agentList = await auth(request(app).get('/api/offers'), aliceToken);
    expect(agentList.body.offers.map((offer: any) => offer.id)).not.toContain(offerId);

    const adminList = await auth(request(app).get('/api/offers?includeInactive=1'));
    expect(adminList.body.offers.map((offer: any) => offer.id)).toContain(offerId);

    const lineAfter = await auth(request(app).get(`/api/deals/${aliceDealId}/lines`), aliceToken);
    expect(lineAfter.status).toBe(200);
    expect(lineAfter.body.lines[0].offerId).toBe(offerId);
  });
});

describe('P06 — lignes de devis', () => {
  it('calcule le montant depuis les lignes libres et les met à jour', async () => {
    const custom = await auth(
      request(app).post(`/api/deals/${aliceDealId}/lines`),
      aliceToken,
    ).send({ label: 'Intégration sur mesure', quantity: 2, unitPrice: 300 });
    expect(custom.status, JSON.stringify(custom.body)).toBe(201);
    expect(custom.body.amount).toBe(1800); // 1 × 1200 + 2 × 300
    const customLineId = custom.body.line.id as number;

    const updated = await auth(
      request(app).put(`/api/deals/${aliceDealId}/lines/${customLineId}`),
      aliceToken,
    ).send({ quantity: 3, unitPrice: 250 });
    expect(updated.status, JSON.stringify(updated.body)).toBe(200);
    expect(updated.body.amount).toBe(1950);

    const [deal] = await db
      .select({ amount: schema.deals.amount })
      .from(schema.deals)
      .where(eq(schema.deals.id, aliceDealId));
    expect(deal.amount).toBe(1950);

    const removed = await auth(
      request(app).delete(`/api/deals/${aliceDealId}/lines/${customLineId}`),
      aliceToken,
    );
    expect(removed.status).toBe(200);
    expect(removed.body.amount).toBe(1200);
  });

  it('refuse une ligne sans libellé/prix, une offre inactive et les lignes d’un pair', async () => {
    const missingLabel = await auth(
      request(app).post(`/api/deals/${aliceDealId}/lines`),
      aliceToken,
    ).send({ quantity: 1, unitPrice: 100 });
    expect(missingLabel.status).toBe(400);

    const missingPrice = await auth(
      request(app).post(`/api/deals/${aliceDealId}/lines`),
      aliceToken,
    ).send({ label: 'Libre' });
    expect(missingPrice.status).toBe(400);

    const inactiveOffer = await auth(
      request(app).post(`/api/deals/${aliceDealId}/lines`),
      aliceToken,
    ).send({ offerId, quantity: 1 });
    expect(inactiveOffer.status).toBe(400);
    expect(inactiveOffer.body.code).toBe('offer_not_found');

    const bobOnAlice = await auth(
      request(app).get(`/api/deals/${aliceDealId}/lines`),
      bobToken,
    );
    expect(bobOnAlice.status).toBe(404);

    const adminOnAlice = await auth(request(app).get(`/api/deals/${aliceDealId}/lines`));
    expect(adminOnAlice.status).toBe(200);
  });

  it('reste isolé par affaire : les lignes de Bob ne fuient pas chez Alice', async () => {
    const bobLine = await auth(
      request(app).post(`/api/deals/${bobDealId}/lines`),
      bobToken,
    ).send({ label: 'Ligne Bob', quantity: 1, unitPrice: 80 });
    expect(bobLine.status, JSON.stringify(bobLine.body)).toBe(201);
    expect(bobLine.body.amount).toBe(80);

    const aliceLines = await auth(
      request(app).get(`/api/deals/${aliceDealId}/lines`),
      aliceToken,
    );
    expect(aliceLines.body.lines.map((line: any) => line.label)).not.toContain('Ligne Bob');
  });
});
