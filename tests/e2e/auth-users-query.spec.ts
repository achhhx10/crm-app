import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import { hashPassword } from '../../server/utils/password.js';

/**
 * VAGUE 3 — /auth/users : recherche, filtres, pagination, tri.
 *
 * L'application Express réelle tourne contre PGlite. Le contrat historique
 * (tableau complet sans paramètre) est figé ici en même temps que le nouveau
 * contrat paginé : c'est ce qui garantit que les six pages existantes ne
 * cassent pas.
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

const PASSWORD = 'correct-horse-battery';
const ADMIN_EMAIL = 'query-admin@test.ch';

let app: any;
let pg: PGlite;
let db: any;
let adminToken = '';
let deptVenteId = 0;
let deptSupportId = 0;
let aliceId = 0;
let bobId = 0;
let carlaId = 0;
let legacyId = 0;

async function createUser(data: {
  name: string;
  email: string;
  role: string;
  departmentId?: number | null;
  country?: string;
  disabledAt?: Date | null;
}): Promise<number> {
  const [row] = await db.insert(schema.users).values({
    name: data.name,
    email: data.email,
    password: await hashPassword(PASSWORD),
    role: data.role,
    departmentId: data.departmentId ?? null,
    country: data.country ?? 'CH',
    disabledAt: data.disabledAt ?? null,
  }).returning();
  return row.id;
}

function list(query: string) {
  return request(app)
    .get(`/api/auth/users${query}`)
    .set('Authorization', `Bearer ${adminToken}`);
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

  await createUser({ name: 'Query Admin', email: ADMIN_EMAIL, role: 'admin', country: 'CH' });

  const [vente] = await db.insert(schema.departments).values({ name: 'Vente' }).returning();
  const [support] = await db.insert(schema.departments).values({ name: 'Support' }).returning();
  deptVenteId = vente.id;
  deptSupportId = support.id;

  aliceId = await createUser({
    name: 'Alice Manager', email: 'alice@query.test', role: 'manager',
    departmentId: deptVenteId, country: 'FR',
  });
  bobId = await createUser({
    name: 'Bob Agent', email: 'bob@query.test', role: 'agent',
    departmentId: deptVenteId, country: 'FR',
    disabledAt: new Date('2026-02-01T00:00:00Z'),
  });
  carlaId = await createUser({
    name: 'Carla Agent', email: 'carla@query.test', role: 'agent',
    departmentId: deptSupportId, country: 'CH',
  });
  // Compte historique : canoniquement un agent, il ne doit pas disparaître du
  // filtre « agent » même si la colonne contient encore `demarcheur`.
  legacyId = await createUser({
    name: 'Demarcheur Historique', email: 'legacy@query.test', role: 'demarcheur', country: 'CH',
  });

  // Dernier accès connu (rep_presence.updated_at) : Carla > Bob > Alice.
  await db.insert(schema.repPresence).values([
    { userId: aliceId, status: 'off', since: new Date('2026-01-02T08:00:00Z'), updatedAt: new Date('2026-01-02T08:00:00Z') },
    { userId: bobId, status: 'pause', since: new Date('2026-01-03T08:00:00Z'), updatedAt: new Date('2026-01-03T08:00:00Z') },
    { userId: carlaId, status: 'online', since: new Date('2026-01-04T08:00:00Z'), updatedAt: new Date('2026-01-04T08:00:00Z') },
  ]);

  await db.insert(schema.contacts).values([
    { businessName: 'Chez Bob 1', assignedTo: bobId },
    { businessName: 'Chez Bob 2', assignedTo: bobId },
    { businessName: 'Chez Bob archivé', assignedTo: bobId, archivedAt: new Date('2026-01-01T00:00:00Z') },
    { businessName: 'Chez Alice', assignedTo: aliceId },
  ]);

  const mod: any = await import('../../server/index.js');
  app = mod.default ?? mod.app;

  const login = await request(app).post('/api/auth/login').send({ email: ADMIN_EMAIL, password: PASSWORD });
  expect(login.status, JSON.stringify(login.body)).toBe(200);
  adminToken = login.body.token;
});

afterAll(async () => {
  await pg?.close();
});

describe('VAGUE 3 — contrat historique conservé', () => {
  it('sans paramètre, GET /auth/users renvoie toujours un TABLEAU complet', async () => {
    const res = await list('');
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body)).toBe(true);
    expect(res.body).toHaveLength(5);

    const bob = res.body.find((u: any) => u.id === bobId);
    expect(bob).toMatchObject({ role: 'agent', disabledAt: expect.any(String) });
    // Le portefeuille ACTIF est conservé (l'archivé ne compte pas).
    expect(bob.prospectsActifs).toBe(2);
    expect(bob.lastAccessAt).toBe('2026-01-03T08:00:00.000Z');
  });

  it('avec paramètres, la réponse est une enveloppe paginée', async () => {
    const res = await list('?page=1&limit=25');
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body)).toBe(false);
    expect(res.body).toMatchObject({
      total: 5,
      activeTotal: 4,
      disabledTotal: 1,
      page: 1,
      limit: 25,
      totalPages: 1,
    });
    expect(res.body.users).toHaveLength(5);
    expect(res.body.users.find((u: any) => u.id === bobId).prospectsActifs).toBe(2);
  });
});

describe('VAGUE 3 — recherche nom / email', () => {
  it('recherche insensible à la casse sur le nom', async () => {
    const res = await list('?q=ALICE&page=1&limit=25');
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(1);
    expect(res.body.users.map((u: any) => u.id)).toEqual([aliceId]);
  });

  it('recherche aussi dans l’email', async () => {
    const res = await list('?q=carla%40query.test&page=1&limit=25');
    expect(res.body.total).toBe(1);
    expect(res.body.users[0].id).toBe(carlaId);
  });

  it('échappe les jokers LIKE : « % » ne renvoie pas tout le monde', async () => {
    const res = await list('?q=%25&page=1&limit=25');
    expect(res.body.total).toBe(0);
    expect(res.body.users).toEqual([]);
  });

  it('une recherche sans résultat dit total=0, sans erreur', async () => {
    const res = await list('?q=zzz-introuvable&page=1&limit=25');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ total: 0, activeTotal: 0, disabledTotal: 0, totalPages: 1 });
    expect(res.body.users).toEqual([]);
  });
});

describe('VAGUE 3 — filtres rôle, statut, département, pays', () => {
  it('filtre par rôle manager / admin', async () => {
    const manager = await list('?role=manager&page=1&limit=25');
    expect(manager.body.users.map((u: any) => u.id)).toEqual([aliceId]);

    const admin = await list('?role=admin&page=1&limit=25');
    expect(admin.body.total).toBe(1);
    expect(admin.body.users[0].role).toBe('admin');
  });

  it('filtre « agent » inclut les comptes historiques demarcheur', async () => {
    const res = await list('?role=agent&page=1&limit=25');
    expect(res.body.total).toBe(3);
    const returned = res.body.users.map((u: any) => u.id).sort((a: number, b: number) => a - b);
    expect(returned).toEqual([bobId, carlaId, legacyId].sort((a, b) => a - b));
  });

  it('filtre par statut actif / désactivé', async () => {
    const disabled = await list('?status=disabled&page=1&limit=25');
    expect(disabled.body.total).toBe(1);
    expect(disabled.body.users[0].id).toBe(bobId);

    const active = await list('?status=active&page=1&limit=25');
    expect(active.body.total).toBe(4);
    expect(active.body.users.some((u: any) => u.id === bobId)).toBe(false);
  });

  it('filtre par département, y compris « aucun département »', async () => {
    const vente = await list(`?departmentId=${deptVenteId}&page=1&limit=25`);
    expect(vente.body.total).toBe(2);
    expect(vente.body.users.every((u: any) => u.departmentId === deptVenteId)).toBe(true);

    const none = await list('?departmentId=none&page=1&limit=25');
    expect(none.body.total).toBe(2); // admin + compte historique
    expect(none.body.users.every((u: any) => u.departmentId === null)).toBe(true);
  });

  it('filtre par pays', async () => {
    const ch = await list('?country=CH&page=1&limit=25');
    expect(ch.body.total).toBe(3);
    expect(ch.body.users.every((u: any) => u.country === 'CH')).toBe(true);

    const fr = await list('?country=fr&page=1&limit=25');
    expect(fr.body.total).toBe(2); // la casse est normalisée
  });

  it('combine recherche et filtres (ET, pas OU)', async () => {
    const res = await list(`?q=agent&role=agent&status=active&departmentId=${deptSupportId}&page=1&limit=25`);
    expect(res.body.total).toBe(1);
    expect(res.body.users[0].id).toBe(carlaId);
  });
});

describe('VAGUE 3 — pagination et total', () => {
  it('découpe en pages et annonce le total complet', async () => {
    const page1 = await list('?sort=name&dir=asc&page=1&limit=2');
    expect(page1.body).toMatchObject({ total: 5, page: 1, limit: 2, totalPages: 3 });
    expect(page1.body.users.map((u: any) => u.name)).toEqual(['Alice Manager', 'Bob Agent']);

    const page2 = await list('?sort=name&dir=asc&page=2&limit=2');
    expect(page2.body.page).toBe(2);
    expect(page2.body.users.map((u: any) => u.name)).toEqual(['Carla Agent', 'Demarcheur Historique']);

    const page3 = await list('?sort=name&dir=asc&page=3&limit=2');
    expect(page3.body.users.map((u: any) => u.name)).toEqual(['Query Admin']);
  });

  it('une page hors bornes est ramenée à la dernière page réelle', async () => {
    const res = await list('?page=99&limit=2');
    expect(res.status).toBe(200);
    expect(res.body.page).toBe(3);
    expect(res.body.users).toHaveLength(1);
  });

  it('le total reflète les filtres, pas la taille de page', async () => {
    const res = await list('?role=agent&page=1&limit=1');
    expect(res.body.total).toBe(3);
    expect(res.body.users).toHaveLength(1);
    expect(res.body.totalPages).toBe(3);
  });

  it('refuse proprement des paramètres invalides', async () => {
    const res = await list('?page=abc&limit=-5&role=inconnu&status=inconnu&departmentId=abc');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ total: 5, page: 1, limit: 25 });
  });
});

describe('VAGUE 3 — tri', () => {
  it('trie par nom croissant / décroissant', async () => {
    const asc = await list('?sort=name&dir=asc&page=1&limit=5');
    expect(asc.body.users.map((u: any) => u.name)).toEqual([
      'Alice Manager', 'Bob Agent', 'Carla Agent', 'Demarcheur Historique', 'Query Admin',
    ]);

    const desc = await list('?sort=name&dir=desc&page=1&limit=5');
    expect(desc.body.users.map((u: any) => u.name)).toEqual([
      'Query Admin', 'Demarcheur Historique', 'Carla Agent', 'Bob Agent', 'Alice Manager',
    ]);
  });

  it('trie par rôle en gardant un ordre stable par nom', async () => {
    const res = await list('?sort=role&dir=asc&page=1&limit=5');
    expect(res.body.users.map((u: any) => u.role)).toEqual([
      'admin', 'agent', 'agent', 'agent', 'manager',
    ]);
  });

  it('accepte les alias search/sortBy/sortDir des autres listes', async () => {
    const res = await list('?search=alice&sortBy=name&sortDir=desc&page=1&limit=25');
    expect(res.body.total).toBe(1);
    expect(res.body.users[0].id).toBe(aliceId);
  });

  it('trie par dernier accès, nulls en dernier', async () => {
    const desc = await list('?sort=lastAccess&dir=desc&page=1&limit=5');
    expect(desc.body.users.slice(0, 3).map((u: any) => u.id)).toEqual([carlaId, bobId, aliceId]);
    expect(desc.body.users.slice(3).every((u: any) => u.lastAccessAt === null)).toBe(true);

    const asc = await list('?sort=lastAccess&dir=asc&page=1&limit=5');
    expect(asc.body.users.slice(0, 3).map((u: any) => u.id)).toEqual([aliceId, bobId, carlaId]);
    expect(asc.body.users.slice(3).every((u: any) => u.lastAccessAt === null)).toBe(true);
  });
});
