import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { and, eq, inArray } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import { hashPassword } from '../../server/utils/password.js';

/**
 * A1 — audit des créations de compte et des changements sensibles.
 *
 * Le trou de conformité corrigé ici est précis : `POST /api/auth/register`
 * créait un utilisateur sans écrire dans `audit_log`. Les tests exercent
 * l'application Express réelle contre un PostgreSQL embarqué (PGlite), avec
 * les mêmes migrations et les mêmes middlewares qu'en production.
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
let adminToken = '';
let agentToken = '';
let adminId = 0;
let agentId = 0;
let departmentId = 0;

const PASSWORD = 'audit-password-123';
const BCRYPT_HASH = /\$2[aby]\$\d{2}\$/;

async function login(email: string, password = PASSWORD): Promise<string> {
  const res = await request(app).post('/api/auth/login').send({ email, password });
  expect(res.status, `login ${email}: ${JSON.stringify(res.body)}`).toBe(200);
  return res.body.token;
}

async function auditsForUser(userId: number) {
  return db.select().from(schema.auditLog)
    .where(and(eq(schema.auditLog.entity, 'user'), eq(schema.auditLog.entityId, userId)))
    .orderBy(schema.auditLog.id);
}

/**
 * La désactivation/réactivation historique écrit `entity = 'users'` (contrat
 * existant) ; la création et la mise à jour A1 écrivent `entity = 'user'`.
 * Ce helper réunit les deux pour vérifier la trace sans renommer l'historique.
 */
async function allAuditsForUser(userId: number) {
  return db.select().from(schema.auditLog)
    .where(and(
      inArray(schema.auditLog.entity, ['user', 'users']),
      eq(schema.auditLog.entityId, userId),
    ))
    .orderBy(schema.auditLog.id);
}

async function createUserThroughApi(overrides: Record<string, unknown> = {}) {
  const email = overrides.email ?? `compte-${Date.now()}-${Math.random().toString(16).slice(2)}@audit.test`;
  const res = await request(app)
    .post('/api/auth/register')
    .set('Authorization', `Bearer ${adminToken}`)
    .send({
      name: 'Compte audit',
      email,
      password: 'motdepasse-solide',
      role: 'agent',
      country: 'CH',
      ...overrides,
    });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body as { id: number; email: string; role: string };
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
    .values({ name: 'Admin audit', email: 'admin@audit.test', password: hash, role: 'admin' })
    .returning();
  const [agent] = await db
    .insert(schema.users)
    .values({ name: 'Agent audit', email: 'agent@audit.test', password: hash, role: 'agent' })
    .returning();
  adminId = admin.id;
  agentId = agent.id;

  const [department] = await db
    .insert(schema.departments)
    .values({ name: 'Département audit' })
    .returning();
  departmentId = department.id;

  const mod: any = await import('../../server/index.js');
  app = mod.default ?? mod.app;

  adminToken = await login('admin@audit.test');
  agentToken = await login('agent@audit.test');
});

afterAll(async () => {
  await pg?.close();
});

describe('A1 — création de compte auditée', () => {
  it('écrit exactement une ligne create avec l’admin acteur et les champs de gouvernance', async () => {
    const email = 'creation.auditee@audit.test';
    const res = await request(app)
      .post('/api/auth/register')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'Création auditée',
        email,
        password: 'motdepasse-solide',
        role: 'manager',
        departmentId,
        country: 'FR',
      });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.id).toBeGreaterThan(0);

    const rows = await auditsForUser(res.body.id);
    expect(rows).toHaveLength(1);

    const [entry] = rows;
    expect(entry.action).toBe('create');
    expect(entry.actorUserId).toBe(adminId);
    expect(entry.before).toBeNull();
    expect(entry.after).toEqual({
      email,
      role: 'manager',
      teamId: null,
      departmentId,
      country: 'FR',
    });
  });

  it('ne recopie jamais le mot de passe ni son hash dans le journal', async () => {
    const user = await createUserThroughApi({ email: 'sans.secret@audit.test' });
    const rows = await auditsForUser(user.id);
    expect(rows).toHaveLength(1);

    const serialized = JSON.stringify(rows[0]);
    expect(serialized).not.toContain('motdepasse-solide');
    expect(serialized).not.toContain('password');
    expect(serialized).not.toMatch(BCRYPT_HASH);
  });

  it('refuse un agent et n’écrit ni compte ni audit', async () => {
    const email = 'creation.interdite@audit.test';
    const res = await request(app)
      .post('/api/auth/register')
      .set('Authorization', `Bearer ${agentToken}`)
      .send({
        name: 'Intrus',
        email,
        password: 'motdepasse-solide',
        role: 'admin',
      });
    expect(res.status).toBe(403);

    const users = await db.select({ id: schema.users.id }).from(schema.users)
      .where(eq(schema.users.email, email));
    expect(users).toHaveLength(0);

    const audits = await db.select().from(schema.auditLog)
      .where(eq(schema.auditLog.entity, 'user'));
    expect(audits.some((entry: any) => entry.after?.email === email)).toBe(false);
  });
});

describe('A1 — changements sensibles auditée via PUT /auth/users/:id', () => {
  it('trace un changement de rôle et de département avec action update', async () => {
    const user = await createUserThroughApi({ email: 'role.a.auditer@audit.test', role: 'agent' });

    const update = await request(app)
      .put(`/api/auth/users/${user.id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ role: 'manager', departmentId });
    expect(update.status, JSON.stringify(update.body)).toBe(200);
    expect(update.body.role).toBe('manager');

    const rows = (await auditsForUser(user.id))
      .filter((entry: any) => entry.action === 'update');
    expect(rows).toHaveLength(1);

    const [entry] = rows;
    expect(entry.actorUserId).toBe(adminId);
    expect(entry.before).toEqual({
      role: 'agent',
      disabled: false,
      teamId: null,
      departmentId: null,
    });
    expect(entry.after).toEqual({
      role: 'manager',
      disabled: false,
      teamId: null,
      departmentId,
    });
    expect(JSON.stringify(entry)).not.toMatch(BCRYPT_HASH);
    expect(JSON.stringify(entry)).not.toContain('password');
  });

  it('n’écrit pas de ligne update quand seule une donnée non sensible change', async () => {
    const user = await createUserThroughApi({ email: 'renomme.sans.audit@audit.test' });

    const update = await request(app)
      .put(`/api/auth/users/${user.id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Nom modifié' });
    expect(update.status, JSON.stringify(update.body)).toBe(200);
    expect(update.body.name).toBe('Nom modifié');

    const updates = (await auditsForUser(user.id))
      .filter((entry: any) => entry.action === 'update');
    expect(updates).toHaveLength(0);
    // La création initiale reste la seule ligne : aucune lecture journalisée.
    expect(await auditsForUser(user.id)).toHaveLength(1);
  });

  it('trace la désactivation puis la réactivation avec les seuls champs sensibles', async () => {
    const user = await createUserThroughApi({ email: 'desactive.a.auditer@audit.test' });

    const disabled = await request(app)
      .post(`/api/auth/users/${user.id}/disable`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(disabled.status, JSON.stringify(disabled.body)).toBe(200);

    const enabled = await request(app)
      .post(`/api/auth/users/${user.id}/enable`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(enabled.status, JSON.stringify(enabled.body)).toBe(200);

    const rows = await allAuditsForUser(user.id);
    const disableEntry = rows.find((entry: any) => entry.action === 'disable');
    const enableEntry = rows.find((entry: any) => entry.action === 'enable');

    expect(disableEntry).toBeTruthy();
    expect(disableEntry.actorUserId).toBe(adminId);
    expect(disableEntry.before).toEqual({
      role: 'agent', disabled: false, teamId: null, departmentId: null,
    });
    expect(disableEntry.after).toEqual({
      role: 'agent', disabled: true, teamId: null, departmentId: null,
    });

    expect(enableEntry).toBeTruthy();
    expect(enableEntry.actorUserId).toBe(adminId);
    expect(enableEntry.before).toEqual({
      role: 'agent', disabled: true, teamId: null, departmentId: null,
    });
    expect(enableEntry.after).toEqual({
      role: 'agent', disabled: false, teamId: null, departmentId: null,
    });
  });
});
