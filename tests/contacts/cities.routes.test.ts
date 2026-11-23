import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { and, eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import { hashPassword } from '../../server/utils/password.js';

/**
 * D14 — VILLES : NORMALISATION, ALIAS, COUVERTURE.
 *
 * Ce que ces tests figent :
 *   - une ville est écrite compactée puis alignée sur l'alias canonique ;
 *   - ajouter un alias réécrit les fiches existantes SANS toucher à
 *     l'affectation, à la file ou aux deals ;
 *   - supprimer un alias n'inverse pas les fiches déjà renommées ;
 *   - les alias sont administrés par l'admin uniquement, et audités ;
 *   - l'indicateur « villes sans agent actif » est calculé côté serveur,
 *     informatif, et ne déclenche aucune affectation.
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

const PASSWORD = 'cities-routes-password';
let app: any;
let pg: PGlite;
let db: any;

let adminId = 0;
let activeAgentId = 0;
let disabledAgentId = 0;
let adminToken = '';
let agentToken = '';

const auth = (req: request.Test, token = adminToken) =>
  req.set('Authorization', `Bearer ${token}`);

async function insertUser(
  name: string,
  email: string,
  role: string,
  disabledAt: Date | null = null,
): Promise<number> {
  const [row] = await db
    .insert(schema.users)
    .values({ name, email, password: await hashPassword(PASSWORD), role, disabledAt })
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
    .values({ businessName: 'Prospect ville', city: 'Lausanne', ...overrides })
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

  adminId = await insertUser('Admin Villes', 'admin-villes@test.ch', 'admin');
  activeAgentId = await insertUser('Agent Actif', 'agent-actif@test.ch', 'agent');
  disabledAgentId = await insertUser(
    'Agent Désactivé',
    'agent-desactive@test.ch',
    'agent',
    new Date(),
  );

  await insertContact({
    businessName: 'Couvert',
    city: 'Cité Active',
    assignedTo: activeAgentId,
  });
  await insertContact({
    businessName: 'Agent désactivé',
    city: 'Cité Désactivée',
    assignedTo: disabledAgentId,
  });
  await insertContact({
    businessName: 'File partagée',
    city: 'Cité Partagée',
    assignedTo: null,
  });
  await insertContact({
    businessName: 'Admin propriétaire',
    city: 'Cité Admin',
    assignedTo: adminId,
  });

  const mod: any = await import('../../server/index.js');
  app = mod.default ?? mod.app;
  adminToken = await login('admin-villes@test.ch');
  agentToken = await login('agent-actif@test.ch');
});

afterAll(async () => {
  await pg?.close();
});

describe('D14 — alias de villes', () => {
  it('compacte les espaces et applique un alias aux créations et aux mises à jour', async () => {
    // Espaces compactés dès la création (sans alias).
    const spaced = await auth(request(app).post('/api/contacts')).send({
      businessName: 'Prospect espaces',
      city: '  Lausanne   Centre  ',
    });
    expect(spaced.status, JSON.stringify(spaced.body)).toBe(200);
    expect(spaced.body.city).toBe('Lausanne Centre');

    const existing = await auth(request(app).post('/api/contacts')).send({
      businessName: 'Prospect aliasé',
      city: 'Ville Aliasee',
    });
    expect(existing.status, JSON.stringify(existing.body)).toBe(200);
    const existingId = existing.body.id as number;

    // Un agent ne peut pas administrer les alias.
    const agentList = await auth(request(app).get('/api/admin/city-aliases'), agentToken);
    expect(agentList.status).toBe(403);
    const agentCreate = await auth(request(app).post('/api/admin/city-aliases'), agentToken)
      .send({ alias: 'Ville Aliasee', canonical: 'Ville Canonique' });
    expect(agentCreate.status).toBe(403);

    const created = await auth(request(app).post('/api/admin/city-aliases')).send({
      alias: 'Ville Aliasee',
      canonical: 'Ville Canonique',
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.alias).toMatchObject({
      alias: 'Ville Aliasee',
      canonical: 'Ville Canonique',
    });
    expect(created.body.updatedContacts).toBeGreaterThanOrEqual(1);

    // La fiche existante a été alignée, sans changer de propriétaire.
    const [renamed] = await db
      .select({ city: schema.contacts.city, assignedTo: schema.contacts.assignedTo })
      .from(schema.contacts)
      .where(eq(schema.contacts.id, existingId));
    expect(renamed.city).toBe('Ville Canonique');
    // L'admin n'est plus propriétaire des fiches qu'il crée : la fiche part à
    // la file partagée (règle « l'admin ne détient jamais de portefeuille »).
    expect(renamed.assignedTo).toBeNull();

    // Toute variante de casse/accents passe par le même alias.
    const createdAfter = await auth(request(app).post('/api/contacts')).send({
      businessName: 'Prospect alias après',
      city: 'VILLE ALIASEE',
    });
    expect(createdAfter.status, JSON.stringify(createdAfter.body)).toBe(200);
    expect(createdAfter.body.city).toBe('Ville Canonique');

    const updated = await auth(request(app).put(`/api/contacts/${existingId}`)).send({
      city: 'ville aliasee',
    });
    expect(updated.status, JSON.stringify(updated.body)).toBe(200);
    expect(updated.body.city).toBe('Ville Canonique');

    // Le filtre de liste accepte l'alias et retrouve la forme canonique.
    const filtered = await auth(
      request(app).get('/api/contacts?city=Ville%20Aliasee&dueToday=all&dnc=include'),
    );
    expect(filtered.status, JSON.stringify(filtered.body)).toBe(200);
    expect(filtered.body.contacts.map((contact: any) => contact.id)).toContain(existingId);

    const aliases = await auth(request(app).get('/api/admin/city-aliases'));
    expect(aliases.status).toBe(200);
    expect(aliases.body.aliases.map((alias: any) => alias.aliasKey)).toContain('ville aliasee');

    const auditRows = await db
      .select({ action: schema.auditLog.action, actorUserId: schema.auditLog.actorUserId })
      .from(schema.auditLog)
      .where(
        and(
          eq(schema.auditLog.entity, 'city_alias'),
          eq(schema.auditLog.action, 'create'),
        ),
      );
    expect(auditRows.some((row: any) => row.actorUserId === adminId)).toBe(true);
  });

  it('refuse une chaîne A → B → C et ne crée pas de dépendance cachée', async () => {
    const first = await auth(request(app).post('/api/admin/city-aliases')).send({
      alias: 'Ville Chaîne A',
      canonical: 'Ville Chaîne B',
    });
    expect(first.status, JSON.stringify(first.body)).toBe(201);

    const chain = await auth(request(app).post('/api/admin/city-aliases')).send({
      alias: 'Ville Chaîne B',
      canonical: 'Ville Chaîne C',
    });
    expect(chain.status).toBe(409);
    expect(chain.body.code).toBe('city_alias_chain');
  });

  it('supprime un alias sans inverser les fiches déjà renommées', async () => {
    const deleted = await auth(
      request(app).delete('/api/admin/city-aliases/ville%20aliasee'),
    );
    expect(deleted.status, JSON.stringify(deleted.body)).toBe(200);
    expect(deleted.body.deleted).toBe(true);

    const afterDelete = await auth(request(app).post('/api/contacts')).send({
      businessName: 'Prospect après suppression',
      city: 'Ville Aliasee',
    });
    expect(afterDelete.status, JSON.stringify(afterDelete.body)).toBe(200);
    expect(afterDelete.body.city).toBe('Ville Aliasee');

    // La fiche déjà alignée reste canonique : une suppression d'alias n'est
    // pas une réécriture rétroactive.
    const [renamed] = await db
      .select({ city: schema.contacts.city })
      .from(schema.contacts)
      .where(eq(schema.contacts.businessName, 'Prospect aliasé'));
    expect(renamed.city).toBe('Ville Canonique');

    const auditRows = await db
      .select({ action: schema.auditLog.action })
      .from(schema.auditLog)
      .where(
        and(
          eq(schema.auditLog.entity, 'city_alias'),
          eq(schema.auditLog.action, 'delete'),
        ),
      );
    expect(auditRows.length).toBeGreaterThanOrEqual(1);
  });

  it('applique le seed historique Neuchatel → Neuchâtel', async () => {
    const created = await auth(request(app).post('/api/contacts')).send({
      businessName: 'Prospect Neuchatel',
      city: 'Neuchatel',
    });
    expect(created.status, JSON.stringify(created.body)).toBe(200);
    expect(created.body.city).toBe('Neuchâtel');

    const filtered = await auth(
      request(app).get('/api/contacts?city=Neuchatel&dueToday=all&dnc=include'),
    );
    expect(filtered.status).toBe(200);
    expect(filtered.body.contacts.some((contact: any) => contact.id === created.body.id)).toBe(true);
  });
});

describe('D14 — couverture non bloquante', () => {
  it('signale les villes sans agent actif, sans toucher aux affectations', async () => {
    const before = await db
      .select({ city: schema.contacts.city, assignedTo: schema.contacts.assignedTo })
      .from(schema.contacts)
      .orderBy(schema.contacts.id);

    const res = await auth(request(app).get('/api/admin/data-quality'));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const coverage = res.body.cityCoverage;
    expect(coverage).toBeTruthy();
    expect(coverage.scannedCities).toBeGreaterThanOrEqual(4);
    expect(coverage.withoutActiveAgent).toBeGreaterThanOrEqual(3);
    expect(coverage.note).toContain('aucune règle d’affectation automatique');

    const cities = coverage.sample.map((row: any) => row.city);
    expect(cities).not.toContain('Cité Active');
    expect(cities).toEqual(expect.arrayContaining([
      'Cité Désactivée',
      'Cité Partagée',
      'Cité Admin',
    ]));

    // L'indicateur est en LECTURE : les affectations n'ont pas bougé.
    const after = await db
      .select({ city: schema.contacts.city, assignedTo: schema.contacts.assignedTo })
      .from(schema.contacts)
      .orderBy(schema.contacts.id);
    expect(after).toEqual(before);
  });

  it('réserve la console qualité à l’admin', async () => {
    const res = await auth(request(app).get('/api/admin/data-quality'), agentToken);
    expect(res.status).toBe(403);
  });
});

describe('P01 — pays des prospects', () => {
  it('accepte CH/FR/DE, filtre par pays et refuse une valeur inconnue', async () => {
    const created = await auth(request(app).post('/api/contacts')).send({
      businessName: 'Prospect France',
      city: 'Lyon',
      country: 'FR',
    });
    expect(created.status, JSON.stringify(created.body)).toBe(200);
    expect(created.body.country).toBe('FR');
    const id = created.body.id as number;

    const filtered = await auth(
      request(app).get('/api/contacts?country=FR&dueToday=all&dnc=include'),
    );
    expect(filtered.status, JSON.stringify(filtered.body)).toBe(200);
    expect(filtered.body.contacts.map((contact: any) => contact.id)).toContain(id);

    const updated = await auth(request(app).put(`/api/contacts/${id}`)).send({ country: 'DE' });
    expect(updated.status, JSON.stringify(updated.body)).toBe(200);
    expect(updated.body.country).toBe('DE');

    const invalid = await auth(request(app).post('/api/contacts')).send({
      businessName: 'Prospect pays inconnu',
      country: 'XX',
    });
    expect(invalid.status).toBe(400);
  });
});
