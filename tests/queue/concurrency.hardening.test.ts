import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AGENT_QUOTA_LOCK_NAMESPACE,
  CONTACT_AGGREGATE_LOCK_NAMESPACE,
  canonicalContactIds,
  lockAgentQuotaInTx,
  lockContactAggregates,
  tryAcquireContactAggregateLocksInTx,
} from '../../server/services/aggregateLock.js';

/**
 * SM3 — preuves des primitives de verrouillage ajoutées pour les 5 trous de
 * concurrence restants.
 *
 * PGlite est mono-connexion : on ne peut pas jouer deux transactions en
 * parallèle. En revanche il expose `pg_locks`, ce qui permet de prouver
 * EXACTEMENT quels verrous consultatifs sont pris, dans quel ordre, et qu'ils
 * disparaissent au COMMIT. Les scénarios à deux transactions qui ne sont pas
 * représentables ici sont fixés par des assertions d'ordre source (comme le
 * test d'ordre de verrouillage existant).
 */

let pg: PGlite;
let db: any;

beforeAll(async () => {
  pg = new PGlite();
  await pg.waitReady;
  db = drizzle(pg);
});

afterAll(async () => {
  await pg?.close();
});

async function lockRows(
  tx: any,
  namespace: number,
): Promise<Array<{ classid: number; objid: number }>> {
  const result = await tx.execute(sql`
    SELECT classid::int AS classid, objid::int AS objid
      FROM pg_locks
     WHERE locktype = 'advisory' AND classid = ${namespace}
     ORDER BY objid
  `);
  return (result.rows ?? result) as Array<{ classid: number; objid: number }>;
}

describe('verrous consultatifs — primitives', () => {
  it('canonicalContactIds déduplique et trie', () => {
    expect(canonicalContactIds([9, 2, 9, 5, 0, -1, 2])).toEqual([2, 5, 9]);
    expect(canonicalContactIds(7)).toEqual([7]);
  });

  it('lockContactAggregates prend 42 pour chaque prospect, en ordre croissant', async () => {
    await db.transaction(async (tx: any) => {
      await lockContactAggregates(tx, [9, 2, 5, 9]);
      const locks = await lockRows(tx, CONTACT_AGGREGATE_LOCK_NAMESPACE);
      expect(locks.map((row) => row.objid)).toEqual([2, 5, 9]);
    });

    // Le verrou de transaction est relâché au COMMIT.
    const after = await pg.query(
      `SELECT count(*)::int AS count FROM pg_locks WHERE locktype = 'advisory' AND classid = ${CONTACT_AGGREGATE_LOCK_NAMESPACE}`,
    );
    expect(Number((after.rows[0] as { count: number }).count)).toBe(0);
  });

  it('lockAgentQuotaInTx prend 43 pour l’agent, et le relâche au COMMIT', async () => {
    const agentId = 4242;
    await db.transaction(async (tx: any) => {
      await lockAgentQuotaInTx(tx, agentId);
      const locks = await lockRows(tx, AGENT_QUOTA_LOCK_NAMESPACE);
      expect(locks.map((row) => row.objid)).toEqual([agentId]);
    });
    const after = await pg.query(
      `SELECT count(*)::int AS count FROM pg_locks WHERE locktype = 'advisory' AND classid = ${AGENT_QUOTA_LOCK_NAMESPACE}`,
    );
    expect(Number((after.rows[0] as { count: number }).count)).toBe(0);
  });

  it('tryAcquire n’accepte qu’un seul prospect et est réentrant dans la transaction', async () => {
    await db.transaction(async (tx: any) => {
      expect(await tryAcquireContactAggregateLocksInTx(tx, 11)).toBe(true);
      // Réentrant : le même verrou peut être repris.
      expect(await tryAcquireContactAggregateLocksInTx(tx, 11)).toBe(true);
      expect(await tryAcquireContactAggregateLocksInTx(tx, [])).toBe(true);

      await expect(
        tryAcquireContactAggregateLocksInTx(tx, [11, 12]),
      ).rejects.toThrow(/un seul prospect/);

      const locks = await lockRows(tx, CONTACT_AGGREGATE_LOCK_NAMESPACE);
      expect(locks.map((row) => row.objid)).toEqual([11]);
    });
  });
});

describe('claim — repli déterministe sans 204 fantôme', () => {
  it('la requête verrouillée est le sélectionneur, avec repli sur le lot complet', async () => {
    const source = await readFile(
      new URL('../../server/services/queue.ts', import.meta.url),
      'utf8',
    );
    const start = source.indexOf('async function claimOnce');
    const end = source.indexOf('/**\n * Diagnostique un refus de claim', start);
    const claim = source.slice(start, end);

    // Plus de pré-sélection non verrouillée suivie d'une relecture du MÊME id :
    // c'était la cause du 204 alors que d'autres fiches étaient disponibles.
    expect(claim).not.toContain('findCandidate');
    expect(claim).not.toContain('forUpdate: false');

    // La requête verrouillée reste le sélectionneur : SKIP LOCKED saute la
    // ligne tenue et rend directement la suivante.
    expect(claim).toContain('buildCandidateQuery(sql`${baseFilter}${exclusion}`)');
    expect(source).toContain('FOR UPDATE OF qi SKIP LOCKED');

    // Repli explicite sur la requête historique quand le lot préchargé est
    // épuisé : on ne rend jamais `no_items` sur un lot vide.
    expect(claim).toContain('usedFullFallback');
    expect(claim).toMatch(/if \(fastIds !== null && !usedFullFallback\) \{[\s\S]*usedFullFallback = true;[\s\S]*continue;/);
  });

  it('un claim ne tient jamais deux verrous prospect à la fois', async () => {
    const source = await readFile(
      new URL('../../server/services/queue.ts', import.meta.url),
      'utf8',
    );
    const start = source.indexOf('async function claimOnce');
    const end = source.indexOf('/**\n * Diagnostique un refus de claim', start);
    const claim = source.slice(start, end);

    // L'acquisition est non bloquante et porte sur UN seul contact : un refus
    // ne laisse aucun verrou 42 derrière lui, donc la tentative suivante ne
    // peut pas en tenir deux.
    expect(claim).toContain('tryAcquireContactAggregateLocksInTx');
    expect(claim).not.toContain('acquireContactAggregateLocksInTx');
    expect(claim).toContain('attemptedItemIds.push(candidate.id)');
  });
});

describe('distribution — verrou multi-contacts unique et trié', () => {
  it('collecte les prospects et verrouille une seule fois avant la boucle', async () => {
    const source = await readFile(
      new URL('../../server/services/queue.ts', import.meta.url),
      'utf8',
    );
    const start = source.indexOf('export async function distributeCampaign');
    const end = source.indexOf('function capacityOf', start);
    const distribution = source.slice(start, end);

    const lockCall = distribution.indexOf('lockContactAggregates(');
    const loop = distribution.indexOf('for (const assignment of assignments)');
    expect(lockCall).toBeGreaterThan(-1);
    expect(loop).toBeGreaterThan(-1);
    expect(lockCall).toBeLessThan(loop);
    expect(distribution).not.toContain('acquireContactAggregateLocksInTx');
    expect(distribution).toContain('assignments.map((assignment) => assignment.contactId)');
  });
});

describe('ownership — 42 avant la ligne de contact et avant le sync de file', () => {
  it('assignContactOwner prend le verrou avant le FOR UPDATE', async () => {
    const source = await readFile(
      new URL('../../server/services/ownership.ts', import.meta.url),
      'utf8',
    );
    const start = source.indexOf('export async function assignContactOwner');
    const end = source.indexOf('export async function syncQueueReservationsForContacts', start);
    const assign = source.slice(start, end);

    expect(assign.indexOf('acquireContactAggregateLocksInTx')).toBeGreaterThan(-1);
    expect(assign.indexOf('acquireContactAggregateLocksInTx')).toBeLessThan(assign.indexOf(".for('update')"));
  });

  it('syncQueueReservationsForContacts prend le verrou avant d’écrire les items', async () => {
    const source = await readFile(
      new URL('../../server/services/ownership.ts', import.meta.url),
      'utf8',
    );
    const start = source.indexOf('export async function syncQueueReservationsForContacts');
    const end = source.indexOf('export interface ReserveQueueItemInput', start);
    const sync = source.slice(start, end);

    expect(sync.indexOf('acquireContactAggregateLocksInTx')).toBeGreaterThan(-1);
    expect(sync.indexOf('acquireContactAggregateLocksInTx')).toBeLessThan(sync.indexOf('.update(queueItems)'));
  });

  it('PUT /contacts/:id et les affectations en masse verrouillent avant les lignes', async () => {
    const source = await readFile(
      new URL('../../server/routes/contacts.ts', import.meta.url),
      'utf8',
    );

    const single = source.slice(
      source.indexOf("router.put('/:id'"),
      source.indexOf("router.post('/:id/archive'"),
    );
    expect(single.indexOf('acquireContactAggregateLocksInTx')).toBeGreaterThan(-1);
    expect(single.indexOf('acquireContactAggregateLocksInTx')).toBeLessThan(single.indexOf(".for('update')"));

    const bulkIds = source.slice(
      source.indexOf("router.put('/bulk-assign'"),
      source.indexOf('// ---- Mode villes'),
    );
    expect(bulkIds.indexOf('acquireContactAggregateLocksInTx')).toBeGreaterThan(-1);
    expect(bulkIds.indexOf('acquireContactAggregateLocksInTx')).toBeLessThan(bulkIds.indexOf(".for('update')"));

    const filter = source.slice(
      source.indexOf("router.put('/bulk-assign/filter'"),
      source.indexOf("router.post('/bulk-assign/:batchId/undo'"),
    );
    expect(filter.indexOf('acquireContactAggregateLocksInTx')).toBeGreaterThan(-1);
    expect(filter.indexOf('acquireContactAggregateLocksInTx')).toBeLessThan(filter.indexOf(".for('update')"));

    const undo = source.slice(
      source.indexOf("router.post('/bulk-assign/:batchId/undo'"),
      source.indexOf("router.put('/portfolio-reset'"),
    );
    const undoSync = undo.indexOf('.from(contacts)');
    expect(undo.indexOf('acquireContactAggregateLocksInTx')).toBeGreaterThan(-1);
    expect(undo.indexOf('acquireContactAggregateLocksInTx')).toBeLessThan(undoSync);
  });
});

describe('quotas — 43 avant lecture et écriture, ordre 43 -> 42', () => {
  it('claim, startSession direct, endSession rdv et POST /api/calls prennent le verrou agent', async () => {
    const queueSource = await readFile(
      new URL('../../server/services/queue.ts', import.meta.url),
      'utf8',
    );
    const claimStart = queueSource.indexOf('async function claimOnce');
    const claimEnd = queueSource.indexOf('/**\n * Diagnostique un refus de claim', claimStart);
    const claim = queueSource.slice(claimStart, claimEnd);
    expect(claim.indexOf('lockAgentQuotaInTx')).toBeGreaterThan(-1);
    expect(claim.indexOf('lockAgentQuotaInTx')).toBeLessThan(claim.indexOf('buildCandidateQuery'));

    const callsSource = await readFile(
      new URL('../../server/services/calls.ts', import.meta.url),
      'utf8',
    );
    const startSession = callsSource.slice(
      callsSource.indexOf('export async function startSession'),
      callsSource.indexOf('async function loadSession'),
    );
    expect(startSession.indexOf('lockAgentQuotaInTx')).toBeGreaterThan(-1);
    expect(startSession.indexOf('lockAgentQuotaInTx')).toBeLessThan(
      startSession.indexOf('readQuotaSnapshotInTx'),
    );

    const endSession = callsSource.slice(
      callsSource.indexOf('const outcome = await db.transaction', callsSource.indexOf('export async function endSession')),
      callsSource.indexOf('export async function cancelSession'),
    );
    expect(endSession.indexOf('lockAgentQuotaInTx')).toBeGreaterThan(-1);
    expect(endSession.indexOf('lockAgentQuotaInTx')).toBeLessThan(
      endSession.indexOf('const session = await lockSessionForUpdateInTx'),
    );

    const routeSource = await readFile(
      new URL('../../server/routes/calls.ts', import.meta.url),
      'utf8',
    );
    const direct = routeSource.slice(
      routeSource.indexOf("router.post('/', authMiddleware"),
      routeSource.indexOf('export default router'),
    );
    expect(direct.indexOf('checkCallQuotaInTx')).toBeGreaterThan(-1);
    expect(direct.indexOf('db.transaction')).toBeGreaterThan(-1);
    expect(direct.indexOf('checkCallQuotaInTx')).toBeLessThan(direct.indexOf('.insert(calls)'));
  });
});
