import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runMigrations, type MigrationDatabase } from '../../server/db/migrations/runner.js';

/**
 * 0058 — PREUVE DDL SUR PGlite.
 *
 * La migration doit être :
 *   - additive (contexte JSONB + table demo_requests) ;
 *   - rejouable (CREATE/ADD IF NOT EXISTS, contrainte DROP/ADD) ;
 *   - réellement contraignante : vocabulaire fermé, une seule demande ACTIVE
 *     par prospect, cascade quand le prospect disparaît.
 *
 * Base WASM jetable : aucune connexion externe, aucun `.env` lu.
 */
const MIGRATION_TIMEOUT = 120_000;

let pg: PGlite;
let db: MigrationDatabase;

async function insertContact(name: string): Promise<number> {
  const result = await db.query<{ id: number }>(
    `INSERT INTO contacts (business_name) VALUES ($1) RETURNING id`,
    [name],
  );
  return result.rows[0].id;
}

beforeAll(async () => {
  pg = new PGlite();
  await pg.waitReady;
  db = {
    query: (text: string, params?: readonly unknown[]) =>
      pg.query(text, params === undefined ? undefined : [...params]) as never,
    exec: (text: string) => pg.exec(text),
  };
  await runMigrations(db, { lock: false });
}, MIGRATION_TIMEOUT);

afterAll(async () => {
  await pg?.close();
});

describe('0058 — schéma des demandes de démo', { timeout: MIGRATION_TIMEOUT }, () => {
  it('crée demo_requests et ajoute admin_requests.context', async () => {
    const columns = await db.query<{ column_name: string; data_type: string; is_nullable: string }>(
      `SELECT column_name, data_type, is_nullable
         FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'demo_requests'
        ORDER BY ordinal_position`,
    );
    const byName = new Map(columns.rows.map((row) => [row.column_name, row]));

    for (const name of [
      'id', 'contact_id', 'requested_by', 'call_session_id', 'note', 'status',
      'created_at', 'updated_at', 'started_at', 'ready_at', 'done_at',
      'cancelled_at', 'handled_by',
    ]) {
      expect(byName.has(name), `colonne demo_requests.${name}`).toBe(true);
    }

    // Horodatages réels (TIMESTAMPTZ), pas des TIMESTAMP naïfs.
    expect(byName.get('created_at')?.data_type).toBe('timestamp with time zone');
    expect(byName.get('cancelled_at')?.data_type).toBe('timestamp with time zone');
    expect(byName.get('status')?.is_nullable).toBe('NO');

    const context = await db.query<{ data_type: string; is_nullable: string }>(
      `SELECT data_type, is_nullable
         FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'admin_requests'
          AND column_name = 'context'`,
    );
    expect(context.rows).toHaveLength(1);
    expect(context.rows[0].data_type).toBe('jsonb');
    expect(context.rows[0].is_nullable).toBe('YES');
  });

  it('est rejouable sans erreur sur une base déjà à jour', async () => {
    const sql = await readFile(
      path.join(process.cwd(), 'server/db/migrations/0058_demo_requests.sql'),
      'utf8',
    );
    await expect(pg.exec(sql)).resolves.toBeDefined();
    await expect(pg.exec(sql)).resolves.toBeDefined();
  });

  it('ferme le vocabulaire des statuts', async () => {
    const contactId = await insertContact('Démo statut');
    await expect(
      db.query(
        `INSERT INTO demo_requests (contact_id, status) VALUES ($1, 'pending')`,
        [contactId],
      ),
    ).rejects.toThrow(/demo_requests_status_check/);
  });

  it('interdit deux demandes ACTIVES mais autorise l’historique', async () => {
    const contactId = await insertContact('Démo unique');
    await db.query(
      `INSERT INTO demo_requests (contact_id, status) VALUES ($1, 'requested')`,
      [contactId],
    );
    await expect(
      db.query(
        `INSERT INTO demo_requests (contact_id, status) VALUES ($1, 'preparing')`,
        [contactId],
      ),
    ).rejects.toThrow(/demo_requests_active_contact_uq|duplicate key/i);

    // Une demande terminée ne bloque pas une nouvelle demande active.
    const other = await insertContact('Démo historique');
    await db.query(
      `INSERT INTO demo_requests (contact_id, status) VALUES ($1, 'cancelled')`,
      [other],
    );
    await expect(
      db.query(
        `INSERT INTO demo_requests (contact_id, status) VALUES ($1, 'requested')`,
        [other],
      ),
    ).resolves.toBeDefined();
  });

  it('supprime les demandes avec le prospect (cascade)', async () => {
    const contactId = await insertContact('Démo cascade');
    await db.query(
      `INSERT INTO demo_requests (contact_id, status) VALUES ($1, 'requested')`,
      [contactId],
    );
    await db.query(`DELETE FROM contacts WHERE id = $1`, [contactId]);
    const remaining = await db.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM demo_requests WHERE contact_id = $1`,
      [contactId],
    );
    expect(remaining.rows[0].count).toBe(0);
  });

  it('expose les index de file et d’historique', async () => {
    const indexes = await db.query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes
        WHERE schemaname = 'public' AND tablename = 'demo_requests'
        ORDER BY indexname`,
    );
    const names = indexes.rows.map((row) => row.indexname);
    expect(names).toContain('demo_requests_active_contact_uq');
    expect(names).toContain('demo_requests_status_created_idx');
    expect(names).toContain('demo_requests_contact_created_idx');
  });
});
