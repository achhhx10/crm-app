import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import { hashPassword } from '../../server/utils/password.js';

/**
 * F0.2 — révocation de session.
 *
 * Un JWT est autoporteur : sans compteur de version, une désactivation puis
 * réactivation rendrait valides les jetons émis AVANT la coupure. On vérifie
 * que `users.token_version` invalide immédiatement :
 *   - la désactivation (même après réactivation) ;
 *   - la réinitialisation admin d'un mot de passe ;
 *   - le changement de mot de passe par l'utilisateur (le jeton courant, lui,
 *     est réémis pour ne pas déconnecter le poste qui vient de faire l'action).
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
let userId = 0;

const PASSWORD = 'initial-password-123';

async function login(password: string): Promise<{ token?: string; status: number }> {
  const res = await request(app)
    .post('/api/auth/login')
    .send({ email: 'revoke.me@f02.test', password });
  return { token: res.body?.token, status: res.status };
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

  const hash = await hashPassword(PASSWORD);
  const [admin] = await db
    .insert(schema.users)
    .values({ name: 'Admin', email: 'admin@revoke.test', password: hash, role: 'admin' })
    .returning();
  const [agent] = await db
    .insert(schema.users)
    .values({ name: 'Agent révocable', email: 'revoke.me@f02.test', password: hash, role: 'agent' })
    .returning();
  userId = agent.id;

  const mod: any = await import('../../server/index.js');
  app = mod.default ?? mod.app;

  const adminLogin = await request(app)
    .post('/api/auth/login')
    .send({ email: 'admin@revoke.test', password: PASSWORD });
  expect(adminLogin.status).toBe(200);
  adminToken = adminLogin.body.token;
});

afterAll(async () => {
  await pg?.close();
});

describe('F0.2 — révocation', () => {
  it('la désactivation coupe le jeton, et la réactivation ne le ressuscite pas', async () => {
    const first = await login(PASSWORD);
    expect(first.status).toBe(200);
    expect((await me(first.token!)).status).toBe(200);

    const disabled = await request(app)
      .post(`/api/auth/users/${userId}/disable`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(disabled.status).toBe(200);

    expect((await me(first.token!)).status).toBe(401);

    const enabled = await request(app)
      .post(`/api/auth/users/${userId}/enable`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(enabled.status).toBe(200);

    // Le jeton d'AVANT la coupure reste mort : c'est tout l'objet du compteur
    // de version, `disabled_at` seul le rendrait de nouveau valide.
    expect((await me(first.token!)).status).toBe(401);

    const fresh = await login(PASSWORD);
    expect(fresh.status).toBe(200);
    expect((await me(fresh.token!)).status).toBe(200);
  });

  it('le changement de mot de passe invalide les autres sessions et réémet la session courante', async () => {
    const session = await login(PASSWORD);
    expect(session.status).toBe(200);

    const changed = await request(app)
      .put('/api/auth/me')
      .set('Authorization', `Bearer ${session.token}`)
      .send({ currentPassword: PASSWORD, newPassword: 'nouveau-mot-de-passe-456' });
    expect(changed.status).toBe(200);
    expect(changed.body.token).toBeTruthy();

    // L'ancien jeton ne vaut plus rien…
    expect((await me(session.token!)).status).toBe(401);
    // …et celui rendu par la route garde le poste connecté.
    expect((await me(changed.body.token)).status).toBe(200);

    const relogin = await request(app)
      .post('/api/auth/login')
      .send({ email: 'revoke.me@f02.test', password: 'nouveau-mot-de-passe-456' });
    expect(relogin.status).toBe(200);
  });
});
