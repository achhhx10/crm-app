import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { asc, eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import { hashPassword } from '../../server/utils/password.js';
import {
  CAMPAIGN_TRANSITIONS,
  allowedCampaignEvents,
  allowedCampaignTargets,
} from '../../server/domain/campaign.machine.js';
import {
  QueueError,
  claimNext,
  createCampaign,
  enqueueContacts,
  setCampaignStatus,
  updateCampaign,
} from '../../server/services/queue.js';

/**
 * P1.1 — CYCLE DE VIE D'UNE CAMPAGNE.
 *
 * Le statut n'est pas un champ libre. Ces tests figent la matrice
 * (`draft→active→paused↔active→closed`, `closed` terminal), la fermeture qui
 * pose `endAt`, l'audit de chaque transition et le fait qu'une fermeture ne
 * fait pas disparaître les claims en cours.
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

const PASSWORD = 'campaign-state-password';

let app: any;
let pg: PGlite;
let db: any;
let adminId = 0;
let agentId = 0;
let adminToken = '';
let contactSeq = 0;

const auth = (req: request.Test, token = adminToken) => req.set('Authorization', `Bearer ${token}`);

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

async function newContact(): Promise<number> {
  contactSeq += 1;
  const [row] = await db
    .insert(schema.contacts)
    .values({
      businessName: `Campagne Contact ${contactSeq}`,
      city: 'Lausanne',
      activity: 'menuiserie',
      source: 'google_maps',
      phone: `+4121${String(200_000 + contactSeq)}`,
    })
    .returning();
  return row.id as number;
}

async function campaignAudits(campaignId: number) {
  return db
    .select()
    .from(schema.auditLog)
    .where(eq(schema.auditLog.entityId, campaignId))
    .orderBy(asc(schema.auditLog.id));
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

  adminId = await insertUser('Admin Campagne', 'admin-campagne@test.ch', 'admin');
  agentId = await insertUser('Agent Campagne', 'agent-campagne@test.ch', 'agent');

  const mod: any = await import('../../server/index.js');
  app = mod.default ?? mod.app;
  adminToken = await login('admin-campagne@test.ch');
});

afterAll(async () => {
  await pg?.close();
});

beforeEach(async () => {
  await db.execute('DELETE FROM calls');
  await db.execute('DELETE FROM call_sessions');
  await db.execute('DELETE FROM queue_claims');
  await db.execute('DELETE FROM queue_items');
  await db.execute('DELETE FROM campaigns');
  await db.execute('DELETE FROM audit_log');
});

describe('campagne — matrice de transition', () => {
  it('déclare exactement les arêtes produit et aucun retour depuis closed', () => {
    const edges = CAMPAIGN_TRANSITIONS.map((definition) => `${definition.from}->${definition.to}`);
    expect(edges.sort()).toEqual([
      'active->closed',
      'active->paused',
      'draft->active',
      'paused->active',
      'paused->closed',
    ].sort());
    expect(allowedCampaignTargets('draft')).toEqual(['active']);
    expect(allowedCampaignTargets('closed')).toEqual([]);
    expect(allowedCampaignEvents('closed')).toEqual([]);
  });

  it('parcourt draft → active → paused → active → closed et ferme définitivement', async () => {
    const created = await createCampaign({ name: 'Cycle complet', createdBy: adminId });
    const campaignId = created.campaign.id;

    const activated = await setCampaignStatus(campaignId, 'active', adminId);
    expect(activated.status).toBe('active');

    const paused = await setCampaignStatus(campaignId, 'paused', adminId);
    expect(paused.status).toBe('paused');

    const resumed = await setCampaignStatus(campaignId, 'active', adminId);
    expect(resumed.status).toBe('active');

    const closed = await setCampaignStatus(campaignId, 'closed', adminId);
    expect(closed.status).toBe('closed');
    expect(closed.endAt).toBeInstanceOf(Date);
    expect(closed.endAt!.getTime()).toBeGreaterThan(Date.now() - 60_000);

    const audits = await campaignAudits(campaignId);
    expect(audits.map((row: any) => row.action)).toEqual(['activate', 'pause', 'resume', 'close']);
    expect(audits.every((row: any) => row.actorUserId === adminId)).toBe(true);
    expect(audits[3].before).toMatchObject({ status: 'active' });
    expect(audits[3].after).toMatchObject({ status: 'closed', event: 'close' });

    for (const target of ['active', 'paused'] as const) {
      await expect(setCampaignStatus(campaignId, target, adminId)).rejects.toMatchObject({
        status: 409,
        code: 'invalid_transition',
        details: { current: 'closed', allowedEvents: [] },
      });
    }

    const [row] = await db.select().from(schema.campaigns).where(eq(schema.campaigns.id, campaignId));
    expect(row.status).toBe('closed');
  });

  it('refuse les arêtes absentes sans modifier le statut ni écrire d’audit', async () => {
    const draft = await createCampaign({ name: 'Brouillon intact', createdBy: adminId });

    await expect(setCampaignStatus(draft.campaign.id, 'paused', adminId)).rejects.toMatchObject({
      status: 409,
      code: 'invalid_transition',
      details: { current: 'draft', allowedEvents: ['activate'] },
    });
    // Le PATCH générique suit la même matrice : pas de draft → closed.
    await expect(updateCampaign(draft.campaign.id, { status: 'closed' }, adminId)).rejects.toMatchObject({
      status: 409,
      code: 'invalid_transition',
    });

    const [row] = await db.select().from(schema.campaigns).where(eq(schema.campaigns.id, draft.campaign.id));
    expect(row).toMatchObject({ status: 'draft', endAt: null });
    expect(await campaignAudits(draft.campaign.id)).toHaveLength(0);
  });

  it('accepte seulement draft/active à la création', async () => {
    for (const status of ['paused', 'closed'] as const) {
      await expect(
        createCampaign({ name: `Création ${status}`, status, createdBy: adminId }),
      ).rejects.toMatchObject({ status: 400, code: 'invalid_initial_status' });
    }

    const active = await createCampaign({ name: 'Création active', status: 'active', createdBy: adminId });
    expect(active.campaign.status).toBe('active');
  });

  it('une fermeture ne perd pas les claims actifs', async () => {
    const created = await createCampaign({
      name: 'Campagne avec travail en cours',
      status: 'active',
      createdBy: adminId,
    });
    const campaignId = created.campaign.id;
    const contactId = await newContact();
    await enqueueContacts(campaignId, { contactIds: [contactId] });

    const claimed = await claimNext(agentId, { campaignId });
    expect(claimed.ok, JSON.stringify(claimed)).toBe(true);
    if (!claimed.ok) return;

    const closed = await setCampaignStatus(campaignId, 'closed', adminId);
    expect(closed.status).toBe('closed');

    // La fiche reste claimée : la fermeture empêche de NOUVEAUX claims, elle
    // ne détruit pas le travail en cours et ne réécrit pas l'item.
    const [claim] = await db
      .select()
      .from(schema.queueClaims)
      .where(eq(schema.queueClaims.id, claimed.claim.id));
    expect(claim.releasedAt).toBeNull();
    expect(claim.userId).toBe(agentId);

    const [item] = await db
      .select()
      .from(schema.queueItems)
      .where(eq(schema.queueItems.id, claimed.item.id));
    expect(item).toMatchObject({ status: 'claimed', assignedTo: agentId });
  });
});

describe('campagne — routes HTTP', () => {
  it('pause/resume/close passent par le même garde et refusent closed → resume', async () => {
    const created = await auth(request(app).post('/api/queue/campaigns')).send({ name: 'Route cycle' });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const id = created.body.campaign.id;
    expect(created.body.campaign.status).toBe('draft');

    const activated = await auth(request(app).patch(`/api/queue/campaigns/${id}`)).send({ status: 'active' });
    expect(activated.status, JSON.stringify(activated.body)).toBe(200);
    expect(activated.body.campaign.status).toBe('active');

    const paused = await auth(request(app).post(`/api/queue/campaigns/${id}/pause`));
    expect(paused.status, JSON.stringify(paused.body)).toBe(200);
    expect(paused.body.campaign.status).toBe('paused');

    const resumed = await auth(request(app).post(`/api/queue/campaigns/${id}/resume`));
    expect(resumed.status, JSON.stringify(resumed.body)).toBe(200);
    expect(resumed.body.campaign.status).toBe('active');

    const closed = await auth(request(app).post(`/api/queue/campaigns/${id}/close`));
    expect(closed.status, JSON.stringify(closed.body)).toBe(200);
    expect(closed.body.campaign.status).toBe('closed');
    expect(closed.body.campaign.endAt).toBeTruthy();

    const reopen = await auth(request(app).post(`/api/queue/campaigns/${id}/resume`));
    expect(reopen.status).toBe(409);
    expect(reopen.body).toMatchObject({ code: 'invalid_transition', current: 'closed', allowedEvents: [] });

    const patchReopen = await auth(request(app).patch(`/api/queue/campaigns/${id}`)).send({ status: 'active' });
    expect(patchReopen.status).toBe(409);
    expect(patchReopen.body.code).toBe('invalid_transition');
  });

  it('refuse une création en pause/fermée, accepte active', async () => {
    const paused = await auth(request(app).post('/api/queue/campaigns')).send({
      name: 'Route pause',
      status: 'paused',
    });
    expect(paused.status).toBe(400);
    expect(paused.body.code).toBe('invalid_initial_status');

    const active = await auth(request(app).post('/api/queue/campaigns')).send({
      name: 'Route active',
      status: 'active',
    });
    expect(active.status, JSON.stringify(active.body)).toBe(201);
    expect(active.body.campaign.status).toBe('active');
  });
});

// Garde-fou : le type d'erreur reste exporté et utilisable par les routes.
it('QueueError porte le statut HTTP', () => {
  const error = new QueueError(409, 'invalid_transition', 'refusé');
  expect(error.status).toBe(409);
  expect(error.code).toBe('invalid_transition');
});
