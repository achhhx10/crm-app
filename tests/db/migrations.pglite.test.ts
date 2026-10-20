import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { getTableColumns, getTableName, isTable } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import * as schema from '../../server/db/schema/index.js';
import {
  MigrationChecksumError,
  loadMigrations,
  migrationStatus,
  runMigrations,
  type MigrationDatabase,
} from '../../server/db/migrations/runner.js';

/**
 * Tests de la baseline sur un vrai PostgreSQL embarqué (PGlite/WASM).
 *
 * Docker et un PostgreSQL local ne sont pas disponibles sur la machine de dev
 * ni sur le runner CI minimal ; PGlite exécute le même moteur PostgreSQL dans
 * le process Node et suffit pour valider le DDL, les index, les seeds et le
 * trigger. Les tests qui exigeraient une base distante restent skippables via
 * TEST_DATABASE_URL (voir docs/migrations.md).
 */
const instances: PGlite[] = [];
const tempDirs: string[] = [];

async function newDb(): Promise<MigrationDatabase & { raw: PGlite }> {
  const pg = new PGlite();
  instances.push(pg);
  await pg.waitReady;
  return {
    raw: pg,
    query: (sql, params) => pg.query(sql, params === undefined ? undefined : [...params]) as never,
    exec: (sql) => pg.exec(sql),
  };
}

afterEach(async () => {
  await Promise.all(instances.splice(0).map((pg) => pg.close()));
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function tableNames(db: MigrationDatabase): Promise<string[]> {
  const { rows } = await db.query<{ tablename: string }>(
    "SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename",
  );
  return rows.map((row) => row.tablename);
}

describe('migrations versionnées (PGlite)', () => {
  it('crée toutes les tables et charge les données de référence sur une base vide', async () => {
    const db = await newDb();
    const result = await runMigrations(db, { lock: false });

    expect(result.applied).toEqual(['0000_baseline', '0001_reference_data', '0002_search_indexes', '0003_teams_rbac', '0004_integrity', '0005_queue', '0006_call_sessions', '0007_chat', '0008_scripts_context', '0009_call_reviews', '0010_import_jobs', '0011_perf_indexes', '0012_contact_anonymization']);
    expect(result.pending).toEqual([]);

    const tables = await tableNames(db);
    expect(tables).toContain('schema_migrations');
    for (const table of [
      'users', 'contacts', 'calls', 'call_sessions', 'deals', 'referrals', 'contact_stage_history',
      'activity_events', 'alert_rules', 'alerts', 'rep_presence', 'meetings',
      'contact_notes', 'admin_requests', 'briefs', 'brief_acks', 'notifications',
      'email_outbox', 'audit_log', 'stage_probabilities', 'scripts', 'quote_links',
      'quote_views', 'rep_targets', 'teams', 'team_members', 'contact_assignments',
      'campaigns', 'queue_items', 'queue_claims', 'agent_quotas', 'assignment_rules',
      'chat_channels', 'chat_messages', 'chat_reads', 'call_reviews', 'import_jobs',
    ]) {
      expect(tables, `table manquante : ${table}`).toContain(table);
    }

    const columns = await db.query<{ column_name: string }>(
      "SELECT column_name FROM information_schema.columns WHERE table_name = 'contacts'",
    );
    const contactColumns = columns.rows.map((row) => row.column_name);
    expect(contactColumns).toEqual(
      expect.arrayContaining(['language', 'language_source', 'dnc', 'dnc_reason', 'archived_at', 'merged_into', 'anonymized_at']),
    );

    const userColumns = await db.query<{ column_name: string }>(
      "SELECT column_name FROM information_schema.columns WHERE table_name = 'users'",
    );
    expect(userColumns.rows.map((row) => row.column_name)).toEqual(
      expect.arrayContaining(['team_id', 'token_version']),
    );

    const memberColumns = await db.query<{ column_name: string }>(
      "SELECT column_name FROM information_schema.columns WHERE table_name = 'team_members'",
    );
    expect(memberColumns.rows.map((row) => row.column_name)).toEqual(
      expect.arrayContaining(['team_id', 'user_id', 'role_in_team']),
    );

    const rules = await db.query<{ count: number }>('SELECT COUNT(*)::int AS count FROM alert_rules');
    expect(rules.rows[0].count).toBe(10);
    const scripts = await db.query<{ count: number }>('SELECT COUNT(*)::int AS count FROM scripts');
    // 5 scripts historiques (0001) + 3 objections Scripts 2.0 (0008).
    expect(scripts.rows[0].count).toBe(8);
    const scriptColumns = await db.query<{ column_name: string }>(
      "SELECT column_name FROM information_schema.columns WHERE table_name = 'scripts'",
    );
    expect(scriptColumns.rows.map((row) => row.column_name)).toEqual(
      expect.arrayContaining(['stage', 'objection', 'active']),
    );
    const probabilities = await db.query<{ count: number }>('SELECT COUNT(*)::int AS count FROM stage_probabilities');
    expect(probabilities.rows[0].count).toBe(6);
  });

  it('convertit les rôles historiques « demarcheur » en « agent » (0003)', async () => {
    const db = await newDb();
    await runMigrations(db, { lock: false });

    await db.query("INSERT INTO users (name, email, password, role) VALUES ('Legacy', 'legacy@example.test', 'x', 'demarcheur')");
    const migration = (await loadMigrations()).find((m) => m.version === '0003_teams_rbac');
    expect(migration).toBeDefined();
    // Rejouer la migration (idempotente) doit convertir la ligne historique.
    await db.exec?.(migration!.sql);

    const row = await db.query<{ role: string }>("SELECT role FROM users WHERE email = 'legacy@example.test'");
    expect(row.rows[0].role).toBe('agent');

    const def = await db.query<{ column_default: string | null }>(
      "SELECT column_default FROM information_schema.columns WHERE table_name = 'users' AND column_name = 'role'",
    );
    expect(def.rows[0].column_default).toContain("'agent'");
  });

  it('sème le canal général, garantit l’unicité du slug et les bornes du message (0007)', async () => {
    const db = await newDb();
    await runMigrations(db, { lock: false });

    const channels = await db.query<{ slug: string; name: string; kind: string; team_id: number | null }>(
      'SELECT slug, name, kind, team_id FROM chat_channels ORDER BY slug',
    );
    expect(channels.rows).toEqual([{ slug: 'general', name: 'Général', kind: 'general', team_id: null }]);

    // Rejouer le seed ne crée pas de doublon (ON CONFLICT DO NOTHING).
    await db.query(
      "INSERT INTO chat_channels (slug, name, kind) VALUES ('general', 'Doublon', 'general') ON CONFLICT (slug) DO NOTHING",
    );
    const count = await db.query<{ count: number }>('SELECT COUNT(*)::int AS count FROM chat_channels');
    expect(count.rows[0].count).toBe(1);

    // Un message vide (ou blanc) est refusé par la base elle-même.
    await expect(
      db.query("INSERT INTO chat_messages (channel_id, body) VALUES (1, '   ')"),
    ).rejects.toThrow();

    const [message] = (
      await db.query<{ mentions: number[]; author_id: number | null }>(
        "INSERT INTO chat_messages (channel_id, body) VALUES (1, 'Bonjour') RETURNING mentions, author_id",
      )
    ).rows;
    expect(message.mentions).toEqual([]);
    expect(message.author_id).toBeNull();
  });

  it('ajoute le contexte aux scripts et sème trois objections FR (0008)', async () => {
    const db = await newDb();
    await runMigrations(db, { lock: false });

    const rows = await db.query<{ title: string; kind: string; objection: string | null; stage: string | null; active: boolean }>(
      "SELECT title, kind, objection, stage, active FROM scripts WHERE kind = 'objection' ORDER BY position",
    );
    // 1 objection historique (« C'est trop cher ») + les 3 seeds 0008.
    expect(rows.rows).toHaveLength(4);
    expect(rows.rows.map((row) => row.objection)).toEqual([
      null,
      'pas_de_temps',
      'deja_equippe',
      'faut_en_parler',
    ]);
    expect(rows.rows.map((row) => row.title)).toEqual([
      '« C\'est trop cher »',
      '« Je n\'ai pas le temps »',
      '« On est déjà équipé »',
      '« Il faut en parler à mon associé »',
    ]);
    expect(rows.rows.every((row) => row.stage === null)).toBe(true);
    expect(rows.rows.every((row) => row.active === true)).toBe(true);

    // L'index de filtrage du poste d'appel existe réellement.
    const index = await db.query<{ indexdef: string }>(
      "SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'idx_scripts_context'",
    );
    expect(index.rows).toHaveLength(1);
    expect(index.rows[0].indexdef).toContain('(language, active, kind, stage)');

    // Rejouer la migration entière (idempotente) ne duplique aucun seed.
    const migration = (await loadMigrations()).find((item) => item.version === '0008_scripts_context');
    expect(migration).toBeDefined();
    await db.exec?.(migration!.sql);
    const after = await db.query<{ count: number }>("SELECT COUNT(*)::int AS count FROM scripts WHERE kind = 'objection'");
    expect(after.rows[0].count).toBe(4);
    const total = await db.query<{ count: number }>('SELECT COUNT(*)::int AS count FROM scripts');
    expect(total.rows[0].count).toBe(8);
  });

  it('chaque table Drizzle existe dans la baseline avec exactement ses colonnes', async () => {
    const db = await newDb();
    await runMigrations(db, { lock: false });

    const tables = Object.values(schema).filter((value) => isTable(value));
    expect(tables.length).toBe(37);

    for (const table of tables) {
      const tableName = getTableName(table as never);
      const expected = Object.values(getTableColumns(table as never))
        .map((column) => column.name)
        .sort();
      const result = await db.query<{ column_name: string }>(
        `SELECT column_name
           FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = $1`,
        [tableName],
      );
      expect(result.rows.map((row) => row.column_name).sort(), `colonnes de ${tableName}`).toEqual(expected);
    }
  });

  it('est idempotente : un second passage ne réapplique rien', async () => {
    const db = await newDb();
    await runMigrations(db, { lock: false });
    const second = await runMigrations(db, { lock: false });

    expect(second.applied).toEqual([]);
    expect(second.alreadyApplied).toEqual([
      '0000_baseline',
      '0001_reference_data',
      '0002_search_indexes',
      '0003_teams_rbac',
      '0004_integrity',
      '0005_queue',
      '0006_call_sessions',
      '0007_chat',
      '0008_scripts_context',
      '0009_call_reviews',
      '0010_import_jobs',
      '0011_perf_indexes',
      '0012_contact_anonymization',
    ]);

    const count = await db.query<{ count: number }>('SELECT COUNT(*)::int AS count FROM schema_migrations');
    expect(count.rows[0].count).toBe(13);

    const status = await migrationStatus(db);
    expect(status.map((row) => row.state)).toEqual(['applied', 'applied', 'applied', 'applied', 'applied', 'applied', 'applied', 'applied', 'applied', 'applied', 'applied', 'applied', 'applied']);
    expect(status.map((row) => row.version)).toEqual([
      '0000_baseline',
      '0001_reference_data',
      '0002_search_indexes',
      '0003_teams_rbac',
      '0004_integrity',
      '0005_queue',
      '0006_call_sessions',
      '0007_chat',
      '0008_scripts_context',
      '0009_call_reviews',
      '0010_import_jobs',
      '0011_perf_indexes',
      '0012_contact_anonymization',
    ]);
  });

  it('fige le nom de l’auteur avant la suppression d’un compte (trigger)', async () => {
    const db = await newDb();
    await runMigrations(db, { lock: false });

    await db.query("INSERT INTO users (name, email, password) VALUES ('Alice', 'alice@example.test', 'x')");
    await db.query("INSERT INTO contacts (business_name) VALUES ('Boulangerie Test')");
    await db.query(
      "INSERT INTO contact_notes (contact_id, author_id, body) VALUES (1, 1, 'Note importante')",
    );

    await db.query('DELETE FROM users WHERE id = 1');

    const note = await db.query<{ author_id: number | null; author_name: string | null }>(
      'SELECT author_id, author_name FROM contact_notes WHERE id = 1',
    );
    expect(note.rows[0]).toEqual({ author_id: null, author_name: 'Alice' });
  });

  it('peut baseliner une base existante sans recréer les tables', async () => {
    const db = await newDb();
    const migrations = await loadMigrations();
    const baseline = migrations.find((migration) => migration.version === '0000_baseline');
    expect(baseline).toBeDefined();

    // Simule une production déjà conforme : le DDL existe, pas le tracking.
    await db.exec?.(baseline!.sql);

    const result = await runMigrations(db, { baseline: '0000_baseline', lock: false });
    expect(result.baselineMarked).toEqual(['0000_baseline']);
    expect(result.applied).toEqual(['0001_reference_data', '0002_search_indexes', '0003_teams_rbac', '0004_integrity', '0005_queue', '0006_call_sessions', '0007_chat', '0008_scripts_context', '0009_call_reviews', '0010_import_jobs', '0011_perf_indexes', '0012_contact_anonymization']);

    const baselineRow = await db.query<{ baseline: boolean }>(
      "SELECT baseline FROM schema_migrations WHERE version = '0000_baseline'",
    );
    expect(baselineRow.rows[0].baseline).toBe(true);

    const third = await runMigrations(db, { lock: false });
    expect(third.applied).toEqual([]);
  });

  it('refuse une migration déjà appliquée dont le contenu a changé', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'crm-checksum-'));
    tempDirs.push(dir);
    const file = path.join(dir, '0000_only.sql');
    await writeFile(file, 'CREATE TABLE checksum_probe (id int);', 'utf8');

    const db = await newDb();
    await runMigrations(db, { dir, lock: false });

    const original = await readFile(file, 'utf8');
    await writeFile(file, `${original}\n-- modification interdite\n`, 'utf8');

    await expect(runMigrations(db, { dir, lock: false })).rejects.toBeInstanceOf(MigrationChecksumError);

    // Un fichier appliqué qui disparaît est aussi refusé (historique orphelin).
    await rm(file);
    await expect(runMigrations(db, { dir, lock: false })).rejects.toThrow(
      /No SQL migrations found|no corresponding \.sql file/,
    );
  });

  it('le mode dry-run liste les migrations sans les appliquer', async () => {
    const db = await newDb();
    const result = await runMigrations(db, { dryRun: true, lock: false });

    expect(result.pending).toEqual(['0000_baseline', '0001_reference_data', '0002_search_indexes', '0003_teams_rbac', '0004_integrity', '0005_queue', '0006_call_sessions', '0007_chat', '0008_scripts_context', '0009_call_reviews', '0010_import_jobs', '0011_perf_indexes', '0012_contact_anonymization']);
    expect(result.applied).toEqual([]);

    const tables = await tableNames(db);
    expect(tables).toEqual(['schema_migrations']);
  });

  it('crée call_reviews avec ses bornes, son unicité et ses index (0009)', async () => {
    const db = await newDb();
    await runMigrations(db, { lock: false });

    // Fixtures minimales : un agent, un contact et deux appels.
    await db.query("INSERT INTO users (name, email, password, role) VALUES ('Agent', 'agent-0900@test.ch', 'x', 'agent')");
    await db.query("INSERT INTO contacts (business_name) VALUES ('Contact 0009')");
    await db.query(
      "INSERT INTO calls (contact_id, user_id, result) VALUES (1, 1, 'rdv_obtenu'), (1, 1, 'interesse')",
    );

    const [review] = (
      await db.query<{ id: number; tags: string[]; status: string; published_at: Date | null }>(
        `INSERT INTO call_reviews (call_id, agent_id, reviewer_id, score, tags)
         VALUES (1, 1, 1, 4, ARRAY['écoute','closing'])
         RETURNING id, tags, status, published_at`,
      )
    ).rows;
    expect(review.tags).toEqual(['écoute', 'closing']);
    expect(review.status).toBe('draft');
    expect(review.published_at).toBeNull();

    // Une seule revue par appel : la contrainte UNIQUE est la cible de l'upsert.
    await expect(
      db.query("INSERT INTO call_reviews (call_id, score) VALUES (1, 5)"),
    ).rejects.toThrow();

    // Note hors 1..5 et statut inconnu refusés par la base.
    await expect(
      db.query("INSERT INTO call_reviews (call_id, score) VALUES (2, 0)"),
    ).rejects.toThrow();
    await expect(
      db.query("INSERT INTO call_reviews (call_id, score, status) VALUES (2, 3, 'archived')"),
    ).rejects.toThrow();

    // Les index de lecture existent réellement.
    const indexes = await db.query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes
        WHERE schemaname = 'public' AND tablename = 'call_reviews'
        ORDER BY indexname`,
    );
    expect(indexes.rows.map((row) => row.indexname)).toEqual(
      expect.arrayContaining(['idx_call_reviews_agent_status_created', 'idx_call_reviews_reviewer_created']),
    );

    // Rejouer la migration entière (idempotente) ne perd pas la revue.
    const migration = (await loadMigrations()).find((item) => item.version === '0009_call_reviews');
    expect(migration).toBeDefined();
    await db.exec?.(migration!.sql);
    const count = await db.query<{ count: number }>('SELECT COUNT(*)::int AS count FROM call_reviews');
    expect(count.rows[0].count).toBe(1);
  });

  it('crée import_jobs avec ses compteurs, son CHECK et sa reprise (0010)', async () => {
    const db = await newDb();
    await runMigrations(db, { lock: false });

    await db.query("INSERT INTO users (name, email, password, role) VALUES ('Admin Import', 'admin-0010@test.ch', 'x', 'admin')");
    const job = (
      await db.query<{
        id: number;
        status: string;
        mapping: Record<string, unknown>;
        errors: unknown[];
        total_rows: number;
        processed_rows: number;
        attempts: number;
        errors_truncated: boolean;
      }>(
        `INSERT INTO import_jobs (user_id, filename, file_path, total_rows)
         VALUES (1, 'prospects.csv', '/tmp/import-0010.csv', 12)
         RETURNING id, status, mapping, errors, total_rows, processed_rows, attempts, errors_truncated`,
      )
    ).rows[0];

    expect(job.status).toBe('queued');
    expect(job.mapping).toEqual({});
    expect(job.errors).toEqual([]);
    expect(job.total_rows).toBe(12);
    expect(job.processed_rows).toBe(0);
    expect(job.attempts).toBe(0);
    expect(job.errors_truncated).toBe(false);

    // CHECK du cycle de vie : un statut inconnu est refusé par la base.
    await expect(
      db.query(
        "INSERT INTO import_jobs (filename, file_path, status) VALUES ('x.csv', '/tmp/x.csv', 'archived')",
      ),
    ).rejects.toThrow();

    // Les deux index de lecture existent réellement.
    const indexes = await db.query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes
        WHERE schemaname = 'public' AND tablename = 'import_jobs'
        ORDER BY indexname`,
    );
    expect(indexes.rows.map((row) => row.indexname)).toEqual(
      expect.arrayContaining(['idx_import_jobs_status_created', 'idx_import_jobs_user_created']),
    );

    // La suppression du compte conserve le job (traçabilité) et le détache.
    await db.query('DELETE FROM users WHERE id = 1');
    const detached = await db.query<{ user_id: number | null }>(
      'SELECT user_id FROM import_jobs WHERE id = $1',
      [job.id],
    );
    expect(detached.rows[0].user_id).toBeNull();

    // Rejouer la migration entière (idempotente) ne perd ni job ni colonne.
    const migration = (await loadMigrations()).find((item) => item.version === '0010_import_jobs');
    expect(migration).toBeDefined();
    await db.exec?.(migration!.sql);
    const count = await db.query<{ count: number }>('SELECT COUNT(*)::int AS count FROM import_jobs');
    expect(count.rows[0].count).toBe(1);
  });

  it('crée les index de performance 0011 sans casser les index historiques', async () => {
    const db = await newDb();
    await runMigrations(db, { lock: false });

    const indexes = await db.query<{ indexname: string; indexdef: string }>(
      `SELECT indexname, indexdef FROM pg_indexes
        WHERE schemaname = 'public'
          AND indexname IN (
            'idx_calls_user_date', 'idx_calls_date_desc', 'idx_deals_contact_signed',
            'idx_contacts_dnc_active',
            -- Index de la baseline : ils doivent survivre à 0011 (additif).
            'idx_calls_date', 'idx_contacts_dnc'
          )
        ORDER BY indexname`,
    );
    const byName = new Map(indexes.rows.map((row) => [row.indexname, row.indexdef]));
    expect([...byName.keys()].sort()).toEqual([
      'idx_calls_date',
      'idx_calls_date_desc',
      'idx_calls_user_date',
      'idx_contacts_dnc',
      'idx_contacts_dnc_active',
      'idx_deals_contact_signed',
    ]);
    expect(byName.get('idx_calls_user_date')).toMatch(/\(user_id, date DESC\)/);
    expect(byName.get('idx_calls_date_desc')).toMatch(/\(date DESC\)/);
    expect(byName.get('idx_deals_contact_signed')).toMatch(/\(contact_id, signed_at DESC\)/);
    expect(byName.get('idx_contacts_dnc_active')).toMatch(/WHERE \(COALESCE\(dnc, 0\) = 1\)/);

    // Rejouer le fichier ne crée pas de doublon et ne lève pas.
    const before = await db.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM pg_indexes
        WHERE schemaname = 'public' AND indexname LIKE 'idx_%'`,
    );
    const migration = (await loadMigrations()).find((item) => item.version === '0011_perf_indexes');
    expect(migration).toBeDefined();
    await db.exec?.(migration!.sql);
    const after = await db.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM pg_indexes
        WHERE schemaname = 'public' AND indexname LIKE 'idx_%'`,
    );
    expect(after.rows[0].count).toBe(before.rows[0].count);
  });

  it('0012 préserve les invariants de file et de session tout en autorisant l’effacement', async () => {
    const db = await newDb();
    await runMigrations(db, { lock: false });

    // La contrainte d'expiration de 0005 ne doit PAS avoir été emportée par le
    // remplacement de celle de release_reason (toutes deux sur queue_claims).
    const constraints = await db.query<{ conname: string; def: string }>(
      `SELECT conname, pg_get_constraintdef(oid) AS def
         FROM pg_constraint
        WHERE conrelid = 'queue_claims'::regclass
        ORDER BY conname`,
    );
    const byName = new Map(constraints.rows.map((row) => [row.conname, row.def]));
    expect(byName.get('queue_claims_check')).toMatch(/expires_at > claimed_at/);
    expect(byName.get('queue_claims_release_reason_check')).toContain('anonymized');

    const sessionColumns = await db.query<{ column_name: string }>(
      "SELECT column_name FROM information_schema.columns WHERE table_name = 'call_sessions'",
    );
    expect(sessionColumns.rows.map((row) => row.column_name)).toContain('anonymized_at');

    await db.query("INSERT INTO contacts (business_name) VALUES ('Session Test')");
    await db.query("INSERT INTO users (name, email, password) VALUES ('Agent', 'agent-0012@test.ch', 'x')");

    // Une session commerciale normale garde l'obligation de suite : 0012 ne
    // relâche la contrainte QUE pour les lignes marquées anonymisées.
    await expect(
      db.query(
        `INSERT INTO call_sessions (contact_id, user_id, state, disposition)
         VALUES (1, 1, 'wrap_up', 'interesse')`,
      ),
    ).rejects.toThrow(/call_sessions_next_step_required_check/);

    await db.query(
      `INSERT INTO call_sessions (contact_id, user_id, state, disposition, anonymized_at)
       VALUES (1, 1, 'wrap_up', 'interesse', NOW())`,
    );
    const session = await db.query<{ next_step: string | null; anonymized_at: string }>(
      'SELECT next_step, anonymized_at FROM call_sessions ORDER BY id DESC LIMIT 1',
    );
    expect(session.rows[0].next_step).toBeNull();
    expect(session.rows[0].anonymized_at).not.toBeNull();

    // Rejouer 0012 sur une base déjà migrée reste idempotent.
    const migration = (await loadMigrations()).find(
      (item) => item.version === '0012_contact_anonymization',
    );
    expect(migration).toBeDefined();
    await db.exec?.(migration!.sql);
  });
});
