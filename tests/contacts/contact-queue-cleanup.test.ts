import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { and, asc, eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import { hashPassword } from '../../server/utils/password.js';

/**
 * ARCHIVAGE / FUSION — nettoyage de la file du prospect.
 *
 * Un prospect archivé, fusionné ou anonymisé ne doit plus être claimable :
 * claims libérés et items actionnables passés par l'exécuteur système. Ces
 * tests vérifient que l'archivage unitaire, l'archivage groupé et la fusion
 * font ce nettoyage DANS leur transaction, que la restauration ne ressuscite
 * pas un claim, et que l'anonymisation garde son comportement historique.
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

const PASSWORD = 'contact-queue-cleanup-password';

let app: any;
let pg: PGlite;
let db: any;

let adminId = 0;
let agentId = 0;
let adminToken = '';
let campaignId = 0;
let secondCampaignId = 0;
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

async function insertContact(overrides: Record<string, unknown> = {}): Promise<number> {
  contactSeq += 1;
  const [row] = await db
    .insert(schema.contacts)
    .values({
      businessName: `Prospect file ${contactSeq}`,
      phone: `+4179${String(300_000 + contactSeq)}`,
      city: 'Lausanne',
      stage: 'identifie',
      ...overrides,
    })
    .returning();
  return row.id as number;
}

async function insertQueueItem(
  contactId: number,
  status: 'pending' | 'claimed',
  targetCampaignId = campaignId,
): Promise<number> {
  const [row] = await db
    .insert(schema.queueItems)
    .values({
      campaignId: targetCampaignId,
      contactId,
      status,
      assignedTo: status === 'claimed' ? agentId : null,
      updatedAt: new Date(),
    })
    .returning();
  return row.id as number;
}

async function insertActiveClaim(itemId: number): Promise<number> {
  const [row] = await db
    .insert(schema.queueClaims)
    .values({
      queueItemId: itemId,
      userId: agentId,
      // `claimed_at` explicite : même correctif de fuseau que la suite
      // conformité (expires_at sérialisé en UTC par Drizzle).
      claimedAt: new Date(Date.now() - 1_000),
      expiresAt: new Date(Date.now() + 15 * 60_000),
      contactReassigned: false,
    })
    .returning();
  return row.id as number;
}

async function itemRow(itemId: number) {
  const [row] = await db.select().from(schema.queueItems).where(eq(schema.queueItems.id, itemId));
  return row;
}

async function claimRow(claimId: number) {
  const [row] = await db.select().from(schema.queueClaims).where(eq(schema.queueClaims.id, claimId));
  return row;
}

async function transitions(itemId: number) {
  return db
    .select()
    .from(schema.queueItemTransitions)
    .where(eq(schema.queueItemTransitions.queueItemId, itemId))
    .orderBy(asc(schema.queueItemTransitions.id));
}

async function auditRows(entity: string, entityId: number, action?: string) {
  const rows = await db
    .select()
    .from(schema.auditLog)
    .where(and(eq(schema.auditLog.entity, entity), eq(schema.auditLog.entityId, entityId)));
  return action ? rows.filter((row: any) => row.action === action) : rows;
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

  adminId = await insertUser('Admin File Contacts', 'admin-file-contacts@test.ch', 'admin');
  agentId = await insertUser('Agent File Contacts', 'agent-file-contacts@test.ch', 'agent');

  const [campaign] = await db
    .insert(schema.campaigns)
    .values({ name: 'Campagne nettoyage contacts', status: 'active', updatedAt: new Date() })
    .returning();
  campaignId = campaign.id;

  // L'index unique partiel n'autorise qu'UN item actif par (campagne,
  // prospect). Les scénarios pending + claimed utilisent donc deux campagnes.
  const [secondCampaign] = await db
    .insert(schema.campaigns)
    .values({ name: 'Campagne nettoyage contacts 2', status: 'active', updatedAt: new Date() })
    .returning();
  secondCampaignId = secondCampaign.id;

  const mod: any = await import('../../server/index.js');
  app = mod.default ?? mod.app;
  adminToken = await login('admin-file-contacts@test.ch');
});

afterAll(async () => {
  await pg?.close();
});

beforeEach(async () => {
  await db.execute('DELETE FROM calls');
  await db.execute('DELETE FROM call_sessions');
  await db.execute('DELETE FROM queue_claims');
  await db.execute('DELETE FROM queue_items');
  await db.execute('DELETE FROM audit_log');
});

describe('archivage unitaire', () => {
  it('libère les claims et sort les items actionnables par la machine', async () => {
    const contactId = await insertContact({ businessName: 'Archivage unitaire SA' });
    const pendingItemId = await insertQueueItem(contactId, 'pending');
    const claimedItemId = await insertQueueItem(contactId, 'claimed', secondCampaignId);
    const claimId = await insertActiveClaim(claimedItemId);

    const res = await auth(request(app).post(`/api/contacts/${contactId}/archive`));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({
      success: true,
      queueCleanup: { skippedItems: 2, releasedClaims: 1 },
    });

    const [contact] = await db.select().from(schema.contacts).where(eq(schema.contacts.id, contactId));
    expect(contact.archivedAt).toBeInstanceOf(Date);
    expect(contact.archivedBy).toBe(adminId);

    for (const itemId of [pendingItemId, claimedItemId]) {
      const item = await itemRow(itemId);
      expect(item).toMatchObject({
        status: 'skipped',
        assignedTo: null,
        lastOutcome: 'archived',
      });
      const journal = await transitions(itemId);
      expect(journal).toHaveLength(1);
      expect(journal[0]).toMatchObject({
        event: 'skip',
        toStatus: 'skipped',
        reason: 'archived',
        actorUserId: adminId,
      });
      const queueAudit = await auditRows('queue_item', itemId, 'skip');
      expect(queueAudit).toHaveLength(1);
      expect(JSON.stringify(queueAudit[0].after)).toContain('"reason":"archived"');
    }

    const claim = await claimRow(claimId);
    expect(claim.releasedAt).toBeInstanceOf(Date);
    expect(claim.releaseReason).toBe('archived');

    const contactAudit = await auditRows('contact', contactId, 'archive');
    expect(contactAudit).toHaveLength(1);
    expect(contactAudit[0].after).toMatchObject({
      queueCleanup: { skippedItems: 2, releasedClaims: 1 },
    });
  });

  it('la restauration ne ressuscite ni claim ni item skipped', async () => {
    const contactId = await insertContact({ businessName: 'Archivage puis restauration SA' });
    const itemId = await insertQueueItem(contactId, 'claimed');
    const claimId = await insertActiveClaim(itemId);

    expect((await auth(request(app).post(`/api/contacts/${contactId}/archive`))).status).toBe(200);
    expect((await auth(request(app).post(`/api/contacts/${contactId}/restore`))).status).toBe(200);

    const [contact] = await db.select().from(schema.contacts).where(eq(schema.contacts.id, contactId));
    expect(contact.archivedAt).toBeNull();

    const item = await itemRow(itemId);
    expect(item.status).toBe('skipped');
    expect(item.assignedTo).toBeNull();

    const claim = await claimRow(claimId);
    expect(claim.releasedAt).toBeInstanceOf(Date);
    expect(claim.releaseReason).toBe('archived');
    expect((await transitions(itemId))).toHaveLength(1);
  });
});

describe('archivage groupé', () => {
  it('traite tout le lot dans une transaction et audite chaque prospect', async () => {
    const first = await insertContact({ businessName: 'Lot Un SA' });
    const second = await insertContact({ businessName: 'Lot Deux SA' });
    const firstItem = await insertQueueItem(first, 'pending');
    const secondItem = await insertQueueItem(second, 'claimed', secondCampaignId);
    const claimId = await insertActiveClaim(secondItem);

    const res = await auth(request(app).put('/api/contacts/bulk-archive')).send({ ids: [first, second] });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({
      success: true,
      archived: 2,
      queueCleanup: { skippedItems: 2, releasedClaims: 1 },
    });

    for (const contactId of [first, second]) {
      const [contact] = await db.select().from(schema.contacts).where(eq(schema.contacts.id, contactId));
      expect(contact.archivedAt).toBeInstanceOf(Date);
      const audits = await auditRows('contact', contactId, 'archive');
      expect(audits).toHaveLength(1);
      expect(audits[0].after).toMatchObject({
        queueCleanup: { skippedItems: 2, releasedClaims: 1 },
      });
    }

    for (const itemId of [firstItem, secondItem]) {
      expect(await itemRow(itemId)).toMatchObject({ status: 'skipped', assignedTo: null });
      expect(await transitions(itemId)).toHaveLength(1);
    }

    const claim = await claimRow(claimId);
    expect(claim.releasedAt).toBeInstanceOf(Date);
    expect(claim.releaseReason).toBe('archived');
  });
});

describe('fusion', () => {
  it('nettoie la file du doublon avec le motif merged', async () => {
    const survivorId = await insertContact({ businessName: 'Survivant SA' });
    const duplicateId = await insertContact({ businessName: 'Doublon SA' });
    const pendingItemId = await insertQueueItem(duplicateId, 'pending');
    const claimedItemId = await insertQueueItem(duplicateId, 'claimed', secondCampaignId);
    const claimId = await insertActiveClaim(claimedItemId);

    const res = await auth(request(app).post('/api/admin/data-quality/merge')).send({
      contactId: duplicateId,
      survivorId,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({
      ok: true,
      mergedId: duplicateId,
      queueCleanup: { skippedItems: 2, releasedClaims: 1 },
    });

    const [duplicate] = await db.select().from(schema.contacts).where(eq(schema.contacts.id, duplicateId));
    expect(duplicate.mergedInto).toBe(survivorId);
    expect(duplicate.archivedAt).toBeInstanceOf(Date);

    const [survivor] = await db.select().from(schema.contacts).where(eq(schema.contacts.id, survivorId));
    expect(survivor.archivedAt).toBeNull();

    for (const itemId of [pendingItemId, claimedItemId]) {
      const item = await itemRow(itemId);
      expect(item).toMatchObject({
        status: 'skipped',
        assignedTo: null,
        lastOutcome: 'merged',
      });
      const journal = await transitions(itemId);
      expect(journal[0]).toMatchObject({ event: 'skip', reason: 'merged' });
    }

    const claim = await claimRow(claimId);
    expect(claim.releasedAt).toBeInstanceOf(Date);
    expect(claim.releaseReason).toBe('merged');

    const mergeAudit = await auditRows('contact', survivorId, 'merge');
    expect(mergeAudit).toHaveLength(1);
    expect(mergeAudit[0].after).toMatchObject({
      merged: duplicateId,
      queueCleanup: { skippedItems: 2, releasedClaims: 1 },
    });
  });
});

describe('anonymisation', () => {
  it('conserve le nettoyage historique (skipped anonymized, claim libéré)', async () => {
    const contactId = await insertContact({ businessName: 'Anonymisation SA' });
    const pendingItemId = await insertQueueItem(contactId, 'pending');
    const claimedItemId = await insertQueueItem(contactId, 'claimed', secondCampaignId);
    const claimId = await insertActiveClaim(claimedItemId);

    const res = await auth(request(app).post(`/api/admin/compliance/contacts/${contactId}/anonymize`)).send({
      confirm: true,
      reason: 'Demande RGPD de test',
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.counts).toMatchObject({ queueItems: 2, queueClaims: 1 });

    for (const itemId of [pendingItemId, claimedItemId]) {
      expect(await itemRow(itemId)).toMatchObject({
        status: 'skipped',
        lastOutcome: 'anonymized',
      });
      const journal = await transitions(itemId);
      expect(journal[0]).toMatchObject({ event: 'skip', reason: 'anonymized' });
    }

    const claim = await claimRow(claimId);
    expect(claim.releasedAt).toBeInstanceOf(Date);
    expect(claim.releaseReason).toBe('anonymized');
  });
});
