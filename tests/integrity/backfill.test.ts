import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { asc, eq, inArray } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as schema from '../../server/db/schema/index.js';
import { loadMigrations, runMigrations } from '../../server/db/migrations/runner.js';
import {
  moveDealsToContactOwner,
  recordContactAssignments,
} from '../../server/utils/ownership.js';

/**
 * F0.3 — backfill et réconciliation idempotents.
 *
 * Le fichier 0004 est rejoué sur une base où l'historique est vide et où des
 * deals divergent de leur contact. On vérifie :
 *   1. une ligne d'historique par prospect assigné (et aucune pour les autres) ;
 *   2. la réconciliation des deals vers le propriétaire du contact ;
 *   3. qu'un second passage n'ajoute rien et ne réécrit rien.
 *
 * Le rejeu est fait via `exec` du fichier SQL (comme le runner), pas via
 * l'API — c'est exactement ce que verrait une base restaurée qu'on remet à
 * niveau.
 */
let pg: PGlite;
let db: any;

let adminId = 0;
let agentAId = 0;
let agentBId = 0;

let contactA = 0;
let contactB = 0;
let contactArchived = 0;
let contactUnassigned = 0;
let dealDivergent = 0;
let dealUntouched = 0;
let dealCoherent = 0;

async function assignmentCount(): Promise<number> {
  const { rows } = await pg.query<{ count: number }>('SELECT COUNT(*)::int AS count FROM contact_assignments');
  return rows[0].count;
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

  const [admin] = await db
    .insert(schema.users)
    .values({ name: 'Admin backfill', email: 'admin@f03-backfill.test', password: 'x', role: 'admin' })
    .returning();
  const [agentA] = await db
    .insert(schema.users)
    .values({ name: 'Agent A', email: 'a@f03-backfill.test', password: 'x', role: 'agent' })
    .returning();
  const [agentB] = await db
    .insert(schema.users)
    .values({ name: 'Agent B', email: 'b@f03-backfill.test', password: 'x', role: 'agent' })
    .returning();
  adminId = admin.id;
  agentAId = agentA.id;
  agentBId = agentB.id;

  const contacts = await db
    .insert(schema.contacts)
    .values([
      { businessName: 'Assigné A', assignedTo: agentAId },
      { businessName: 'Assigné B', assignedTo: agentAId },
      { businessName: 'Archivé assigné', assignedTo: agentAId, archivedAt: new Date() },
      { businessName: 'Non assigné', assignedTo: null },
    ])
    .returning();
  [contactA, contactB, contactArchived, contactUnassigned] = contacts.map((c: any) => c.id);

  const deals = await db
    .insert(schema.deals)
    .values([
      // Divergent : le contact est à A, le deal à B.
      { contactId: contactA, amount: 1000, assignedTo: agentBId, status: 'en_cours' },
      // Contact non assigné : le deal ne doit PAS être mis à NULL.
      { contactId: contactUnassigned, amount: 2000, assignedTo: agentAId, status: 'signe' },
      // Déjà cohérent : ne doit pas être réécrit (IS DISTINCT FROM).
      { contactId: contactB, amount: 3000, assignedTo: agentAId, status: 'en_cours' },
    ])
    .returning();
  [dealDivergent, dealUntouched, dealCoherent] = deals.map((d: any) => d.id);
});

afterAll(async () => {
  await pg?.close();
});

describe('F0.3 — backfill de contact_assignments', () => {
  it('crée une ligne par prospect assigné, sans toucher aux non assignés', async () => {
    const migration = (await loadMigrations()).find((m) => m.version === '0004_integrity');
    expect(migration).toBeDefined();
    await pg.exec(migration!.sql);

    const rows = await db
      .select()
      .from(schema.contactAssignments)
      .orderBy(asc(schema.contactAssignments.id));

    expect(rows).toHaveLength(3);
    expect(rows.map((r: any) => r.contactId).sort()).toEqual(
      [contactA, contactB, contactArchived].sort(),
    );
    for (const row of rows) {
      expect(row).toMatchObject({
        fromUserId: null,
        toUserId: agentAId,
        assignedBy: null,
        reason: 'backfill',
      });
    }
    expect(rows.some((r: any) => r.contactId === contactUnassigned)).toBe(false);
  });

  it('réconcilie les deals divergents et laisse les autres intacts', async () => {
    const rows = await db
      .select()
      .from(schema.deals)
      .where(inArray(schema.deals.id, [dealDivergent, dealUntouched, dealCoherent]));

    const byId = new Map(rows.map((r: any) => [r.id, r]));
    expect(byId.get(dealDivergent).assignedTo).toBe(agentAId);
    expect(byId.get(dealUntouched).assignedTo).toBe(agentAId);
    expect(byId.get(dealCoherent).assignedTo).toBe(agentAId);
  });

  it('un second passage ne duplique rien et ne déplace plus aucun deal', async () => {
    const before = await assignmentCount();
    const migration = (await loadMigrations()).find((m) => m.version === '0004_integrity');

    await pg.exec(migration!.sql);
    await pg.exec(migration!.sql);

    expect(await assignmentCount()).toBe(before);

    const counts = await pg.query<{ deals: number; assignments: number }>(
      'SELECT (SELECT COUNT(*)::int FROM deals) AS deals, (SELECT COUNT(*)::int FROM contact_assignments) AS assignments',
    );
    expect(counts.rows[0]).toEqual({ deals: 3, assignments: 3 });
  });
});

describe('F0.3 — helpers d’ownership', () => {
  it('n’écrit pas d’historique quand le propriétaire ne change pas', async () => {
    const before = await assignmentCount();
    const written = await recordContactAssignments(
      db,
      [{ contactId: contactA, fromUserId: agentAId, toUserId: agentAId, reason: 'single_update' }],
      adminId,
    );
    expect(written).toBe(0);
    expect(await assignmentCount()).toBe(before);
  });

  it('ne réécrit pas les deals lors d’un retour à la file partagée', async () => {
    const moved = await moveDealsToContactOwner(db, [contactA], null);
    expect(moved).toBe(0);
    const [deal] = await db.select().from(schema.deals).where(eq(schema.deals.id, dealDivergent));
    expect(deal.assignedTo).toBe(agentAId);
  });

  it('déplace les deals vers un nouveau propriétaire et renvoie le nombre écrit', async () => {
    const moved = await moveDealsToContactOwner(db, [contactA], agentBId);
    expect(moved).toBe(1);
    const [deal] = await db.select().from(schema.deals).where(eq(schema.deals.id, dealDivergent));
    expect(deal.assignedTo).toBe(agentBId);

    // Rejouer le même déplacement est un no-op : IS DISTINCT FROM.
    expect(await moveDealsToContactOwner(db, [contactA], agentBId)).toBe(0);
  });
});
