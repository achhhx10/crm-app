import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import { hashPassword } from '../../server/utils/password.js';

/**
 * D15/P10 — ESPACE MANAGER SCOPÉ.
 *
 * Ce que ces tests figent :
 *   - un manager ne voit que les agents de son département ET de son pays ;
 *   - il peut réassigner un prospect dans ce périmètre, jamais en dehors ;
 *   - il peut certifier/révoquer un agent du périmètre ;
 *   - il peut créer une revue de coaching sur un appel du périmètre ;
 *   - les routes admin globales restent interdites.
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

const PASSWORD = 'manager-routes-password';
let app: any;
let pg: PGlite;
let db: any;
let adminToken = '';
let managerToken = '';
let managerFrToken = '';

let salesChId = 0;
let supportChId = 0;
let salesFrId = 0;
let agentSalesChId = 0;
let agentSupportChId = 0;
let agentSalesFrId = 0;
let contactSalesChId = 0;
let contactSupportChId = 0;
let callSalesChId = 0;

const auth = (req: request.Test, token = managerToken) =>
  req.set('Authorization', `Bearer ${token}`);

async function insertUser(
  name: string,
  email: string,
  role: string,
  departmentId: number | null,
  country: string,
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

  const [salesCh] = await db.insert(schema.departments).values({ name: 'Ventes CH' }).returning();
  const [supportCh] = await db.insert(schema.departments).values({ name: 'Support CH' }).returning();
  const [salesFr] = await db.insert(schema.departments).values({ name: 'Ventes FR' }).returning();
  salesChId = salesCh.id;
  supportChId = supportCh.id;
  salesFrId = salesFr.id;

  await insertUser('Admin Manager', 'admin-manager@test.ch', 'admin', null, 'CH');
  await insertUser('Manager Sales CH', 'manager-ch@test.ch', 'manager', salesChId, 'CH');
  await insertUser('Manager France', 'manager-fr@test.ch', 'manager', null, 'FR');
  agentSalesChId = await insertUser('Agent Sales CH', 'agent-sales-ch@test.ch', 'agent', salesChId, 'CH');
  agentSupportChId = await insertUser('Agent Support CH', 'agent-support-ch@test.ch', 'agent', supportChId, 'CH');
  agentSalesFrId = await insertUser('Agent Sales FR', 'agent-sales-fr@test.ch', 'agent', salesFrId, 'FR');

  const [contactSales] = await db
    .insert(schema.contacts)
    .values({
      businessName: 'Client Sales CH',
      city: 'Lausanne',
      country: 'CH',
      assignedTo: agentSalesChId,
    })
    .returning();
  const [contactSupport] = await db
    .insert(schema.contacts)
    .values({
      businessName: 'Client Support CH',
      city: 'Genève',
      country: 'CH',
      assignedTo: agentSupportChId,
    })
    .returning();
  contactSalesChId = contactSales.id;
  contactSupportChId = contactSupport.id;

  const [call] = await db
    .insert(schema.calls)
    .values({
      contactId: contactSalesChId,
      userId: agentSalesChId,
      userName: 'Agent Sales CH',
      result: 'interesse',
      notes: 'Appel du périmètre',
      date: new Date(),
    })
    .returning();
  callSalesChId = call.id;

  const mod: any = await import('../../server/index.js');
  app = mod.default ?? mod.app;
  adminToken = await login('admin-manager@test.ch');
  managerToken = await login('manager-ch@test.ch');
  managerFrToken = await login('manager-fr@test.ch');
});

afterAll(async () => {
  await pg?.close();
});

describe('D15/P10 — périmètre manager', () => {
  it('ne voit que les agents du département ET du pays', async () => {
    const ch = await auth(request(app).get('/api/manager/overview'));
    expect(ch.status, JSON.stringify(ch.body)).toBe(200);
    expect(ch.body.scope).toMatchObject({
      departmentName: 'Ventes CH',
      country: 'CH',
      agentCount: 1,
    });
    expect(ch.body.agents.map((agent: any) => agent.email)).toEqual(['agent-sales-ch@test.ch']);

    const fr = await auth(request(app).get('/api/manager/overview'), managerFrToken);
    expect(fr.status, JSON.stringify(fr.body)).toBe(200);
    expect(fr.body.scope).toMatchObject({ country: 'FR', agentCount: 1 });
    expect(fr.body.agents.map((agent: any) => agent.email)).toEqual(['agent-sales-fr@test.ch']);
  });

  it('ne donne pas accès aux routes admin globales', async () => {
    for (const path of ['/api/admin/training/overview', '/api/admin/payments', '/api/admin/production/cases']) {
      const res = await auth(request(app).get(path));
      expect(res.status, `${path} doit être 403`).toBe(403);
    }
  });

  it('voit et réassigne uniquement les prospects de son périmètre', async () => {
    const contacts = await auth(request(app).get('/api/manager/contacts'));
    expect(contacts.status).toBe(200);
    expect(contacts.body.contacts.map((contact: any) => contact.id)).toEqual([contactSalesChId]);
    expect(contacts.body.contacts.map((contact: any) => contact.id)).not.toContain(contactSupportChId);

    // Réassigner vers un agent hors périmètre est refusé.
    const out = await auth(
      request(app).post(`/api/manager/contacts/${contactSalesChId}/assign`),
    ).send({ toUserId: agentSupportChId });
    expect(out.status).toBe(403);
    expect(out.body.code).toBe('target_out_of_scope');

    // Réassigner vers la file partagée est autorisé.
    const pool = await auth(
      request(app).post(`/api/manager/contacts/${contactSalesChId}/assign`),
    ).send({ toUserId: null });
    expect(pool.status, JSON.stringify(pool.body)).toBe(200);
    expect(pool.body.toUserId).toBeNull();
  });

  it('certifie et révoque un agent du périmètre, jamais un autre', async () => {
    const grant = await auth(
      request(app).post(`/api/manager/agents/${agentSalesChId}/certification`),
    ).send({ action: 'grant', capabilities: ['call'] });
    expect(grant.status, JSON.stringify(grant.body)).toBe(201);
    expect(grant.body.certification).toMatchObject({ capabilities: ['call'], isComplete: false });

    const out = await auth(
      request(app).post(`/api/manager/agents/${agentSupportChId}/certification`),
    ).send({ action: 'grant', capabilities: ['call'] });
    expect(out.status).toBe(403);
    expect(out.body.code).toBe('agent_out_of_scope');

    const revoke = await auth(
      request(app).post(`/api/manager/agents/${agentSalesChId}/certification`),
    ).send({ action: 'revoke', reason: 'Recette manager' });
    expect(revoke.status, JSON.stringify(revoke.body)).toBe(200);
    expect(revoke.body.certification.status).toBe('revoked');
  });

  it('coache uniquement les appels de son périmètre', async () => {
    const calls = await auth(request(app).get('/api/manager/calls'));
    expect(calls.status).toBe(200);
    expect(calls.body.calls.map((call: any) => call.id)).toContain(callSalesChId);

    const review = await auth(request(app).post('/api/manager/reviews')).send({
      callId: callSalesChId,
      score: 4,
      strengths: 'Bonne écoute',
      improvements: 'Conclure plus tôt',
      tags: ['écoute'],
      publish: true,
    });
    expect(review.status, JSON.stringify(review.body)).toBe(201);
    expect(review.body.review).toMatchObject({ callId: callSalesChId, status: 'published' });

    // Un manager FR ne peut pas revoir un appel CH.
    const forbidden = await auth(request(app).post('/api/manager/reviews'), managerFrToken).send({
      callId: callSalesChId,
      score: 3,
    });
    expect(forbidden.status).toBe(404);
    expect(forbidden.body.code).toBe('call_not_found');
  });

  it('refuse le rôle manager aux non-managers et expose son scope dans /auth/me', async () => {
    const agent = await auth(request(app).get('/api/manager/overview'), adminToken);
    expect(agent.status).toBe(403);

    const me = await auth(request(app).get('/api/auth/me'), managerToken);
    expect(me.status).toBe(200);
    expect(me.body).toMatchObject({
      role: 'manager',
      departmentId: salesChId,
      country: 'CH',
    });
  });
});
