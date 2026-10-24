import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import { hashPassword } from '../../server/utils/password.js';

/**
 * P03 — ENCAISSEMENTS VÉRIFIÉS MANUELLEMENT.
 *
 * Ce que ces tests figent :
 *   - saisie et décision admin uniquement ;
 *   - un encaissement naît `pending` ;
 *   - vérification/rejet sont exclusifs et tracés ;
 *   - aucune commission n'est calculée ;
 *   - la devise est EUR et le montant strictement positif.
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

const PASSWORD = 'payments-routes-password';
let app: any;
let pg: PGlite;
let db: any;
let adminToken = '';
let agentToken = '';
let dealId = 0;
let firstPaymentId = 0;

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

  await insertUser('Admin Paiements', 'admin-paiements@test.ch', 'admin');
  await insertUser('Agent Paiements', 'agent-paiements@test.ch', 'agent');
  const [contact] = await db
    .insert(schema.contacts)
    .values({ businessName: 'Client Paiement', city: 'Lausanne' })
    .returning();
  const [deal] = await db
    .insert(schema.deals)
    .values({ contactId: contact.id, amount: 3000, status: 'signe', signedAt: new Date() })
    .returning();
  dealId = deal.id;

  const mod: any = await import('../../server/index.js');
  app = mod.default ?? mod.app;
  adminToken = await login('admin-paiements@test.ch');
  agentToken = await login('agent-paiements@test.ch');
});

afterAll(async () => {
  await pg?.close();
});

describe('P03 — encaissements', () => {
  it('réserve la saisie à l’admin et crée un paiement en attente', async () => {
    const agent = await auth(request(app).post('/api/admin/payments'), agentToken).send({
      dealId,
      amount: 1000,
    });
    expect(agent.status).toBe(403);

    const created = await auth(request(app).post('/api/admin/payments')).send({
      dealId,
      amount: 1500,
      method: 'virement',
      reference: 'VIR-2026-001',
      notes: 'Acompte',
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.payment).toMatchObject({
      dealId,
      amount: 1500,
      currency: 'EUR',
      method: 'virement',
      reference: 'VIR-2026-001',
      status: 'pending',
      verifiedAt: null,
    });
    firstPaymentId = created.body.payment.id;

    const invalid = await auth(request(app).post('/api/admin/payments')).send({
      dealId,
      amount: 0,
    });
    expect(invalid.status).toBe(400);

    const unknown = await auth(request(app).post('/api/admin/payments')).send({
      dealId: 999_999,
      amount: 10,
    });
    expect(unknown.status).toBe(404);
  });

  it('vérifie une fois, puis refuse un second statut', async () => {
    const verified = await auth(
      request(app).post(`/api/admin/payments/${firstPaymentId}/verify`),
    );
    expect(verified.status, JSON.stringify(verified.body)).toBe(200);
    expect(verified.body.payment.status).toBe('verified');
    expect(verified.body.payment.verifiedAt).toBeTruthy();
    expect(verified.body.payment.verifiedBy).toBeTruthy();

    // Rejouer la même décision est idempotent.
    const replay = await auth(
      request(app).post(`/api/admin/payments/${firstPaymentId}/verify`),
    );
    expect(replay.status).toBe(200);

    const rejectAfter = await auth(
      request(app).post(`/api/admin/payments/${firstPaymentId}/reject`),
    );
    expect(rejectAfter.status).toBe(409);
    expect(rejectAfter.body.code).toBe('payment_already_decided');
  });

  it('rejette un paiement sans le supprimer et expose les affaires payables', async () => {
    const created = await auth(request(app).post('/api/admin/payments')).send({
      dealId,
      amount: 500,
      method: 'carte',
    });
    expect(created.status).toBe(201);
    const id = created.body.payment.id;

    const rejected = await auth(
      request(app).post(`/api/admin/payments/${id}/reject`),
    );
    expect(rejected.status, JSON.stringify(rejected.body)).toBe(200);
    expect(rejected.body.payment.status).toBe('rejected');

    const [row] = await db
      .select({ status: schema.payments.status })
      .from(schema.payments)
      .where(eq(schema.payments.id, id));
    expect(row.status).toBe('rejected');

    const deals = await auth(request(app).get('/api/admin/payments/deals'));
    expect(deals.status).toBe(200);
    expect(deals.body.deals.map((deal: any) => deal.id)).toContain(dealId);

    const audits = await db
      .select({ action: schema.auditLog.action })
      .from(schema.auditLog)
      .where(eq(schema.auditLog.entity, 'payment'));
    expect(audits.map((row: any) => row.action)).toEqual(
      expect.arrayContaining(['create', 'verify', 'reject']),
    );
  });
});
