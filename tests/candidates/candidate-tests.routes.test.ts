import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import { hashPassword } from '../../server/utils/password.js';
import { certifyLegacyAgent } from '../helpers/training.js';
import { releaseExpiredCooldowns } from '../../server/services/candidateTests.js';

/**
 * D16/D17 — TESTS CANDIDATS.
 *
 * Ce que ces tests figent :
 *   - un test est un lot de vrais prospects réservé à UN candidat, 100 par
 *     défaut, sans date de fin ;
 *   - le candidat travaille via la file normale (gate de formation inclus) ;
 *   - le refus désactive le compte (soft delete), rend les non-travaillés au
 *     pool et place les travaillés en cooldown ;
 *   - un cooldown actif exclut le prospect de toute nouvelle campagne ;
 *   - la libération du cooldown est manuelle, sans durée inventée ;
 *   - l'acceptation ne désactive pas le compte et laisse le lot actif.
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

const PASSWORD = 'candidate-tests-password';
let app: any;
let pg: PGlite;
let db: any;

let adminId = 0;
let candidateId = 0;
let candidate2Id = 0;
let otherAgentId = 0;
let adminToken = '';
let candidateToken = '';
let otherAgentToken = '';

let testCampaignId = 0;
let testId = 0;
let workedContactId = 0;
let unworkedContactId = 0;
let cooldownContactId = 0;

const auth = (req: request.Test, token = adminToken) =>
  req.set('Authorization', `Bearer ${token}`);

async function insertUser(name: string, email: string, role: string): Promise<number> {
  const [row] = await db
    .insert(schema.users)
    .values({ name, email, password: await hashPassword(PASSWORD), role })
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
    .values({ businessName: 'Prospect candidat', city: 'Lausanne', ...overrides })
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

  adminId = await insertUser('Admin Candidats', 'admin-candidats@test.ch', 'admin');
  candidateId = await insertUser('Candidat Un', 'candidat-un@test.ch', 'agent');
  candidate2Id = await insertUser('Candidat Deux', 'candidat-deux@test.ch', 'agent');
  otherAgentId = await insertUser('Agent Autre', 'agent-autre@test.ch', 'agent');
  await certifyLegacyAgent(db, candidateId);

  // 4 prospects éligibles + des cas exclus.
  const eligibleA = await insertContact({ businessName: 'Candidat Éligible A' });
  const eligibleB = await insertContact({ businessName: 'Candidat Éligible B' });
  await insertContact({ businessName: 'Candidat Éligible C' });
  await insertContact({ businessName: 'Candidat Éligible D' });
  await insertContact({ businessName: 'Candidat DNC', dnc: 1 });
  await insertContact({ businessName: 'Candidat Archivé', archivedAt: new Date() });
  await insertContact({ businessName: 'Candidat Assigné', assignedTo: otherAgentId });

  // Un prospect déjà dans une campagne active ne doit pas entrer dans le test.
  const [activeCampaign] = await db
    .insert(schema.campaigns)
    .values({ name: 'Campagne active existante', status: 'active' })
    .returning();
  const inCampaign = await insertContact({ businessName: 'Candidat Campagne active' });
  await db.insert(schema.queueItems).values({
    campaignId: activeCampaign.id,
    contactId: inCampaign.id,
    status: 'pending',
  });

  workedContactId = eligibleA.id;
  unworkedContactId = eligibleB.id;

  const mod: any = await import('../../server/index.js');
  app = mod.default ?? mod.app;
  adminToken = await login('admin-candidats@test.ch');
  candidateToken = await login('candidat-un@test.ch');
  otherAgentToken = await login('agent-autre@test.ch');
});

afterAll(async () => {
  await pg?.close();
});

describe('D16 — création et travail du test candidat', () => {
  it('réserve un lot de prospects réels, sans les assigner avant le claim', async () => {
    const res = await auth(request(app).post('/api/admin/candidate-tests')).send({
      candidateUserId: candidateId,
      targetProspects: 2,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.test).toMatchObject({
      candidateUserId: candidateId,
      status: 'active',
      targetProspects: 2,
      prospectsTotal: 2,
    });
    testId = res.body.test.id;
    testCampaignId = res.body.test.campaignId;

    const items = await db
      .select()
      .from(schema.queueItems)
      .where(eq(schema.queueItems.campaignId, testCampaignId));
    expect(items).toHaveLength(2);
    expect(items.every((item: any) => item.assignedTo === candidateId)).toBe(true);
    expect(items.every((item: any) => item.status === 'pending')).toBe(true);

    // Les contacts restent dans la file partagée jusqu'au claim : aucune
    // assignation en masse ne fuit dans « Mes prospects ».
    const contacts = await db
      .select({ id: schema.contacts.id, assignedTo: schema.contacts.assignedTo })
      .from(schema.contacts)
      .where(inArray(schema.contacts.id, [workedContactId, unworkedContactId]));
    expect(contacts).toHaveLength(2);
    expect(contacts.every((row: any) => row.assignedTo === null)).toBe(true);

    cooldownContactId = workedContactId;
  });

  it('refuse un second test actif et les appels agent', async () => {
    const duplicate = await auth(request(app).post('/api/admin/candidate-tests')).send({
      candidateUserId: candidateId,
      targetProspects: 1,
    });
    expect(duplicate.status).toBe(409);
    expect(duplicate.body.code).toBe('candidate_test_exists');

    const agentList = await auth(request(app).get('/api/admin/candidate-tests'), candidateToken);
    expect(agentList.status).toBe(403);
    const agentCreate = await auth(request(app).post('/api/admin/candidate-tests'), candidateToken)
      .send({ candidateUserId: candidateId });
    expect(agentCreate.status).toBe(403);
  });

  it('permet au candidat de claim puis de travailler un prospect ; la progression suit', async () => {
    const next = await auth(request(app).get('/api/queue/next'), candidateToken);
    expect(next.status, JSON.stringify(next.body)).toBe(200);
    expect(next.body.campaign.id).toBe(testCampaignId);
    const claimedContactId = Number(next.body.contact.id);
    workedContactId = claimedContactId;

    // Le claim a bien transféré l'ownership au candidat.
    const [claimed] = await db
      .select({ assignedTo: schema.contacts.assignedTo })
      .from(schema.contacts)
      .where(eq(schema.contacts.id, claimedContactId));
    expect(claimed.assignedTo).toBe(candidateId);

    await db.insert(schema.calls).values({
      contactId: claimedContactId,
      userId: candidateId,
      userName: 'Candidat Un',
      result: 'pas_decroche',
      clientRef: 'candidate-test-call',
    });

    const list = await auth(request(app).get('/api/admin/candidate-tests'));
    expect(list.status).toBe(200);
    const test = list.body.tests.find((row: any) => row.id === testId);
    expect(test.worked).toBe(1);
    expect(test.remaining).toBe(1);
  });
});

describe('D17 — refus, pool et cooldown', () => {
  it('désactive le candidat, rend les non-travaillés au pool et met les travaillés en cooldown', async () => {
    const unworked = await db
      .select({ id: schema.queueItems.id, contactId: schema.queueItems.contactId })
      .from(schema.queueItems)
      .where(and(
        eq(schema.queueItems.campaignId, testCampaignId),
        eq(schema.queueItems.status, 'pending'),
      ));
    expect(unworked).toHaveLength(1);
    unworkedContactId = unworked[0].contactId;

    const rejected = await auth(
      request(app).post(`/api/admin/candidate-tests/${testId}/decision`),
    ).send({ decision: 'rejected', note: 'Pas assez de volume, ton hésitant.' });
    expect(rejected.status, JSON.stringify(rejected.body)).toBe(200);
    expect(rejected.body.test.status).toBe('rejected');
    expect(rejected.body.candidateDisabled).toBe(true);
    expect(rejected.body.workedCooled).toBe(1);
    expect(rejected.body.unworkedReturned).toBe(1);

    const [user] = await db
      .select({ disabledAt: schema.users.disabledAt })
      .from(schema.users)
      .where(eq(schema.users.id, candidateId));
    expect(user.disabledAt).toBeTruthy();

    const [campaign] = await db
      .select({ status: schema.campaigns.status })
      .from(schema.campaigns)
      .where(eq(schema.campaigns.id, testCampaignId));
    expect(campaign.status).toBe('closed');

    // Le prospect non travaillé est sorti de la file et reste dans le pool.
    const [unworkedContact] = await db
      .select({ assignedTo: schema.contacts.assignedTo })
      .from(schema.contacts)
      .where(eq(schema.contacts.id, unworkedContactId));
    expect(unworkedContact.assignedTo).toBeNull();
    const [unworkedItem] = await db
      .select({
        id: schema.queueItems.id,
        status: schema.queueItems.status,
        lastOutcome: schema.queueItems.lastOutcome,
      })
      .from(schema.queueItems)
      .where(and(
        eq(schema.queueItems.campaignId, testCampaignId),
        eq(schema.queueItems.contactId, unworkedContactId),
      ));
    expect(unworkedItem.status).toBe('skipped');
    expect(unworkedItem.lastOutcome).toBe('candidate_rejected_unworked');

    // Le retrait d'une fiche JAMAIS claimée passe par la transition système
    // `pending -> skipped` : journal + audit réels, plus d'UPDATE de statut brut.
    const unworkedTransitions = await db
      .select()
      .from(schema.queueItemTransitions)
      .where(eq(schema.queueItemTransitions.queueItemId, unworkedItem.id));
    expect(
      unworkedTransitions.map((row: any) => `${row.fromStatus}->${row.toStatus}:${row.event}`),
    ).toEqual(['pending->skipped:skip']);
    const unworkedAudits = await db
      .select()
      .from(schema.auditLog)
      .where(and(
        eq(schema.auditLog.entity, 'queue_item'),
        eq(schema.auditLog.entityId, unworkedItem.id),
      ));
    expect(unworkedAudits.map((row: any) => row.action)).toContain('skip');

    // Le prospect travaillé reste attaché au candidat désactivé et a un
    // cooldown actif.
    const [workedContact] = await db
      .select({ assignedTo: schema.contacts.assignedTo })
      .from(schema.contacts)
      .where(eq(schema.contacts.id, workedContactId));
    expect(workedContact.assignedTo).toBe(candidateId);
    const allCooldowns = await db
      .select()
      .from(schema.contactCooldowns)
      .where(and(
        eq(schema.contactCooldowns.contactId, workedContactId),
        isNull(schema.contactCooldowns.releasedAt),
      ));
    expect(allCooldowns).toHaveLength(1);
    expect(allCooldowns[0].until).toBeTruthy();
    const untilMs = new Date(allCooldowns[0].until).getTime();
    const days = (untilMs - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(29);
    expect(days).toBeLessThan(31);
    expect(allCooldowns[0].candidateTestId).toBe(testId);

    // L'appel et le compte existent toujours : soft delete, pas de DELETE.
    const call = await db
      .select({ id: schema.calls.id })
      .from(schema.calls)
      .where(eq(schema.calls.clientRef, 'candidate-test-call'));
    expect(call).toHaveLength(1);
    const candidateAccount = await db
      .select({ id: schema.users.id, disabledAt: schema.users.disabledAt })
      .from(schema.users)
      .where(eq(schema.users.id, candidateId));
    expect(candidateAccount[0].id).toBe(candidateId);
    expect(candidateAccount[0].disabledAt).toBeTruthy();

    const audits = await db
      .select({ action: schema.auditLog.action })
      .from(schema.auditLog)
      .where(eq(schema.auditLog.entity, 'candidate_test'));
    expect(audits.map((row: any) => row.action)).toContain('create');
    expect(audits.map((row: any) => row.action)).toContain('reject');
  });

  it('exclut un cooldown de toute nouvelle campagne, puis le libère manuellement', async () => {
    const campaign = await auth(request(app).post('/api/queue/campaigns')).send({
      name: 'Campagne après refus',
      status: 'active',
    });
    expect(campaign.status, JSON.stringify(campaign.body)).toBe(201);
    const otherCampaignId = campaign.body.campaign.id as number;

    const refused = await auth(
      request(app).post(`/api/queue/campaigns/${otherCampaignId}/contacts`),
    ).send({ contactIds: [workedContactId] });
    expect(refused.status, JSON.stringify(refused.body)).toBe(201);
    expect(refused.body.added).toBe(0);

    // Le non-travaillé, lui, est bien revenu au pool.
    const pool = await auth(
      request(app).post(`/api/queue/campaigns/${otherCampaignId}/contacts`),
    ).send({ contactIds: [unworkedContactId] });
    expect(pool.status, JSON.stringify(pool.body)).toBe(201);
    expect(pool.body.added).toBe(1);

    const released = await auth(
      request(app).post(`/api/admin/candidate-tests/${testId}/release-cooldowns`),
    );
    expect(released.status, JSON.stringify(released.body)).toBe(200);
    expect(released.body.released).toBe(1);
    expect(released.body.test.cooldownActive).toBe(0);

    const [contact] = await db
      .select({ assignedTo: schema.contacts.assignedTo })
      .from(schema.contacts)
      .where(eq(schema.contacts.id, workedContactId));
    expect(contact.assignedTo).toBeNull();

    const accepted = await auth(
      request(app).post(`/api/queue/campaigns/${otherCampaignId}/contacts`),
    ).send({ contactIds: [workedContactId] });
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(201);
    expect(accepted.body.added).toBe(1);
  });
});

describe('D16 — acceptation et défaut à 100', () => {
  it('accepte un second candidat sans le désactiver, avec 100 prospects par défaut', async () => {
    const created = await auth(request(app).post('/api/admin/candidate-tests')).send({
      candidateUserId: candidate2Id,
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.test.targetProspects).toBe(100);
    expect(created.body.test.prospectsTotal).toBeGreaterThan(0);
    expect(created.body.test.prospectsTotal).toBeLessThan(100);

    const accepted = await auth(
      request(app).post(`/api/admin/candidate-tests/${created.body.test.id}/decision`),
    ).send({ decision: 'accepted', note: 'Bon potentiel.' });
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
    expect(accepted.body.test.status).toBe('accepted');
    expect(accepted.body.candidateDisabled).toBe(false);

    const [user] = await db
      .select({ disabledAt: schema.users.disabledAt })
      .from(schema.users)
      .where(eq(schema.users.id, candidate2Id));
    expect(user.disabledAt).toBeNull();

    const [campaign] = await db
      .select({ status: schema.campaigns.status })
      .from(schema.campaigns)
      .where(eq(schema.campaigns.id, created.body.test.campaignId));
    expect(campaign.status).toBe('active');
  });
});


describe('D24 — libération automatique des cooldowns échus', () => {
  it('libère un cooldown arrivé à échéance et rend le prospect au pool', async () => {
    const [contact] = await db
      .insert(schema.contacts)
      .values({ businessName: 'Prospect cooldown expiré', city: 'Lausanne', assignedTo: candidateId })
      .returning();
    await db.insert(schema.contactCooldowns).values({
      contactId: contact.id,
      userId: candidateId,
      reason: 'candidate_rejected',
      startedAt: new Date(Date.now() - 31 * 86_400_000),
      until: new Date(Date.now() - 86_400_000),
    });

    const released = await releaseExpiredCooldowns();
    expect(released).toBeGreaterThanOrEqual(1);

    const [after] = await db
      .select({ assignedTo: schema.contacts.assignedTo })
      .from(schema.contacts)
      .where(eq(schema.contacts.id, contact.id));
    expect(after.assignedTo).toBeNull();

    const [cooldown] = await db
      .select({ releasedAt: schema.contactCooldowns.releasedAt })
      .from(schema.contactCooldowns)
      .where(eq(schema.contactCooldowns.contactId, contact.id));
    expect(cooldown.releasedAt).toBeTruthy();
  });
});
