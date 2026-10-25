import { PGlite } from '@electric-sql/pglite';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/pglite';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import { hashPassword } from '../../server/utils/password.js';

/**
 * Sondes publiques + cockpit admin, exercés sur l'application Express RÉELLE
 * avec PGlite (même harnais que tests/security/hardening.test.ts).
 *
 * `state.blockDb` est volontaire : le test de liveness l'active pour prouver
 * que `/api/health/live` ne touche JAMAIS la base. Si un jour un développeur y
 * ajoute un `SELECT`, le proxy lève et la sonde rend 500 — le test échoue.
 */
const state = vi.hoisted(() => ({ db: undefined as any, blockDb: false }));

vi.mock('../../server/db/index.js', () => {
  const lazyDb: any = new Proxy(
    {},
    {
      get(_target, prop) {
        if (state.blockDb) throw new Error('database must not be touched here');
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
    pool: {
      totalCount: 3,
      idleCount: 2,
      waitingCount: 1,
      end: vi.fn(),
      on: vi.fn(),
      query: vi.fn(),
      connect: vi.fn(),
    },
    default: lazyDb,
  };
});

const PASSWORD = 'observability-e2e-password';

let app: any;
let pg: PGlite;
let db: any;
let adminToken = '';
let agentToken = '';

async function login(email: string): Promise<string> {
  const res = await request(app).post('/api/auth/login').send({ email, password: PASSWORD });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.token;
}

const auth = (req: request.Test, token = adminToken) => req.set('Authorization', `Bearer ${token}`);

/** Toutes les clés d'un JSON, à toute profondeur. */
function keysOf(value: unknown, acc: string[] = []): string[] {
  if (Array.isArray(value)) {
    for (const item of value) keysOf(item, acc);
  } else if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      acc.push(key);
      keysOf(child, acc);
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

  await db.insert(schema.users).values({
    name: 'Admin Observabilité',
    email: 'admin-observability@test.ch',
    password: await hashPassword(PASSWORD),
    role: 'admin',
  });
  await db.insert(schema.users).values({
    name: 'Agent Observabilité',
    email: 'agent-observability@test.ch',
    password: await hashPassword(PASSWORD),
    role: 'agent',
  });

  const [campaign] = await db
    .insert(schema.campaigns)
    .values({ name: 'Campagne Observabilité', status: 'active', updatedAt: new Date() })
    .returning();

  const contacts = await db
    .insert(schema.contacts)
    .values([
      { businessName: 'Prospect A' },
      { businessName: 'Prospect B' },
      { businessName: 'Prospect C' },
      { businessName: 'Prospect D' },
    ])
    .returning();

  await db.insert(schema.queueItems).values([
    { campaignId: campaign.id, contactId: contacts[0].id, status: 'pending', updatedAt: new Date() },
    { campaignId: campaign.id, contactId: contacts[1].id, status: 'claimed', updatedAt: new Date() },
    { campaignId: campaign.id, contactId: contacts[2].id, status: 'in_progress', updatedAt: new Date() },
    { campaignId: campaign.id, contactId: contacts[3].id, status: 'done', updatedAt: new Date() },
  ]);

  const items = await db.select().from(schema.queueItems);
  await db.insert(schema.queueClaims).values([
    {
      queueItemId: items[1].id,
      userId: 1,
      claimedAt: new Date(),
      expiresAt: new Date(Date.now() + 600_000),
    },
    {
      queueItemId: items[2].id,
      userId: 1,
      claimedAt: new Date(Date.now() - 120_000),
      expiresAt: new Date(Date.now() - 60_000),
      releasedAt: new Date(),
      releaseReason: 'expired',
    },
  ]);

  // Une relance due (dernier appel du prospect A) + une relance future (B).
  // Les échéances sont calculées par la BASE (`NOW()`), jamais par l'horloge JS :
  // `timestamp` est sans fuseau, et PGlite peut interpréter un Date JS en heure
  // locale alors que NOW() est en UTC. Le test doit mesurer la requête, pas un
  // décalage de fuseau de la machine.
  await db.insert(schema.calls).values([
    {
      contactId: contacts[0].id,
      userId: 1,
      date: sql`NOW() - interval '1 hour'` as unknown as Date,
      result: 'a_rappeler',
      nextStepAt: sql`NOW() - interval '1 minute'` as unknown as Date,
    },
    {
      contactId: contacts[1].id,
      userId: 1,
      date: sql`NOW()` as unknown as Date,
      result: 'a_rappeler',
      nextStepAt: sql`NOW() + interval '1 hour'` as unknown as Date,
    },
  ]);

  for (const status of ['queued', 'running', 'completed', 'failed', 'cancelled'] as const) {
    await db.insert(schema.importJobs).values({
      filename: `${status}.csv`,
      filePath: `/tmp/observability-${status}.csv`,
      status,
    });
  }

  const mod: any = await import('../../server/index.js');
  app = mod.default ?? mod.app;

  adminToken = await login('admin-observability@test.ch');
  agentToken = await login('agent-observability@test.ch');
});

afterEach(() => {
  state.blockDb = false;
});

afterAll(async () => {
  await pg?.close();
});

describe('sondes publiques de santé', () => {
  it('GET /api/health/live répond 200 SANS toucher la base', async () => {
    state.blockDb = true;
    const res = await request(app).get('/api/health/live');

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'ok', version: '1.1.1' });
    expect(typeof res.body.uptime).toBe('number');
    expect(Number.isNaN(Date.parse(res.body.timestamp))).toBe(false);
    // Aucun détail interne dans la liveness.
    expect(res.body.checks).toBeUndefined();
  });

  it('GET /api/health conserve le contrat public historique', async () => {
    const res = await request(app).get('/api/health');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'ok', version: '1.1.1' });
    expect(typeof res.body.uptime).toBe('number');
    expect(res.body.checks.db).toMatchObject({ ok: true });
  });

  it('GET /api/health répond 503 quand la base échoue', async () => {
    state.blockDb = true;
    const res = await request(app).get('/api/health');

    expect(res.status).toBe(503);
    expect(res.body.status).toBe('degraded');
    expect(res.body.checks.db).toEqual({ ok: false, latencyMs: null });
    // La sonde ne doit pas divulguer le DSN ni le message d'erreur interne.
    expect(JSON.stringify(res.body)).not.toMatch(/postgres(ql)?:\/\/|database must not be touched/i);
  });

  it('GET /api/health/ready répond 200 avec la base, mais degraded sans workers', async () => {
    const res = await request(app).get('/api/health/ready');

    expect(res.status).toBe(200);
    expect(res.body.status).toBe('degraded');
    expect(res.body.checks.db.ok).toBe(true);
    expect(typeof res.body.checks.db.latencyMs).toBe('number');
    // Bus mémoire : `listening=false` est normal, pas une panne.
    expect(res.body.checks.eventBus).toMatchObject({ ok: true, mode: 'memoire', listening: false });
    // Les tests importent `app` sans startServer() : les trois timers sont arrêtés.
    expect(res.body.checks.workers).toMatchObject({
      running: false,
      expiry: false,
      cadence: false,
      import: false,
    });
    expect(Number.isNaN(Date.parse(res.body.timestamp))).toBe(false);
  });

  it('GET /api/health/ready répond 503 quand la base échoue', async () => {
    state.blockDb = true;
    const res = await request(app).get('/api/health/ready');

    expect(res.status).toBe(503);
    expect(res.body.status).toBe('degraded');
    expect(res.body.checks.db).toEqual({ ok: false, latencyMs: null });
  });

  it('ne fuit ni DSN, ni jeton, ni chemin dans les réponses publiques', async () => {
    const dsn = 'postgresql://secret-user:super-secret-password@db.internal:5432/crm_prod';
    const previous = process.env.DATABASE_URL;
    process.env.DATABASE_URL = dsn;

    try {
      for (const path of ['/api/health', '/api/health/live', '/api/health/ready']) {
        const res = await request(app).get(path);
        const raw = JSON.stringify(res.body);
        expect(raw, path).not.toContain('super-secret-password');
        expect(raw, path).not.toContain(dsn);
        expect(raw, path).not.toMatch(/DATABASE_URL|postgres(ql)?:\/\//i);
        expect(raw, path).not.toMatch(/\/tmp\/|\/Users\//);
      }
    } finally {
      if (previous === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = previous;
    }
  });
});

describe('cockpit /api/admin/observability', () => {
  it('répond 200 au admin avec tous les agrégats attendus', async () => {
    const res = await auth(request(app).get('/api/admin/observability'));
    expect(res.status, JSON.stringify(res.body)).toBe(200);

    expect(res.body).toMatchObject({
      version: '1.1.1',
      node: process.version,
      pid: process.pid,
      db: { ok: true, pool: { total: 3, idle: 2, waiting: 1 } },
      eventBus: { mode: 'memoire', channel: 'crm_activity', listening: false },
      sse: { connections: 0 },
    });
    expect(typeof res.body.uptime).toBe('number');
    expect(typeof res.body.memory.rssBytes).toBe('number');
    expect(res.body.memory.rssBytes).toBeGreaterThan(0);
    expect(typeof res.body.db.latencyMs).toBe('number');

    // 4 fiches : 1 pending, 1 claimed, 1 in_progress, 1 done.
    expect(res.body.queue).toEqual({
      pending: 1,
      claimed: 1,
      inProgress: 1,
      done: 1,
      activeClaims: 1,
      dueFollowUps: 1,
    });
    expect(res.body.imports).toEqual({
      queued: 1,
      running: 1,
      completed: 1,
      failed: 1,
      cancelled: 1,
    });

    // Workers arrêtés dans le harnais : le cockpit doit le DIRE.
    for (const worker of ['expiry', 'cadence', 'import']) {
      expect(res.body.workers[worker]).toMatchObject({
        running: false,
        intervalMs: expect.any(Number),
        lastRunAt: null,
        lastError: null,
      });
    }
  });

  it('refuse un agent (403) et un anonyme (401)', async () => {
    const agent = await auth(request(app).get('/api/admin/observability'), agentToken);
    expect(agent.status).toBe(403);

    const anonymous = await request(app).get('/api/admin/observability');
    expect(anonymous.status).toBe(401);
  });

  it('n’expose aucun secret, chemin de fichier ni donnée prospect', async () => {
    const res = await auth(request(app).get('/api/admin/observability'));
    const raw = JSON.stringify(res.body);

    // Clés interdites, à toute profondeur.
    const forbiddenKey = /^(?:database_?url|dsn|password|token|access_?token|file_?path|stack|stack_?trace|email|phone|business_?name|contact_?name)$/i;
    const badKeys = keysOf(res.body).filter((key) => forbiddenKey.test(key));
    expect(badKeys).toEqual([]);

    // Valeurs interdites : DSN, secrets d'URL, chemins d'import connus.
    expect(raw).not.toMatch(/postgres(ql)?:\/\//i);
    expect(raw).not.toMatch(/super-secret|DATABASE_URL|Bearer\s/);
    expect(raw).not.toContain('/tmp/observability');
    expect(raw).not.toContain('Prospect A');
    expect(raw).not.toContain('admin-observability@test.ch');
    // Pas de pile d'erreur sérialisée.
    expect(raw).not.toMatch(/"stack"| at .*\.ts:\d+/);
  });
});
