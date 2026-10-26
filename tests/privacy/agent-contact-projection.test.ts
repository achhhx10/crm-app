import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import { hashPassword } from '../../server/utils/password.js';
import { certifyLegacyAgent } from '../helpers/training.js';
import {
  AGENT_CONTACT_FIELDS,
  AGENT_FORBIDDEN_CONTACT_FIELDS,
} from '../../server/middleware/fieldPolicy.js';

/**
 * P1.5 — régression : le contact embarqué dans les réponses de CLAIM et de
 * session d'appel doit suivre la projection agent.
 *
 * Trois routes renvoyaient encore la ligne `contacts` brute :
 *   GET  /api/queue/next
 *   POST /api/queue/:id/claim
 *   POST /api/calls/sessions/start
 *
 * Le défaut n'était pas théorique : la ligne brute porte `source`, `objection`,
 * `archivedBy`, `dncReason` et les horodatages d'audit, tous hors du périmètre
 * de l'appel. Et la règle est une liste BLANCHE : si une colonne financière
 * (`dealValue`, `revenue`, `createdBy`…) apparaît demain dans `contacts`, elle
 * doit être exclue sans qu'on ait à retoucher ces routes. C'est ce que ces tests
 * verrouillent, en plus du fait que les champs utiles (`phone`, `businessName`,
 * `contactName`, `hasSite`, `siteUrl`) restent bien présents.
 *
 * La base de test est PGlite et l'application Express est la vraie : chaque
 * contact est seedé avec des données sensibles réelles, puis on vérifie la
 * forme EXACTE de la réponse.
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

const PASSWORD = 'agent-projection-password';

let app: any;
let pg: PGlite;
let db: any;

let adminToken = '';
let agentToken = '';

let adminId = 0;
let agentId = 0;
let campaignId = 0;
let contactSeq = 0;

const auth = (req: request.Test, token = agentToken) => req.set('Authorization', `Bearer ${token}`);

async function insertUser(name: string, email: string, role: string): Promise<number> {
  const [row] = await db
    .insert(schema.users)
    .values({ name, email, password: await hashPassword(PASSWORD), role })
    .returning();
  return row.id as number;
}

/**
 * Contact riche en champs hors périmètre. `archivedBy` est renseigné sans
 * `archivedAt` : c'est une colonne d'audit réelle de `contacts`, et elle ne
 * doit jamais sortir côté agent.
 */
async function insertSensitiveContact(businessName: string, overrides: Record<string, unknown> = {}) {
  contactSeq += 1;
  const phone = `+4122${String(contactSeq).padStart(7, '0')}`;
  const [row] = await db
    .insert(schema.contacts)
    .values({
      businessName,
      contactName: `Contact ${businessName}`,
      phone,
      email: `${businessName.toLowerCase().replace(/[^a-z0-9]+/g, '-')}@projection.test`,
      city: 'Lausanne',
      activity: 'menuiserie',
      hasSite: 'pas_de_site',
      siteUrl: null,
      siteStatus: 'pas_de_site',
      source: 'google_maps',
      googleRating: 4.5,
      googleReviews: 30,
      stage: 'contacte',
      language: 'fr',
      notes: 'Note de prospection',
      objection: 'Objection interne',
      dnc: 0,
      dncReason: null,
      archivedBy: adminId,
      assignedTo: agentId,
      ...overrides,
    })
    .returning();
  return { id: row.id as number, businessName, phone };
}

async function insertPendingItem(contactId: number, overrides: Record<string, unknown> = {}) {
  const [row] = await db
    .insert(schema.queueItems)
    .values({ campaignId, contactId, status: 'pending', ...overrides })
    .returning();
  return row.id as number;
}

/**
 * Forme attendue d'un contact d'agent : EXACTEMENT la liste blanche, avec les
 * données utiles à l'appel, et AUCUN champ interdit / hors périmètre.
 */
function expectAgentContact(
  contact: any,
  expected: { id: number; businessName: string; phone: string },
): void {
  expect(contact, 'contact absent de la réponse').toBeTruthy();

  // Liste blanche stricte : la moindre colonne ajoutée à la main fait échouer
  // ce test, ce qui est exactement la garantie recherchée.
  expect(Object.keys(contact).sort()).toEqual([...AGENT_CONTACT_FIELDS].sort());

  for (const forbidden of AGENT_FORBIDDEN_CONTACT_FIELDS) {
    expect(contact, `champ interdit présent : ${forbidden}`).not.toHaveProperty(forbidden);
  }
  for (const outOfScope of [
    'source',
    'objection',
    'dncReason',
    'archivedAt',
    'archivedBy',
    'createdAt',
    'updatedAt',
    'languageSource',
    'mergedInto',
  ]) {
    expect(contact, `champ hors périmètre présent : ${outOfScope}`).not.toHaveProperty(outOfScope);
  }

  // Champs de pitch et d'identité ouverts au cockpit de prospection.
  expect(contact.contactName).toBe(`Contact ${expected.businessName}`);
  expect(contact.hasSite).toBe('pas_de_site');
  expect(contact.siteUrl).toBeNull();

  expect(contact.id).toBe(expected.id);
  expect(contact.businessName).toBe(expected.businessName);
  expect(contact.phone).toBe(expected.phone);
  expect(contact.dnc).toBe(0);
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

  adminId = await insertUser('Admin Projection', 'admin-projection@privacy.test', 'admin');
  agentId = await insertUser('Agent Projection', 'agent-projection@privacy.test', 'agent');
  // Gate de formation (V2 lot 2) : la N1 conditionne la prise de fiche et
  // le démarrage d'appel. Cet agent est un commercial en activité : il
  // reçoit la certification legacy. Le gate n'est pas affaibli ici.
  await certifyLegacyAgent(db, agentId);

  const [campaign] = await db
    .insert(schema.campaigns)
    .values({ name: 'Campagne Projection', status: 'active', createdBy: adminId })
    .returning();
  campaignId = campaign.id;

  const mod: any = await import('../../server/index.js');
  app = mod.default ?? mod.app;

  const adminLogin = await request(app)
    .post('/api/auth/login')
    .send({ email: 'admin-projection@privacy.test', password: PASSWORD });
  expect(adminLogin.status, JSON.stringify(adminLogin.body)).toBe(200);
  adminToken = adminLogin.body.token;

  const agentLogin = await request(app)
    .post('/api/auth/login')
    .send({ email: 'agent-projection@privacy.test', password: PASSWORD });
  expect(agentLogin.status, JSON.stringify(agentLogin.body)).toBe(200);
  agentToken = agentLogin.body.token;
}, 60_000);

afterAll(async () => {
  await pg?.close();
});

describe('P1.5 — projection du contact dans les claims', () => {
  it('GET /api/queue/next ne renvoie que les champs agent', async () => {
    const contact = await insertSensitiveContact('Projection Next');
    await insertPendingItem(contact.id);

    // Des données financières existent pour ce prospect : elles ne doivent
    // jamais se retrouver dans le contact projeté.
    await db.insert(schema.deals).values({
      contactId: contact.id,
      amount: 12_000,
      status: 'signe',
      assignedTo: agentId,
      signedAt: new Date(),
    });

    const res = await auth(request(app).get('/api/queue/next'), agentToken);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.item.contactId).toBe(contact.id);
    expect(res.body.item.status).toBe('claimed');
    expectAgentContact(res.body.contact, contact);
  });

  it('POST /api/queue/:id/claim ne renvoie que les champs agent', async () => {
    const contact = await insertSensitiveContact('Projection Claim');
    const itemId = await insertPendingItem(contact.id);

    const res = await auth(request(app).post(`/api/queue/${itemId}/claim`), agentToken);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.item.id).toBe(itemId);
    expectAgentContact(res.body.contact, contact);

    // `/mine` reste projeté lui aussi (non-régression P1.5).
    const mine = await auth(request(app).get('/api/queue/mine'), agentToken);
    expect(mine.status).toBe(200);
    const claimed = mine.body.claims.find((row: any) => row.item.id === itemId);
    expect(claimed, 'claim absent de /queue/mine').toBeTruthy();
    expectAgentContact(claimed.contact, contact);
  });
});

describe('P1.5 — projection du contact dans les sessions d’appel', () => {
  it('POST /api/calls/sessions/start ne renvoie que les champs agent', async () => {
    const contact = await insertSensitiveContact('Projection Session');

    const start = await auth(request(app).post('/api/calls/sessions/start'), agentToken).send({
      contactId: contact.id,
      clientRef: 'projection-session-1',
    });
    expect(start.status, JSON.stringify(start.body)).toBe(201);
    expect(start.body.session.contactId).toBe(contact.id);
    expectAgentContact(start.body.contact, contact);

    // Le chemin de rejeu emprunte une autre branche du service : il doit être
    // projeté de la même façon (même contact, même liste blanche).
    const replay = await auth(request(app).post('/api/calls/sessions/start'), agentToken).send({
      contactId: contact.id,
      clientRef: 'projection-session-1',
    });
    expect(replay.status, JSON.stringify(replay.body)).toBe(200);
    expect(replay.body.replayed).toBe(true);
    expect(replay.body.session.id).toBe(start.body.session.id);
    expectAgentContact(replay.body.contact, contact);
  });

  it('GET /api/calls/sessions n’embarque aucun contact', async () => {
    const res = await auth(request(app).get('/api/calls/sessions'), agentToken);
    expect(res.status).toBe(200);
    expect(res.body.sessions.length).toBeGreaterThan(0);
    for (const session of res.body.sessions) {
      expect(session).not.toHaveProperty('contact');
    }
  });
});
