import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import { hashPassword } from '../../server/utils/password.js';

/**
 * F0.4 — contrat consommé par le frontend.
 *
 * Ces tests exercent l'application Express RÉELLE contre un PostgreSQL
 * embarqué (PGlite) : aucun réseau, aucune base de production. Ils figent ce
 * que `src/lib/api.ts` et `src/pages/UsersPage.tsx` attendent :
 *   - login / me renvoient un rôle CANONIQUE (`admin` | `agent`) et `teamId` ;
 *   - `/auth/users` expose `teamId`, `role` canonique et `prospectsActifs` ;
 *   - les équipes (CRUD + membres) sont admin-only ;
 *   - `reset-password` renvoie le mot de passe temporaire UNE fois et révoque
 *     les jetons déjà émis ;
 *   - `revoke-sessions` coupe les jetons sans changer le mot de passe.
 *
 * Ce fichier est un `.spec.ts` : il n'est pas dans l'`include` de
 * `vitest.config.ts` (motif `tests/` + `**` + `/*.test.ts`) et ne s'exécute
 * donc pas avec `npm test`. Pour le lancer, fournir une configuration Vitest
 * dédiée dont l'include couvre `tests/e2e/**` + `/*.spec.ts` :
 *
 *   npx vitest run --config vitest.e2e.config.ts
 *
 * La configuration reprend celle de `vitest.config.ts` (environment node,
 * setup `tests/setup/env.ts`, pool forks singleFork) en changeant l'include.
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

const ADMIN_EMAIL = 'admin@f04.test';
const AGENT_EMAIL = 'agent@f04.test';
const INITIAL_PASSWORD = 'correct-horse-battery';

let app: any;
let pg: PGlite;
let db: any;

let adminToken = '';
let agentId = 0;
let teamId = 0;
/** Le mot de passe de l'agent change après la réinitialisation admin. */
let agentPassword = INITIAL_PASSWORD;

async function login(email: string, password: string) {
  return request(app).post('/api/auth/login').send({ email, password });
}

async function me(token: string) {
  return request(app).get('/api/auth/me').set('Authorization', `Bearer ${token}`);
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

  const hash = await hashPassword(INITIAL_PASSWORD);
  await db.insert(schema.users).values({
    name: 'Admin F0.4',
    email: ADMIN_EMAIL,
    password: hash,
    role: 'admin',
  });

  const [team] = await db.insert(schema.teams).values({ name: 'Équipe Neuchâtel' }).returning();
  teamId = team.id;

  const [agent] = await db
    .insert(schema.users)
    .values({
      name: 'Agent F0.4',
      email: AGENT_EMAIL,
      password: hash,
      role: 'agent',
      teamId,
    })
    .returning();
  agentId = agent.id;

  await db.insert(schema.teamMembers).values({ teamId, userId: agentId, roleInTeam: 'agent' });

  const mod: any = await import('../../server/index.js');
  app = mod.default ?? mod.app;

  const adminLogin = await login(ADMIN_EMAIL, INITIAL_PASSWORD);
  expect(adminLogin.status, JSON.stringify(adminLogin.body)).toBe(200);
  adminToken = adminLogin.body.token;
});

afterAll(async () => {
  await pg?.close();
});

describe('F0.4 — login et /me renvoient le rôle canonique et teamId', () => {
  it('login agent : role=agent, teamId renseigné, aucun demarcheur', async () => {
    const res = await login(AGENT_EMAIL, INITIAL_PASSWORD);
    expect(res.status).toBe(200);
    expect(res.body.token).toBeTruthy();
    expect(res.body.user).toMatchObject({
      id: agentId,
      email: AGENT_EMAIL,
      role: 'agent',
      teamId,
    });
    expect(JSON.stringify(res.body)).not.toContain('demarcheur');
    expect(res.body.user).not.toHaveProperty('password');
  });

  it('me agent : même contrat canonique', async () => {
    const session = await login(AGENT_EMAIL, INITIAL_PASSWORD);
    const res = await me(session.body.token);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id: agentId, role: 'agent', teamId });
  });

  it('un mauvais mot de passe répond 401 avec un message exploitable par LoginPage', async () => {
    const res = await login(AGENT_EMAIL, 'mauvais-mot-de-passe');
    expect(res.status).toBe(401);
    expect(res.body.error).toBe('Email ou mot de passe incorrect');
  });
});

describe('F0.4 — /auth/users expose équipe et rôle Admin/Agent', () => {
  it('l’admin voit teamId, role canonique et prospectsActifs', async () => {
    const res = await request(app)
      .get('/api/auth/users')
      .set('Authorization', `Bearer ${adminToken}`);

    expect(res.status).toBe(200);
    const agent = res.body.find((u: any) => u.id === agentId);
    expect(agent).toMatchObject({ role: 'agent', teamId });
    expect(agent.disabledAt).toBeNull();
    expect(typeof agent.prospectsActifs).toBe('number');
    expect(JSON.stringify(res.body)).not.toContain('demarcheur');
  });

  it('un agent ne peut pas lister les comptes (AdminRoute côté API)', async () => {
    const session = await login(AGENT_EMAIL, INITIAL_PASSWORD);
    const res = await request(app)
      .get('/api/auth/users')
      .set('Authorization', `Bearer ${session.body.token}`);
    expect(res.status).toBe(403);
  });
});

describe('F0.4 — équipes admin-only', () => {
  it('liste les équipes avec leurs membres', async () => {
    const res = await request(app)
      .get('/api/auth/teams')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(res.status).toBe(200);
    const team = res.body.find((t: any) => t.id === teamId);
    expect(team.name).toBe('Équipe Neuchâtel');
    expect(team.members.map((m: any) => m.userId)).toContain(agentId);
  });

  it('CRUD équipe + ajout/retrait de membre', async () => {
    const created = await request(app)
      .post('/api/auth/teams')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Équipe Lausanne' });
    expect(created.status).toBe(201);
    const newTeamId = created.body.id;

    const renamed = await request(app)
      .put(`/api/auth/teams/${newTeamId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Équipe Lausanne-Renens' });
    expect(renamed.status).toBe(200);
    expect(renamed.body.name).toBe('Équipe Lausanne-Renens');

    const added = await request(app)
      .post(`/api/auth/teams/${newTeamId}/members`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ userId: agentId, roleInTeam: 'agent' });
    expect(added.status).toBe(201);

    const removed = await request(app)
      .delete(`/api/auth/teams/${newTeamId}/members/${agentId}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(removed.status).toBe(200);

    const deleted = await request(app)
      .delete(`/api/auth/teams/${newTeamId}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(deleted.status).toBe(200);

    // Le retrait de membre ne doit pas avoir touché l'équipe principale
    // (l'ajout à une AUTRE équipe ne réécrit pas users.team_id).
    const meRes = await me((await login(AGENT_EMAIL, INITIAL_PASSWORD)).body.token);
    expect(meRes.body.teamId).toBe(teamId);
  });

  it('un agent ne peut ni créer ni supprimer une équipe', async () => {
    const session = await login(AGENT_EMAIL, INITIAL_PASSWORD);
    const token = session.body.token;

    const create = await request(app)
      .post('/api/auth/teams')
      .set('Authorization', `Bearer ${token}`)
      .send({ name: 'Équipe interdite' });
    expect(create.status).toBe(403);

    const remove = await request(app)
      .delete(`/api/auth/teams/${teamId}`)
      .set('Authorization', `Bearer ${token}`);
    expect(remove.status).toBe(403);
  });
});

describe('F0.4 — réinitialisation admin : mot de passe temporaire affiché une fois', () => {
  it('renvoie temporaryPassword, révoque les jetons et permet de se reconnecter', async () => {
    const session = await login(AGENT_EMAIL, agentPassword);
    expect(session.status).toBe(200);
    const oldToken = session.body.token;
    expect((await me(oldToken)).status).toBe(200);

    const reset = await request(app)
      .post(`/api/auth/users/${agentId}/reset-password`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({});
    expect(reset.status).toBe(200);
    expect(reset.body).toMatchObject({ success: true, userId: agentId, email: AGENT_EMAIL });
    expect(typeof reset.body.temporaryPassword).toBe('string');
    expect(reset.body.temporaryPassword.length).toBeGreaterThanOrEqual(8);

    // Le champ n'est renvoyé QUE par cette réponse : un GET /users ne le contient pas.
    const listed = await request(app)
      .get('/api/auth/users')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(JSON.stringify(listed.body)).not.toContain(reset.body.temporaryPassword);

    // Toutes les sessions existantes tombent immédiatement.
    expect((await me(oldToken)).status).toBe(401);

    // L'ancien mot de passe ne fonctionne plus, le temporaire oui.
    expect((await login(AGENT_EMAIL, agentPassword)).status).toBe(401);
    const fresh = await login(AGENT_EMAIL, reset.body.temporaryPassword);
    expect(fresh.status).toBe(200);
    expect(fresh.body.user.role).toBe('agent');

    agentPassword = reset.body.temporaryPassword;
  });

  it('une seconde réinitialisation génère un autre temporaire et invalide le précédent', async () => {
    const first = agentPassword;
    const firstSession = await login(AGENT_EMAIL, first);
    expect(firstSession.status).toBe(200);

    const reset = await request(app)
      .post(`/api/auth/users/${agentId}/reset-password`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({});
    expect(reset.status).toBe(200);
    expect(reset.body.temporaryPassword).toBeTruthy();
    expect(reset.body.temporaryPassword).not.toBe(first);

    expect((await me(firstSession.body.token)).status).toBe(401);
    expect((await login(AGENT_EMAIL, first)).status).toBe(401);

    agentPassword = reset.body.temporaryPassword;
    expect((await login(AGENT_EMAIL, agentPassword)).status).toBe(200);
  });
});

describe('F0.4 — révocation explicite des sessions', () => {
  it('coupe les jetons sans changer le mot de passe', async () => {
    const session = await login(AGENT_EMAIL, agentPassword);
    expect(session.status).toBe(200);
    const token = session.body.token;

    const revoke = await request(app)
      .post(`/api/auth/users/${agentId}/revoke-sessions`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(revoke.status).toBe(200);
    expect(revoke.body).toMatchObject({ success: true, userId: agentId, sessionsRevoked: true });

    expect((await me(token)).status).toBe(401);

    // Le mot de passe n'a pas changé : reconnexion possible à l'identique.
    const again = await login(AGENT_EMAIL, agentPassword);
    expect(again.status).toBe(200);
    expect((await me(again.body.token)).status).toBe(200);
  });
});
