import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import { hashPassword } from '../../server/utils/password.js';
import { certifyLegacyAgent } from '../helpers/training.js';

/**
 * B — LA CRÉATION D'UNE AFFAIRE NE PEUT PAS MINT UN ÉTAT TERMINAL.
 *
 * `POST /api/deals { status: 'signe' }` écrivait le statut terminal sans
 * `signed_at`, sans ligne `deal_transitions` et sans audit : du chiffre
 * d'affaires compté pour une signature qui n'a jamais eu lieu. Une affaire
 * naît « en_cours » ; signer/perdre passe par `POST /:id/transitions`.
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

const PASSWORD = 'deal-create-password';

let app: any;
let pg: PGlite;
let db: any;
let agentId = 0;
let agentToken = '';

async function insertUser(name: string, role: string, canClose = false): Promise<number> {
  const [row] = await db
    .insert(schema.users)
    .values({
      name,
      email: `${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}@deal-create.test`,
      password: await hashPassword(PASSWORD),
      role,
      canClose,
    })
    .returning();
  return row.id as number;
}

async function insertContact(businessName: string): Promise<number> {
  const [row] = await db
    .insert(schema.contacts)
    .values({
      businessName,
      city: 'Lausanne',
      activity: 'menuiserie',
      source: 'google_maps',
      stage: 'identifie',
      assignedTo: agentId,
    })
    .returning();
  return row.id as number;
}

async function dealsFor(contactId: number) {
  return db.select().from(schema.deals).where(eq(schema.deals.contactId, contactId));
}

async function activityFor(dealId: number) {
  return db.select().from(schema.activityEvents).where(eq(schema.activityEvents.dealId, dealId));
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

  agentId = await insertUser('Agent Creation', 'agent', true);
  await certifyLegacyAgent(db, agentId);

  const mod: any = await import('../../server/index.js');
  app = mod.default ?? mod.app;

  const login = await request(app)
    .post('/api/auth/login')
    .send({ email: 'agent-creation@deal-create.test', password: PASSWORD });
  expect(login.status, JSON.stringify(login.body)).toBe(200);
  agentToken = login.body.token;
});

afterAll(async () => {
  await pg?.close();
});

describe('B — POST /api/deals refuse un état initial terminal', () => {
  it.each(['signe', 'perdu'])('refuse status=%s avec 400 invalid_initial_status', async (status) => {
    const contactId = await insertContact(`Refus ${status}`);
    const response = await request(app)
      .post('/api/deals')
      .set('Authorization', `Bearer ${agentToken}`)
      .send({ contactId, amount: 1_200, status });

    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({
      code: 'invalid_initial_status',
      allowedInitialStatuses: ['en_cours'],
    });
    expect(await dealsFor(contactId)).toHaveLength(0);
  });

  it('crée par défaut une affaire en_cours, sans signed_at ni événement de signature', async () => {
    const contactId = await insertContact('Défaut en cours');
    const response = await request(app)
      .post('/api/deals')
      .set('Authorization', `Bearer ${agentToken}`)
      .send({ contactId, amount: 1_500 });

    expect(response.status, JSON.stringify(response.body)).toBe(200);
    expect(response.body.status).toBe('en_cours');
    expect(response.body.signedAt).toBeNull();

    const [deal] = await dealsFor(contactId);
    expect(deal.status).toBe('en_cours');
    expect(deal.signedAt).toBeNull();

    const events = await activityFor(deal.id);
    expect(events.map((event: any) => event.kind)).toContain('deal.created');
    expect(events.map((event: any) => event.kind)).not.toContain('deal.signed');
  });

  it('accepte status=en_cours explicitement', async () => {
    const contactId = await insertContact('Explicite en cours');
    const response = await request(app)
      .post('/api/deals')
      .set('Authorization', `Bearer ${agentToken}`)
      .send({ contactId, status: 'en_cours' });

    expect(response.status, JSON.stringify(response.body)).toBe(200);
    expect(response.body.status).toBe('en_cours');
    expect(response.body.signedAt).toBeNull();
  });
});
