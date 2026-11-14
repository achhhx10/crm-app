import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import { hashPassword } from '../../server/utils/password.js';

/**
 * D — PURGE D'UN COMPTE : PREFLIGHT RECRUTEMENT.
 *
 * `candidate_tests.candidate_user_id` est `ON DELETE RESTRICT` (migration
 * 0020). Une purge de candidat heurtait donc la clé étrangère et répondait
 * 500, après avoir verrouillé le compte et sans dire à l'admin quoi faire.
 * La route doit désormais répondre 409 `candidate_test_history`, conserver
 * l'historique, et laisser la désactivation comme geste de repli.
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

const PASSWORD = 'purge-preflight-password';

let app: any;
let pg: PGlite;
let db: any;
let adminToken = '';
let adminId = 0;

async function insertUser(name: string, email: string, role = 'agent'): Promise<number> {
  const [row] = await db
    .insert(schema.users)
    .values({ name, email, password: await hashPassword(PASSWORD), role })
    .returning();
  return row.id as number;
}

async function login(email: string): Promise<string> {
  const res = await request(app).post('/api/auth/login').send({ email, password: PASSWORD });
  expect(res.status, `login ${email}: ${JSON.stringify(res.body)}`).toBe(200);
  return res.body.token;
}

async function purge(userId: number, name: string) {
  return request(app)
    .post(`/api/auth/users/${userId}/purge`)
    .set('Authorization', `Bearer ${adminToken}`)
    .send({ confirm: true, confirmName: name });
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

  adminId = await insertUser('Admin purge', 'admin@purge-preflight.test', 'admin');
  const mod: any = await import('../../server/index.js');
  app = mod.default ?? mod.app;
  adminToken = await login('admin@purge-preflight.test');
});

afterAll(async () => {
  await pg?.close();
});

describe('D — purge et historique de test candidat', () => {
  it('refuse en 409 candidate_test_history sans supprimer le compte ni l’historique', async () => {
    const candidateId = await insertUser('Candidat test', 'candidate@purge-preflight.test');

    const [campaign] = await db
      .insert(schema.campaigns)
      .values({ name: 'Campagne test candidat', createdBy: adminId })
      .returning();
    const [test] = await db
      .insert(schema.candidateTests)
      .values({
        candidateUserId: candidateId,
        campaignId: campaign.id,
        status: 'active',
        createdBy: adminId,
      })
      .returning();

    const response = await purge(candidateId, 'Candidat test');

    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({
      code: 'candidate_test_history',
      candidateTests: 1,
    });
    expect(response.body.error).toContain('désactivez le compte');

    // La clé étrangère n'est jamais heurtée : le compte et le test survivent.
    const users = await db
      .select({ id: schema.users.id })
      .from(schema.users)
      .where(eq(schema.users.id, candidateId));
    expect(users).toHaveLength(1);

    const tests = await db
      .select({ id: schema.candidateTests.id })
      .from(schema.candidateTests)
      .where(eq(schema.candidateTests.id, test.id));
    expect(tests).toHaveLength(1);
  });

  it('purge toujours un compte sans historique de recrutement', async () => {
    const disposableId = await insertUser('Compte jetable', 'disposable@purge-preflight.test');

    const response = await purge(disposableId, 'Compte jetable');
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    expect(response.body).toMatchObject({ success: true, deletedId: disposableId });

    const users = await db
      .select({ id: schema.users.id })
      .from(schema.users)
      .where(eq(schema.users.id, disposableId));
    expect(users).toHaveLength(0);
  });
});
