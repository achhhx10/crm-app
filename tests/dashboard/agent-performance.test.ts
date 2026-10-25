import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { sql } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import { hashPassword } from '../../server/utils/password.js';
import {
  AGENT_PERFORMANCE_CACHE_TTL_MS,
  getAgentPerformance,
  getPersonalKpiSummary,
  invalidateAgentPerformanceCache,
} from '../../server/services/kpis.js';

/**
 * VAGUE 4 — PERFORMANCE PAR AGENT : endpoint dédié, cache 60 s, plus de N+1.
 *
 * Ce que ces tests verrouillent :
 *
 *   1. `GET /api/dashboard/agent-performance` est ADMIN ONLY (401 sans jeton,
 *      403 pour un agent, aucun nom de pair dans la réponse de refus) ;
 *   2. le cache mémoire HITTE réellement (en-tête + horodatage inchangé),
 *      EXPIRE au-delà de 60 s, se force avec `refresh=1` et s'invalide ;
 *   3. les chiffres sont IDENTIQUES à l'ancien calcul (`includeAgents=1`) et au
 *      service des KPI personnels — aucune divergence introduite par le
 *      déplacement ;
 *   4. `GET /api/dashboard/summary` ne fait PLUS de requêtes proportionnelles
 *      au nombre d'agents : on compte les requêtes SQL réelles avant/après
 *      ajout de commerciaux. L'ancien chemin (`includeAgents=1`) sert de
 *      témoin : lui, croît de 4 requêtes par agent.
 *
 * La mesure passe par un compteur autour de `pg.query` (le driver PGlite réel) :
 * toutes les requêtes Drizzle — `db.select` ET `db.execute` — le traversent.
 * C'est la seule preuve qu'un cache est utilisé, pas seulement documenté.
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

const PASSWORD = 'agent-performance-password';

let app: any;
let pg: PGlite;
let db: any;

let adminToken = '';
let agentToken = '';
let adminId = 0;

interface SeededAgent {
  id: number;
  name: string;
  email: string;
  token: string;
}

/** Les trois commerciaux du jeu initial (roster mesuré par le N+1). */
const agents: SeededAgent[] = [];

/** Compteur de requêtes SQL réelles, installé après les migrations. */
let queryCount = 0;
let originalQuery: any;

/** Mesure les requêtes SQL d'une requête HTTP (auth comprise). */
async function measure(call: () => request.Test): Promise<{ res: any; queries: number }> {
  const start = queryCount;
  const res = await call();
  return { res, queries: queryCount - start };
}

async function login(email: string): Promise<string> {
  const res = await request(app).post('/api/auth/login').send({ email, password: PASSWORD });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.token;
}

const auth = (req: request.Test, token = adminToken) => req.set('Authorization', `Bearer ${token}`);

async function seedAgent(name: string, email: string): Promise<SeededAgent> {
  const hash = await hashPassword(PASSWORD);
  const [user] = await db
    .insert(schema.users)
    .values({ name, email, password: hash, role: 'agent' })
    .returning();

  const [contact] = await db
    .insert(schema.contacts)
    .values({
      businessName: `Prospect ${name}`,
      phone: `+4121990${String(user.id).padStart(4, '0')}`,
      stage: 'contacte',
      assignedTo: user.id,
    })
    .returning();

  return { id: user.id, name, email, token: '', };
}

beforeAll(async () => {
  pg = new PGlite();
  await pg.waitReady;
  await runMigrations(
    {
      query: (sqlText: string, params?: readonly unknown[]) =>
        pg.query(sqlText, params === undefined ? undefined : [...params]) as never,
      exec: (sqlText: string) => pg.exec(sqlText),
    },
    { lock: false },
  );

  db = drizzle(pg, { schema });
  state.db = db;

  const hash = await hashPassword(PASSWORD);
  const [admin] = await db
    .insert(schema.users)
    .values({ name: 'Admin Perf', email: 'admin@agent-performance.test', password: hash, role: 'admin' })
    .returning();
  adminId = admin.id;

  // Trois commerciaux avec des chiffres ORDONNABLES : A (1 RDV, 2 appels),
  // B (1 RDV, 1 appel), C (aucun RDV). L'ordre attendu est A, B, C.
  const a = await seedAgent('Agent A', 'a@agent-performance.test');
  const b = await seedAgent('Agent B', 'b@agent-performance.test');
  const c = await seedAgent('Agent C', 'c@agent-performance.test');
  agents.push(a, b, c);

  const contactId = async (userId: number): Promise<number> => {
    const rows = await db
      .select({ id: schema.contacts.id })
      .from(schema.contacts)
      .where(sql`${schema.contacts.assignedTo} = ${userId}`)
      .limit(1);
    return rows[0]!.id;
  };

  const call = async (agent: SeededAgent, result: string) => ({
    contactId: await contactId(agent.id),
    userId: agent.id,
    result,
    date: new Date(),
    duration: result === 'pas_decroche' ? 0 : 120,
  });

  await db.insert(schema.calls).values([
    await call(a, 'rdv_obtenu'),
    await call(a, 'interesse'),
    await call(b, 'rdv_obtenu'),
    await call(b, 'pas_decroche'),
  ]);
  await db.insert(schema.deals).values([
    { contactId: await contactId(a.id), amount: 2500, status: 'signe', assignedTo: a.id, signedAt: new Date() },
  ]);

  const mod: any = await import('../../server/index.js');
  app = mod.default ?? mod.app;

  adminToken = await login('admin@agent-performance.test');
  a.token = await login(a.email);
  agentToken = a.token;

  // Instrumentation APRÈS les migrations et le seed : on ne compte que les
  // requêtes des requêtes HTTP mesurées.
  originalQuery = pg.query.bind(pg);
  (pg as any).query = (sqlText: string, params?: unknown[], options?: unknown) => {
    queryCount += 1;
    return (originalQuery as any)(sqlText, params, options);
  };
});

afterAll(async () => {
  await pg?.close();
});

beforeEach(() => {
  invalidateAgentPerformanceCache();
});

describe('GET /api/dashboard/agent-performance', () => {
  it('est réservé aux administrateurs', async () => {
    const anonymous = await request(app).get('/api/dashboard/agent-performance');
    expect(anonymous.status).toBe(401);

    const asAgent = await auth(
      request(app).get('/api/dashboard/agent-performance'),
      agentToken,
    );
    expect(asAgent.status).toBe(403);
    expect(JSON.stringify(asAgent.body)).not.toContain('Agent A');
    expect(JSON.stringify(asAgent.body)).not.toContain('Admin Perf');
  });

  it('sert le cache 60 s : MISS puis HIT, horodatage stable', async () => {
    const first = await auth(request(app).get('/api/dashboard/agent-performance?range=month'));
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.headers['x-agent-performance-cache']).toBe('MISS');
    expect(first.body.cacheTtlSeconds).toBe(60);

    const second = await auth(request(app).get('/api/dashboard/agent-performance?range=month'));
    expect(second.status).toBe(200);
    expect(second.headers['x-agent-performance-cache']).toBe('HIT');
    // Le corps est celui du calcul, pas une nouvelle photographie.
    expect(second.body.generatedAt).toBe(first.body.generatedAt);
    expect(second.body.agents).toEqual(first.body.agents);

    // `refresh=1` force un recalcul immédiat, sans attendre le TTL.
    const forced = await auth(
      request(app).get('/api/dashboard/agent-performance?range=month&refresh=1'),
    );
    expect(forced.headers['x-agent-performance-cache']).toBe('MISS');

    // Une AUTRE période est une autre entrée : le cache est bien clé par
    // (période, périmètre), pas un singleton global.
    const otherPeriod = await auth(
      request(app).get('/api/dashboard/agent-performance?from=2020-01-01&to=2020-01-31'),
    );
    expect(otherPeriod.status).toBe(200);
    expect(otherPeriod.headers['x-agent-performance-cache']).toBe('MISS');
  });

  it('expire au-delà du TTL et s’invalide explicitement', async () => {
    const base = Date.now();
    const key = 'test:ttl';

    const miss = await getAgentPerformance({ cacheKey: key, now: base });
    expect(miss.cache).toBe('miss');

    const hit = await getAgentPerformance({
      cacheKey: key,
      now: base + AGENT_PERFORMANCE_CACHE_TTL_MS - 1,
    });
    expect(hit.cache).toBe('hit');
    expect(hit.generatedAt).toBe(miss.generatedAt);

    const expired = await getAgentPerformance({
      cacheKey: key,
      now: base + AGENT_PERFORMANCE_CACHE_TTL_MS,
    });
    expect(expired.cache).toBe('miss');

    const beforeInvalidate = await getAgentPerformance({ cacheKey: key, now: base + 1_000 });
    expect(beforeInvalidate.cache).toBe('hit');
    expect(invalidateAgentPerformanceCache()).toBeGreaterThan(0);
    const afterInvalidate = await getAgentPerformance({ cacheKey: key, now: base + 1_001 });
    expect(afterInvalidate.cache).toBe('miss');
  });

  it('rend EXACTEMENT les chiffres de l’ancien calcul (parité)', async () => {
    invalidateAgentPerformanceCache();

    // Nouveau chemin.
    const dedicated = await auth(request(app).get('/api/dashboard/agent-performance'));
    expect(dedicated.status, JSON.stringify(dedicated.body)).toBe(200);

    // Ancien chemin, conservé en opt-in : les mêmes lignes, au même ordre.
    const legacy = await auth(
      request(app).get('/api/dashboard/summary?includeAgents=1'),
    );
    expect(legacy.status, JSON.stringify(legacy.body)).toBe(200);

    expect(dedicated.body.agents).toEqual(legacy.body.agents);
    expect(dedicated.body.agents.map((row: any) => row.name)).toEqual([
      'Agent A',
      'Agent B',
      'Agent C',
    ]);
    expect(dedicated.body.agents.map((row: any) => row.workspacePath)).toEqual(
      agents.map((agent) => `/admin/agents/${agent.id}`),
    );
    // L'admin n'est pas un commercial : il ne figure pas dans la table.
    expect(dedicated.body.agents.map((row: any) => row.userId)).not.toContain(adminId);

    // Et les chiffres sont ceux du service des KPI personnels, pas un agrégat
    // recalculé par l'endpoint.
    for (const row of dedicated.body.agents) {
      const kpis = await getPersonalKpiSummary(row.userId);
      expect(row.kpis).toEqual(kpis);
    }

    // Le résumé par défaut ne porte plus la table.
    const summary = await auth(request(app).get('/api/dashboard/summary'));
    expect(summary.body.agents).toEqual([]);
  });

  it('le résumé par défaut ne fait plus de N+1 (mesure avant/après)', async () => {
    invalidateAgentPerformanceCache();

    const withThree = await measure(() => auth(request(app).get('/api/dashboard/summary')));
    expect(withThree.res.status, JSON.stringify(withThree.res.body)).toBe(200);
    expect(withThree.res.body.agents).toEqual([]);

    // Deux commerciaux de plus : le résumé ne doit PAS voir la différence.
    const d = await seedAgent('Agent D', 'd@agent-performance.test');
    const e = await seedAgent('Agent E', 'e@agent-performance.test');
    agents.push(d, e);

    invalidateAgentPerformanceCache();
    const withFive = await measure(() => auth(request(app).get('/api/dashboard/summary')));
    expect(withFive.res.status).toBe(200);
    expect(withFive.res.body.agents).toEqual([]);
    expect(withFive.queries).toBe(withThree.queries);

    // Témoin : l'ancien chemin (opt-in) croît de 4 requêtes par agent —
    // relances + today + week + month.
    invalidateAgentPerformanceCache();
    const legacy = await measure(() =>
      auth(request(app).get('/api/dashboard/summary?includeAgents=1')),
    );
    expect(legacy.res.status, JSON.stringify(legacy.res.body)).toBe(200);
    expect(legacy.res.body.agents).toHaveLength(5);
    expect(legacy.queries).toBe(withThree.queries + 1 + 4 * 5);

    // Et l'endpoint dédié coûte le même N+1 UNE fois, puis zéro.
    invalidateAgentPerformanceCache();
    const endpointMiss = await measure(() =>
      auth(request(app).get('/api/dashboard/agent-performance?range=month')),
    );
    const endpointHit = await measure(() =>
      auth(request(app).get('/api/dashboard/agent-performance?range=month')),
    );
    expect(endpointMiss.res.status).toBe(200);
    expect(endpointHit.res.headers['x-agent-performance-cache']).toBe('HIT');
    // Sur un HIT : seules les requêtes du middleware d'authentification.
    expect(endpointHit.queries).toBeLessThan(endpointMiss.queries);

    // Trace lisible dans la sortie de test : « avant » (opt-in, 5 agents) vs
    // « après » (défaut, sans agents).
    console.log(
      `[vague4] summary défaut (3 puis 5 agents) = ${withThree.queries}/${withFive.queries} requêtes SQL ; ` +
        `summary includeAgents=1 (5 agents) = ${legacy.queries} ; ` +
        `agent-performance MISS/HIT = ${endpointMiss.queries}/${endpointHit.queries}`,
    );
  });
});
