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
 *   - un rejet exige un motif, conservé dans la ligne ET l'audit ;
 *   - la période comptable filtre la liste et les totaux ;
 *   - le reste à encaisser ne déduit que les encaissements vérifiés ;
 *   - les trop-perçus sont visibles, jamais fondus dans le solde ;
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
let periodDealId = 0;
let overpayDealId = 0;
let firstPaymentId = 0;
let contactId = 0;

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

async function createPayment(payload: Record<string, unknown>): Promise<any> {
  const res = await auth(request(app).post('/api/admin/payments')).send(payload);
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.payment;
}

async function verify(id: number): Promise<any> {
  const res = await auth(request(app).post(`/api/admin/payments/${id}/verify`));
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.payment;
}

async function reject(id: number, reason?: string): Promise<request.Response> {
  const req = auth(request(app).post(`/api/admin/payments/${id}/reject`));
  return reason === undefined ? req.send({}) : req.send({ reason });
}

async function reverse(id: number, reason?: string): Promise<request.Response> {
  const req = auth(request(app).post(`/api/admin/payments/${id}/reverse`));
  return reason === undefined ? req.send({}) : req.send({ reason });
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
  contactId = contact.id;
  const [deal] = await db
    .insert(schema.deals)
    .values({ contactId: contact.id, amount: 3000, status: 'signe', signedAt: new Date() })
    .returning();
  dealId = deal.id;

  const [periodDeal] = await db
    .insert(schema.deals)
    .values({ contactId: contact.id, amount: 1000, status: 'signe', signedAt: new Date() })
    .returning();
  periodDealId = periodDeal.id;

  const [overpayDeal] = await db
    .insert(schema.deals)
    .values({ contactId: contact.id, amount: 100, status: 'signe', signedAt: new Date() })
    .returning();
  overpayDealId = overpayDeal.id;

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

    const created = await createPayment({
      dealId,
      amount: 1500,
      method: 'virement',
      reference: 'VIR-2026-001',
      notes: 'Acompte',
    });
    expect(created).toMatchObject({
      dealId,
      amount: 1500,
      currency: 'EUR',
      method: 'virement',
      reference: 'VIR-2026-001',
      status: 'pending',
      rejectionReason: null,
      verifiedAt: null,
    });
    firstPaymentId = created.id;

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
    ).send({ reason: 'Trop tard' });
    expect(rejectAfter.status).toBe(409);
    expect(rejectAfter.body.code).toBe('payment_already_decided');
  });

  it('rejette un paiement avec un motif obligatoire, sans le supprimer, et l’audite', async () => {
    const created = await createPayment({
      dealId,
      amount: 500,
      method: 'carte',
    });

    const missingReason = await reject(created.id);
    expect(missingReason.status).toBe(400);
    expect(missingReason.body.code).toBe('rejection_reason_required');

    const blankReason = await reject(created.id, '   ');
    expect(blankReason.status).toBe(400);
    expect(blankReason.body.code).toBe('rejection_reason_required');

    const unknown = await reject(999_999);
    expect(unknown.status).toBe(404);
    expect(unknown.body.code).toBe('payment_not_found');

    const rejected = await reject(created.id, '  Référence introuvable  ');
    expect(rejected.status, JSON.stringify(rejected.body)).toBe(200);
    expect(rejected.body.payment.status).toBe('rejected');
    expect(rejected.body.payment.rejectionReason).toBe('Référence introuvable');

    const [row] = await db
      .select({ status: schema.payments.status, rejectionReason: schema.payments.rejectionReason })
      .from(schema.payments)
      .where(eq(schema.payments.id, created.id));
    expect(row).toEqual({ status: 'rejected', rejectionReason: 'Référence introuvable' });

    const list = await auth(request(app).get('/api/admin/payments'));
    expect(list.status).toBe(200);
    const listed = list.body.payments.find((payment: any) => payment.id === created.id);
    expect(listed.rejectionReason).toBe('Référence introuvable');

    const deals = await auth(request(app).get('/api/admin/payments/deals'));
    expect(deals.status).toBe(200);
    expect(deals.body.deals.map((deal: any) => deal.id)).toContain(dealId);

    const audits = await db
      .select({ action: schema.auditLog.action, after: schema.auditLog.after })
      .from(schema.auditLog)
      .where(eq(schema.auditLog.entity, 'payment'));
    expect(audits.map((audit: any) => audit.action)).toEqual(
      expect.arrayContaining(['create', 'verify', 'reject']),
    );
    const rejectionAudit = audits.find((audit: any) => audit.action === 'reject');
    expect(rejectionAudit?.after).toMatchObject({
      status: 'rejected',
      rejectionReason: 'Référence introuvable',
    });
  });

  it('contre-passe un encaissement vérifié par une ligne négative auditée', async () => {
    const created = await createPayment({
      dealId,
      amount: 400,
      method: 'virement',
      reference: 'REV-TEST',
    });

    const pending = await reverse(created.id, 'Erreur de saisie');
    expect(pending.status).toBe(409);
    expect(pending.body.code).toBe('payment_not_verified');

    await verify(created.id);

    const missing = await reverse(created.id);
    expect(missing.status).toBe(400);
    expect(missing.body.code).toBe('reversal_reason_required');

    const reversed = await reverse(created.id, '  Doublon bancaire  ');
    expect(reversed.status, JSON.stringify(reversed.body)).toBe(201);
    expect(reversed.body.payment).toMatchObject({
      dealId,
      amount: -400,
      status: 'verified',
      reference: `REV-${created.id}`,
      notes: 'Doublon bancaire',
    });

    const again = await reverse(created.id, 'Encore');
    expect(again.status).toBe(409);
    expect(again.body.code).toBe('payment_already_reversed');

    const audits = await db
      .select({ action: schema.auditLog.action, after: schema.auditLog.after })
      .from(schema.auditLog)
      .where(eq(schema.auditLog.entity, 'payment'));
    const reversalAudit = audits.find((audit: any) => audit.action === 'reverse');
    expect(reversalAudit?.after).toMatchObject({
      reversalPaymentId: reversed.body.payment.id,
      amount: -400,
      reason: 'Doublon bancaire',
    });

    // Les tests de totaux qui suivent partagent la même base : on retire les
    // deux lignes de ce scénario pour ne pas fausser leurs soldes.
    await db.delete(schema.payments).where(eq(schema.payments.id, reversed.body.payment.id));
    await db.delete(schema.payments).where(eq(schema.payments.id, created.id));
  });

  it('filtre la liste et les totaux sur la période de réception', async () => {
    const january = await createPayment({
      dealId: periodDealId,
      amount: 100,
      receivedAt: new Date('2025-01-15T12:00:00.000Z').toISOString(),
    });
    await verify(january.id);
    await createPayment({
      dealId: periodDealId,
      amount: 200,
      receivedAt: new Date('2025-02-15T12:00:00.000Z').toISOString(),
    });
    const april = await createPayment({
      dealId: periodDealId,
      amount: 300,
      receivedAt: new Date('2025-04-15T12:00:00.000Z').toISOString(),
    });
    await reject(april.id, 'Hors période de test');

    const q1 = await auth(request(app).get('/api/admin/payments')).query({
      from: '2025-01-01T00:00:00.000Z',
      to: '2025-03-31T23:59:59.999Z',
    });
    expect(q1.status, JSON.stringify(q1.body)).toBe(200);
    expect(q1.body.period).toEqual({
      from: '2025-01-01T00:00:00.000Z',
      to: '2025-03-31T23:59:59.999Z',
    });
    expect(q1.body.payments).toHaveLength(2);
    expect(q1.body.payments.map((payment: any) => payment.amount).sort()).toEqual([100, 200]);
    expect(q1.body.totals).toMatchObject({
      verifiedAmount: 100,
      pendingAmount: 200,
      rejectedAmount: 0,
      verifiedCount: 1,
      pendingCount: 1,
      rejectedCount: 0,
    });

    const february = await auth(request(app).get('/api/admin/payments')).query({
      from: '2025-02-01',
      to: '2025-02-28',
    });
    expect(february.status).toBe(200);
    expect(february.body.payments).toHaveLength(1);
    expect(february.body.totals).toMatchObject({
      verifiedAmount: 0,
      pendingAmount: 200,
      rejectedAmount: 0,
    });

    const reversed = await auth(request(app).get('/api/admin/payments')).query({
      from: '2025-04-01T00:00:00.000Z',
      to: '2025-01-01T00:00:00.000Z',
    });
    expect(reversed.status).toBe(400);
    expect(reversed.body.code).toBe('invalid_payment_period');

    const invalid = await auth(request(app).get('/api/admin/payments')).query({ from: 'nope' });
    expect(invalid.status).toBe(400);
    expect(invalid.body.code).toBe('invalid_payment_period');
  });

  it('calcule le reste à encaisser et isole le trop-perçu, vérifiés uniquement', async () => {
    const overpayment = await createPayment({ dealId: overpayDealId, amount: 150 });
    await verify(overpayment.id);

    const res = await auth(request(app).get('/api/admin/payments/balances'));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.balances.deals).toBeInstanceOf(Array);

    const main = res.body.balances.deals.find((line: any) => line.dealId === dealId);
    expect(main).toMatchObject({
      signedAmount: 3000,
      verifiedAmount: 1500,
      balance: 1500,
      overpaid: 0,
      paymentCount: 1,
    });

    const over = res.body.balances.deals.find((line: any) => line.dealId === overpayDealId);
    expect(over).toMatchObject({
      signedAmount: 100,
      verifiedAmount: 150,
      balance: -50,
      overpaid: 50,
      paymentCount: 1,
    });

    expect(res.body.balances.totals.overpaid).toBe(50);
    expect(res.body.balances.totals).toMatchObject({
      signedAmount: 4100,
      verifiedAmount: 1750,
      attributedVerifiedAmount: 1750,
      balance: 2350,
      remaining: 2400,
      overpaid: 50,
      dealCount: 3,
    });
    expect(res.body.balances.unattributed).toEqual({ verifiedAmount: 0, paymentCount: 0 });
    expect(res.body.balances.totals.balance).toBeCloseTo(
      res.body.balances.totals.signedAmount
        - res.body.balances.totals.attributedVerifiedAmount,
      2,
    );
    expect(res.body.balances.totals.remaining - res.body.balances.totals.overpaid).toBeCloseTo(
      res.body.balances.totals.balance,
      2,
    );

    // Les 500 rejetés et les 200 en attente de l'affaire principale ne comptent pas.
    expect(main.verifiedAmount).toBe(1500);

    const agent = await auth(request(app).get('/api/admin/payments/balances'), agentToken);
    expect(agent.status).toBe(403);
  });

  it('isole les encaissements vérifiés dont l’affaire a été supprimée', async () => {
    const [doomedDeal] = await db
      .insert(schema.deals)
      .values({
        contactId,
        amount: 500,
        status: 'signe',
        signedAt: new Date(),
      })
      .returning();
    const doomedPayment = await createPayment({ dealId: doomedDeal.id, amount: 500 });
    await verify(doomedPayment.id);

    await db.delete(schema.deals).where(eq(schema.deals.id, doomedDeal.id));

    const res = await auth(request(app).get('/api/admin/payments/balances'));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.balances.unattributed).toEqual({ verifiedAmount: 500, paymentCount: 1 });
    // Le total vérifié reste réconciliable ; il n'est affecté à aucune affaire.
    expect(res.body.balances.totals.verifiedAmount).toBe(2250);
    expect(res.body.balances.totals.attributedVerifiedAmount).toBe(1750);
    expect(res.body.balances.totals.balance).toBe(2350);
  });
});
