import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { inArray } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import { hashPassword } from '../../server/utils/password.js';

/**
 * F0.3 — l'import est le principal chemin d'entrée des doublons.
 *
 * Avant 0004, « +41 79 123 45 67 » et « 0791234567 » étaient deux valeurs
 * différentes pour PostgreSQL : l'index unique sur les chiffres ne pouvait pas
 * les voir. L'import normalise désormais AVANT l'insertion, et un conflit est
 * compté comme « ignoré » au lieu de faire échouer tout le lot.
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

const PASSWORD = 'f03-import-password';

let app: any;
let pg: PGlite;
let db: any;
let adminToken = '';

const auth = (req: request.Test) => req.set('Authorization', `Bearer ${adminToken}`);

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
    .values({ name: 'Admin import', email: 'admin@f03-import.test', password: hash, role: 'admin' })
    .returning();
  expect(admin.id).toBeGreaterThan(0);

  const mod: any = await import('../../server/index.js');
  app = mod.default ?? mod.app;

  const login = await request(app)
    .post('/api/auth/login')
    .send({ email: 'admin@f03-import.test', password: PASSWORD });
  expect(login.status, JSON.stringify(login.body)).toBe(200);
  adminToken = login.body.token;
});

afterAll(async () => {
  await pg?.close();
});

describe('F0.3 — import batch normalisé', () => {
  it('normalise téléphone/e-mail et ignore les doublons au lieu de casser le lot', async () => {
    const res = await auth(request(app).post('/api/import/batch')).send({
      source: 'test_f03',
      contacts: [
        { businessName: 'Alpha', phone: '079 123 45 67', email: '  John.Doe@Example.TEST ' },
        // Même numéro, autre mise en forme.
        { businessName: 'Beta', phone: '0791234567' },
        // Même numéro, préfixe international explicite.
        { businessName: 'Gamma', phone: '+41 79 123 45 67' },
        // Même e-mail, casse différente.
        { businessName: 'Delta', email: 'john.doe@example.test' },
        // Valeurs vides : ne doivent pas entrer dans l'unicité.
        { businessName: 'Epsilon', phone: '   ', email: '' },
      ],
    });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ imported: 2, skipped: 3, total: 5 });

    const rows = await db
      .select()
      .from(schema.contacts)
      .where(inArray(schema.contacts.businessName, ['Alpha', 'Epsilon']));

    const alpha = rows.find((r: any) => r.businessName === 'Alpha');
    const epsilon = rows.find((r: any) => r.businessName === 'Epsilon');
    expect(alpha).toBeDefined();
    expect(alpha.phone).toBe('+41791234567');
    expect(alpha.email).toBe('john.doe@example.test');
    expect(epsilon).toBeDefined();
    expect(epsilon.phone).toBeNull();
    expect(epsilon.email).toBeNull();

    // Les doublons (Beta/Gamma/Delta) n'ont pas été insérés.
    const duplicates = await db
      .select({ name: schema.contacts.businessName })
      .from(schema.contacts)
      .where(inArray(schema.contacts.businessName, ['Beta', 'Gamma', 'Delta']));
    expect(duplicates).toHaveLength(0);
  });

  it('un second import du même numéro est entièrement ignoré', async () => {
    const res = await auth(request(app).post('/api/import/batch')).send({
      contacts: [{ businessName: 'Alpha bis', phone: '0041 79 123 45 67' }],
    });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ imported: 0, skipped: 1, total: 1 });
  });
});

describe('F0.3 — doublons refusés à la création manuelle', () => {
  it('répond 409 (et non 500) pour un téléphone déjà porté par un prospect actif', async () => {
    const first = await auth(request(app).post('/api/contacts')).send({
      businessName: 'Doublon API téléphone',
      phone: '078 222 33 44',
    });
    expect(first.status, JSON.stringify(first.body)).toBe(200);

    const duplicate = await auth(request(app).post('/api/contacts')).send({
      businessName: 'Doublon API téléphone bis',
      phone: '078 222 33 44',
    });
    expect(duplicate.status, JSON.stringify(duplicate.body)).toBe(409);
    expect(String(duplicate.body.error)).toMatch(/téléphone/i);
  });

  it('répond 409 pour un e-mail déjà présent, casse et espaces ignorés', async () => {
    const first = await auth(request(app).post('/api/contacts')).send({
      businessName: 'Doublon API e-mail',
      email: 'Doublon@Example.TEST',
    });
    expect(first.status, JSON.stringify(first.body)).toBe(200);

    const duplicate = await auth(request(app).post('/api/contacts')).send({
      businessName: 'Doublon API e-mail bis',
      email: 'doublon@example.test',
    });
    expect(duplicate.status, JSON.stringify(duplicate.body)).toBe(409);
    expect(String(duplicate.body.error)).toMatch(/e-mail/i);
  });

  it('les lignes archivées ne bloquent pas la réutilisation d’un numéro', async () => {
    const archived = await auth(request(app).post('/api/contacts')).send({
      businessName: 'Archive téléphone',
      phone: '077 999 88 77',
    });
    expect(archived.status).toBe(200);

    const archive = await auth(request(app).post(`/api/contacts/${archived.body.id}/archive`));
    expect(archive.status, JSON.stringify(archive.body)).toBe(200);

    const reused = await auth(request(app).post('/api/contacts')).send({
      businessName: 'Réutilisation téléphone',
      phone: '077 999 88 77',
    });
    expect(reused.status, JSON.stringify(reused.body)).toBe(200);
  });
});

