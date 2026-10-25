import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { and, asc, eq, inArray } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import { hashPassword } from '../../server/utils/password.js';
import * as ownership from '../../server/services/ownership.js';

/**
 * E0.1b — le sync des réservations est enveloppé pour pouvoir injecter UN
 * échec (et seulement un) dans la transaction du routeur. Le reste du module
 * (assignContactOwner, reserveQueueItemForAgent…) reste l'implémentation
 * réelle : les autres tests de ce fichier ne changent pas de comportement.
 *
 * `vi.hoisted` garde la référence à l'implémentation réelle : en Vitest 3,
 * `mockReset()` remet l'implémentation à `undefined`; `afterEach` la réinstalle.
 */
const testDoubles = vi.hoisted(() => ({ actualSync: undefined as any }));

vi.mock('../../server/services/ownership.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../server/services/ownership.js')>();
  testDoubles.actualSync = actual.syncQueueReservationsForContacts;
  return {
    ...actual,
    syncQueueReservationsForContacts: vi.fn(actual.syncQueueReservationsForContacts),
  };
});

/**
 * F0.3 — le contact est la source de vérité de l'ownership.
 *
 * On exerce l'application Express RÉELLE contre PGlite : réassignation simple,
 * affectation en masse, remise à zéro de portefeuille, et vérification que les
 * deals suivent le contact, que l'historique est écrit, et que l'auteur d'un
 * appel n'est JAMAIS réécrit.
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

const PASSWORD = 'f03-ownership-password';

let app: any;
let pg: PGlite;
let db: any;

let adminId = 0;
let agentAId = 0;
let agentBId = 0;
let legacyId = 0;
let adminToken = '';

const auth = (req: request.Test) => req.set('Authorization', `Bearer ${adminToken}`);

async function makeContact(name: string, ownerId: number) {
  const [contact] = await db
    .insert(schema.contacts)
    .values({ businessName: name, assignedTo: ownerId })
    .returning();
  const [deal] = await db
    .insert(schema.deals)
    .values({ contactId: contact.id, amount: 1200, assignedTo: ownerId, status: 'en_cours' })
    .returning();
  const [call] = await db
    .insert(schema.calls)
    .values({ contactId: contact.id, userId: ownerId, result: 'interesse' })
    .returning();
  return { contact, deal, call };
}

async function assignmentsFor(contactIds: number[]) {
  return db
    .select()
    .from(schema.contactAssignments)
    .where(inArray(schema.contactAssignments.contactId, contactIds))
    .orderBy(asc(schema.contactAssignments.id));
}

let campagneSeq = 0;

/** Campagne + item pending, avec ou sans réservation initiale. */
async function makePendingItem(contactId: number, assignedTo: number | null = null) {
  campagneSeq += 1;
  const [campaign] = await db
    .insert(schema.campaigns)
    .values({ name: `Campagne E0.1b ${campagneSeq}`, status: 'active', createdBy: adminId })
    .returning();
  const [item] = await db
    .insert(schema.queueItems)
    .values({ campaignId: campaign.id, contactId, assignedTo, status: 'pending' })
    .returning();
  return { campaign, item };
}

/** Item déjà pris en charge : le sync ne doit JAMAIS déplacer un claim actif. */
async function makeClaimedItem(contactId: number, userId: number) {
  const { item } = await makePendingItem(contactId, userId);
  await db.update(schema.queueItems).set({ status: 'claimed' }).where(eq(schema.queueItems.id, item.id));
  await db.insert(schema.queueClaims).values({
    queueItemId: item.id,
    userId,
    // Explicitement des deux côtés : le défaut SQL `NOW()` est en heure locale
    // alors que Drizzle sérialise les Date en UTC ; le CHECK
    // `expires_at > claimed_at` échouerait selon le fuseau de la machine.
    claimedAt: new Date(Date.now() - 60_000),
    expiresAt: new Date(Date.now() + 60 * 60 * 1000),
  });
  return item;
}

/** Prospect d'une ville unique, avec son deal, pour le mode `cities`. */
async function makeCityContact(name: string, city: string, ownerId: number) {
  const [contact] = await db
    .insert(schema.contacts)
    .values({ businessName: name, city, assignedTo: ownerId })
    .returning();
  const [deal] = await db
    .insert(schema.deals)
    .values({ contactId: contact.id, amount: 900, assignedTo: ownerId, status: 'en_cours' })
    .returning();
  return { contact, deal };
}

const syncMock = vi.mocked(ownership.syncQueueReservationsForContacts);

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
    .values({ name: 'Admin F0.3', email: 'admin@f03.test', password: hash, role: 'admin' })
    .returning();
  const [agentA] = await db
    .insert(schema.users)
    .values({ name: 'Agent A', email: 'agent.a@f03.test', password: hash, role: 'agent' })
    .returning();
  const [agentB] = await db
    .insert(schema.users)
    .values({ name: 'Agent B', email: 'agent.b@f03.test', password: hash, role: 'agent' })
    .returning();
  // Alias historique encore présent dans les bases non migrées / les seeds.
  const [legacy] = await db
    .insert(schema.users)
    .values({ name: 'Agent historique', email: 'legacy@f03.test', password: hash, role: 'demarcheur' })
    .returning();

  adminId = admin.id;
  agentAId = agentA.id;
  agentBId = agentB.id;
  legacyId = legacy.id;

  const mod: any = await import('../../server/index.js');
  app = mod.default ?? mod.app;

  const login = await request(app)
    .post('/api/auth/login')
    .send({ email: 'admin@f03.test', password: PASSWORD });
  expect(login.status, JSON.stringify(login.body)).toBe(200);
  adminToken = login.body.token;
});

afterAll(async () => {
  await pg?.close();
});

afterEach(() => {
  syncMock.mockReset();
  // Vitest 3 remet l'implémentation à `undefined` : on réinstalle la vraie.
  syncMock.mockImplementation(testDoubles.actualSync);
});

describe('F0.3 — réassignation : le deal suit le contact', () => {
  it('PUT /api/contacts/:id déplace le deal, écrit l’historique et laisse l’appel intact', async () => {
    const { contact, deal, call } = await makeContact('Réassignation simple', agentAId);

    const res = await auth(request(app).put(`/api/contacts/${contact.id}`)).send({ assignedTo: agentBId });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.assignedTo).toBe(agentBId);

    const [updatedContact] = await db.select().from(schema.contacts).where(eq(schema.contacts.id, contact.id));
    expect(updatedContact.assignedTo).toBe(agentBId);

    const [movedDeal] = await db.select().from(schema.deals).where(eq(schema.deals.id, deal.id));
    expect(movedDeal.assignedTo).toBe(agentBId);

    // L'auteur de l'appel reste le commercial qui l'a passé : c'est un fait
    // historique, pas une propriété mutable.
    const [untouchedCall] = await db.select().from(schema.calls).where(eq(schema.calls.id, call.id));
    expect(untouchedCall.userId).toBe(agentAId);

    const history = await assignmentsFor([contact.id]);
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({
      contactId: contact.id,
      fromUserId: agentAId,
      toUserId: agentBId,
      assignedBy: adminId,
      reason: 'single_update',
    });
  });

  it('PUT /bulk-assign déplace les deals de tous les prospects visés', async () => {
    const first = await makeContact('Bulk un', agentAId);
    const second = await makeContact('Bulk deux', agentAId);

    const res = await auth(request(app).put('/api/contacts/bulk-assign')).send({
      ids: [first.contact.id, second.contact.id],
      assignedTo: agentBId,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ mode: 'ids', updated: 2, changed: 2 });

    for (const fixture of [first, second]) {
      const [contact] = await db.select().from(schema.contacts).where(eq(schema.contacts.id, fixture.contact.id));
      const [deal] = await db.select().from(schema.deals).where(eq(schema.deals.id, fixture.deal.id));
      const [call] = await db.select().from(schema.calls).where(eq(schema.calls.id, fixture.call.id));
      expect(contact.assignedTo).toBe(agentBId);
      expect(deal.assignedTo).toBe(agentBId);
      expect(call.userId).toBe(agentAId);
    }

    const history = await assignmentsFor([first.contact.id, second.contact.id]);
    expect(history).toHaveLength(2);
    for (const row of history) {
      expect(row).toMatchObject({
        fromUserId: agentAId,
        toUserId: agentBId,
        assignedBy: adminId,
        reason: 'bulk_assign',
      });
    }
  });

  it('la remise à zéro rend le contact à la file mais n’efface pas le chiffre d’affaires du deal', async () => {
    const { contact, deal } = await makeContact('Portefeuille remis à zéro', agentAId);

    // L'aperçu doit voir l'agent canonique, le démarcheur historique, et ne
    // jamais compter l'admin.
    const preview = await auth(request(app).post('/api/contacts/portfolio-reset/preview'));
    expect(preview.status, JSON.stringify(preview.body)).toBe(200);
    const previewIds = preview.body.parRep.map((r: any) => r.userId);
    expect(previewIds).toContain(agentAId);
    expect(previewIds).toContain(agentBId);
    expect(previewIds).not.toContain(adminId);

    const { rows } = await pg.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM contacts
        WHERE archived_at IS NULL AND assigned_to IN (
          SELECT id FROM users WHERE role IN ('agent', 'demarcheur')
        )`,
    );
    const expectedCount = rows[0].count;
    expect(preview.body.total).toBe(expectedCount);

    const reset = await auth(request(app).put('/api/contacts/portfolio-reset')).send({
      confirm: true,
      expectedCount,
    });
    expect(reset.status, JSON.stringify(reset.body)).toBe(200);

    const [unassigned] = await db.select().from(schema.contacts).where(eq(schema.contacts.id, contact.id));
    expect(unassigned.assignedTo).toBeNull();

    // Aucun nouveau propriétaire => le deal garde son attribution historique.
    const [stillAttributed] = await db.select().from(schema.deals).where(eq(schema.deals.id, deal.id));
    expect(stillAttributed.assignedTo).toBe(agentAId);

    const [history] = await db
      .select()
      .from(schema.contactAssignments)
      .where(eq(schema.contactAssignments.contactId, contact.id));
    expect(history).toMatchObject({
      fromUserId: agentAId,
      toUserId: null,
      assignedBy: adminId,
      reason: 'portfolio_reset',
    });
  });
});

describe('F0.3 — erreurs de vocabulaire rendues en 400, pas en 500', () => {
  it('refuse une étape inconnue à la création/modification', async () => {
    const { contact } = await makeContact('Validation étape', agentAId);
    const res = await auth(request(app).put(`/api/contacts/${contact.id}`)).send({ stage: 'prospect' });
    expect(res.status).toBe(400);
  });

  it('refuse un statut de deal inconnu à la création et à la modification', async () => {
    const { contact, deal } = await makeContact('Validation statut', agentAId);

    const create = await auth(request(app).post('/api/deals')).send({
      contactId: contact.id,
      amount: 500,
      status: 'convertie',
    });
    expect(create.status).toBe(400);

    const update = await auth(request(app).put(`/api/deals/${deal.id}`)).send({ status: 'perdue' });
    expect(update.status).toBe(400);

    const valid = await auth(request(app).put(`/api/deals/${deal.id}`)).send({ status: 'signe' });
    expect(valid.status, JSON.stringify(valid.body)).toBe(200);
    expect(valid.body.status).toBe('signe');
  });
});

describe('F0.3 — filtre « agent » des portefeuilles', () => {
  it('le compteur de portefeuilles inclut le rôle historique demarcheur', async () => {
    const { rows } = await pg.query<{ id: number }>("SELECT id FROM users WHERE role = 'demarcheur'");
    expect(rows.map((r) => r.id)).toContain(legacyId);

    // La réconciliation par défaut (agent + demarcheur) doit ramener le
    // portefeuille du compte historique, preuve que le prédicat n'est pas
    // resté sur `role = 'demarcheur'` seul.
    const [legacyContact] = await db
      .insert(schema.contacts)
      .values({ businessName: 'Portefeuille historique', assignedTo: legacyId })
      .returning();

    const preview = await auth(request(app).post('/api/contacts/portfolio-reset/preview'));
    expect(preview.status).toBe(200);
    const line = preview.body.parRep.find((r: any) => r.userId === legacyId);
    expect(line, 'le démarcheur historique doit apparaître').toBeDefined();
    expect(line.nombre).toBeGreaterThanOrEqual(1);

    // Nettoyage : on retire ce prospect pour ne pas polluer les autres tests.
    await db.delete(schema.contacts).where(and(eq(schema.contacts.id, legacyContact.id)));
  });
});

/**
 * E0.1b — atomicité et rejouabilité de l'affectation.
 *
 * Le scénario d'échec est injecté au niveau du sync, c'est-à-dire APRÈS
 * l'écriture du contact dans l'ancien code : c'est exactement le point de
 * rupture qui laissait un prospect réassigné sans réservation alignée.
 */
describe('E0.1b — affectation et réservations de file atomiques', () => {
  it('PUT /contacts/:id annule tout si le sync échoue, puis le rejeu applique le mouvement', async () => {
    const { contact, deal } = await makeContact('Atomicité PUT', agentAId);
    const { item } = await makePendingItem(contact.id, agentAId);

    syncMock.mockRejectedValueOnce(new Error('sync injecté en échec'));

    const failed = await auth(request(app).put(`/api/contacts/${contact.id}`)).send({
      assignedTo: agentBId,
    });
    expect(failed.status, JSON.stringify(failed.body)).toBe(500);
    expect(syncMock).toHaveBeenCalledTimes(1);

    // Rien n'a survécu au rollback : ni l'ownership, ni le deal, ni
    // l'historique, ni la réservation de file.
    const [contactAfterFailure] = await db
      .select()
      .from(schema.contacts)
      .where(eq(schema.contacts.id, contact.id));
    expect(contactAfterFailure.assignedTo).toBe(agentAId);

    const [dealAfterFailure] = await db
      .select()
      .from(schema.deals)
      .where(eq(schema.deals.id, deal.id));
    expect(dealAfterFailure.assignedTo).toBe(agentAId);

    expect(await assignmentsFor([contact.id])).toHaveLength(0);

    const [itemAfterFailure] = await db
      .select()
      .from(schema.queueItems)
      .where(eq(schema.queueItems.id, item.id));
    expect(itemAfterFailure.assignedTo).toBe(agentAId);

    // Le rejeu part d'un état propre (le contact est toujours à A) et doit
    // tout appliquer, y compris le sync qui avait échoué.
    const retry = await auth(request(app).put(`/api/contacts/${contact.id}`)).send({
      assignedTo: agentBId,
    });
    expect(retry.status, JSON.stringify(retry.body)).toBe(200);
    expect(retry.body.assignedTo).toBe(agentBId);

    const [contactAfterRetry] = await db
      .select()
      .from(schema.contacts)
      .where(eq(schema.contacts.id, contact.id));
    expect(contactAfterRetry.assignedTo).toBe(agentBId);

    const [dealAfterRetry] = await db
      .select()
      .from(schema.deals)
      .where(eq(schema.deals.id, deal.id));
    expect(dealAfterRetry.assignedTo).toBe(agentBId);

    const history = await assignmentsFor([contact.id]);
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({
      fromUserId: agentAId,
      toUserId: agentBId,
      assignedBy: adminId,
      reason: 'single_update',
    });

    const [itemAfterRetry] = await db
      .select()
      .from(schema.queueItems)
      .where(eq(schema.queueItems.id, item.id));
    expect(itemAfterRetry.assignedTo).toBe(agentBId);
  });

  it('rejouer PUT avec le même assignedTo répare une réservation de file divergente', async () => {
    // État hérité d'un échec partiel antérieur : le contact appartient à B,
    // mais l'item pending désigne encore A.
    const { contact } = await makeContact('Réparation rejeu', agentBId);
    const { item } = await makePendingItem(contact.id, agentAId);

    const res = await auth(request(app).put(`/api/contacts/${contact.id}`)).send({
      assignedTo: agentBId,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.assignedTo).toBe(agentBId);

    const [repaired] = await db
      .select()
      .from(schema.queueItems)
      .where(eq(schema.queueItems.id, item.id));
    expect(repaired.assignedTo).toBe(agentBId);

    // Aucun mouvement d'ownership : pas de ligne d'historique inventée.
    expect(await assignmentsFor([contact.id])).toHaveLength(0);
  });

  it('PUT /bulk-assign (ids) annule le lot entier si le sync échoue, puis le rejeu aboutit', async () => {
    const first = await makeContact('Bulk atomique un', agentAId);
    const second = await makeContact('Bulk atomique deux', agentAId);
    const firstItem = await makePendingItem(first.contact.id, agentAId);
    const secondItem = await makePendingItem(second.contact.id, agentAId);

    syncMock.mockRejectedValueOnce(new Error('sync injecté en échec'));

    const failed = await auth(request(app).put('/api/contacts/bulk-assign')).send({
      ids: [first.contact.id, second.contact.id],
      assignedTo: agentBId,
    });
    expect(failed.status, JSON.stringify(failed.body)).toBe(500);
    expect(syncMock).toHaveBeenCalledTimes(1);

    for (const fixture of [first, second]) {
      const [row] = await db
        .select()
        .from(schema.contacts)
        .where(eq(schema.contacts.id, fixture.contact.id));
      expect(row.assignedTo).toBe(agentAId);
      const [dealRow] = await db
        .select()
        .from(schema.deals)
        .where(eq(schema.deals.id, fixture.deal.id));
      expect(dealRow.assignedTo).toBe(agentAId);
    }
    expect(await assignmentsFor([first.contact.id, second.contact.id])).toHaveLength(0);

    for (const item of [firstItem.item, secondItem.item]) {
      const [row] = await db.select().from(schema.queueItems).where(eq(schema.queueItems.id, item.id));
      expect(row.assignedTo).toBe(agentAId);
    }

    const retry = await auth(request(app).put('/api/contacts/bulk-assign')).send({
      ids: [first.contact.id, second.contact.id],
      assignedTo: agentBId,
    });
    expect(retry.status, JSON.stringify(retry.body)).toBe(200);
    expect(retry.body).toMatchObject({ mode: 'ids', updated: 2, changed: 2 });

    for (const item of [firstItem.item, secondItem.item]) {
      const [row] = await db.select().from(schema.queueItems).where(eq(schema.queueItems.id, item.id));
      expect(row.assignedTo).toBe(agentBId);
    }
    expect(await assignmentsFor([first.contact.id, second.contact.id])).toHaveLength(2);
  });

  it('PUT /bulk-assign (villes) est atomique sur toute l’opération', async () => {
    const city = 'Ville-Atomique-E01b';
    const first = await makeCityContact('Ville atomique un', city, agentAId);
    const second = await makeCityContact('Ville atomique deux', city, agentAId);
    const firstItem = await makePendingItem(first.contact.id, agentAId);
    const secondItem = await makePendingItem(second.contact.id, agentAId);

    const preview = await auth(request(app).post('/api/contacts/bulk-assign/preview')).send({
      cities: [city],
      assignedTo: agentBId,
      reassign: true,
    });
    expect(preview.status, JSON.stringify(preview.body)).toBe(200);
    expect(preview.body.total).toBe(2);

    const payload = {
      cities: [city],
      assignedTo: agentBId,
      reassign: true,
      confirm: true,
      expectedCount: preview.body.total,
    };

    syncMock.mockRejectedValueOnce(new Error('sync injecté en échec'));
    const failed = await auth(request(app).put('/api/contacts/bulk-assign')).send(payload);
    expect(failed.status, JSON.stringify(failed.body)).toBe(500);
    expect(syncMock).toHaveBeenCalled();

    for (const fixture of [first, second]) {
      const [row] = await db
        .select()
        .from(schema.contacts)
        .where(eq(schema.contacts.id, fixture.contact.id));
      expect(row.assignedTo).toBe(agentAId);
      const [dealRow] = await db
        .select()
        .from(schema.deals)
        .where(eq(schema.deals.id, fixture.deal.id));
      expect(dealRow.assignedTo).toBe(agentAId);
    }
    for (const item of [firstItem.item, secondItem.item]) {
      const [row] = await db.select().from(schema.queueItems).where(eq(schema.queueItems.id, item.id));
      expect(row.assignedTo).toBe(agentAId);
    }
    expect(await assignmentsFor([first.contact.id, second.contact.id])).toHaveLength(0);

    const retry = await auth(request(app).put('/api/contacts/bulk-assign')).send(payload);
    expect(retry.status, JSON.stringify(retry.body)).toBe(200);
    expect(retry.body).toMatchObject({ mode: 'villes', total: 2, updated: 2, changed: 2 });

    for (const fixture of [first, second]) {
      const [row] = await db
        .select()
        .from(schema.contacts)
        .where(eq(schema.contacts.id, fixture.contact.id));
      expect(row.assignedTo).toBe(agentBId);
      const [dealRow] = await db
        .select()
        .from(schema.deals)
        .where(eq(schema.deals.id, fixture.deal.id));
      expect(dealRow.assignedTo).toBe(agentBId);
    }
    expect(await assignmentsFor([first.contact.id, second.contact.id])).toHaveLength(2);
  });

  it('ne déplace jamais une réservation déjà prise en charge (claim actif)', async () => {
    const { contact } = await makeContact('Claim en cours', agentAId);
    const item = await makeClaimedItem(contact.id, agentAId);

    const res = await auth(request(app).put(`/api/contacts/${contact.id}`)).send({
      assignedTo: agentBId,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);

    // Le contact change de main, mais l'item claimé reste au nom de l'agent
    // qui a commencé le travail : le sync ne cible que pending sans claim.
    const [contactRow] = await db
      .select()
      .from(schema.contacts)
      .where(eq(schema.contacts.id, contact.id));
    expect(contactRow.assignedTo).toBe(agentBId);

    const [itemRow] = await db
      .select()
      .from(schema.queueItems)
      .where(eq(schema.queueItems.id, item.id));
    expect(itemRow.assignedTo).toBe(agentAId);
    expect(itemRow.status).toBe('claimed');

    const claims = await db
      .select()
      .from(schema.queueClaims)
      .where(eq(schema.queueClaims.queueItemId, item.id));
    expect(claims.filter((claim: any) => claim.releasedAt === null)).toHaveLength(1);
  });
});
