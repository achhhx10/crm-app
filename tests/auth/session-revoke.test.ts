import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { and, eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import { comparePassword, hashPassword } from '../../server/utils/password.js';

/**
 * A — CHANGEMENT DE RÔLE / MOT DE PASSE = RÉVOCATION DES SESSIONS.
 *
 * `PUT /api/auth/users/:id` écrivait le rôle ou le mot de passe sans toucher à
 * `users.token_version`. Un JWT porte le rôle dans son claim : un admin
 * rétrogradé restait donc admin jusqu'à 7 jours, et un mot de passe changé par
 * un administrateur laissait l'ancien titulaire connecté. Ces tests figent le
 * contraire, sur l'application Express réelle et un PostgreSQL embarqué :
 *   - le jeton émis avant le changement répond 401 ;
 *   - le compteur n'est PAS incrémenté quand l'écriture ne change rien ;
 *   - les liens de réinitialisation encore en circulation sont invalidés ;
 *   - une ligne `user.session_revoked` est auditée.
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

const PASSWORD = 'initial-password-123';
const NEW_PASSWORD = 'changed-password-456';

let app: any;
let pg: PGlite;
let db: any;

let adminId = 0;
let secondAdminId = 0;
let promotedId = 0;
let passwordTargetId = 0;
let noopId = 0;

let adminToken = '';
let secondAdminToken = '';
let promotedToken = '';
let passwordTargetToken = '';
let noopToken = '';

async function insertUser(name: string, email: string, role: string): Promise<number> {
  const [row] = await db
    .insert(schema.users)
    .values({ name, email, password: await hashPassword(PASSWORD), role })
    .returning();
  return row.id as number;
}

async function login(email: string, password = PASSWORD): Promise<string> {
  const res = await request(app).post('/api/auth/login').send({ email, password });
  expect(res.status, `login ${email}: ${JSON.stringify(res.body)}`).toBe(200);
  return res.body.token;
}

async function me(token: string) {
  return request(app).get('/api/auth/me').set('Authorization', `Bearer ${token}`);
}

async function auditRows(userId: number, action: string) {
  return db
    .select()
    .from(schema.auditLog)
    .where(and(
      eq(schema.auditLog.entity, 'user'),
      eq(schema.auditLog.entityId, userId),
      eq(schema.auditLog.action, action),
    ))
    .orderBy(schema.auditLog.id);
}

async function storedUser(userId: number) {
  const [row] = await db
    .select({
      role: schema.users.role,
      password: schema.users.password,
      tokenVersion: schema.users.tokenVersion,
    })
    .from(schema.users)
    .where(eq(schema.users.id, userId));
  return row;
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

  adminId = await insertUser('Admin acteur', 'actor.admin@session-revoke.test', 'admin');
  secondAdminId = await insertUser('Admin cible', 'target.admin@session-revoke.test', 'admin');
  promotedId = await insertUser('Agent promu', 'promoted.agent@session-revoke.test', 'agent');
  passwordTargetId = await insertUser('Agent mot de passe', 'password.agent@session-revoke.test', 'agent');
  noopId = await insertUser('Agent inchangé', 'noop.agent@session-revoke.test', 'agent');

  const mod: any = await import('../../server/index.js');
  app = mod.default ?? mod.app;

  adminToken = await login('actor.admin@session-revoke.test');
  secondAdminToken = await login('target.admin@session-revoke.test');
  promotedToken = await login('promoted.agent@session-revoke.test');
  passwordTargetToken = await login('password.agent@session-revoke.test');
  noopToken = await login('noop.agent@session-revoke.test');
});

afterAll(async () => {
  await pg?.close();
});

describe('A — PUT /api/auth/users/:id : rôle', () => {
  it('une promotion coupe le jeton émis avant le changement et l’audite', async () => {
    expect((await me(promotedToken)).status).toBe(200);

    const promoted = await request(app)
      .put(`/api/auth/users/${promotedId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ role: 'admin' });
    expect(promoted.status, JSON.stringify(promoted.body)).toBe(200);
    expect(promoted.body.role).toBe('admin');

    const oldSession = await me(promotedToken);
    expect(oldSession.status).toBe(401);
    expect(oldSession.body.error).toContain('Session révoquée');

    const stored = await storedUser(promotedId);
    expect(stored.role).toBe('admin');
    expect(stored.tokenVersion).toBe(1);

    const audits = await auditRows(promotedId, 'session_revoked');
    expect(audits).toHaveLength(1);
    expect(audits[0].actorUserId).toBe(adminId);
    expect(audits[0].before).toEqual({ role: 'agent' });
    expect(audits[0].after).toMatchObject({ role: 'admin', trigger: 'role_change' });

    // Le titulaire peut se reconnecter : seule l'ancienne session est morte.
    const fresh = await login('promoted.agent@session-revoke.test');
    expect((await me(fresh)).status).toBe(200);
  });

  it('une rétrogradation d’admin ne laisse pas l’ancien jeton porter les droits admin', async () => {
    const before = await request(app)
      .get('/api/auth/users')
      .set('Authorization', `Bearer ${secondAdminToken}`);
    expect(before.status).toBe(200);

    const demoted = await request(app)
      .put(`/api/auth/users/${secondAdminId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ role: 'agent' });
    expect(demoted.status, JSON.stringify(demoted.body)).toBe(200);
    expect(demoted.body.role).toBe('agent');

    // Le jeton d'AVANT est refusé par le filet de révocation : sans incrément
    // de token_version, il continuerait de passer `requireRole('admin')`.
    const oldAdminRoute = await request(app)
      .get('/api/auth/users')
      .set('Authorization', `Bearer ${secondAdminToken}`);
    expect(oldAdminRoute.status).toBe(401);
    expect(oldAdminRoute.body.error).toContain('Session révoquée');

    const stored = await storedUser(secondAdminId);
    expect(stored.role).toBe('agent');
    expect(stored.tokenVersion).toBe(1);

    const audits = await auditRows(secondAdminId, 'session_revoked');
    expect(audits).toHaveLength(1);
    expect(audits[0].after).toMatchObject({ role: 'agent', trigger: 'role_change' });
  });

  it('un rôle identique (même via l’alias demarcheur) ne révoque rien', async () => {
    const sameRole = await request(app)
      .put(`/api/auth/users/${noopId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ role: 'agent' });
    expect(sameRole.status, JSON.stringify(sameRole.body)).toBe(200);

    const alias = await request(app)
      .put(`/api/auth/users/${noopId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ role: 'demarcheur' });
    expect(alias.status, JSON.stringify(alias.body)).toBe(200);
    expect(alias.body.role).toBe('agent');

    const stored = await storedUser(noopId);
    expect(stored.tokenVersion).toBe(0);
    expect((await me(noopToken)).status).toBe(200);
    expect(await auditRows(noopId, 'session_revoked')).toHaveLength(0);
  });
});

describe('A — PUT /api/auth/users/:id : mot de passe', () => {
  it('change le mot de passe, coupe les sessions et invalide les liens de réinitialisation', async () => {
    const now = Date.now();
    const [resetRow] = await db
      .insert(schema.passwordResetTokens)
      .values({
        userId: passwordTargetId,
        tokenHash: 'a'.repeat(64),
        expiresAt: new Date(now + 60 * 60_000),
      })
      .returning();

    const changed = await request(app)
      .put(`/api/auth/users/${passwordTargetId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ password: NEW_PASSWORD });
    expect(changed.status, JSON.stringify(changed.body)).toBe(200);

    const oldSession = await me(passwordTargetToken);
    expect(oldSession.status).toBe(401);
    expect(oldSession.body.error).toContain('Session révoquée');

    const stored = await storedUser(passwordTargetId);
    expect(await comparePassword(NEW_PASSWORD, stored.password)).toBe(true);
    expect(await comparePassword(PASSWORD, stored.password)).toBe(false);
    expect(stored.tokenVersion).toBe(1);

    const [afterReset] = await db
      .select({ usedAt: schema.passwordResetTokens.usedAt })
      .from(schema.passwordResetTokens)
      .where(eq(schema.passwordResetTokens.id, resetRow.id));
    expect(afterReset.usedAt).not.toBeNull();

    const audits = await auditRows(passwordTargetId, 'session_revoked');
    expect(audits).toHaveLength(1);
    expect(audits[0].actorUserId).toBe(adminId);
    expect(audits[0].after).toMatchObject({
      trigger: 'password_change',
      passwordResetLinksInvalidated: true,
    });

    // Le nouveau secret fonctionne ; l'ancien est refusé.
    await login('password.agent@session-revoke.test', NEW_PASSWORD);
    const oldPassword = await request(app)
      .post('/api/auth/login')
      .send({ email: 'password.agent@session-revoke.test', password: PASSWORD });
    expect(oldPassword.status).toBe(401);
  });

  it('un mot de passe vide n’est pas une modification et ne révoque rien', async () => {
    const empty = await request(app)
      .put(`/api/auth/users/${noopId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ password: '' });
    expect(empty.status).toBe(400);

    const stored = await storedUser(noopId);
    expect(stored.tokenVersion).toBe(0);
    expect((await me(noopToken)).status).toBe(200);
  });
});
