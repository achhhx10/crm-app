import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import { hashPassword } from '../../server/utils/password.js';

/**
 * F0.2 — accès aux routes d'identité et isolation des données.
 *
 * On exerce l'application Express RÉELLE (server/index.ts) contre un
 * PostgreSQL embarqué (PGlite) : mêmes middlewares, mêmes routeurs, même
 * couche de politiques que la production. Aucune connexion réseau, aucune
 * base de production.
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

let app: any;
let pg: PGlite;
let db: any;

const PASSWORD = 'correct-horse-battery';
let adminToken = '';
let agentAToken = '';
let agentBToken = '';
let agentCToken = '';
let agentAId = 0;
let agentBId = 0;
let agentCId = 0;
let adminId = 0;
let contactOfBId = 0;

async function login(email: string, password = PASSWORD): Promise<string> {
  const res = await request(app).post('/api/auth/login').send({ email, password });
  expect(res.status, `login ${email}: ${JSON.stringify(res.body)}`).toBe(200);
  return res.body.token;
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

  const hash = await hashPassword(PASSWORD);
  const [admin] = await db
    .insert(schema.users)
    .values([
      { name: 'Admin', email: 'admin@f02.test', password: hash, role: 'admin' },
    ])
    .returning();
  const agents = await db
    .insert(schema.users)
    .values([
      { name: 'Agent A', email: 'agent.a@f02.test', password: hash, role: 'agent' },
      { name: 'Agent B', email: 'agent.b@f02.test', password: hash, role: 'agent' },
      { name: 'Agent C', email: 'agent.c@f02.test', password: hash, role: 'agent' },
    ])
    .returning();

  adminId = admin.id;
  [agentAId, agentBId, agentCId] = agents.map((row: any) => row.id);

  const [team] = await db.insert(schema.teams).values({ name: 'Équipe Neuchâtel' }).returning();
  await db.update(schema.users).set({ teamId: team.id }).where(eq(schema.users.id, agentAId));
  await db.update(schema.users).set({ teamId: team.id }).where(eq(schema.users.id, agentBId));
  await db.insert(schema.teamMembers).values([
    { teamId: team.id, userId: agentAId, roleInTeam: 'agent' },
    { teamId: team.id, userId: agentBId, roleInTeam: 'agent' },
  ]);

  const [contact] = await db
    .insert(schema.contacts)
    .values({ businessName: 'Boulangerie de B', assignedTo: agentBId })
    .returning();
  contactOfBId = contact.id;

  // Application réelle, base de test injectée par le mock ci-dessus.
  const mod: any = await import('../../server/index.js');
  app = mod.default ?? mod.app;

  adminToken = await login('admin@f02.test');
  agentAToken = await login('agent.a@f02.test');
  agentBToken = await login('agent.b@f02.test');
  agentCToken = await login('agent.c@f02.test');
});

afterAll(async () => {
  await pg?.close();
});

describe('F0.2 — agents vs admin', () => {
  it('un agent ne peut pas lister les utilisateurs', async () => {
    const res = await request(app)
      .get('/api/auth/users')
      .set('Authorization', `Bearer ${agentAToken}`);

    expect(res.status).toBe(403);
    expect(res.body.error).toBe('Accès interdit');
  });

  it('un agent ne peut pas administrer les équipes, un admin peut', async () => {
    const forbiddenList = await request(app)
      .get('/api/auth/teams')
      .set('Authorization', `Bearer ${agentAToken}`);
    expect(forbiddenList.status).toBe(403);

    const forbiddenCreate = await request(app)
      .post('/api/auth/teams')
      .set('Authorization', `Bearer ${agentAToken}`)
      .send({ name: 'Équipe de l’intrus' });
    expect(forbiddenCreate.status).toBe(403);

    const created = await request(app)
      .post('/api/auth/teams')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Équipe Lausanne' });
    expect(created.status).toBe(201);
    expect(created.body.name).toBe('Équipe Lausanne');

    const added = await request(app)
      .post(`/api/auth/teams/${created.body.id}/members`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ userId: agentCId, roleInTeam: 'agent' });
    expect(added.status).toBe(201);

    const list = await request(app)
      .get('/api/auth/teams')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(list.status).toBe(200);
    const lausanne = list.body.find((t: any) => t.id === created.body.id);
    expect(lausanne.members.map((m: any) => m.userId)).toContain(agentCId);

    const renamed = await request(app)
      .put(`/api/auth/teams/${created.body.id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Équipe Lausanne-Renens' });
    expect(renamed.status).toBe(200);

    const forbiddenDelete = await request(app)
      .delete(`/api/auth/teams/${created.body.id}`)
      .set('Authorization', `Bearer ${agentAToken}`);
    expect(forbiddenDelete.status).toBe(403);

    const removedMember = await request(app)
      .delete(`/api/auth/teams/${created.body.id}/members/${agentCId}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(removedMember.status).toBe(200);

    const deleted = await request(app)
      .delete(`/api/auth/teams/${created.body.id}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(deleted.status).toBe(200);
  });

  it('un agent ne peut pas créer ni modifier des comptes', async () => {
    const create = await request(app)
      .post('/api/auth/register')
      .set('Authorization', `Bearer ${agentAToken}`)
      .send({ name: 'Intrus', email: 'intrus@f02.test', password: 'motdepasse123', role: 'admin' });
    expect(create.status).toBe(403);

    const updateOther = await request(app)
      .put(`/api/auth/users/${agentBId}`)
      .set('Authorization', `Bearer ${agentAToken}`)
      .send({ name: 'Renommé par un pair' });
    expect(updateOther.status).toBe(403);

    const disableAdmin = await request(app)
      .post(`/api/auth/users/${adminId}/disable`)
      .set('Authorization', `Bearer ${agentAToken}`);
    expect(disableAdmin.status).toBe(403);

    const stillB = await db.select().from(schema.users).where(eq(schema.users.id, agentBId));
    expect(stillB[0].name).toBe('Agent B');
  });

  it('un agent ne peut pas lire le contact d’un autre agent (404, pas 403)', async () => {
    const forbidden = await request(app)
      .get(`/api/contacts/${contactOfBId}`)
      .set('Authorization', `Bearer ${agentAToken}`);
    // P1.5 : 404 et non 403 — un 403 confirmerait l'existence de la fiche et
    // permettrait d'énumérer le portefeuille d'un pair.
    expect(forbidden.status).toBe(404);

    const owner = await request(app)
      .get(`/api/contacts/${contactOfBId}`)
      .set('Authorization', `Bearer ${agentBToken}`);
    expect(owner.status).toBe(200);
    expect(owner.body.businessName).toBe('Boulangerie de B');

    const admin = await request(app)
      .get(`/api/contacts/${contactOfBId}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(admin.status).toBe(200);
  });

  it('un agent peut modifier ses propres données mais pas celles d’un autre', async () => {
    const self = await request(app)
      .put('/api/auth/me')
      .set('Authorization', `Bearer ${agentAToken}`)
      .send({ name: 'Agent A (moi)' });
    expect(self.status).toBe(200);
    expect(self.body.name).toBe('Agent A (moi)');

    const other = await request(app)
      .put(`/api/auth/users/${agentBId}`)
      .set('Authorization', `Bearer ${agentAToken}`)
      .send({ name: 'Pas moi' });
    expect(other.status).toBe(403);
  });

  it('un admin peut lister et administrer les comptes', async () => {
    const list = await request(app)
      .get('/api/auth/users')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(list.status).toBe(200);
    expect(list.body.map((u: any) => u.email)).toEqual(
      expect.arrayContaining(['admin@f02.test', 'agent.a@f02.test', 'agent.b@f02.test']),
    );

    const promote = await request(app)
      .put(`/api/auth/users/${agentCId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ role: 'admin' });
    expect(promote.status).toBe(200);
    expect(promote.body.role).toBe('admin');

    const demote = await request(app)
      .put(`/api/auth/users/${agentCId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ role: 'agent' });
    expect(demote.status).toBe(200);
    expect(demote.body.role).toBe('agent');

    // Alias de compatibilité : le front actuel envoie encore « demarcheur ».
    const alias = await request(app)
      .put(`/api/auth/users/${agentCId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ role: 'demarcheur' });
    expect(alias.status).toBe(200);
    expect(alias.body.role).toBe('agent');
  });

  it('un admin peut réinitialiser un mot de passe ; les sessions du compte tombent', async () => {
    const reset = await request(app)
      .post(`/api/auth/users/${agentCId}/reset-password`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({});
    expect(reset.status).toBe(200);
    expect(typeof reset.body.temporaryPassword).toBe('string');
    expect(reset.body.temporaryPassword.length).toBeGreaterThanOrEqual(8);

    const oldSession = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${agentCToken}`);
    expect(oldSession.status).toBe(401);

    const fresh = await request(app)
      .post('/api/auth/login')
      .send({ email: 'agent.c@f02.test', password: reset.body.temporaryPassword });
    expect(fresh.status).toBe(200);
    expect(fresh.body.token).toBeTruthy();
  });

  it('un admin peut révoquer les sessions d’un compte', async () => {
    const revoked = await request(app)
      .post(`/api/auth/users/${agentBId}/revoke-sessions`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(revoked.status).toBe(200);

    const denied = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${agentBToken}`);
    expect(denied.status).toBe(401);
  });

  it('un agent ne peut ni réinitialiser ni révoquer les sessions d’un autre', async () => {
    const reset = await request(app)
      .post(`/api/auth/users/${agentBId}/reset-password`)
      .set('Authorization', `Bearer ${agentAToken}`)
      .send({});
    expect(reset.status).toBe(403);

    const revoke = await request(app)
      .post(`/api/auth/users/${agentBId}/revoke-sessions`)
      .set('Authorization', `Bearer ${agentAToken}`);
    expect(revoke.status).toBe(403);
  });

  it('le modèle équipes est persisté (teams, team_members, users.team_id)', async () => {
    const teams = await db.select().from(schema.teams);
    expect(teams).toHaveLength(1);

    const members = await db.select().from(schema.teamMembers);
    expect(members.map((m: any) => m.userId).sort()).toEqual([agentAId, agentBId].sort());
    expect(members.every((m: any) => m.roleInTeam === 'agent')).toBe(true);

    const a = await db.select().from(schema.users).where(eq(schema.users.id, agentAId));
    expect(a[0].teamId).toBe(teams[0].id);
  });
});
