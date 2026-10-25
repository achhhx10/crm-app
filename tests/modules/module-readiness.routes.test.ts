import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import { hashPassword } from '../../server/utils/password.js';

/**
 * D20/D21 — SOCLE UNCONFIGURED.
 *
 * Ce que ces tests figent :
 *   - après-vente/production et commissions sont présents dans l'API ;
 *   - leur état est `unconfigured`, jamais `active` par défaut ;
 *   - la règle D21 (CA encaissé vérifié) est rappelée, mais aucun taux, devise,
 *     montant ou workflow n'est exposé ;
 *   - l'API est admin uniquement et strictement en lecture.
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

const PASSWORD = 'module-readiness-password';
let app: any;
let pg: PGlite;
let db: any;
let adminToken = '';
let agentToken = '';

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

const auth = (req: request.Test, token = adminToken) =>
  req.set('Authorization', `Bearer ${token}`);

function keysDeep(value: unknown, acc = new Set<string>()): Set<string> {
  if (Array.isArray(value)) {
    for (const item of value) keysDeep(item, acc);
  } else if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      acc.add(key);
      keysDeep(child, acc);
    }
  }
  return acc;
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

  await insertUser('Admin Modules', 'admin-modules@test.ch', 'admin');
  await insertUser('Agent Modules', 'agent-modules@test.ch', 'agent');

  const mod: any = await import('../../server/index.js');
  app = mod.default ?? mod.app;
  adminToken = await login('admin-modules@test.ch');
  agentToken = await login('agent-modules@test.ch');
});

afterAll(async () => {
  await pg?.close();
});

describe('D20/D21 — état des modules', () => {
  it('expose after_sales actif et commissions désactivées, sans chiffre métier', async () => {
    const res = await auth(request(app).get('/api/admin/modules/readiness'));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.note).toContain('Commissions désactivées');
    expect(res.body.reporting).toEqual({ currency: 'EUR', taxBasis: 'HT' });

    const { afterSales, commissions } = res.body.modules;
    expect(afterSales).toMatchObject({
      key: 'after_sales',
      status: 'active',
      configured: true,
    });
    expect(afterSales.pending).toEqual([]);
    expect(afterSales.confirmedRule).toContain('Périmètre ferme');

    expect(commissions).toMatchObject({
      key: 'commissions',
      status: 'disabled',
      configured: false,
    });
    expect(commissions.pending).toEqual([]);
    expect(commissions.confirmedRule).toContain('CA encaissé et vérifié');
    expect(commissions.confirmedRule).toContain('jamais');
    expect(commissions.confirmedRule).toContain('non encaissé');

    const keys = keysDeep(res.body);
    for (const forbidden of [
      'amount',
      'balance',
      'rate',
      'commissionAmount',
      'workflow',
      'productionCases',
      'commissionEntries',
    ]) {
      expect(keys.has(forbidden), `champ métier interdit exposé : ${forbidden}`).toBe(false);
    }
  });

  it('est strictement admin et en lecture seule', async () => {
    const agent = await auth(request(app).get('/api/admin/modules/readiness'), agentToken);
    expect(agent.status).toBe(403);

    const anon = await request(app).get('/api/admin/modules/readiness');
    expect(anon.status).toBe(401);

    const write = await auth(request(app).post('/api/admin/modules/readiness')).send({
      status: 'active',
    });
    expect(write.status).toBe(404);
  });
});
