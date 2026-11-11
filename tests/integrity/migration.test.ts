import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runMigrations } from '../../server/db/migrations/runner.js';

/**
 * F0.3 — la migration 0004 doit rendre la base auto-protectrice.
 *
 * Ces tests exercent le VRAI moteur PostgreSQL (PGlite/WASM), pas des mocks :
 * les contraintes CHECK, les clés étrangères et les index uniques sont vérifiés
 * par des écritures réellement refusées. Aucune connexion réseau, aucune base
 * de production.
 */
let pg: PGlite;

beforeAll(async () => {
  pg = new PGlite();
  await pg.waitReady;
  await runMigrations(
    {
      query: (sql, params) => pg.query(sql, params === undefined ? undefined : [...params]) as never,
      exec: (sql) => pg.exec(sql),
    },
    { lock: false },
  );
});

afterAll(async () => {
  await pg?.close();
});

async function constraint(table: string, name: string) {
  const { rows } = await pg.query<{ conname: string; convalidated: boolean; definition: string }>(
    `SELECT conname, convalidated, pg_get_constraintdef(oid) AS definition
       FROM pg_constraint
      WHERE conrelid = $1::regclass AND conname = $2`,
    [table, name],
  );
  return rows[0];
}

async function foreignKeysOn(table: string, column: string) {
  const { rows } = await pg.query<{ conname: string; definition: string }>(
    `SELECT conname, pg_get_constraintdef(oid) AS definition
       FROM pg_constraint
      WHERE conrelid = $1::regclass
        AND contype = 'f'
        AND pg_get_constraintdef(oid) LIKE $2`,
    [table, `FOREIGN KEY (${column})%`],
  );
  return rows;
}

async function indexExists(name: string): Promise<boolean> {
  const { rows } = await pg.query<{ count: number }>(
    "SELECT COUNT(*)::int AS count FROM pg_indexes WHERE schemaname = 'public' AND indexname = $1",
    [name],
  );
  return rows[0].count > 0;
}

describe('F0.3 — contraintes CHECK (0004)', () => {
  it('crée les quatre contraintes et les valide sur une base saine', async () => {
    for (const [table, name] of [
      ['users', 'users_role_check'],
      ['contacts', 'contacts_stage_check'],
      ['deals', 'deals_status_check'],
      ['calls', 'calls_result_check'],
    ] as const) {
      const row = await constraint(table, name);
      expect(row, `contrainte ${name} absente`).toBeDefined();
      expect(row.convalidated, `${name} devrait être validée sur une base saine`).toBe(true);
    }
  });

  it('refuse un rôle, une étape, un statut ou un résultat inconnu', async () => {
    await expect(
      pg.query("INSERT INTO users (name, email, password, role) VALUES ('Rôle', 'role@f03.test', 'x', 'superadmin')"),
    ).rejects.toThrow(/users_role_check/);

    await expect(
      pg.query("INSERT INTO contacts (business_name, stage) VALUES ('Étape inconnue', 'prospect')"),
    ).rejects.toThrow(/contacts_stage_check/);

    await expect(
      pg.query("INSERT INTO deals (status) VALUES ('convertie')"),
    ).rejects.toThrow(/deals_status_check/);

    await expect(
      pg.query("INSERT INTO calls (result) VALUES ('inconnu')"),
    ).rejects.toThrow(/calls_result_check/);
  });

  it('accepte les valeurs légitimes, y compris l’alias historique et les huit résultats d’appel', async () => {
    // `demarcheur` reste accepté : server/seed.ts et des scripts hors API
    // l'écrivent encore. L'API, elle, normalise en `agent`.
    await pg.query(
      "INSERT INTO users (name, email, password, role) VALUES ('Historique', 'historique@f03.test', 'x', 'demarcheur')",
    );

    await pg.query(`INSERT INTO contacts (business_name, stage) VALUES
      ('s1', 'identifie'), ('s2', 'contacte'), ('s3', 'interesse'),
      ('s4', 'rdv_programme'), ('s5', 'proposition_envoyee'),
      ('s6', 'signe'), ('s7', 'perdu')`);

    await pg.query(`INSERT INTO deals (status) VALUES ('en_cours'), ('signe'), ('perdu')`);

    await pg.query(`INSERT INTO calls (result) VALUES
      ('pas_decroche'), ('messagerie'), ('pas_interesse'), ('interesse'),
      ('rdv_obtenu'), ('decroche'), ('refus'), ('a_rappeler')`);

    const { rows } = await pg.query<{ count: number }>(
      "SELECT COUNT(*)::int AS count FROM calls WHERE result IN ('pas_decroche','messagerie','pas_interesse','interesse','rdv_obtenu','decroche','refus','a_rappeler')",
    );
    expect(rows[0].count).toBe(8);
  });
});

describe('F0.3 — clés étrangères manquantes (0004)', () => {
  it('relie merged_into, quote_links et quote_views', async () => {
    expect(await foreignKeysOn('contacts', 'merged_into')).toHaveLength(1);
    expect(await foreignKeysOn('quote_links', 'deal_id')).toHaveLength(1);
    expect(await foreignKeysOn('quote_links', 'contact_id')).toHaveLength(1);
    expect(await foreignKeysOn('quote_links', 'created_by')).toHaveLength(1);
    expect(await foreignKeysOn('quote_views', 'quote_id')).toHaveLength(1);
  });

  it('refuse une référence orpheline', async () => {
    await expect(
      pg.query("INSERT INTO contacts (business_name, merged_into, archived_at) VALUES ('Orphelin', 999999, NOW())"),
    ).rejects.toThrow(/contacts_merged_into_fkey|foreign key/i);

    await expect(
      pg.query("INSERT INTO quote_links (deal_id, token) VALUES (999999, 'orphelin-deal')"),
    ).rejects.toThrow(/quote_links.*foreign key|foreign key/i);

    await expect(
      pg.query("INSERT INTO quote_views (quote_id) VALUES (999999)"),
    ).rejects.toThrow(/quote_views.*foreign key|foreign key/i);
  });
});

describe('F0.3 — unicité normalisée téléphone / e-mail (0004)', () => {
  it('crée les deux index partiels', async () => {
    expect(await indexExists('uq_contacts_phone_digits')).toBe(true);
    expect(await indexExists('uq_contacts_email_normalized')).toBe(true);
  });

  it('refuse deux prospects actifs avec le même numéro, quelle que soit la mise en forme', async () => {
    await pg.query("INSERT INTO contacts (business_name, phone) VALUES ('Téléphone A', '+41 79 111 22 33')");
    await expect(
      pg.query("INSERT INTO contacts (business_name, phone) VALUES ('Téléphone B', '+41791112233')"),
    ).rejects.toThrow(/uq_contacts_phone_digits/);
  });

  it('refuse deux prospects actifs avec le même e-mail, casse et espaces ignorés', async () => {
    await pg.query("INSERT INTO contacts (business_name, email) VALUES ('E-mail A', 'Contact@Example.TEST ')");
    await expect(
      pg.query("INSERT INTO contacts (business_name, email) VALUES ('E-mail B', 'contact@example.test')"),
    ).rejects.toThrow(/uq_contacts_email_normalized/);
  });

  it('autorise les doublons archivés : la fusion conserve le téléphone du doublon', async () => {
    // Le premier contact actif porte déjà ce numéro (test précédent).
    await pg.query(
      "INSERT INTO contacts (business_name, phone, archived_at) VALUES ('Archivé 1', '+41 79 111 22 33', NOW())",
    );
    await pg.query(
      "INSERT INTO contacts (business_name, phone, archived_at) VALUES ('Archivé 2', '+41 79 111 22 33', NOW())",
    );

    const { rows } = await pg.query<{ count: number }>(
      "SELECT COUNT(*)::int AS count FROM contacts WHERE phone = '+41 79 111 22 33'",
    );
    expect(rows[0].count).toBeGreaterThanOrEqual(3);
  });

  it('ignore les valeurs vides : plusieurs prospects sans téléphone ni e-mail restent possibles', async () => {
    await pg.query("INSERT INTO contacts (business_name, phone, email) VALUES ('Vide 1', NULL, NULL)");
    await pg.query("INSERT INTO contacts (business_name, phone, email) VALUES ('Vide 2', '', '')");
    await pg.query("INSERT INTO contacts (business_name) VALUES ('Vide 3')");

    const { rows } = await pg.query<{ count: number }>(
      "SELECT COUNT(*)::int AS count FROM contacts WHERE business_name LIKE 'Vide %'",
    );
    expect(rows[0].count).toBe(3);
  });
});

describe('F0.3 — objectif unique par commercial et par période (0004)', () => {
  it('couvre la période complète, pas seulement sa date de début', async () => {
    const row = await constraint('rep_targets', 'rep_targets_user_period_unique');
    expect(row).toBeDefined();
    expect(row.definition).toContain('period_start');
    expect(row.definition).toContain('period_end');

    // La baseline possède un UNIQUE (user_id, period_start) plus strict qui
    // masquerait la nouvelle contrainte. On le retire dans cette base isolée
    // pour prouver que la contrainte 0004 tient toute seule.
    await pg.query('ALTER TABLE rep_targets DROP CONSTRAINT rep_targets_user_id_period_start_key');

    await pg.query(
      "INSERT INTO users (name, email, password, role) VALUES ('Objectif', 'objectif@f03.test', 'x', 'agent')",
    );
    const { rows } = await pg.query<{ id: number }>("SELECT id FROM users WHERE email = 'objectif@f03.test'");
    const userId = rows[0].id;

    await pg.query(
      "INSERT INTO rep_targets (user_id, period_start, period_end) VALUES ($1, '2026-01-01', '2026-01-31')",
      [userId],
    );
    // Même début, autre fin : deux périodes distinctes, donc autorisées.
    await pg.query(
      "INSERT INTO rep_targets (user_id, period_start, period_end) VALUES ($1, '2026-01-01', '2026-02-28')",
      [userId],
    );
    // Période identique : refusée par la contrainte composite.
    await expect(
      pg.query(
        "INSERT INTO rep_targets (user_id, period_start, period_end) VALUES ($1, '2026-01-01', '2026-01-31')",
        [userId],
      ),
    ).rejects.toThrow(/rep_targets_user_period_unique|duplicate key/);
  });
});
