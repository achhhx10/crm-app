import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { and, eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import { hashPassword } from '../../server/utils/password.js';
import { certifyLegacyAgent } from '../helpers/training.js';

/**
 * C — PERDRE UNE AFFAIRE N'ÉCRASE PAS LA SIGNATURE D'UNE AUTRE.
 *
 * Un prospect peut porter plusieurs affaires. Si A est signée puis que B est
 * perdue, l'étape du prospect doit rester « signe » : sinon `contacts.stage`
 * retombe en « perdu », le prévisionnel et la fiche mentent, et l'historique
 * du contrat gagné est réécrit. Aucune transition « contact perdu » ne doit
 * être écrite dans ce cas ; le motif est tracé dans l'audit de la perte.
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

const PASSWORD = 'deal-lose-password';

let app: any;
let pg: PGlite;
let db: any;
let agentId = 0;
let agentToken = '';

async function insertAgent(): Promise<number> {
  const [row] = await db
    .insert(schema.users)
    .values({
      name: 'Agent perte',
      email: 'agent-lose@deal-lose.test',
      password: await hashPassword(PASSWORD),
      role: 'agent',
      canClose: true,
    })
    .returning();
  return row.id as number;
}

async function insertContact(businessName: string): Promise<number> {
  const [row] = await db
    .insert(schema.contacts)
    .values({
      businessName,
      city: 'Lausanne',
      activity: 'menuiserie',
      source: 'google_maps',
      stage: 'proposition_envoyee',
      assignedTo: agentId,
    })
    .returning();
  return row.id as number;
}

async function insertDeal(contactId: number, amount = 1_000): Promise<number> {
  const [row] = await db
    .insert(schema.deals)
    .values({
      contactId,
      amount,
      siteType: 'vitrine_simple',
      status: 'en_cours',
      assignedTo: agentId,
    })
    .returning();
  return row.id as number;
}

async function contactRow(contactId: number) {
  const [row] = await db.select().from(schema.contacts).where(eq(schema.contacts.id, contactId));
  return row;
}

async function stageHistory(contactId: number) {
  return db
    .select()
    .from(schema.contactStageHistory)
    .where(eq(schema.contactStageHistory.contactId, contactId))
    .orderBy(schema.contactStageHistory.id);
}

async function dealAudit(dealId: number) {
  return db
    .select()
    .from(schema.auditLog)
    .where(and(eq(schema.auditLog.entity, 'deal'), eq(schema.auditLog.entityId, dealId)))
    .orderBy(schema.auditLog.id);
}

async function contactActivity(contactId: number) {
  return db
    .select()
    .from(schema.activityEvents)
    .where(eq(schema.activityEvents.contactId, contactId));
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

  agentId = await insertAgent();
  await certifyLegacyAgent(db, agentId);

  const mod: any = await import('../../server/index.js');
  app = mod.default ?? mod.app;

  const login = await request(app)
    .post('/api/auth/login')
    .send({ email: 'agent-lose@deal-lose.test', password: PASSWORD });
  expect(login.status, JSON.stringify(login.body)).toBe(200);
  agentToken = login.body.token;
});

afterAll(async () => {
  await pg?.close();
});

describe('C — perdre une affaire secondaire', () => {
  it('conserve l’étape signe quand une autre affaire de la fiche est signée', async () => {
    const contactId = await insertContact('Boulangerie Deux Affaires');
    const signedDealId = await insertDeal(contactId, 2_400);
    const lostDealId = await insertDeal(contactId, 900);

    const signed = await request(app)
      .post(`/api/deals/${signedDealId}/transitions`)
      .set('Authorization', `Bearer ${agentToken}`)
      .send({ event: 'sign', expectedFrom: 'en_cours', reason: 'Contrat principal' });
    expect(signed.status, JSON.stringify(signed.body)).toBe(200);
    expect((await contactRow(contactId)).stage).toBe('signe');

    const lost = await request(app)
      .post(`/api/deals/${lostDealId}/transitions`)
      .set('Authorization', `Bearer ${agentToken}`)
      .send({ event: 'lose', expectedFrom: 'en_cours', reason: 'Devis annexe refusé' });
    expect(lost.status, JSON.stringify(lost.body)).toBe(200);
    expect(lost.body.deal.status).toBe('perdu');
    // La réponse de transition reflète l'étape RÉELLE du prospect.
    expect(lost.body.deal.signedAt).toBeNull();

    expect((await contactRow(contactId)).stage).toBe('signe');

    // Aucune transition « contact perdu » : l'historique ne contient que le
    // passage à « signe » provoqué par l'affaire principale.
    const history = await stageHistory(contactId);
    expect(history.map((row: any) => row.toStage)).toEqual(['signe']);

    const audits = await dealAudit(lostDealId);
    expect(audits).toHaveLength(1);
    expect(audits[0].action).toBe('lose');
    expect(audits[0].after).toMatchObject({
      status: 'perdu',
      contactStage: 'signe',
      contactStageSkipReason: 'other_signed_deal',
    });

    // L'affaire signée n'a pas bougé.
    const [signedDeal] = await db
      .select()
      .from(schema.deals)
      .where(eq(schema.deals.id, signedDealId));
    expect(signedDeal.status).toBe('signe');
    expect(signedDeal.signedAt).not.toBeNull();

    const activity = await contactActivity(contactId);
    expect(activity.map((event: any) => event.kind)).not.toContain('contact.stage_changed');
  });

  it('met le prospect en perdu quand aucune autre affaire de la fiche n’est signée', async () => {
    const contactId = await insertContact('Garage Affaire Unique');
    const dealId = await insertDeal(contactId);

    const lost = await request(app)
      .post(`/api/deals/${dealId}/transitions`)
      .set('Authorization', `Bearer ${agentToken}`)
      .send({ event: 'lose', expectedFrom: 'en_cours', reason: 'Budget refusé' });
    expect(lost.status, JSON.stringify(lost.body)).toBe(200);
    expect(lost.body.deal.status).toBe('perdu');

    expect((await contactRow(contactId)).stage).toBe('perdu');

    const history = await stageHistory(contactId);
    expect(history.map((row: any) => row.toStage)).toEqual(['perdu']);

    const audits = await dealAudit(dealId);
    expect(audits).toHaveLength(1);
    expect(audits[0].after).toMatchObject({
      status: 'perdu',
      contactStage: 'perdu',
      contactStageSkipReason: null,
    });
  });
});
