import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import { hashPassword } from '../../server/utils/password.js';

/**
 * P3.1 — parcours de bout en bout : API conversion réelle sur PGlite, puis
 * rendu SSR des deux vues qui la consomment.
 *
 * Le harnais E2E du projet n'ouvre pas de navigateur (voir briefs.spec.ts et
 * admin-live.spec.ts) : on exerce l'Express réel, puis on rend les composants
 * avec `renderToStaticMarkup`, exactement comme le ferait l'écran admin après
 * réception du JSON. On fige ainsi ce que l'admin et l'agent voient vraiment.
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

const PASSWORD = 'conversion-e2e-password';

let app: any;
let pg: PGlite;
let db: any;
let adminToken = '';
let agentToken = '';
let campaignId = 0;

const auth = (req: request.Test, token = adminToken) => req.set('Authorization', `Bearer ${token}`);

async function login(email: string) {
  const res = await request(app).post('/api/auth/login').send({ email, password: PASSWORD });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.token as string;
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

  await db.insert(schema.users).values({
    name: 'Admin Conversion E2E',
    email: 'admin-conversion-e2e@test.ch',
    password: await hashPassword(PASSWORD),
    role: 'admin',
  });
  await db.insert(schema.users).values({
    name: 'Agent Conversion E2E',
    email: 'agent-conversion-e2e@test.ch',
    password: await hashPassword(PASSWORD),
    role: 'agent',
  });

  const [contact] = await db.insert(schema.contacts).values({
    businessName: 'Menuiserie E2E',
    city: 'Lausanne',
    activity: 'menuiserie',
    source: 'google_maps',
    stage: 'identifie',
  }).returning();

  const [campaign] = await db.insert(schema.campaigns).values({
    name: 'Campagne E2E',
    status: 'active',
  }).returning();
  campaignId = campaign.id;

  await db.insert(schema.queueItems).values({ campaignId, contactId: contact.id, status: 'done' });

  await db.insert(schema.calls).values([
    { contactId: contact.id, campaignId, date: new Date(2026, 2, 3, 9, 0), result: 'rdv_obtenu', duration: 120 },
    { contactId: contact.id, campaignId, date: new Date(2026, 2, 4, 9, 0), result: 'pas_decroche', duration: null },
    { contactId: contact.id, campaignId, date: new Date(2026, 2, 5, 9, 0), result: 'refus', duration: 60 },
  ]);

  await db.insert(schema.deals).values({
    contactId: contact.id,
    amount: 1500,
    status: 'signe',
    signedAt: new Date(2026, 2, 10, 12, 0),
  });

  const mod: any = await import('../../server/index.js');
  app = mod.default ?? mod.app;

  adminToken = await login('admin-conversion-e2e@test.ch');
  agentToken = await login('agent-conversion-e2e@test.ch');
});

afterAll(async () => {
  await pg?.close();
});

describe('P3.1 conversion — API + onglet admin', () => {
  it('sert le rapport admin puis le rend dans l’onglet Conversion', async () => {
    const res = await auth(request(app).get(
      '/api/admin/conversion/campaigns?from=2026-03-01&to=2026-03-31',
    ));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.campaigns[0]).toMatchObject({
      id: campaignId,
      name: 'Campagne E2E',
      leads: 1,
      calls: 3,
      connected: 2,
      rdv: 1,
      deals: 1,
      revenue: 1500,
    });

    const { ConversionReportView } = await import('../../src/pages/AdminPilotagePage.js');
    const html = renderToStaticMarkup(
      React.createElement(ConversionReportView as any, {
        report: res.body,
        preset: 'month',
        onPresetChange: () => undefined,
      }),
    );

    expect(html).toContain('data-testid="conversion-tab"');
    expect(html).toContain('Campagne E2E');
    expect(html).toContain('Meilleur taux contrats / appels');
    expect(html).toContain('Goulot');
    // Graphite affiche le montant en euros avec le symbole € (et non « EUR »).
    // `renderToStaticMarkup` échappe l'apostrophe suisse en `&#x27;`.
    expect(html).toMatch(/1(?:&#x27;|['’]|[\s\u00a0\u202f])500[\s\u00a0\u202f]€/);
    expect(html).toContain('Mois courant');
    expect(html).toContain('30 derniers jours');
    expect(html).toContain('Trimestre');
    // 1 RDV / 3 appels → 33,3 % (arrondi locale suisse).
    expect(html).toContain('33');
  });

  it('refuse l’onglet à un agent (403) et les dates invalides (400)', async () => {
    const agent = await auth(request(app).get('/api/admin/conversion/campaigns'), agentToken);
    expect(agent.status).toBe(403);

    const invalid = await auth(request(app).get('/api/admin/conversion/campaigns?from=2026-03-01&to=2026-02-01'));
    expect(invalid.status).toBe(400);
  });
});

describe('P3.1 objectif — carte du cockpit agent', () => {
  it('affiche objectif, réalisé, barres et reste à faire', async () => {
    const { TargetProgressView } = await import('../../src/pages/phoning/TargetProgressCard.js');
    const html = renderToStaticMarkup(
      React.createElement(TargetProgressView as any, {
        data: {
          periodStart: '2026-03-01',
          target: { calls: 100, rdv: 10, deals: 4, revenue: 8000 },
          progress: { calls: 50, rdv: 12, deals: 0, revenue: 9000 },
        },
        loading: false,
        error: null,
        onRetry: () => undefined,
      }),
    );

    expect(html).toContain('data-testid="target-progress-card"');
    expect(html).toContain('Objectif du mois');
    expect(html).toContain('mars 2026');
    expect(html).toContain('aria-valuenow="50"');
    expect(html).toContain('aria-valuenow="100"');
    expect(html).toContain('Reste 50');
    expect(html).toContain('Objectif atteint');
  });

  it('sans objectif, affiche le réalisé et n’invente pas de barre', async () => {
    const { TargetProgressView } = await import('../../src/pages/phoning/TargetProgressCard.js');
    const html = renderToStaticMarkup(
      React.createElement(TargetProgressView as any, {
        data: {
          periodStart: '2026-03-01',
          target: null,
          progress: { calls: 7, rdv: 1, deals: 0, revenue: 0 },
        },
        loading: false,
        error: null,
        onRetry: () => undefined,
      }),
    );

    expect(html).toContain('Aucun objectif défini');
    expect(html).toContain('Appels 7');
    expect(html).not.toContain('role="progressbar"');
  });
});
