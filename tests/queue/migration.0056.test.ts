import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  loadMigrations,
  runMigrations,
  type MigrationDatabase,
} from '../../server/db/migrations/runner.js';

/**
 * 0056 — PREUVE DE RÉPARATION DES DONNÉES HISTORIQUES.
 *
 * Le test applique RÉELLEMENT les migrations 0000→0055 sur une base PGlite
 * neuve, insère des données « legacy » que le serveur n'écrivait pas mais que
 * les anciennes contraintes acceptaient, puis applique 0056.
 *
 * Sans cette preuve, la migration pouvait « réussir » en laissant un index
 * unique non créé (`IF NOT EXISTS`/exception avalée) et une base sans garantie.
 * Ici, toute donnée non réparée ferait échouer la création de l'index ou la
 * validation des CHECK, donc le test lui-même.
 *
 * PGlite est mono-connexion : ce fichier valide le DDL et la réparation, pas
 * les deadlocks concurrents (voir le test d'ordre de verrouillage dans
 * state.machine.test.ts).
 */
const MIGRATION_TIMEOUT = 180_000;

let pg: PGlite;
let db: MigrationDatabase;

const ids: Record<string, number> = {};

async function insertId(sql: string): Promise<number> {
  const { rows } = await db.query<{ id: number }>(sql);
  return Number(rows[0].id);
}

async function scalar<T = unknown>(sql: string): Promise<T | undefined> {
  const { rows } = await db.query<T>(sql);
  return rows[0];
}

beforeAll(async () => {
  pg = new PGlite();
  await pg.waitReady;
  db = {
    query: (text, params) =>
      pg.query(text, params === undefined ? undefined : [...params]) as never,
    exec: (text) => pg.exec(text),
  };

  // 1. Appliquer uniquement l'histoire 0000→0055, dans un répertoire temporaire
  //    pour que le runner ne voie pas 0056.
  const migrations = await loadMigrations();
  const legacyDir = await mkdtemp(path.join(tmpdir(), 'crm-0056-legacy-'));
  try {
    for (const migration of migrations) {
      if (Number(migration.version.slice(0, 4)) <= 55) {
        await copyFile(migration.path, path.join(legacyDir, migration.filename));
      }
    }
    await runMigrations(db, { dir: legacyDir, lock: false });
  } finally {
    await rm(legacyDir, { recursive: true, force: true });
  }

  // 2. Fixture minimale : utilisateurs, prospects, campagne, items.
  const user = async (name: string) =>
    insertId(`
      INSERT INTO users (name, email, password, role)
      VALUES ('${name}', '${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-0056@legacy.test',
              'not-used', 'agent')
      RETURNING id
    `);
  ids.agentX = await user('Legacy X');
  ids.agentY = await user('Legacy Y');
  ids.agentZ = await user('Legacy Z');
  ids.agentW = await user('Legacy W');
  ids.agentV = await user('Legacy V');
  ids.agentU = await user('Legacy U');

  let phoneSeq = 0;
  const contact = async (name: string) => {
    phoneSeq += 1;
    return insertId(`
      INSERT INTO contacts (business_name, city, activity, source, phone)
      VALUES ('${name}', 'Lausanne', 'menuiserie', 'google_maps',
              '+4121${String(100_000 + phoneSeq)}')
      RETURNING id
    `);
  };
  for (const key of ['c1', 'c2', 'c3', 'c4', 'c5', 'c6']) {
    ids[key] = await contact(`Legacy Prospect ${key}`);
  }

  ids.campaign = await insertId(`
    INSERT INTO campaigns (name, status, updated_at)
    VALUES ('Campagne legacy 0056', 'active', NOW())
    RETURNING id
  `);

  const item = async (contactKey: string, status: string, claimedAtSql: string) =>
    insertId(`
      INSERT INTO queue_items
        (campaign_id, contact_id, status, assigned_to, claimed_at, claim_expires_at, updated_at)
      VALUES (${ids.campaign}, ${ids[contactKey]}, '${status}', ${ids.agentX},
              ${claimedAtSql}, NULL, NOW())
      RETURNING id
    `);
  ids.item1 = await item('c1', 'in_progress', "NOW() - INTERVAL '30 minutes'");
  ids.item2 = await item('c2', 'claimed', "NOW() - INTERVAL '20 minutes'");
  ids.item3 = await item('c3', 'claimed', "NOW() - INTERVAL '20 minutes'");
  ids.item4 = await item('c4', 'claimed', "NOW() - INTERVAL '20 minutes'");

  // 3. Claims : l'index 0005 est retiré pour simuler une base où il aurait été
  //    supprimé ; 0056 doit dédupliquer puis le recréer inconditionnellement.
  await db.query('DROP INDEX IF EXISTS queue_claims_one_active');
  // Une base historique peut avoir la colonne nullable (ajoutée par ALTER) :
  // 0056 doit réparer les échéances NULL, pas les laisser bloquer la fiche.
  await db.query('ALTER TABLE queue_claims ALTER COLUMN expires_at DROP NOT NULL');
  await db.query(`
    INSERT INTO queue_claims (queue_item_id, user_id, claimed_at, expires_at)
    VALUES
      (${ids.item1}, ${ids.agentX}, NOW() - INTERVAL '25 minutes', NOW() + INTERVAL '10 minutes'),
      (${ids.item1}, ${ids.agentX}, NOW() - INTERVAL '2 minutes',  NOW() + INTERVAL '12 minutes'),
      (${ids.item2}, ${ids.agentX}, NOW() - INTERVAL '18 minutes', NOW() + INTERVAL '5 minutes'),
      (${ids.item4}, ${ids.agentX}, NOW() - INTERVAL '3 minutes',  NULL)
  `);
  // item3 : statut de travail SANS claim (orphelin) → 0056 doit backfiller
  // claim_expires_at depuis claimed_at + TTL historique.

  // 4. Sessions legacy. L'index 0006 par prospect est retiré pour pouvoir
  //    créer le doublon par contact que 0056 doit réparer.
  await db.query('DROP INDEX IF EXISTS call_sessions_one_active_per_contact');
  ids.s1 = await insertId(`
    INSERT INTO call_sessions (contact_id, user_id, queue_item_id, campaign_id, state, started_at, created_at, updated_at)
    VALUES (${ids.c1}, ${ids.agentX}, ${ids.item1}, ${ids.campaign}, 'in_call',
            NOW() - INTERVAL '60 minutes', NOW() - INTERVAL '70 minutes', NOW())
    RETURNING id
  `);
  ids.s2 = await insertId(`
    INSERT INTO call_sessions (contact_id, user_id, queue_item_id, campaign_id, state, started_at, created_at, updated_at)
    VALUES (${ids.c2}, ${ids.agentX}, ${ids.item1}, ${ids.campaign}, 'dialing',
            NOW() - INTERVAL '20 minutes', NOW() - INTERVAL '21 minutes', NOW())
    RETURNING id
  `);
  // NULL started_at, active : 0056 doit backfiller started_at + expires_at.
  ids.s3 = await insertId(`
    INSERT INTO call_sessions (contact_id, user_id, queue_item_id, campaign_id, state, started_at, created_at, updated_at)
    VALUES (${ids.c3}, ${ids.agentY}, ${ids.item2}, ${ids.campaign}, 'in_call',
            NULL, NOW() - INTERVAL '5 minutes', NOW())
    RETURNING id
  `);
  // États morts : idle + wrap_up.
  ids.s4 = await insertId(`
    INSERT INTO call_sessions (contact_id, user_id, state, started_at, created_at, updated_at)
    VALUES (${ids.c4}, ${ids.agentZ}, 'idle', NULL, NOW() - INTERVAL '120 minutes', NOW())
    RETURNING id
  `);
  ids.s5 = await insertId(`
    INSERT INTO call_sessions (contact_id, user_id, state, started_at, created_at, updated_at)
    VALUES (${ids.c5}, ${ids.agentW}, 'wrap_up', NOW() - INTERVAL '90 minutes', NOW() - INTERVAL '95 minutes', NOW())
    RETURNING id
  `);
  // Doublon actif par prospect (deux agents différents sur le même contact).
  ids.s6 = await insertId(`
    INSERT INTO call_sessions (contact_id, user_id, campaign_id, state, started_at, created_at, updated_at)
    VALUES (${ids.c6}, ${ids.agentV}, ${ids.campaign}, 'in_call',
            NOW() - INTERVAL '50 minutes', NOW() - INTERVAL '50 minutes', NOW())
    RETURNING id
  `);
  ids.s7 = await insertId(`
    INSERT INTO call_sessions (contact_id, user_id, campaign_id, state, started_at, created_at, updated_at)
    VALUES (${ids.c6}, ${ids.agentU}, ${ids.campaign}, 'dialing',
            NOW() - INTERVAL '10 minutes', NOW() - INTERVAL '10 minutes', NOW())
    RETURNING id
  `);

  // 5. LA MIGRATION RÉELLE.
  const result = await runMigrations(db, { lock: false });
  expect(result.applied).toEqual([
    '0056_queue_call_state_machines',
    '0057_contact_queue_cleanup_reasons',
    '0058_demo_requests',
    '0059_portfolio',
    '0060_onboarding',
  ]);
}, MIGRATION_TIMEOUT);

afterAll(async () => {
  await pg?.close();
});

describe('0056 — réparation des données legacy', { timeout: MIGRATION_TIMEOUT }, () => {
  it('normalise idle/wrap_up, backfille les dates, déduplique sessions et claims', async () => {
    // idle / wrap_up → ended + motif fermé.
    const normalized = await db.query<{ state: string; ended_reason: string; started_at: string }>(`
      SELECT state, ended_reason, started_at::text AS started_at
        FROM call_sessions WHERE id IN (${ids.s4}, ${ids.s5}) ORDER BY id
    `);
    expect(normalized.rows.map((row) => row.state)).toEqual(['ended', 'ended']);
    expect(normalized.rows.map((row) => row.ended_reason)).toEqual([
      'legacy_state_normalized',
      'legacy_state_normalized',
    ]);
    expect(normalized.rows.every((row) => row.started_at !== null)).toBe(true);

    // started_at NULL → created_at ; session active → expires_at calculée.
    const backfilled = await scalar<{ started_at: string | null; expires_at: string | null }>(`
      SELECT started_at::text AS started_at, expires_at::text AS expires_at
        FROM call_sessions WHERE id = ${ids.s3}
    `);
    expect(backfilled?.started_at).not.toBeNull();
    expect(backfilled?.expires_at).not.toBeNull();

    // Doublon par agent + item : la plus récente (s2) reste active, s1 est
    // terminée avec un motif explicite.
    const duplicateByAgent = await db.query<{ id: number; state: string; ended_reason: string }>(`
      SELECT id, state, ended_reason FROM call_sessions
       WHERE id IN (${ids.s1}, ${ids.s2}) ORDER BY id
    `);
    expect(duplicateByAgent.rows).toEqual([
      { id: ids.s1, state: 'ended', ended_reason: 'duplicate_active_session' },
      { id: ids.s2, state: 'dialing', ended_reason: null },
    ]);

    // Doublon par prospect : un seul actif.
    const activePerContact = await scalar<{ count: number }>(`
      SELECT COUNT(*)::int AS count FROM call_sessions
       WHERE contact_id = ${ids.c6} AND state IN ('dialing', 'in_call')
    `);
    expect(Number(activePerContact?.count)).toBe(1);

    // Aucune session active ne peut rester sans début ni échéance.
    const missing = await scalar<{ count: number }>(`
      SELECT COUNT(*)::int AS count FROM call_sessions
       WHERE state IN ('dialing', 'in_call')
         AND (started_at IS NULL OR expires_at IS NULL)
    `);
    expect(Number(missing?.count)).toBe(0);

    // Claims : le plus récent survit, les autres sont libérés.
    const activeClaims = await db.query<{ id: number; released_at: string | null; release_reason: string | null }>(`
      SELECT id, released_at::text AS released_at, release_reason
        FROM queue_claims WHERE queue_item_id = ${ids.item1} ORDER BY id
    `);
    expect(activeClaims.rows.filter((row) => row.released_at === null)).toHaveLength(1);
    expect(activeClaims.rows.filter((row) => row.release_reason === 'reassigned')).toHaveLength(1);

    // Items de travail sans échéance : backfill depuis le claim actif, sinon TTL.
    const item1 = await scalar<{ claim_expires_at: string | null }>(
      `SELECT claim_expires_at::text AS claim_expires_at FROM queue_items WHERE id = ${ids.item1}`,
    );
    const item3 = await scalar<{ claim_expires_at: string | null }>(
      `SELECT claim_expires_at::text AS claim_expires_at FROM queue_items WHERE id = ${ids.item3}`,
    );
    expect(item1?.claim_expires_at).not.toBeNull();
    expect(item3?.claim_expires_at).not.toBeNull();

    // Claim historique sans échéance : 0056 doit en poser une (claimed_at + TTL).
    const repairedClaim = await scalar<{ expires_at: string | null; claimed_at: string }>(`
      SELECT expires_at::text AS expires_at, claimed_at::text AS claimed_at
        FROM queue_claims
       WHERE queue_item_id = ${ids.item4} AND released_at IS NULL
    `);
    expect(repairedClaim?.expires_at).not.toBeNull();
    expect(repairedClaim?.expires_at).not.toBe(repairedClaim?.claimed_at);

    // Session active rattachée à son claim : le backfill `claim_id` permet au
    // balayage et à `/end` de reconnaître la session propriétaire.
    const backfilledSession = await scalar<{ claim_id: number | null }>(`
      SELECT claim_id FROM call_sessions WHERE id = ${ids.s2}
    `);
    const activeClaim = await scalar<{ id: number }>(`
      SELECT id FROM queue_claims
       WHERE queue_item_id = ${ids.item1} AND released_at IS NULL
    `);
    expect(backfilledSession?.claim_id).not.toBeNull();
    expect(backfilledSession?.claim_id).toBe(activeClaim?.id);
  }, MIGRATION_TIMEOUT);

  it('crée les index uniques inconditionnels et valide les CHECK', async () => {
    const indexes = await db.query<{ indexname: string; indexdef: string }>(`
      SELECT indexname, indexdef FROM pg_indexes
       WHERE schemaname = 'public'
         AND indexname IN (
           'call_sessions_one_active_per_contact',
           'call_sessions_one_active_per_agent',
           'call_sessions_one_active_per_item',
           'queue_claims_one_active',
           'queue_item_transitions_idempotency_uq'
         )
    `);
    expect(indexes.rows).toHaveLength(5);

    // L'unicité d'idempotence est SCOPÉE À L'ITEM, jamais globale.
    const idempotency = indexes.rows.find(
      (row) => row.indexname === 'queue_item_transitions_idempotency_uq',
    );
    expect(idempotency?.indexdef).toContain('(queue_item_id, idempotency_key)');
    expect(idempotency?.indexdef).not.toMatch(/\(idempotency_key\)/);

    const constraints = await db.query<{ conname: string; convalidated: boolean }>(`
      SELECT conname, convalidated FROM pg_constraint
       WHERE conname IN (
         'call_sessions_state_check',
         'call_sessions_ended_reason_check',
         'queue_items_status_check'
       )
    `);
    expect(constraints.rows).toHaveLength(3);
    expect(constraints.rows.every((row) => row.convalidated === true)).toBe(true);
  }, MIGRATION_TIMEOUT);
});
