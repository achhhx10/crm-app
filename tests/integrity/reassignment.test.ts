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

/**
 * A1 — affectation par filtres.
 *
 * Fixtures isolées par ville : les tests ne comptent que leurs propres lignes,
 * jamais celles créées par les scénarios F0.3/E0.1b ci-dessus.
 */
async function makeFilterContact(
  name: string,
  city: string,
  opts: {
    ownerId?: number | null;
    activity?: string | null;
    siteStatus?: string | null;
    phone?: string | null;
    archivedAt?: Date | null;
    mergedInto?: number | null;
  } = {},
) {
  const [contact] = await db
    .insert(schema.contacts)
    .values({
      businessName: name,
      city,
      assignedTo: opts.ownerId ?? null,
      activity: opts.activity ?? null,
      siteStatus: opts.siteStatus ?? 'pas_de_site',
      phone: opts.phone ?? null,
      archivedAt: opts.archivedAt ?? null,
      mergedInto: opts.mergedInto ?? null,
    })
    .returning();
  return contact;
}

async function batchCount(): Promise<number> {
  const { rows } = await pg.query<{ count: number }>(
    'SELECT COUNT(*)::int AS count FROM contact_assignment_batches',
  );
  return rows[0].count;
}

describe('A1 — attribution par filtres : aperçu, application, protections', () => {
  it('aperçu : compte matched / assignable et la partition des protections', async () => {
    const city = 'Ville-A1-Apercu';
    const libre = await makeFilterContact('A1 Aperçu libre', city, { phone: '+41790000001' });
    await makeFilterContact('A1 Aperçu possédé', city, { ownerId: agentAId });
    const travaille = await makeFilterContact('A1 Aperçu travaillé', city);
    await db.insert(schema.calls).values({
      contactId: travaille.id,
      userId: agentAId,
      result: 'interesse',
    });
    await makeFilterContact('A1 Aperçu archivé', city, { archivedAt: new Date() });
    await makeFilterContact('A1 Aperçu fusionné', city, { mergedInto: libre.id, archivedAt: new Date() });

    const res = await auth(request(app).post('/api/contacts/bulk-assign/filter/preview')).send({
      filters: { city },
      assignedTo: agentBId,
      reassignWorked: false,
    });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({
      matched: 5,
      assignable: 1,
      protected: { worked: 1, archived: 2, otherOwner: 1 },
      target: { id: agentBId, name: 'Agent B' },
      cap: 5000,
      overCap: false,
      reassignWorked: false,
    });
    // La partition doit se réconcilier exactement.
    expect(
      res.body.assignable
        + res.body.protected.worked
        + res.body.protected.archived
        + res.body.protected.otherOwner,
    ).toBe(res.body.matched);
  });

  it('respecte le vocabulaire des filtres (activité, site, téléphone, q)', async () => {
    const city = 'Ville-A1-Filtres';
    await makeFilterContact('A1 Filtres cible', city, {
      activity: 'boulangerie',
      siteStatus: 'site_fonctionnel',
      phone: '+41790000002',
    });
    await makeFilterContact('A1 Filtres sans téléphone', city, {
      activity: 'boulangerie',
      siteStatus: 'site_fonctionnel',
      phone: null,
    });
    await makeFilterContact('A1 Filtres autre activité', city, {
      activity: 'garage',
      siteStatus: 'pas_de_site',
      phone: '+41790000003',
    });

    const res = await auth(request(app).post('/api/contacts/bulk-assign/filter/preview')).send({
      filters: {
        city,
        activity: 'boulangerie',
        siteStatus: 'site_fonctionnel',
        hasPhone: true,
        q: 'cible',
      },
      assignedTo: agentBId,
    });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({
      matched: 1,
      assignable: 1,
      protected: { worked: 0, archived: 0, otherOwner: 0 },
    });
  });

  it('applique le lot : batch_id, deals, réservations pending, claim actif intact', async () => {
    const city = 'Ville-A1-Apply';
    const libre = await makeFilterContact('A1 Apply libre', city);
    const { item: pendingItem } = await makePendingItem(libre.id, agentAId);

    const travaille = await makeFilterContact('A1 Apply travaillé', city);
    await db.insert(schema.calls).values({
      contactId: travaille.id,
      userId: agentAId,
      result: 'interesse',
    });
    const [deal] = await db
      .insert(schema.deals)
      .values({ contactId: travaille.id, amount: 1400, assignedTo: agentAId, status: 'en_cours' })
      .returning();

    const claimContact = await makeFilterContact('A1 Apply claim', city);
    await db.insert(schema.calls).values({
      contactId: claimContact.id,
      userId: agentAId,
      result: 'a_rappeler',
    });
    const claimedItem = await makeClaimedItem(claimContact.id, agentAId);

    const preview = await auth(request(app).post('/api/contacts/bulk-assign/filter/preview')).send({
      filters: { city },
      assignedTo: agentBId,
      reassignWorked: true,
    });
    expect(preview.status, JSON.stringify(preview.body)).toBe(200);
    expect(preview.body).toMatchObject({
      matched: 3,
      assignable: 3,
      // reassignWorked=true : les deux fiches travaillées ne sont plus
      // « protégées » (elles sont dans assignable), donc le compteur est 0.
      protected: { worked: 0, archived: 0, otherOwner: 0 },
    });

    const batchAvant = await batchCount();
    const res = await auth(request(app).put('/api/contacts/bulk-assign/filter')).send({
      filters: { city },
      assignedTo: agentBId,
      reassignWorked: true,
      expectedCount: preview.body.assignable,
      confirm: true,
    });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ matched: 3, updated: 3, changed: 3 });
    expect(typeof res.body.batchId).toBe('string');
    expect(res.body.batchId).toHaveLength(36);

    for (const contact of [libre, travaille, claimContact]) {
      const [row] = await db
        .select()
        .from(schema.contacts)
        .where(eq(schema.contacts.id, contact.id));
      expect(row.assignedTo).toBe(agentBId);
    }

    // Le deal suit le contact.
    const [movedDeal] = await db
      .select()
      .from(schema.deals)
      .where(eq(schema.deals.id, deal.id));
    expect(movedDeal.assignedTo).toBe(agentBId);

    // La réservation pending suit le contact…
    const [pendingAfter] = await db
      .select()
      .from(schema.queueItems)
      .where(eq(schema.queueItems.id, pendingItem.id));
    expect(pendingAfter.assignedTo).toBe(agentBId);

    // …mais l'item déjà réclamé reste à l'agent qui a commencé le travail.
    const [claimedAfter] = await db
      .select()
      .from(schema.queueItems)
      .where(eq(schema.queueItems.id, claimedItem.id));
    expect(claimedAfter.assignedTo).toBe(agentAId);
    expect(claimedAfter.status).toBe('claimed');
    const claims = await db
      .select()
      .from(schema.queueClaims)
      .where(eq(schema.queueClaims.queueItemId, claimedItem.id));
    expect(claims.filter((claim: any) => claim.releasedAt === null)).toHaveLength(1);

    // Historique : une ligne par mouvement, TOUTES rattachées au lot.
    const history = await assignmentsFor([libre.id, travaille.id, claimContact.id]);
    expect(history).toHaveLength(3);
    for (const row of history) {
      expect(row).toMatchObject({
        fromUserId: null,
        toUserId: agentBId,
        assignedBy: adminId,
        reason: 'bulk_assign',
        batchId: res.body.batchId,
      });
    }

    // Le lot est complet et non annulé.
    const [batch] = await db
      .select()
      .from(schema.contactAssignmentBatches)
      .where(eq(schema.contactAssignmentBatches.id, res.body.batchId));
    expect(batch).toMatchObject({
      createdBy: adminId,
      targetUserId: agentBId,
      matched: 3,
      changed: 3,
      undoneAt: null,
    });
    expect(batch.filters).toMatchObject({ city: [city] });
    expect(await batchCount()).toBe(batchAvant + 1);
  });

  it('désassigne un portefeuille filtré sans effacer l’attribution des deals', async () => {
    const city = 'Ville-A1-Unassign';
    const first = await makeFilterContact('A1 Unassign un', city, { ownerId: agentAId });
    const { item } = await makePendingItem(first.id, agentAId);
    const second = await makeFilterContact('A1 Unassign deux', city, { ownerId: agentAId });
    const [deal] = await db
      .insert(schema.deals)
      .values({ contactId: second.id, amount: 900, assignedTo: agentAId, status: 'signe' })
      .returning();

    const preview = await auth(request(app).post('/api/contacts/bulk-assign/filter/preview')).send({
      filters: { city, assignedTo: agentAId },
      assignedTo: null,
      reassignWorked: true,
    });
    expect(preview.status, JSON.stringify(preview.body)).toBe(200);
    expect(preview.body).toMatchObject({
      matched: 2,
      assignable: 2,
      // Le deal du second contact est une trace de travail ; reassignWorked
      // l'autorise, donc il n'est plus compté comme protégé.
      protected: { worked: 0, archived: 0, otherOwner: 0 },
      target: null,
    });

    const res = await auth(request(app).put('/api/contacts/bulk-assign/filter')).send({
      filters: { city, assignedTo: agentAId },
      assignedTo: null,
      reassignWorked: true,
      expectedCount: preview.body.assignable,
      confirm: true,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ matched: 2, updated: 2, changed: 2 });

    for (const contact of [first, second]) {
      const [row] = await db
        .select()
        .from(schema.contacts)
        .where(eq(schema.contacts.id, contact.id));
      expect(row.assignedTo).toBeNull();
    }

    // Retour à la file partagée : la réservation pending est libérée.
    const [releasedItem] = await db
      .select()
      .from(schema.queueItems)
      .where(eq(schema.queueItems.id, item.id));
    expect(releasedItem.assignedTo).toBeNull();

    // Le chiffre d'affaires reste attribué à son commercial.
    const [keptDeal] = await db
      .select()
      .from(schema.deals)
      .where(eq(schema.deals.id, deal.id));
    expect(keptDeal.assignedTo).toBe(agentAId);

    const history = await assignmentsFor([first.id, second.id]);
    expect(history).toHaveLength(2);
    for (const row of history) {
      expect(row).toMatchObject({
        fromUserId: agentAId,
        toUserId: null,
        assignedBy: adminId,
        batchId: res.body.batchId,
      });
    }
  });

  it('refuse en 409 quand expectedCount ne correspond plus, sans rien écrire', async () => {
    const city = 'Ville-A1-Conflit';
    const contact = await makeFilterContact('A1 Conflit', city);
    const preview = await auth(request(app).post('/api/contacts/bulk-assign/filter/preview')).send({
      filters: { city },
      assignedTo: agentBId,
    });
    expect(preview.status, JSON.stringify(preview.body)).toBe(200);
    expect(preview.body.assignable).toBe(1);

    const batchAvant = await batchCount();
    const res = await auth(request(app).put('/api/contacts/bulk-assign/filter')).send({
      filters: { city },
      assignedTo: agentBId,
      expectedCount: 2,
      confirm: true,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body).toMatchObject({ attendu: 2, assignable: 1 });

    const [row] = await db
      .select()
      .from(schema.contacts)
      .where(eq(schema.contacts.id, contact.id));
    expect(row.assignedTo).toBeNull();
    expect(await batchCount()).toBe(batchAvant);
  });

  it('refuse en 422 au-delà du plafond de 5 000 lignes assignables', async () => {
    const city = 'Ville-A1-Plafond';
    try {
      await pg.query(
        `INSERT INTO contacts (business_name, city)
         SELECT 'A1 Plafond ' || g, $1 FROM generate_series(1, 5001) g`,
        [city],
      );

      const preview = await auth(request(app).post('/api/contacts/bulk-assign/filter/preview')).send({
        filters: { city },
        assignedTo: agentBId,
      });
      expect(preview.status, JSON.stringify(preview.body)).toBe(200);
      expect(preview.body).toMatchObject({
        matched: 5001,
        assignable: 5001,
        cap: 5000,
        overCap: true,
      });

      const batchAvant = await batchCount();
      const res = await auth(request(app).put('/api/contacts/bulk-assign/filter')).send({
        filters: { city },
        assignedTo: agentBId,
        expectedCount: 5001,
        confirm: true,
      });
      expect(res.status, JSON.stringify(res.body)).toBe(422);
      expect(res.body).toMatchObject({ assignable: 5001, cap: 5000 });
      expect(await batchCount()).toBe(batchAvant);

      const { rows } = await pg.query<{ count: number }>(
        `SELECT COUNT(*)::int AS count FROM contacts WHERE city = $1 AND assigned_to IS NOT NULL`,
        [city],
      );
      expect(rows[0].count).toBe(0);
    } finally {
      await pg.query('DELETE FROM contacts WHERE city = $1', [city]);
    }
  });

  it('refuse les deux routes à un non-admin (403)', async () => {
    const login = await request(app)
      .post('/api/auth/login')
      .send({ email: 'agent.a@f03.test', password: PASSWORD });
    expect(login.status, JSON.stringify(login.body)).toBe(200);
    const agentToken = login.body.token;

    const preview = await request(app)
      .post('/api/contacts/bulk-assign/filter/preview')
      .set('Authorization', `Bearer ${agentToken}`)
      .send({ filters: { city: 'Ville-A1-Apercu' }, assignedTo: agentBId });
    expect(preview.status).toBe(403);

    const apply = await request(app)
      .put('/api/contacts/bulk-assign/filter')
      .set('Authorization', `Bearer ${agentToken}`)
      .send({
        filters: { city: 'Ville-A1-Apercu' },
        assignedTo: agentBId,
        expectedCount: 0,
        confirm: true,
      });
    expect(apply.status).toBe(403);
  });

  it('reassignWorked=false protège les contacts travaillés, true les réassigne', async () => {
    const city = 'Ville-A1-Travail';
    const libre = await makeFilterContact('A1 Travail libre', city);
    const travaille = await makeFilterContact('A1 Travail travaillé', city);
    await db.insert(schema.calls).values({
      contactId: travaille.id,
      userId: agentAId,
      result: 'pas_decroche',
    });

    const previewProtege = await auth(request(app).post('/api/contacts/bulk-assign/filter/preview')).send({
      filters: { city },
      assignedTo: agentBId,
      reassignWorked: false,
    });
    expect(previewProtege.status, JSON.stringify(previewProtege.body)).toBe(200);
    expect(previewProtege.body).toMatchObject({
      matched: 2,
      assignable: 1,
      protected: { worked: 1, archived: 0, otherOwner: 0 },
    });

    const applyProtege = await auth(request(app).put('/api/contacts/bulk-assign/filter')).send({
      filters: { city },
      assignedTo: agentBId,
      reassignWorked: false,
      expectedCount: previewProtege.body.assignable,
      confirm: true,
    });
    expect(applyProtege.status, JSON.stringify(applyProtege.body)).toBe(200);
    expect(applyProtege.body).toMatchObject({ updated: 1, changed: 1 });

    const [travailleProtege] = await db
      .select()
      .from(schema.contacts)
      .where(eq(schema.contacts.id, travaille.id));
    expect(travailleProtege.assignedTo).toBeNull();
    const [libreApres] = await db
      .select()
      .from(schema.contacts)
      .where(eq(schema.contacts.id, libre.id));
    expect(libreApres.assignedTo).toBe(agentBId);

    const previewReassigne = await auth(request(app).post('/api/contacts/bulk-assign/filter/preview')).send({
      filters: { city },
      assignedTo: agentBId,
      reassignWorked: true,
    });
    expect(previewReassigne.status, JSON.stringify(previewReassigne.body)).toBe(200);
    expect(previewReassigne.body).toMatchObject({
      matched: 2,
      assignable: 2,
      protected: { worked: 0, archived: 0, otherOwner: 0 },
    });

    const applyReassigne = await auth(request(app).put('/api/contacts/bulk-assign/filter')).send({
      filters: { city },
      assignedTo: agentBId,
      reassignWorked: true,
      expectedCount: previewReassigne.body.assignable,
      confirm: true,
    });
    expect(applyReassigne.status, JSON.stringify(applyReassigne.body)).toBe(200);
    // Le libre était déjà à la cible : écrit mais pas « changé ».
    expect(applyReassigne.body).toMatchObject({ updated: 2, changed: 1 });

    const [travailleReassigne] = await db
      .select()
      .from(schema.contacts)
      .where(eq(schema.contacts.id, travaille.id));
    expect(travailleReassigne.assignedTo).toBe(agentBId);
  });
});

/**
 * A2 — annulation d'un lot sous 5 minutes.
 *
 * Chaque scénario construit SON lot par la route d'application réelle : c'est
 * le seul moyen de vérifier que `batch_id`, l'historique et les compteurs sont
 * ceux que l'annulation rencontrera en production.
 */
async function applyFilterBatch(
  city: string,
  opts: {
    assignedTo: number | null;
    reassignWorked?: boolean;
    extraFilters?: Record<string, unknown>;
  },
): Promise<string> {
  const filters = { city, ...(opts.extraFilters ?? {}) };
  const reassignWorked = opts.reassignWorked ?? true;

  const preview = await auth(request(app).post('/api/contacts/bulk-assign/filter/preview')).send({
    filters,
    assignedTo: opts.assignedTo,
    reassignWorked,
  });
  expect(preview.status, JSON.stringify(preview.body)).toBe(200);

  const apply = await auth(request(app).put('/api/contacts/bulk-assign/filter')).send({
    filters,
    assignedTo: opts.assignedTo,
    reassignWorked,
    expectedCount: preview.body.assignable,
    confirm: true,
  });
  expect(apply.status, JSON.stringify(apply.body)).toBe(200);
  return apply.body.batchId;
}

function undoBatch(batchId: string) {
  return auth(request(app).post(`/api/contacts/bulk-assign/${batchId}/undo`));
}

describe('A2 — annulation d’un lot : exacte, atomique, sous 5 minutes', () => {
  it('restaure les propriétaires précédents, écrit l’historique, ramène deals et file', async () => {
    const city = 'Ville-A2-Undo';
    const premier = await makeFilterContact('A2 Undo un', city, { ownerId: agentAId });
    const second = await makeFilterContact('A2 Undo deux', city, { ownerId: agentAId });
    const [premierDeal] = await db
      .insert(schema.deals)
      .values({ contactId: premier.id, amount: 1500, assignedTo: agentAId, status: 'en_cours' })
      .returning();
    const { item: premierItem } = await makePendingItem(premier.id, agentAId);
    // Claim actif : travaillé pour l'aperçu, et surtout jamais déplacé.
    const claimedItem = await makeClaimedItem(second.id, agentAId);

    const batchId = await applyFilterBatch(city, {
      assignedTo: agentBId,
      reassignWorked: true,
      extraFilters: { assignedTo: agentAId },
    });

    // Après application : tout est à B, le claim reste à A.
    for (const contact of [premier, second]) {
      const [row] = await db.select().from(schema.contacts).where(eq(schema.contacts.id, contact.id));
      expect(row.assignedTo).toBe(agentBId);
    }
    const [dealApresApply] = await db.select().from(schema.deals).where(eq(schema.deals.id, premierDeal.id));
    expect(dealApresApply.assignedTo).toBe(agentBId);

    const res = await undoBatch(batchId);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ batchId, restored: 2, skipped: 0 });

    // Propriétaires restaurés à l'identique.
    for (const contact of [premier, second]) {
      const [row] = await db.select().from(schema.contacts).where(eq(schema.contacts.id, contact.id));
      expect(row.assignedTo).toBe(agentAId);
    }

    // Le deal revient avec le contact.
    const [dealApresUndo] = await db.select().from(schema.deals).where(eq(schema.deals.id, premierDeal.id));
    expect(dealApresUndo.assignedTo).toBe(agentAId);

    // La réservation pending suit le contact…
    const [pendingApresUndo] = await db
      .select()
      .from(schema.queueItems)
      .where(eq(schema.queueItems.id, premierItem.id));
    expect(pendingApresUndo.assignedTo).toBe(agentAId);

    // …et le claim actif n'a jamais bougé.
    const [claimedApresUndo] = await db
      .select()
      .from(schema.queueItems)
      .where(eq(schema.queueItems.id, claimedItem.id));
    expect(claimedApresUndo.assignedTo).toBe(agentAId);
    expect(claimedApresUndo.status).toBe('claimed');
    const activeClaims = await db
      .select()
      .from(schema.queueClaims)
      .where(eq(schema.queueClaims.queueItemId, claimedItem.id));
    expect(activeClaims.filter((claim: any) => claim.releasedAt === null)).toHaveLength(1);

    // Historique : 2 mouvements d'application + 2 mouvements d'annulation.
    const history = await assignmentsFor([premier.id, second.id]);
    const applyRows = history.filter((row: any) => row.batchId === batchId);
    const undoRows = history.filter((row: any) => row.reason === 'batch_undo');
    expect(applyRows).toHaveLength(2);
    expect(undoRows).toHaveLength(2);
    for (const row of undoRows) {
      expect(row).toMatchObject({
        fromUserId: agentBId,
        toUserId: agentAId,
        assignedBy: adminId,
        reason: 'batch_undo',
        batchId: null,
      });
    }

    // Le lot est marqué annulé, une seule fois.
    const [batch] = await db
      .select()
      .from(schema.contactAssignmentBatches)
      .where(eq(schema.contactAssignmentBatches.id, batchId));
    expect(batch.undoneAt).not.toBeNull();
    expect(batch.undoneBy).toBe(adminId);
  });

  it('refuse en 410 un lot appliqué il y a plus de 5 minutes', async () => {
    const city = 'Ville-A2-Tardif';
    const contact = await makeFilterContact('A2 Tardif', city, { ownerId: agentAId });
    const batchId = await applyFilterBatch(city, {
      assignedTo: agentBId,
      reassignWorked: false,
      extraFilters: { assignedTo: agentAId },
    });

    await pg.query(
      "UPDATE contact_assignment_batches SET created_at = NOW() - INTERVAL '6 minutes' WHERE id = $1",
      [batchId],
    );

    const res = await undoBatch(batchId);
    expect(res.status, JSON.stringify(res.body)).toBe(410);

    // Aucune restauration partielle : le contact reste à la cible du lot.
    const [row] = await db.select().from(schema.contacts).where(eq(schema.contacts.id, contact.id));
    expect(row.assignedTo).toBe(agentBId);

    const [batch] = await db
      .select()
      .from(schema.contactAssignmentBatches)
      .where(eq(schema.contactAssignmentBatches.id, batchId));
    expect(batch.undoneAt).toBeNull();
    expect(
      (await assignmentsFor([contact.id])).filter((r: any) => r.reason === 'batch_undo'),
    ).toHaveLength(0);
  });

  it('refuse en 409 une seconde annulation du même lot', async () => {
    const city = 'Ville-A2-Double';
    const contact = await makeFilterContact('A2 Double', city, { ownerId: agentAId });
    const batchId = await applyFilterBatch(city, {
      assignedTo: agentBId,
      reassignWorked: false,
      extraFilters: { assignedTo: agentAId },
    });

    const first = await undoBatch(batchId);
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body).toMatchObject({ restored: 1, skipped: 0 });

    const second = await undoBatch(batchId);
    expect(second.status, JSON.stringify(second.body)).toBe(409);

    // Une seule ligne d'annulation malgré deux appels.
    const undoRows = (await assignmentsFor([contact.id]))
      .filter((row: any) => row.reason === 'batch_undo');
    expect(undoRows).toHaveLength(1);
  });

  it('refuse en 409 tout le lot si une fiche a changé de main, sans écriture partielle', async () => {
    const city = 'Ville-A2-Conflit';
    const premier = await makeFilterContact('A2 Conflit un', city, { ownerId: agentAId });
    const second = await makeFilterContact('A2 Conflit deux', city, { ownerId: agentAId });
    const batchId = await applyFilterBatch(city, {
      assignedTo: agentBId,
      reassignWorked: false,
      extraFilters: { assignedTo: agentAId },
    });

    // Le second a été réassigné APRÈS le lot : l'annulation ne peut plus être
    // exacte, elle doit échouer sans toucher au premier.
    await db
      .update(schema.contacts)
      .set({ assignedTo: agentAId })
      .where(eq(schema.contacts.id, second.id));

    const res = await undoBatch(batchId);
    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body.conflicts).toBe(1);

    const [premierApres] = await db
      .select()
      .from(schema.contacts)
      .where(eq(schema.contacts.id, premier.id));
    expect(premierApres.assignedTo).toBe(agentBId);

    expect(
      (await assignmentsFor([premier.id, second.id])).filter((row: any) => row.reason === 'batch_undo'),
    ).toHaveLength(0);

    const [batch] = await db
      .select()
      .from(schema.contactAssignmentBatches)
      .where(eq(schema.contactAssignmentBatches.id, batchId));
    expect(batch.undoneAt).toBeNull();
  });

  it('répond 404 pour un lot inconnu', async () => {
    const res = await undoBatch('00000000-0000-4000-8000-000000000000');
    expect(res.status, JSON.stringify(res.body)).toBe(404);
  });

  it('refuse l’annulation à un non-admin (403)', async () => {
    const login = await request(app)
      .post('/api/auth/login')
      .send({ email: 'agent.a@f03.test', password: PASSWORD });
    expect(login.status, JSON.stringify(login.body)).toBe(200);

    const res = await request(app)
      .post('/api/contacts/bulk-assign/00000000-0000-4000-8000-000000000000/undo')
      .set('Authorization', `Bearer ${login.body.token}`);
    expect(res.status).toBe(403);
  });
});
