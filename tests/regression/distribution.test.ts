import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { count, eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import { hashPassword } from '../../server/utils/password.js';
import {
  AdminDistributionView,
  distributionErrorMessage,
  filterDistributionAgents,
} from '../../src/pages/AdminDistributionPage';
import { ApiError, type DistributionSnapshot } from '../../src/lib/api';
import {
  ADMIN_DISTRIBUTION_PATH,
  NAV_MATRIX,
  navigationForRole,
  pageTitleForPath,
} from '../../src/lib/permissions';
import { adminRoutes } from '../../src/routes/admin';

/**
 * R2 — RÉPARTITION DES PROSPECTS.
 *
 * Ce que ces tests figent :
 *   - l'endpoint `/api/admin/distribution` est admin-only (403 pour un agent) ;
 *   - les agrégats sont corrects sur un jeu de données réel (PGlite) :
 *     non assignés, assignés, agents actifs, villes distinctes, top 5, tri ;
 *   - aucune PII de prospect ne sort (seuls nom/e-mail professionnels) ;
 *   - aucune donnée n'est modifiée par une lecture ;
 *   - l'écran SSR porte son titre, ses états skeleton/erreur/vide, son
 *     tableau, ses cartes mobiles et son tiroir de villes ;
 *   - la route et l'entrée de navigation admin sont bien déclarées.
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

const PASSWORD = 'distribution-test-password';
let app: any;
let pg: PGlite;
let db: any;

let adminId = 0;
let alphaId = 0;
let betaId = 0;
let disabledId = 0;
let adminToken = '';
let alphaToken = '';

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

async function insertContact(overrides: Record<string, unknown> = {}): Promise<any> {
  const [row] = await db
    .insert(schema.contacts)
    .values({ businessName: 'Prospect répartition', city: 'Lausanne', ...overrides })
    .returning();
  return row;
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

  adminId = await insertUser('Admin Répartition', 'admin-repartition@test.ch', 'admin');
  alphaId = await insertUser('Agent Alpha', 'alpha@test.ch', 'agent');
  betaId = await insertUser('Agent Bêta', 'beta@test.ch', 'agent');
  disabledId = await insertUser('Agent Désactivé', 'disabled@test.ch', 'agent');
  await db
    .update(schema.users)
    .set({ disabledAt: new Date('2026-10-01T00:00:00.000Z') })
    .where(eq(schema.users.id, disabledId));

  // 2 prospects dans la file partagée, dont un sans ville.
  await insertContact({ businessName: 'Pool Lausanne', city: 'Lausanne' });
  await insertContact({ businessName: 'Pool sans ville', city: null });

  // Agent Alpha : 7 prospects actifs répartis dans 6 villes.
  await insertContact({ businessName: 'Alpha Lausanne 1', city: 'Lausanne', assignedTo: alphaId });
  await insertContact({ businessName: 'Alpha Lausanne 2', city: 'Lausanne', assignedTo: alphaId });
  await insertContact({ businessName: 'Alpha Genève', city: 'Genève', assignedTo: alphaId });
  await insertContact({ businessName: 'Alpha Nyon', city: 'Nyon', assignedTo: alphaId });
  await insertContact({ businessName: 'Alpha Zurich', city: 'Zurich', assignedTo: alphaId });
  await insertContact({ businessName: 'Alpha Bâle', city: 'Bâle', assignedTo: alphaId });
  await insertContact({ businessName: 'Alpha Berne', city: 'Berne', assignedTo: alphaId });
  // Archivé : ne doit compter ni dans le total ni dans les villes.
  await insertContact({
    businessName: 'Alpha archivé',
    city: 'Lausanne',
    assignedTo: alphaId,
    archivedAt: new Date('2026-01-01T00:00:00.000Z'),
  });

  // Agent Bêta : 2 prospects dans une seule ville.
  await insertContact({ businessName: 'Bêta Zurich 1', city: 'Zurich', assignedTo: betaId });
  await insertContact({ businessName: 'Bêta Zurich 2', city: 'Zurich', assignedTo: betaId });
  // Fusionné : exclu de la population active. Le survivant existe réellement
  // (contrainte de clé étrangère) et reste archivé pour ne pas fausser les
  // compteurs du fixture.
  const survivor = await insertContact({
    businessName: 'Survivant de fusion',
    city: 'Zurich',
    archivedAt: new Date('2026-01-01T00:00:00.000Z'),
  });
  await insertContact({
    businessName: 'Bêta fusionné',
    city: 'Zurich',
    assignedTo: betaId,
    mergedInto: survivor.id,
    // Invariant 0051 : un doublon fusionné est toujours archivé.
    archivedAt: new Date('2026-01-01T00:00:00.000Z'),
  });

  // Compte désactivé : ses prospects restent « assignés » au global, mais
  // l'agent n'apparaît jamais comme destinataire actif.
  await insertContact({ businessName: 'Désactivé Sion', city: 'Sion', assignedTo: disabledId });

  const [alphaContact] = await db
    .select({ id: schema.contacts.id })
    .from(schema.contacts)
    .where(eq(schema.contacts.businessName, 'Alpha Lausanne 1'));
  await db.insert(schema.calls).values([
    {
      contactId: alphaContact.id,
      userId: alphaId,
      userName: 'Agent Alpha',
      result: 'pas_decroche',
      date: new Date('2026-11-01T09:00:00.000Z'),
    },
    {
      contactId: alphaContact.id,
      userId: alphaId,
      userName: 'Agent Alpha',
      result: 'a_rappeler',
      date: new Date('2026-11-05T10:30:00.000Z'),
    },
  ]);

  const mod: any = await import('../../server/index.js');
  app = mod.default ?? mod.app;
  adminToken = await login('admin-repartition@test.ch');
  alphaToken = await login('alpha@test.ch');
});

afterAll(async () => {
  await pg?.close();
});

describe('R2 — GET /api/admin/distribution', () => {
  it('est réservé à l’administration : un agent reçoit 403', async () => {
    const asAgent = await auth(
      request(app).get('/api/admin/distribution'),
      alphaToken,
    );
    expect(asAgent.status).toBe(403);

    const anonymous = await request(app).get('/api/admin/distribution');
    expect(anonymous.status).toBe(401);
  });

  it('renvoie des agrégats corrects, triés, sans PII de prospect', async () => {
    const res = await auth(request(app).get('/api/admin/distribution'));
    expect(res.status, JSON.stringify(res.body)).toBe(200);

    expect(res.body.totals).toMatchObject({
      unassigned: 2,
      assigned: 10,
      activeAgents: 2,
      activeAgentProspects: 9,
    });

    expect(res.body.agents.map((agent: any) => agent.name)).toEqual([
      'Agent Alpha',
      'Agent Bêta',
    ]);

    const alpha = res.body.agents[0];
    expect(alpha).toMatchObject({
      id: alphaId,
      name: 'Agent Alpha',
      email: 'alpha@test.ch',
      totalProspects: 7,
      cityCount: 6,
    });
    expect(alpha.topCities).toHaveLength(5);
    expect(alpha.topCities[0]).toEqual({ city: 'Lausanne', count: 2 });
    expect(alpha.cities).toHaveLength(6);
    expect(alpha.cities.find((city: any) => city.city === 'Lausanne')).toEqual({
      city: 'Lausanne',
      count: 2,
    });
    // Le prospect archivé ne doit pas compter.
    expect(alpha.cities.reduce((sum: number, city: any) => sum + city.count, 0)).toBe(7);
    expect(alpha.lastCallAt).toMatch(/^2026-11-05T10:30:00/);

    const beta = res.body.agents[1];
    expect(beta).toMatchObject({
      id: betaId,
      totalProspects: 2,
      cityCount: 1,
      lastCallAt: null,
    });
    expect(beta.cities).toEqual([{ city: 'Zurich', count: 2 }]);

    // Le compte désactivé n'est pas un destinataire actif.
    expect(
      res.body.agents.some((agent: any) => agent.name === 'Agent Désactivé'),
    ).toBe(false);

    // Aucune coordonnée de prospect ne sort : seules les clés attendues.
    expect(Object.keys(alpha).sort()).toEqual(
      ['cities', 'cityCount', 'email', 'id', 'lastCallAt', 'name', 'topCities', 'totalProspects'].sort(),
    );
    expect(JSON.stringify(res.body)).not.toContain('phone');
    expect(JSON.stringify(res.body)).not.toContain('businessName');
  });

  it('ne modifie aucune donnée : la lecture laisse les affectations intactes', async () => {
    const before = await db
      .select({ total: count() })
      .from(schema.contacts)
      .where(eq(schema.contacts.assignedTo, alphaId));

    await auth(request(app).get('/api/admin/distribution'));

    const after = await db
      .select({ total: count() })
      .from(schema.contacts)
      .where(eq(schema.contacts.assignedTo, alphaId));

    expect(after[0].total).toBe(before[0].total);
  });
});

/* ------------------------------------------------------------------ *
 * Écran SSR
 * ------------------------------------------------------------------ */

function render(element: React.ReactElement): string {
  return renderToStaticMarkup(
    React.createElement(MemoryRouter, null, element),
  );
}

function makeSnapshot(overrides: Partial<DistributionSnapshot> = {}): DistributionSnapshot {
  return {
    generatedAt: '2026-11-09T12:00:00.000Z',
    totals: {
      unassigned: 12,
      assigned: 34,
      activeAgents: 2,
      activeAgentProspects: 30,
    },
    agents: [
      {
        id: 1,
        name: 'Alice Martin',
        email: 'alice@test.ch',
        totalProspects: 20,
        cityCount: 3,
        topCities: [
          { city: 'Lausanne', count: 10 },
          { city: 'Genève', count: 7 },
        ],
        cities: [
          { city: 'Lausanne', count: 10 },
          { city: 'Genève', count: 7 },
          { city: 'Nyon', count: 3 },
        ],
        lastCallAt: '2026-11-05T10:30:00.000Z',
      },
      {
        id: 2,
        name: 'Bruno Favre',
        email: 'bruno@test.ch',
        totalProspects: 10,
        cityCount: 1,
        topCities: [{ city: 'Zurich', count: 10 }],
        cities: [{ city: 'Zurich', count: 10 }],
        lastCallAt: null,
      },
    ],
    ...overrides,
  };
}

const baseViewProps = {
  loading: false,
  error: null,
  search: '',
  onSearchChange: () => undefined,
  onRetry: () => undefined,
  selectedAgentId: null,
  onOpenAgent: () => undefined,
  onCloseAgent: () => undefined,
};

const renderView = (overrides: Record<string, unknown> = {}) =>
  render(
    React.createElement(AdminDistributionView, {
      ...baseViewProps,
      snapshot: makeSnapshot(),
      ...overrides,
    }),
  );

describe('R2 — écran Répartition (SSR)', () => {
  it('affiche le titre, les totaux, le tableau desktop et les cartes mobiles', () => {
    const html = renderView();

    expect(html).toContain('Répartition');
    expect(html).toContain('Non assignés');
    expect(html).toMatch(/>12\s*</);
    expect(html).toContain('Assignés');
    expect(html).toMatch(/>34\s*</);
    expect(html).toContain('Agents actifs');
    expect(html).toContain('Alice Martin');
    expect(html).toContain('alice@test.ch');
    expect(html).toContain('Lausanne');
    expect(html).toContain('Voir les villes de Alice Martin');
    expect(html).toContain('data-testid="distribution-table"');
    expect(html).toContain('data-testid="distribution-mobile-cards"');
    expect(html).toContain('id="distribution-search"');
  });

  it('ouvre le tiroir avec la liste complète des villes de l’agent', () => {
    const html = renderView({ selectedAgentId: 1 });

    expect(html).toContain('Villes de Alice Martin');
    expect(html).toContain('Répartition par ville');
    expect(html).toContain('Lausanne');
    expect(html).toContain('Genève');
    expect(html).toContain('Nyon');
    expect(html).toContain('Dernier appel');
  });

  it('affiche un skeleton au premier chargement', () => {
    const html = renderView({ snapshot: null, loading: true });

    expect(html).toContain('data-testid="distribution-skeleton"');
    expect(html).toContain('aria-busy="true"');
    expect(html).not.toContain('Aucun agent actif');
  });

  it('affiche une erreur avec Réessayer, jamais des zéros', () => {
    const html = renderView({
      snapshot: null,
      loading: false,
      error: 'API indisponible',
    });

    expect(html).toContain('role="alert"');
    expect(html).toContain('Impossible de charger la répartition');
    expect(html).toContain('API indisponible');
    expect(html).toContain('Réessayer');
    expect(html).not.toContain('Non assignés');
  });

  it('affiche un état vide quand aucun agent actif n’existe', () => {
    const html = renderView({
      snapshot: makeSnapshot({
        totals: { unassigned: 0, assigned: 0, activeAgents: 0, activeAgentProspects: 0 },
        agents: [],
      }),
    });

    expect(html).toContain('Aucun agent actif');
  });

  it('filtre les agents par nom ou e-mail, et signale l’absence de résultat', () => {
    const agents = makeSnapshot().agents;
    expect(filterDistributionAgents(agents, 'alice')).toHaveLength(1);
    expect(filterDistributionAgents(agents, 'BRUNO@TEST')).toHaveLength(1);
    expect(filterDistributionAgents(agents, 'zzz')).toHaveLength(0);

    const html = renderView({ search: 'zzz' });
    expect(html).toContain('Aucun agent ne correspond');
  });

  it('traduit une erreur 403 sans exposer de détail technique', () => {
    expect(
      distributionErrorMessage(new ApiError(403, 'Accès refusé', { error: 'Accès refusé' })),
    ).toBe('Cette répartition est réservée à l’administration.');
  });
});

describe('R2 — route et navigation admin', () => {
  it('déclare la route /admin/repartition avec la garde admin', () => {
    const route = adminRoutes.find((candidate) => candidate.path === ADMIN_DISTRIBUTION_PATH);
    expect(route, `la route ${ADMIN_DISTRIBUTION_PATH} doit être déclarée`).toBeTruthy();
    expect(route?.admin).toBe(true);
    expect(route?.agentOnly).toBeFalsy();
    expect(route?.manager).toBeFalsy();
    expect(route?.coachingEditor).toBeFalsy();
  });

  it('ajoute une seule entrée « Répartition » dans la section Piloter', () => {
    const entries = NAV_MATRIX.filter(
      (entry) => entry.to.split('?')[0] === ADMIN_DISTRIBUTION_PATH,
    );
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      key: 'admin-distribution',
      role: 'admin',
      section: 'Piloter',
      to: ADMIN_DISTRIBUTION_PATH,
      label: 'Répartition',
    });
    expect(pageTitleForPath(ADMIN_DISTRIBUTION_PATH)).toBe('Répartition');

    for (const role of ['agent', 'manager'] as const) {
      expect(
        navigationForRole({ role }).some(
          (entry) => entry.to.split('?')[0] === ADMIN_DISTRIBUTION_PATH,
        ),
        `le rôle ${role} ne doit jamais voir la répartition`,
      ).toBe(false);
    }
  });
});
