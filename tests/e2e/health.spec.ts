import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import { generateToken } from '../../server/utils/jwt.js';
import type { ObservabilitySnapshot } from '../../src/lib/api';
import { HealthDashboard, deriveHealthStatus } from '../../src/pages/admin/HealthPage';
import { AdminRoute } from '../../src/routes/guards';
import { routes as healthRoutes } from '../../src/routes/features/admin-health';

/**
 * E2E — santé/observabilité.
 *
 * Deux moitiés, comme les autres specs du projet :
 *   1. le serveur réel (Express + PGlite) : readiness et cockpit admin ;
 *   2. le rendu SSR des composants avec des charges utiles FIGÉES (api mocké) :
 *      état sain, worker dégradé, base en erreur, garde AdminRoute pour un agent.
 *
 * Aucun navigateur n'est ouvert : c'est le harnais E2E existant
 * (`renderToStaticMarkup`, cf. admin-live.spec.ts / coaching.spec.ts).
 */
const state = vi.hoisted(() => ({
  db: undefined as any,
  auth: {
    status: 'authenticated' as 'authenticated' | 'loading' | 'anonymous',
    user: { id: 1, name: 'Admin Test', role: 'admin' } as { id: number; name: string; role: string } | null,
  },
}));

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
    pool: {
      totalCount: 1,
      idleCount: 1,
      waitingCount: 0,
      end: vi.fn(),
      on: vi.fn(),
      query: vi.fn(),
      connect: vi.fn(),
    },
    default: lazyDb,
  };
});

// Le front ne doit jamais appeler le vrai réseau dans ce spec.
//
// On part du module RÉEL et on ne remplace que `api` : le Layout/SessionWarning
// importe aussi des constantes (`REFRESH_SKEW_SECONDS`, événements de quota)
// qui doivent exister, sinon le seul fait de rendre une route gardée casse la
// collecte du fichier. Aucun appel réseau n'est fait à l'import du module.
vi.mock('../../src/lib/api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/lib/api')>();
  return {
    ...actual,
    api: {
      ...actual.api,
      observability: vi.fn(),
    },
  };
});

vi.mock('../../src/lib/auth.js', () => ({
  useAuth: () => ({
    status: state.auth.status,
    user: state.auth.user,
    role: state.auth.user?.role ?? null,
    isAdmin: state.auth.user?.role === 'admin',
  }),
}));

let app: any;
let pg: PGlite;
let adminToken = '';
let agentToken = '';

const now = Date.now();

function healthySnapshot(): ObservabilitySnapshot {
  return {
    version: '1.1.1',
    uptime: 7_440,
    timestamp: new Date(now).toISOString(),
    node: 'v20.19.0',
    pid: 4242,
    memory: { rssBytes: 128 * 1024 * 1024 },
    db: { ok: true, latencyMs: 12, pool: { total: 10, idle: 8, waiting: 0 } },
    eventBus: {
      mode: 'memoire',
      channel: 'crm_activity',
      listening: false,
      counters: { publies: 0, recus: 0, publiesPerdues: 0, erreurs: 0 },
    },
    workers: {
      expiry: { running: true, intervalMs: 60_000, lastRunAt: new Date(now - 60_000).toISOString(), lastError: null, lastResult: { expiredClaims: 2, releasedItems: 2 } },
      cadence: { running: true, intervalMs: 60_000, lastRunAt: new Date(now - 60_000).toISOString(), lastError: null, lastResult: { requeued: 1, slaBreaches: 0, withinWindow: true } },
      import: { running: true, intervalMs: 2_000, lastRunAt: new Date(now - 2_000).toISOString(), lastError: null, lastResult: { recoveredRequeued: 0, recoveredFailed: 0, jobId: 7, status: 'completed' } },
    },
    queue: { pending: 3, claimed: 2, inProgress: 1, done: 44, activeClaims: 2, dueFollowUps: 5 },
    imports: { queued: 1, running: 1, completed: 9, failed: 1, cancelled: 0 },
    sse: { connections: 2 },
  };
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
  state.db = drizzle(pg, { schema });

  const [admin] = await state.db
    .insert(schema.users)
    .values({ name: 'Admin Health', email: 'admin-health@test.ch', password: 'x', role: 'admin' })
    .returning();
  const [agent] = await state.db
    .insert(schema.users)
    .values({ name: 'Agent Health', email: 'agent-health@test.ch', password: 'x', role: 'agent' })
    .returning();

  adminToken = generateToken({ userId: admin.id, email: admin.email, role: 'admin' });
  agentToken = generateToken({ userId: agent.id, email: agent.email, role: 'agent' });

  const mod: any = await import('../../server/index.js');
  app = mod.default ?? mod.app;
});

afterAll(async () => {
  await pg?.close();
});

describe('E2E serveur — readiness et cockpit', () => {
  it('GET /api/health/ready expose la base OK mais degraded sans workers', async () => {
    const res = await request(app).get('/api/health/ready');
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.status).toBe('degraded');
    expect(res.body.checks.db.ok).toBe(true);
    expect(res.body.checks.workers.running).toBe(false);
  });

  it('réserve /api/admin/observability au admin', async () => {
    const admin = await request(app)
      .get('/api/admin/observability')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(admin.status, JSON.stringify(admin.body)).toBe(200);
    expect(admin.body).toMatchObject({
      version: '1.1.1',
      db: { ok: true, pool: { total: 1, idle: 1, waiting: 0 } },
      sse: { connections: 0 },
    });

    const agent = await request(app)
      .get('/api/admin/observability')
      .set('Authorization', `Bearer ${agentToken}`);
    expect(agent.status).toBe(403);
  });
});

describe('E2E rendu — cockpit sain', () => {
  it('affiche l’état opérationnel, la latence, les workers, la file et les imports', () => {
    const snapshot = healthySnapshot();
    expect(deriveHealthStatus(snapshot).tone).toBe('ready');

    const html = renderToStaticMarkup(React.createElement(HealthDashboard, { snapshot }));
    expect(html).toContain('Opérationnel');
    expect(html).toContain('Base, bus d’événements et trois workers disponibles.');
    expect(html).toContain('data-testid="health-db-latency"');
    expect(html).toContain('12 ms');
    expect(html).toContain('Expiration des claims');
    expect(html).toContain('Cadence &amp; SLA');
    expect(html).toContain('En marche');
    expect(html).toContain('data-testid="health-queue-pending"');
    expect(html).toMatch(/data-testid="health-queue-pending"[^>]*>[\s\S]*?>3</);
    expect(html).toMatch(/data-testid="health-imports-queued"[^>]*>[\s\S]*?>1</);
    expect(html).toContain('data-testid="health-sse-connections"');
    expect(html).toContain('128.0 Mo');
    expect(html).toContain('2 h 04 min');
    // Aucune action de maintenance dans le cockpit.
    expect(html).not.toMatch(/>\s*(Redémarrer|Relancer|Purger|Supprimer)\s*</);
  });
});

describe('E2E rendu — dégradations', () => {
  it('affiche un état dégradé quand un worker est arrêté, avec son erreur', () => {
    const snapshot = healthySnapshot();
    snapshot.workers.expiry = {
      ...snapshot.workers.expiry,
      running: false,
      lastError: 'connexion refusée',
    };
    expect(deriveHealthStatus(snapshot)).toMatchObject({ tone: 'degraded', label: 'Dégradé' });

    const html = renderToStaticMarkup(React.createElement(HealthDashboard, { snapshot }));
    expect(html).toContain('Dégradé');
    expect(html).toContain('1 worker(s) arrêté(s)');
    expect(html).toContain('data-testid="worker-expiry-error"');
    expect(html).toContain('connexion refusée');
    expect(html).toContain('Arrêté');
  });

  it('affiche une erreur DB et « Indisponible » quand la queue/imports sont null', () => {
    const snapshot: ObservabilitySnapshot = {
      ...healthySnapshot(),
      db: { ok: false, latencyMs: null, pool: { total: 0, idle: 0, waiting: 0 } },
      queue: null,
      imports: null,
    };
    expect(deriveHealthStatus(snapshot)).toMatchObject({ tone: 'error', label: 'Erreur' });

    const html = renderToStaticMarkup(React.createElement(HealthDashboard, { snapshot }));
    expect(html).toContain('Erreur');
    expect(html).toContain('La base de données ne répond pas');
    expect(html.match(/Indisponible/g)).toHaveLength(2);
  });
});

describe('E2E garde de route — un agent n’accède pas au cockpit', () => {
  function renderAdminRoute(): string {
    return renderToStaticMarkup(
      React.createElement(
        MemoryRouter,
        { initialEntries: ['/admin/health'] },
        React.createElement(
          Routes,
          null,
          React.createElement(Route, {
            path: '/admin/health',
            element: React.createElement(
              AdminRoute,
              null,
              React.createElement('div', { 'data-testid': 'health-admin-only' }, 'Cockpit santé'),
            ),
          }),
        ),
      ),
    );
  }

  it('déclare la route comme admin', () => {
    expect(healthRoutes).toEqual([
      expect.objectContaining({ path: '/admin/health', admin: true }),
    ]);
  });

  it('rend le cockpit pour un admin', () => {
    state.auth = { status: 'authenticated', user: { id: 1, name: 'Admin', role: 'admin' } };
    const html = renderAdminRoute();
    expect(html).toContain('data-testid="health-admin-only"');
  });

  it('ne rend AUCUN contenu admin pour un agent (redirection)', () => {
    state.auth = { status: 'authenticated', user: { id: 2, name: 'Agent', role: 'agent' } };
    const html = renderAdminRoute();
    expect(html).not.toContain('data-testid="health-admin-only"');
    expect(html).not.toContain('Cockpit santé');
  });
});
