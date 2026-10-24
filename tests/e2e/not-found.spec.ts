import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import React from 'react';
import { MemoryRouter } from 'react-router-dom';
import { renderToStaticMarkup } from 'react-dom/server';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import { hashPassword } from '../../server/utils/password.js';
import { AppRoutes } from '../../src/routes';
import { NotFoundView } from '../../src/pages/NotFoundPage';

/**
 * V1-A — URL INCONNUE : 404 RÉELLE, PAR RÔLE.
 *
 * Le harnais E2E du projet n'ouvre pas de navigateur : on exerce l'Express réel
 * sur PGlite (aucune route connue ne répond 200 à une URL inconnue), puis on
 * rend les composants avec `renderToStaticMarkup`. Pour le routage lui-même,
 * `AppRoutes` est monté sous `MemoryRouter` avec une session simulée : la route
 * `*` doit afficher la 404, pas remplacer l'URL par l'accueil.
 */

const state = vi.hoisted(() => ({
  db: undefined as any,
  auth: {
    status: 'authenticated' as 'loading' | 'anonymous' | 'authenticated',
    user: null as null | { id: number; name: string; role: string },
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
    pool: { end: vi.fn(), on: vi.fn(), query: vi.fn(), connect: vi.fn() },
    default: lazyDb,
  };
});

// Le contexte d'authentification est simulé : on ne teste pas ici le bootstrap
// `/auth/me` (couvert par tests/auth), mais la décision de la garde et de la 404.
vi.mock('../../src/lib/auth.js', () => ({
  AuthProvider: ({ children }: { children: React.ReactNode }) => React.createElement(React.Fragment, null, children),
  useAuth: () => ({
    user: state.auth.user,
    status: state.auth.status,
    role: state.auth.user?.role ?? null,
    isAdmin: state.auth.user?.role === 'admin',
  }),
}));

// Le Layout réel monte la sidebar, la cloche et motion (non rendables en SSR
// node) : on le remplace par un passe-plat. La 404 elle-même reste la vraie.
vi.mock('../../src/components/layout/Layout.js', () => ({
  Layout: ({ children }: { children: React.ReactNode }) => React.createElement('div', null, children),
}));

const PASSWORD = 'not-found-password';

let app: any;
let pg: PGlite;
let agentToken = '';
let managerToken = '';
let adminToken = '';

async function insertUser(name: string, email: string, role: string): Promise<number> {
  const [row] = await state.db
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

  await insertUser('Agent 404', 'agent-404@test.ch', 'agent');
  await insertUser('Manager 404', 'manager-404@test.ch', 'manager');
  await insertUser('Admin 404', 'admin-404@test.ch', 'admin');

  const mod: any = await import('../../server/index.js');
  app = mod.default ?? mod.app;

  agentToken = await login('agent-404@test.ch');
  managerToken = await login('manager-404@test.ch');
  adminToken = await login('admin-404@test.ch');
  // 180 s : PGlite + migrations + bcrypt dépassent largement 30 s sous charge
  // (plusieurs workers partagent la machine). Timeout LOCAL au fichier : le
  // global de `vitest.e2e.config.ts` reste partagé par les autres specs.
}, 180_000);

afterAll(async () => {
  await pg?.close();
});

describe('serveur — une URL inconnue reste une 404, jamais un 200 déguisé', () => {
  it('un visiteur anonyme reçoit 401 sur /api, sans indice sur l’existence de la route', async () => {
    // `globalApiAuth` protège TOUT /api avant le 404 : un endpoint inexistant
    // et un endpoint réservé ont la même réponse, donc aucune énumération.
    const unknown = await request(app).get('/api/cette-route-nexiste-pas');
    const known = await request(app).get('/api/auth/users');
    expect(unknown.status).toBe(401);
    expect(known.status).toBe(401);
    expect(unknown.body.error).toBeTruthy();
  });

  it('répond 404 pour chaque rôle authentifié (aucune fuite, aucune redirection)', async () => {
    for (const token of [agentToken, managerToken, adminToken]) {
      const res = await request(app)
        .get('/api/cette-route-nexiste-pas?x=1')
        .set('Authorization', `Bearer ${token}`);
      expect(res.status).toBe(404);
      expect(res.headers['content-type']).toContain('application/json');
      expect(res.body.error).toBeTruthy();
      // Un 200 (page d'accueil déguisée) ou un 3xx (redirect) serait le bug.
      expect(res.headers.location).toBeUndefined();
    }
  });

  it('la 404 ne révèle pas la route voisine réellement existante', async () => {
    const res = await request(app)
      .get('/api/auth/me-inexistant')
      .set('Authorization', `Bearer ${agentToken}`);
    expect(res.status).toBe(404);
    expect(JSON.stringify(res.body)).not.toContain('token');
  });
});

describe('interface — la 404 est AFFICHÉE, avec la route demandée', () => {
  const requested = '/une/adresse/inconnue?x=1';

  it('affiche l’adresse et un retour adapté au rôle', () => {
    const cases: Array<[string, string]> = [
      ['agent', '/today'],
      ['manager', '/manager'],
      ['admin', '/admin/pilotage'],
    ];

    for (const [role, homePath] of cases) {
      const html = renderToStaticMarkup(
        React.createElement(MemoryRouter, null,
          React.createElement(NotFoundView, {
            requestedPath: requested,
            homePath,
            homeLabel: 'Retour',
            roleLabel: role,
          })),
      );

      expect(html).toContain('Page introuvable');
      expect(html).toContain(requested);
      expect(html).toContain(`href="${homePath}"`);
      expect(html).toContain('Erreur 404');
    }
  });

  it('AppRoutes (*) affiche la 404 pour un agent — et ne redirige pas vers /', () => {
    state.auth.status = 'authenticated';
    state.auth.user = { id: 1, name: 'Agent 404', role: 'agent' };

    const html = renderToStaticMarkup(
      React.createElement(MemoryRouter, { initialEntries: [requested] },
        React.createElement(AppRoutes)),
    );

    expect(html).toContain('Page introuvable');
    expect(html).toContain(requested);
    // Destination agent : /today, jamais l'accueil administrateur.
    expect(html).toContain('href="/today"');
    expect(html).not.toContain('href="/admin/live"');
  });

  it('AppRoutes (*) affiche la 404 pour un admin et propose le Pilotage', () => {
    state.auth.user = { id: 2, name: 'Admin 404', role: 'admin' };
    const html = renderToStaticMarkup(
      React.createElement(MemoryRouter, { initialEntries: ['/nope'] },
        React.createElement(AppRoutes)),
    );
    expect(html).toContain('Page introuvable');
    expect(html).toContain('href="/admin/pilotage"');
  });

  it('un visiteur anonyme n’obtient pas la 404 : la garde l’envoie vers /login', () => {
    state.auth.status = 'anonymous';
    state.auth.user = null;

    const html = renderToStaticMarkup(
      React.createElement(MemoryRouter, { initialEntries: ['/nope'] },
        React.createElement(AppRoutes)),
    );

    // `<Navigate>` ne produit aucun balisage : l'essentiel est qu'aucune page
    // protégée (ni la 404) ne fuite avant authentification.
    expect(html).not.toContain('Page introuvable');
  });
});
