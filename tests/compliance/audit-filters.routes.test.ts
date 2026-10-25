import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import { hashPassword } from '../../server/utils/password.js';

/**
 * CONFORMITÉ — les filtres du journal d'audit sont réellement appliqués.
 *
 * La page `/admin/conformite` filtre par entité, action, acteur et période,
 * puis pagine par curseur. Ces tests exercent l'Express réel sur PGlite : une
 * UI qui enverrait les bons paramètres à une route qui les ignore serait une
 * fausse promesse.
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

const PASSWORD = 'audit-filters-password';
const URL = '/api/admin/audit';

let app: any;
let pg: PGlite;
let db: any;
let adminToken = '';
let agentToken = '';
let adminId = 0;
let agentId = 0;

const auth = (req: request.Test, token = adminToken) => req.set('Authorization', `Bearer ${token}`);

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
  db = drizzle(pg, { schema });
  state.db = db;

  const password = await hashPassword(PASSWORD);
  const [admin] = await db
    .insert(schema.users)
    .values({ name: 'Admin Audit', email: 'admin-audit@test.ch', password, role: 'admin' })
    .returning();
  const [agent] = await db
    .insert(schema.users)
    .values({ name: 'Agent Audit', email: 'agent-audit@test.ch', password, role: 'agent' })
    .returning();
  adminId = admin.id;
  agentId = agent.id;

  await db.insert(schema.auditLog).values([
    {
      entity: 'contacts',
      entityId: 1,
      action: 'update',
      actorUserId: adminId,
      createdAt: new Date('2026-10-01T10:00:00.000Z'),
      before: { stage: 'identifie' },
      after: { stage: 'contacte' },
    },
    {
      entity: 'deals',
      entityId: 2,
      action: 'update',
      actorUserId: agentId,
      createdAt: new Date('2026-10-02T10:00:00.000Z'),
      before: { status: 'ouvert' },
      after: { status: 'signe' },
    },
    {
      entity: 'contacts',
      entityId: 3,
      action: 'purge',
      actorUserId: agentId,
      createdAt: new Date('2026-10-03T10:00:00.000Z'),
    },
    // Jeu isolé pour la pagination (4 lignes).
    ...[1, 2, 3, 4].map((n) => ({
      entity: 'pagination',
      entityId: n,
      action: 'update',
      actorUserId: adminId,
      createdAt: new Date(`2026-10-0${n}T12:00:00.000Z`),
    })),
  ]);

  const mod: any = await import('../../server/index.js');
  app = mod.default ?? mod.app;

  adminToken = await login('admin-audit@test.ch');
  agentToken = await login('agent-audit@test.ch');
});

afterAll(async () => {
  await pg?.close();
});

describe('GET /api/admin/audit — filtres', () => {
  it('filtre par entité et renvoie les filtres appliqués', async () => {
    const res = await auth(request(app).get(`${URL}?entity=contacts`));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.audit).toHaveLength(2);
    expect(res.body.audit.every((row: any) => row.entity === 'contacts')).toBe(true);
    expect(res.body.filters).toMatchObject({
      entity: 'contacts',
      entityId: null,
      action: null,
      actorUserId: null,
      from: null,
      to: null,
    });
  });

  it('filtre par action et par acteur', async () => {
    const purge = await auth(request(app).get(`${URL}?action=purge`));
    expect(purge.body.audit).toHaveLength(1);
    expect(purge.body.audit[0].action).toBe('purge');

    const byActor = await auth(request(app).get(`${URL}?actorUserId=${agentId}`));
    expect(byActor.body.audit).toHaveLength(2);
    expect(byActor.body.audit.every((row: any) => row.actorUserId === agentId)).toBe(true);
    expect(byActor.body.filters.actorUserId).toBe(agentId);
  });

  it('filtre par période, borne haute incluse', async () => {
    const res = await auth(request(app).get(`${URL}?entity=deals&from=2026-10-02&to=2026-10-02`));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.audit).toHaveLength(1);
    expect(res.body.audit[0].entity).toBe('deals');
    expect(res.body.filters.from).toBe('2026-10-02T00:00:00.000Z');
    expect(res.body.filters.to).toBe('2026-10-02T23:59:59.999Z');
  });

  it('combine les filtres sans élargir le résultat', async () => {
    const res = await auth(request(app).get(`${URL}?entity=contacts&action=update&actorUserId=${adminId}`));
    expect(res.body.audit).toHaveLength(1);
    expect(res.body.audit[0].entityId).toBe(1);
  });
});

describe('GET /api/admin/audit — pagination curseur', () => {
  it('enchaîne deux pages sans doublon ni trou', async () => {
    const first = await auth(request(app).get(`${URL}?entity=pagination&limit=2`));
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body.audit).toHaveLength(2);
    expect(first.body.hasMore).toBe(true);
    expect(first.body.nextCursor).toBe(String(first.body.audit[1].id));

    const second = await auth(
      request(app).get(`${URL}?entity=pagination&limit=2&cursor=${first.body.nextCursor}`),
    );
    expect(second.body.audit).toHaveLength(2);
    expect(second.body.hasMore).toBe(false);
    expect(second.body.nextCursor).toBeNull();

    const ids = [...first.body.audit, ...second.body.audit].map((row: any) => row.id);
    expect(new Set(ids).size).toBe(4);
  });

  it('réserve la lecture à l’admin', async () => {
    const res = await auth(request(app).get(URL), agentToken);
    expect(res.status).toBe(403);
  });
});

describe('GET /api/admin/retention/preview — configuration', () => {
  it('reflète les jours demandés', async () => {
    const res = await auth(
      request(app).get('/api/admin/retention/preview?eventsDays=120&auditDays=730'),
    );
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.eventsDays).toBe(120);
    expect(res.body.auditDays).toBe(730);
    expect(typeof res.body.events).toBe('number');
    expect(typeof res.body.audit).toBe('number');
  });
});
