import { PGlite } from '@electric-sql/pglite';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/pglite';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import { hashPassword } from '../../server/utils/password.js';

/**
 * P2 — supervision live de l'équipe (`GET /api/admin/teams/live`).
 *
 * On exerce l'application Express réelle contre PGlite, avec les mêmes
 * contraintes que la production : admin uniquement, une seule lecture
 * agrégée, présence déclarée, appel en cours et claim actif.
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

const PASSWORD = 'supervision-live-password';

let app: any;
let pg: PGlite;
let db: any;

let adminToken = '';
let agent1Token = '';
let agent1Id = 0;
let agent2Id = 0;
let campaignId = 0;
let callContactId = 0;
let queueContactId = 0;
let queueItemId = 0;

const auth = (req: request.Test, token = adminToken) => req.set('Authorization', `Bearer ${token}`);

async function insertUser(name: string, email: string, role: string): Promise<number> {
  const [row] = await db
    .insert(schema.users)
    .values({ name, email, password: await hashPassword(PASSWORD), role })
    .returning();
  return row.id as number;
}

async function insertContact(businessName: string, overrides: Record<string, unknown> = {}): Promise<number> {
  const [row] = await db
    .insert(schema.contacts)
    .values({
      businessName,
      contactName: null,
      city: 'Lausanne',
      activity: 'menuiserie',
      source: 'google_maps',
      ...overrides,
    })
    .returning();
  return row.id as number;
}

async function login(email: string): Promise<string> {
  const res = await request(app).post('/api/auth/login').send({ email, password: PASSWORD });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.token;
}

beforeAll(async () => {
  // HORLOGE FIGÉE : `getTeamLive` compare `calls.date` (UTC naïf) à
  // `date_trunc('day', now())` évalué dans le fuseau de session PGlite
  // (Etc/GMT-1). Entre 00:00 et 02:00 CEST, les appels créés à `new Date()`
  // sortent du « jour » de la session (callsToday/rdvToday à 0). Figer Date
  // (PGlite lit Date.now() pour now()) supprime cette dépendance horaire.
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-10-25T11:00:00.000Z')); // midi à Zurich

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

  await insertUser('Admin Supervision', 'admin-supervision@test.ch', 'admin');
  agent1Id = await insertUser('Agent En Appel', 'agent1-supervision@test.ch', 'agent');
  agent2Id = await insertUser('Agent En File', 'agent2-supervision@test.ch', 'agent');

  const [campaign] = await db
    .insert(schema.campaigns)
    .values({ name: 'Campagne Live', status: 'active', updatedAt: new Date() })
    .returning();
  campaignId = campaign.id;

  const callContact = await insertContact('Appel En Cours SA', { assignedTo: agent1Id });
  callContactId = callContact;
  queueContactId = await insertContact('File Active SARL', { assignedTo: agent2Id });
  const dueContact = await insertContact('Relance Oubliée SA', { assignedTo: agent2Id });

  // agent1 est en appel depuis 65 secondes : le timer doit partir de connectedAt.
  const connectedAt = new Date(Date.now() - 65_000);
  await db.insert(schema.callSessions).values({
    contactId: callContactId,
    userId: agent1Id,
    campaignId,
    state: 'in_call',
    startedAt: new Date(connectedAt.getTime() - 20_000),
    connectedAt,
    updatedAt: new Date(),
  });

  // agent2 détient une prise en charge active, non expirée.
  //
  // `claimed_at` / `expires_at` sont écrits avec l'horloge de la BASE, comme le
  // fait `claimOnce` (`NOW()`, jamais `new Date()`). Le service compare ensuite
  // ces colonnes à `NOW()` ; les semer avec un `Date` JS les décalerait du
  // fuseau de PGlite et le claim apparaîtrait expiré.
  const [item] = await db
    .insert(schema.queueItems)
    .values({
      campaignId,
      contactId: queueContactId,
      assignedTo: agent2Id,
      status: 'claimed',
      claimedAt: sql`NOW() - interval '5 minutes'` as unknown as Date,
      claimExpiresAt: sql`NOW() + interval '10 minutes'` as unknown as Date,
      updatedAt: new Date(),
    })
    .returning();
  queueItemId = item.id;
  await db.insert(schema.queueClaims).values({
    queueItemId,
    userId: agent2Id,
    claimedAt: sql`NOW() - interval '5 minutes'` as unknown as Date,
    expiresAt: sql`NOW() + interval '10 minutes'` as unknown as Date,
  });

  // Présence déclarée récente pour agent1.
  await db.insert(schema.repPresence).values({
    userId: agent1Id,
    status: 'online',
    note: 'Terrain Lausanne',
    since: new Date(Date.now() - 10 * 60_000),
    updatedAt: new Date(Date.now() - 60_000),
  });

  // agent2 n'a PAS de ligne rep_presence : sa présence doit être déduite de
  // son activité récente (événement il y a 2 minutes).
  //
  // `activity_events.created_at` est posé par `DEFAULT NOW()` dans le produit :
  // on sème donc avec `NOW()` pour rester dans la même horloge que la requête
  // `max(created_at) >= now() - interval '30 minutes'`.
  await db.execute(sql`
    INSERT INTO activity_events (kind, actor_user_id, actor_role, actor_name, summary, payload, visible_user_ids, created_at)
    VALUES ('call.logged', ${agent2Id}, 'agent', 'Agent En File', 'Appel sortant', '{}'::jsonb, NULL, NOW() - interval '2 minutes')
  `);

  // Appels du jour : agent1 4 appels dont 2 RDV ⇒ conversion 50 %.
  const today = new Date();
  for (const result of ['rdv_obtenu', 'rdv_obtenu', 'pas_interesse', 'pas_interesse']) {
    await db.insert(schema.calls).values({
      contactId: callContactId,
      userId: agent1Id,
      userName: 'Agent En Appel',
      date: today,
      duration: 60,
      result,
    });
  }
  await db.insert(schema.calls).values({
    contactId: dueContact,
    userId: agent2Id,
    userName: 'Agent En File',
    date: today,
    duration: 30,
    result: 'pas_decroche',
  });
  // Dernière suite du prospect due : la relance est en retard pour agent2.
  await db.insert(schema.calls).values({
    contactId: dueContact,
    userId: agent2Id,
    userName: 'Agent En File',
    date: new Date(Date.now() - 86_400_000),
    duration: 30,
    result: 'a_rappeler',
    nextStep: 'Rappeler le gérant',
    nextStepAt: new Date(Date.now() - 3_600_000),
  });

  // Deals : un ouvert + un signé ce mois pour agent1.
  await db.insert(schema.deals).values([
    { contactId: callContactId, amount: 5_000, status: 'en_cours', assignedTo: agent1Id },
    { contactId: callContactId, amount: 12_000, status: 'signe', assignedTo: agent1Id, signedAt: new Date() },
  ]);

  const mod: any = await import('../../server/index.js');
  app = mod.default ?? mod.app;

  adminToken = await login('admin-supervision@test.ch');
  agent1Token = await login('agent1-supervision@test.ch');
});

afterAll(async () => {
  await pg?.close();
  vi.useRealTimers();
});

describe('P2 supervision — GET /api/admin/teams/live', () => {
  it('rend la présence, l’appel, la file et les compteurs sans N+1', async () => {
    const res = await auth(request(app).get('/api/admin/teams/live'));
    expect(res.status, JSON.stringify(res.body)).toBe(200);

    const members = res.body.members as any[];
    expect(members).toHaveLength(2);

    const agent1 = members.find((m) => m.userId === agent1Id);
    const agent2 = members.find((m) => m.userId === agent2Id);
    expect(agent1).toBeTruthy();
    expect(agent2).toBeTruthy();

    // Compatibilité : champs historiques toujours présents.
    expect(agent1).toMatchObject({
      name: 'Agent En Appel',
      callsToday: 4,
      rdvToday: 2,
      dealsOpen: 1,
      dealsSigned: 1,
      revenue: 12_000,
      overdue: 0,
    });
    expect(agent1.conversionRate).toBeCloseTo(0.5, 5);
    expect(agent1.dueFollowUps).toBe(0);
    expect(agent1.lastActivityAt).toBeNull();

    // Présence déclarée, fraîche (< 5 min).
    expect(agent1.presence).toMatchObject({
      status: 'online',
      note: 'Terrain Lausanne',
      stale: false,
    });
    expect(typeof agent1.presence.since).toBe('string');
    expect(typeof agent1.presence.updatedAt).toBe('string');

    // Appel actif : contact + campagne + bornes serveur.
    expect(agent1.currentCall).toMatchObject({
      state: 'in_call',
      contactId: callContactId,
      contactName: 'Appel En Cours SA',
      campaignId,
      campaignName: 'Campagne Live',
    });
    expect(typeof agent1.currentCall.connectedAt).toBe('string');
    expect(agent1.currentQueue).toBeNull();

    // agent2 : présence déduite de l'activité récente + claim actif.
    expect(agent2.presence.status).toBe('online');
    expect(agent2.currentCall).toBeNull();
    expect(agent2.currentQueue).toMatchObject({
      itemId: queueItemId,
      contactId: queueContactId,
      contactName: 'File Active SARL',
      campaignId,
      campaignName: 'Campagne Live',
    });
    expect(typeof agent2.currentQueue.expiresAt).toBe('string');
    expect(agent2.dueFollowUps).toBe(1);
    expect(agent2.overdue).toBe(1);
    expect(agent2.callsToday).toBe(1);
    expect(agent2.conversionRate).toBe(0);

    expect(typeof res.body.generatedAt).toBe('string');
  });

  it('refuse un agent (403) sans fuiter de données', async () => {
    const res = await auth(request(app).get('/api/admin/teams/live'), agent1Token);
    expect(res.status).toBe(403);
    expect(res.body.members).toBeUndefined();
  });

  it('refuse une requête non authentifiée (401)', async () => {
    const res = await request(app).get('/api/admin/teams/live');
    expect(res.status).toBe(401);
  });
});
