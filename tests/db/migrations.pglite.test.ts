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

// PGlite + 61 migrations : un run complet prend ~50-55 s sur une base neuve.
// Le timeout global (60 s) est trop juste sous charge (suite complète en
// parallèle) ; chaque suite déclare donc son propre budget de 120 s.
const MIGRATION_TIMEOUT = 120_000;

describe('migrations versionnées (PGlite)', { timeout: MIGRATION_TIMEOUT }, () => {
  it('crée toutes les tables et charge les données de référence sur une base vide', async () => {
    const db = await newDb();
    const result = await runMigrations(db, { lock: false });

    expect(result.applied).toEqual(['0000_baseline', '0001_reference_data', '0002_search_indexes', '0003_teams_rbac', '0004_integrity', '0005_queue', '0006_call_sessions', '0007_chat', '0008_scripts_context', '0009_call_reviews', '0010_import_jobs', '0011_perf_indexes', '0012_contact_anonymization', '0013_training', '0014_contact_preferences', '0015_chat_direct', '0016_brief_sections', '0017_partial_certification', '0018_chat_message_lifecycle', '0019_city_aliases', '0020_candidate_tests', '0021_module_configurations', '0022_cooldown_30_days', '0023_production_cases', '0024_catalog_offers', '0025_payments', '0026_manager_scopes', '0027_module_statuses', '0028_training_v2_schema', '0029_training_v2_seed_legacy', '0030_payment_rejection_reason', '0031_payment_reversals', '0032_prospecting_sessions', '0033_prospecting_session_skips', '0034_contact_channels', '0035_chat_leave_requests', '0036_recruitment', '0037_chat_user_prefs', '0038_chat_lot2', '0039_chat_lot3', '0040_chat_lot4a', '0041_chat_lot4b', '0042_chat_lot4c', '0043_chat_lot4d', '0044_mfa', '0045_password_reset', '0046_ops_backup_runs', '0047_assignment_batches', '0048_team_members_backfill', '0049_manager_all_countries', '0050_queue_next_indexes', '0051_contact_lifecycle_checks', '0052_deal_transitions', '0053_state_guards', '0054_ops_state_checks', '0055_contact_stage_machine', '0056_queue_call_state_machines', '0057_contact_queue_cleanup_reasons', '0058_demo_requests', '0059_portfolio', '0060_onboarding']);
    expect(result.pending).toEqual([]);

    const tables = await tableNames(db);
    expect(tables).toContain('schema_migrations');
    for (const table of [
      'users', 'contacts', 'calls', 'call_sessions', 'deals', 'deal_transitions', 'referrals', 'contact_stage_history',
      'activity_events', 'alert_rules', 'alerts', 'rep_presence', 'meetings',
      'contact_notes', 'admin_requests', 'demo_requests', 'briefs', 'brief_acks', 'notifications',
      'email_outbox', 'audit_log', 'stage_probabilities', 'scripts', 'quote_links',
      'quote_views', 'rep_targets', 'teams', 'team_members', 'contact_assignments',
      'contact_assignment_batches',
      'campaigns', 'queue_items', 'queue_claims', 'agent_quotas', 'assignment_rules',
      'chat_channels', 'chat_messages', 'chat_reads', 'chat_channel_members', 'call_reviews', 'import_jobs',
      'chat_message_reactions', 'chat_attachments',
      'training_modules', 'training_lessons', 'training_quizzes', 'training_questions',
      'training_lesson_progress', 'training_module_progress', 'training_attempts',
      'training_roleplays', 'training_certifications',
      'contact_preferences', 'contact_saved_views', 'prospecting_sessions', 'contact_channels', 'chat_leave_requests',
      'chat_channel_prefs', 'chat_drafts',
      'chat_thread_reads', 'chat_message_bookmarks', 'chat_channel_pins',
      'chat_message_reports', 'user_totp', 'user_recovery_codes',
      'password_reset_tokens', 'ops_backup_runs',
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

    // A1 — journal des lots d'attribution et lien vers l'historique.
    const assignmentColumns = await db.query<{ column_name: string }>(
      "SELECT column_name FROM information_schema.columns WHERE table_name = 'contact_assignments'",
    );
    expect(assignmentColumns.rows.map((row) => row.column_name)).toContain('batch_id');

    const batchColumns = await db.query<{ column_name: string }>(
      "SELECT column_name FROM information_schema.columns WHERE table_name = 'contact_assignment_batches'",
    );
    expect(batchColumns.rows.map((row) => row.column_name)).toEqual(
      expect.arrayContaining([
        'id',
        'created_by',
        'target_user_id',
        'filters',
        'matched',
        'changed',
        'created_at',
        'undone_at',
        'undone_by',
      ]),
    );

    const batchIndexes = await db.query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes
        WHERE schemaname = 'public'
          AND indexname IN (
            'idx_contact_assignment_batches_created',
            'idx_contact_assignment_batches_target',
            'idx_contact_assignments_batch'
          )
        ORDER BY indexname`,
    );
    expect(batchIndexes.rows.map((row) => row.indexname)).toEqual([
      'idx_contact_assignment_batches_created',
      'idx_contact_assignment_batches_target',
      'idx_contact_assignments_batch',
    ]);

    const userColumns = await db.query<{ column_name: string }>(
      "SELECT column_name FROM information_schema.columns WHERE table_name = 'users'",
    );
    expect(userColumns.rows.map((row) => row.column_name)).toEqual(
      expect.arrayContaining(['team_id', 'token_version', 'can_close', 'chat_notify_default']),
    );

    // V2.3 — la certification n'est plus binaire : capacités JSON contrôlées.
    const certificationColumns = await db.query<{ column_name: string }>(
      "SELECT column_name FROM information_schema.columns WHERE table_name = 'training_certifications'",
    );
    expect(certificationColumns.rows.map((row) => row.column_name)).toEqual(
      expect.arrayContaining(['capabilities']),
    );

    const memberColumns = await db.query<{ column_name: string }>(
      "SELECT column_name FROM information_schema.columns WHERE table_name = 'team_members'",
    );
    expect(memberColumns.rows.map((row) => row.column_name)).toEqual(
      expect.arrayContaining(['team_id', 'user_id', 'role_in_team']),
    );

    // V2 Lot 4 : colonnes additives du chat et table des membres explicites.
    const chatColumns = await db.query<{ column_name: string }>(
      "SELECT column_name FROM information_schema.columns WHERE table_name = 'chat_channels'",
    );
    expect(chatColumns.rows.map((row) => row.column_name)).toEqual(
      expect.arrayContaining(['created_by', 'is_archived', 'direct_key']),
    );

    // V2.3 — cycle de vie des messages : édition et tombstone.
    const messageColumns = await db.query<{ column_name: string }>(
      "SELECT column_name FROM information_schema.columns WHERE table_name = 'chat_messages'",
    );
    expect(messageColumns.rows.map((row) => row.column_name)).toEqual(
      expect.arrayContaining(['edited_at', 'deleted_at', 'deleted_by']),
    );

    const chatMemberColumns = await db.query<{ column_name: string }>(
      "SELECT column_name FROM information_schema.columns WHERE table_name = 'chat_channel_members'",
    );
    expect(chatMemberColumns.rows.map((row) => row.column_name)).toEqual(
      expect.arrayContaining(['channel_id', 'user_id', 'added_at']),
    );

    // V2 Lot 1 — préférences personnelles par canal (0037).
    const prefsColumns = await db.query<{ column_name: string }>(
      "SELECT column_name FROM information_schema.columns WHERE table_name = 'chat_channel_prefs'",
    );
    expect(prefsColumns.rows.map((row) => row.column_name).sort()).toEqual([
      'archived_at',
      'channel_id',
      'created_at',
      'muted_at',
      'notify_level',
      'notify_level_explicit',
      'pinned_at',
      'updated_at',
      'user_id',
    ]);

    // Lot 2 — réactions, pièces jointes et fil de discussion (0038).
    const reactionColumns = await db.query<{ column_name: string }>(
      "SELECT column_name FROM information_schema.columns WHERE table_name = 'chat_message_reactions'",
    );
    expect(reactionColumns.rows.map((row) => row.column_name).sort()).toEqual([
      'created_at',
      'message_id',
      'reaction',
      'user_id',
    ]);

    const attachmentColumns = await db.query<{ column_name: string }>(
      "SELECT column_name FROM information_schema.columns WHERE table_name = 'chat_attachments'",
    );
    expect(attachmentColumns.rows.map((row) => row.column_name).sort()).toEqual([
      'channel_id',
      'created_at',
      'data',
      'filename',
      'id',
      'kind',
      'message_id',
      'mime',
      'sha256',
      'size',
      'storage_driver',
      'storage_key',
      'uploader_id',
    ]);

    const parentColumn = await db.query<{ data_type: string; is_nullable: string }>(
      `SELECT data_type, is_nullable
         FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'chat_messages' AND column_name = 'parent_message_id'`,
    );
    expect(parentColumn.rows).toEqual([{ data_type: 'integer', is_nullable: 'YES' }]);

    const parentConstraint = await db.query<{ pg_get_constraintdef: string }>(
      "SELECT pg_get_constraintdef(oid) AS pg_get_constraintdef FROM pg_constraint WHERE conname = 'chat_messages_parent_message_check'",
    );
    expect(parentConstraint.rows[0]?.pg_get_constraintdef).toContain('parent_message_id <> id');

    const rootsIndex = await db.query<{ indexdef: string }>(
      "SELECT indexdef FROM pg_indexes WHERE tablename = 'chat_messages' AND indexname = 'idx_chat_messages_roots'",
    );
    expect(rootsIndex.rows[0]?.indexdef).toContain('WHERE (parent_message_id IS NULL)');

    const reactionsPk = await db.query<{ pg_get_constraintdef: string }>(
      "SELECT pg_get_constraintdef(oid) AS pg_get_constraintdef FROM pg_constraint WHERE conname = 'chat_message_reactions_pkey'",
    );
    expect(reactionsPk.rows[0]?.pg_get_constraintdef).toContain(
      'PRIMARY KEY (message_id, user_id, reaction)',
    );

    const attachmentChecks = await db.query<{ conname: string; def: string }>(
      `SELECT conname, pg_get_constraintdef(oid) AS def
         FROM pg_constraint
        WHERE conrelid = 'chat_attachments'::regclass AND contype = 'c'
        ORDER BY conname`,
    );
    const attachmentChecksByName = new Map(
      attachmentChecks.rows.map((row) => [row.conname, row.def]),
    );
    expect(attachmentChecksByName.get('chat_attachments_size_check')).toContain('2097152');
    expect(attachmentChecksByName.get('chat_attachments_size_check')).toContain('10485760');
    expect(attachmentChecksByName.get('chat_attachments_mime_check')).toContain('image/webp');
    expect(attachmentChecksByName.get('chat_attachments_mime_check')).toContain('application/pdf');
    expect(attachmentChecksByName.get('chat_attachments_mime_check')).toContain('application/zip');
    expect(attachmentChecksByName.get('chat_attachments_storage_driver_check')).toContain("'s3'");
    expect(attachmentChecksByName.get('chat_attachments_kind_check')).toContain("'file'");
    expect(attachmentChecksByName.get('chat_attachments_storage_check')).toContain('storage_key');
    expect(attachmentChecksByName.get('chat_attachments_sha256_check')).toContain('64');

    // La contrainte de corps a bien été remplacée (plus de borne basse 1).
    const bodyCheck = await db.query<{ def: string }>(
      "SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'chat_messages_body_check'",
    );
    expect(bodyCheck.rows[0]?.def).toContain('<= 2000');

    const directKeyIndex = await db.query<{ indexdef: string }>(
      "SELECT indexdef FROM pg_indexes WHERE tablename = 'chat_channels' AND indexname = 'chat_channels_direct_key_uq'",
    );
    expect(directKeyIndex.rows[0]?.indexdef).toContain('UNIQUE');
    expect(directKeyIndex.rows[0]?.indexdef).toContain('direct_key');

    // V2 Lot 4 — Briefs 2.0 : colonnes additives, priorité contrôlée, index
    // d'expiration. `sections` doit rester NULLABLE (legacy = parse du corps).
    const briefColumns = await db.query<{ column_name: string }>(
      "SELECT column_name FROM information_schema.columns WHERE table_name = 'briefs'",
    );
    expect(briefColumns.rows.map((row) => row.column_name)).toEqual(
      expect.arrayContaining(['sections', 'priority', 'expires_at', 'body']),
    );
    const priorityCheck = await db.query<{ pg_get_constraintdef: string }>(
      "SELECT pg_get_constraintdef(oid) AS pg_get_constraintdef FROM pg_constraint WHERE conname = 'briefs_priority_check'",
    );
    expect(priorityCheck.rows[0]?.pg_get_constraintdef).toContain("'normal'");
    const expiryIndex = await db.query<{ indexdef: string }>(
      "SELECT indexdef FROM pg_indexes WHERE tablename = 'briefs' AND indexname = 'idx_briefs_expires_at'",
    );
    expect(expiryIndex.rows[0]?.indexdef).toContain('expires_at');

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

  it('ajoute rejection_reason nullable et rejouable sans réécrire les rejets historiques (0030)', async () => {
    const db = await newDb();
    await runMigrations(db, { lock: false });

    const column = await db.query<{ data_type: string; is_nullable: string; column_default: string | null }>(
      `SELECT data_type, is_nullable, column_default
         FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'payments' AND column_name = 'rejection_reason'`,
    );
    expect(column.rows).toEqual([{ data_type: 'text', is_nullable: 'YES', column_default: null }]);

    // Un rejet historique sans motif reste valide : la migration n'invente rien.
    const [legacy] = (
      await db.query<{ id: number; rejection_reason: string | null }>(
        `INSERT INTO payments (amount, status, verified_at)
         VALUES (120, 'rejected', NOW())
         RETURNING id, rejection_reason`,
      )
    ).rows;
    expect(legacy.rejection_reason).toBeNull();

    // Rejouer le DDL additif est idempotent (ADD COLUMN IF NOT EXISTS).
    const migration = (await loadMigrations()).find((item) => item.version === '0030_payment_rejection_reason');
    expect(migration).toBeDefined();
    await db.exec?.(migration!.sql);
    const after = await db.query<{ rejection_reason: string | null }>(
      'SELECT rejection_reason FROM payments WHERE id = $1',
      [legacy.id],
    );
    expect(after.rows[0].rejection_reason).toBeNull();

    await db.query("UPDATE payments SET rejection_reason = 'Doublon' WHERE id = $1", [legacy.id]);
    const updated = await db.query<{ rejection_reason: string | null }>(
      'SELECT rejection_reason FROM payments WHERE id = $1',
      [legacy.id],
    );
    expect(updated.rows[0].rejection_reason).toBe('Doublon');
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

    // 0038 : un corps actif VIDE est accepté au niveau base (message
    // image-only) ; le service impose « corps non vide OU pièce jointe ».
    const empty = await db.query<{ id: number }>(
      "INSERT INTO chat_messages (channel_id, body) VALUES (1, '') RETURNING id",
    );
    expect(empty.rows[0].id).toBeGreaterThan(0);

    // La borne haute reste appliquée par la base.
    await expect(
      db.query('INSERT INTO chat_messages (channel_id, body) VALUES (1, $1)', ['x'.repeat(2001)]),
    ).rejects.toThrow(/chat_messages_body_check/);

    // Le tombstone conserve l'invariant : supprimé ⇒ corps vide.
    await expect(
      db.query(
        "INSERT INTO chat_messages (channel_id, body, deleted_at) VALUES (1, 'texte', NOW())",
      ),
    ).rejects.toThrow(/chat_messages_body_check/);

    const [message] = (
      await db.query<{ id: number; mentions: number[]; author_id: number | null }>(
        "INSERT INTO chat_messages (channel_id, body) VALUES (1, 'Bonjour') RETURNING id, mentions, author_id",
      )
    ).rows;
    expect(message.mentions).toEqual([]);
    expect(message.author_id).toBeNull();

    // Lot 2 — une réaction est unique par (message, utilisateur, code) et le
    // vocabulaire est fermé par la base.
    await db.query(
      "INSERT INTO users (name, email, password) VALUES ('Réacteur', 'react-0007@test.ch', 'x')",
    );
    await db.query(
      "INSERT INTO chat_message_reactions (message_id, user_id, reaction) VALUES ($1, 1, 'heart')",
      [message.id],
    );
    await expect(
      db.query(
        "INSERT INTO chat_message_reactions (message_id, user_id, reaction) VALUES ($1, 1, 'heart')",
        [message.id],
      ),
    ).rejects.toThrow(/chat_message_reactions_pkey/);
    await expect(
      db.query(
        "INSERT INTO chat_message_reactions (message_id, user_id, reaction) VALUES ($1, 1, 'love')",
        [message.id],
      ),
    ).rejects.toThrow(/chat_message_reactions_reaction_check/);

    // Pièces jointes : MIME et taille contrôlés, octets stockés en bytea.
    const [attachment] = (
      await db.query<{ id: number; size: number }>(
        `INSERT INTO chat_attachments (channel_id, message_id, uploader_id, filename, mime, size, data)
         VALUES (1, $1, 1, 'photo.png', 'image/png', 4, decode('89504e47', 'hex'))
         RETURNING id, size`,
        [message.id],
      )
    ).rows;
    expect(attachment.size).toBe(4);
    await expect(
      db.query(
        `INSERT INTO chat_attachments (channel_id, uploader_id, filename, mime, size, data)
         VALUES (1, 1, 'photo.gif', 'image/gif', 4, decode('47494638', 'hex'))`,
      ),
    ).rejects.toThrow(/chat_attachments_mime_check/);
    await expect(
      db.query(
        `INSERT INTO chat_attachments (channel_id, uploader_id, filename, mime, size, data)
         VALUES (1, 1, 'vide.png', 'image/png', 0, decode('', 'hex'))`,
      ),
    ).rejects.toThrow(/chat_attachments_size_check/);

    // Fil : une réponse pointe une racine ; l'auto-réponse est refusée.
    const reply = await db.query<{ id: number; parent_message_id: number }>(
      "INSERT INTO chat_messages (channel_id, body, parent_message_id) VALUES (1, 'Réponse', $1) RETURNING id, parent_message_id",
      [message.id],
    );
    expect(reply.rows[0].parent_message_id).toBe(message.id);
    await expect(
      db.query('UPDATE chat_messages SET parent_message_id = id WHERE id = $1', [message.id]),
    ).rejects.toThrow(/chat_messages_parent_message_check/);

    // Supprimer la racine emporte réactions, pièces jointes et réponses.
    await db.query('DELETE FROM chat_messages WHERE id = $1', [message.id]);
    const leftovers = await db.query<{ reactions: number; attachments: number; replies: number }>(
      `SELECT
         (SELECT COUNT(*)::int FROM chat_message_reactions) AS reactions,
         (SELECT COUNT(*)::int FROM chat_attachments) AS attachments,
         (SELECT COUNT(*)::int FROM chat_messages WHERE parent_message_id IS NOT NULL) AS replies`,
    );
    expect(leftovers.rows[0]).toEqual({ reactions: 0, attachments: 0, replies: 0 });

    // Rejouer 0038 sur une base déjà migrée reste idempotent (contraintes
    // recréées, tables/colonnes existantes laissées intactes).
    const migration = (await loadMigrations()).find(
      (item) => item.version === '0038_chat_lot2',
    );
    expect(migration).toBeDefined();
    await db.exec?.(migration!.sql);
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
    expect(tables.length).toBe(95);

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
      '0013_training',
      '0014_contact_preferences',
      '0015_chat_direct',
      '0016_brief_sections',
      '0017_partial_certification',
      '0018_chat_message_lifecycle', '0019_city_aliases', '0020_candidate_tests', '0021_module_configurations', '0022_cooldown_30_days', '0023_production_cases', '0024_catalog_offers', '0025_payments', '0026_manager_scopes', '0027_module_statuses', '0028_training_v2_schema', '0029_training_v2_seed_legacy', '0030_payment_rejection_reason', '0031_payment_reversals', '0032_prospecting_sessions', '0033_prospecting_session_skips', '0034_contact_channels', '0035_chat_leave_requests', '0036_recruitment', '0037_chat_user_prefs', '0038_chat_lot2', '0039_chat_lot3', '0040_chat_lot4a',
      '0041_chat_lot4b',
      '0042_chat_lot4c',
      '0043_chat_lot4d',
      '0044_mfa',
      '0045_password_reset',
      '0046_ops_backup_runs',
      '0047_assignment_batches',
      '0048_team_members_backfill',
      '0049_manager_all_countries',
      '0050_queue_next_indexes',
      '0051_contact_lifecycle_checks',
      '0052_deal_transitions',
      '0053_state_guards',
      '0054_ops_state_checks', '0055_contact_stage_machine', '0056_queue_call_state_machines', '0057_contact_queue_cleanup_reasons', '0058_demo_requests', '0059_portfolio', '0060_onboarding',
    ]);

    const count = await db.query<{ count: number }>('SELECT COUNT(*)::int AS count FROM schema_migrations');
    expect(count.rows[0].count).toBe(61);

    const status = await migrationStatus(db);
    expect(status.map((row) => row.state)).toEqual(new Array(61).fill('applied'));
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
      '0013_training',
      '0014_contact_preferences',
      '0015_chat_direct',
      '0016_brief_sections',
      '0017_partial_certification',
      '0018_chat_message_lifecycle', '0019_city_aliases', '0020_candidate_tests', '0021_module_configurations', '0022_cooldown_30_days', '0023_production_cases', '0024_catalog_offers', '0025_payments', '0026_manager_scopes', '0027_module_statuses',
      '0028_training_v2_schema',
      '0029_training_v2_seed_legacy', '0030_payment_rejection_reason', '0031_payment_reversals', '0032_prospecting_sessions', '0033_prospecting_session_skips', '0034_contact_channels', '0035_chat_leave_requests', '0036_recruitment', '0037_chat_user_prefs', '0038_chat_lot2', '0039_chat_lot3', '0040_chat_lot4a',
      '0041_chat_lot4b',
      '0042_chat_lot4c',
      '0043_chat_lot4d',
      '0044_mfa',
      '0045_password_reset',
      '0046_ops_backup_runs',
      '0047_assignment_batches',
      '0048_team_members_backfill',
      '0049_manager_all_countries',
      '0050_queue_next_indexes',
      '0051_contact_lifecycle_checks',
      '0052_deal_transitions',
      '0053_state_guards',
      '0054_ops_state_checks', '0055_contact_stage_machine', '0056_queue_call_state_machines', '0057_contact_queue_cleanup_reasons', '0058_demo_requests', '0059_portfolio', '0060_onboarding',
    ]);
  });

  it('0051 répare les archives manquantes et interdit de désarchiver un contact fusionné ou anonymisé', async () => {
    const db = await newDb();
    await runMigrations(db, { lock: false });

    const constraintQuery = `SELECT conname, convalidated
                               FROM pg_constraint
                              WHERE conrelid = 'contacts'::regclass
                                AND conname IN (
                                  'contacts_merged_requires_archive_check',
                                  'contacts_anonymized_requires_archive_check'
                                )
                              ORDER BY conname`;
    expect((await db.query<{ conname: string; convalidated: boolean }>(constraintQuery)).rows).toEqual([
      { conname: 'contacts_anonymized_requires_archive_check', convalidated: true },
      { conname: 'contacts_merged_requires_archive_check', convalidated: true },
    ]);

    // Simule des lignes héritées antérieures à l'invariant : on retire les
    // contraintes, puis on insère EXACTEMENT ce qu'elles interdisent.
    await db.query('ALTER TABLE contacts DROP CONSTRAINT contacts_merged_requires_archive_check');
    await db.query('ALTER TABLE contacts DROP CONSTRAINT contacts_anonymized_requires_archive_check');
    const survivor = await db.query<{ id: number }>(
      "INSERT INTO contacts (business_name) VALUES ('Survivant 0051') RETURNING id",
    );
    const survivorId = survivor.rows[0].id;
    const legacyMerged = await db.query<{ id: number }>(
      `INSERT INTO contacts (business_name, merged_into)
       VALUES ('Doublon hérité 0051', $1) RETURNING id`,
      [survivorId],
    );
    const legacyAnonymized = await db.query<{ id: number }>(
      `INSERT INTO contacts (business_name, anonymized_at, archived_at)
       VALUES ('Anonymisé hérité 0051', NOW(), NULL) RETURNING id`,
    );

    // Rejouer 0051 répare de façon additive : archived_at est renseigné avec
    // l'horodatage de fusion / d'anonymisation, aucune ligne n'est supprimée.
    const migration = (await loadMigrations()).find(
      (item) => item.version === '0051_contact_lifecycle_checks',
    );
    expect(migration).toBeDefined();
    await db.exec?.(migration!.sql);

    const repaired = await db.query<{ id: number; archived_at: Date | null }>(
      'SELECT id, archived_at FROM contacts WHERE id IN ($1, $2) ORDER BY id',
      [legacyMerged.rows[0].id, legacyAnonymized.rows[0].id],
    );
    expect(repaired.rows).toHaveLength(2);
    expect(repaired.rows.every((row) => row.archived_at !== null)).toBe(true);

    expect((await db.query<{ conname: string; convalidated: boolean }>(constraintQuery)).rows).toEqual([
      { conname: 'contacts_anonymized_requires_archive_check', convalidated: true },
      { conname: 'contacts_merged_requires_archive_check', convalidated: true },
    ]);

    // Toute NOUVELLE écriture qui violerait l'invariant est refusée par la base.
    await expect(
      db.query(
        "INSERT INTO contacts (business_name, merged_into) VALUES ('Fusion non archivée', $1)",
        [survivorId],
      ),
    ).rejects.toThrow(/contacts_merged_requires_archive_check/);
    await expect(
      db.query(
        "INSERT INTO contacts (business_name, anonymized_at) VALUES ('Anonymisation non archivée', NOW())",
      ),
    ).rejects.toThrow(/contacts_anonymized_requires_archive_check/);

    // Une écriture conforme passe.
    await db.query(
      "INSERT INTO contacts (business_name, merged_into, archived_at) VALUES ('Fusion archivée', $1, NOW())",
      [survivorId],
    );

    // Rejouer le fichier reste idempotent.
    await db.exec?.(migration!.sql);
    const after = await db.query<{ count: number }>('SELECT COUNT(*)::int AS count FROM contacts');
    expect(after.rows[0].count).toBe(4);
  });

  it('crée le journal des transitions de vente avec vocabulaire fermé et idempotence (0052)', async () => {
    const db = await newDb();
    await runMigrations(db, { lock: false });

    const columns = await db.query<{ column_name: string; is_nullable: string }>(
      `SELECT column_name, is_nullable
         FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'deal_transitions'
        ORDER BY ordinal_position`,
    );
    expect(columns.rows.map((row) => row.column_name)).toEqual([
      'id',
      'deal_id',
      'from_status',
      'to_status',
      'event',
      'actor_id',
      'reason',
      'idempotency_key',
      'created_at',
    ]);
    expect(columns.rows.find((row) => row.column_name === 'idempotency_key')?.is_nullable).toBe('YES');

    await db.query("INSERT INTO users (name, email, password) VALUES ('Acteur 0052', 'acteur-0052@test.ch', 'x')");
    await db.query("INSERT INTO contacts (business_name) VALUES ('Affaire 0052')");
    await db.query("INSERT INTO deals (contact_id, status) VALUES (1, 'en_cours')");

    const [row] = (
      await db.query<{ id: number }>(
        `INSERT INTO deal_transitions (deal_id, from_status, to_status, event, actor_id, idempotency_key)
         VALUES (1, 'en_cours', 'signe', 'sign', 1, 'clef-0052')
         RETURNING id`,
      )
    ).rows;
    expect(row.id).toBeGreaterThan(0);

    // La clé d'idempotence est unique quand elle existe...
    await expect(
      db.query(
        `INSERT INTO deal_transitions (deal_id, from_status, to_status, event, idempotency_key)
         VALUES (1, 'en_cours', 'perdu', 'lose', 'clef-0052')`,
      ),
    ).rejects.toThrow(/deal_transitions_idempotency_uq/);

    // ...mais plusieurs lignes sans clé restent valides (historique/manuel).
    await db.query(
      `INSERT INTO deal_transitions (deal_id, from_status, to_status, event)
       VALUES (1, 'en_cours', 'perdu', 'lose')`,
    );

    // Vocabulaire fermé et pas de transition identité.
    await expect(
      db.query(
        `INSERT INTO deal_transitions (deal_id, from_status, to_status, event)
         VALUES (1, 'en_cours', 'signe', 'reopen')`,
      ),
    ).rejects.toThrow(/deal_transitions_event_check/);
    await expect(
      db.query(
        `INSERT INTO deal_transitions (deal_id, from_status, to_status, event)
         VALUES (1, 'signe', 'signe', 'sign')`,
      ),
    ).rejects.toThrow(/deal_transitions_distinct_states_check/);

    // Supprimer l'affaire emporte son journal (CASCADE).
    await db.query('DELETE FROM deals WHERE id = 1');
    const leftovers = await db.query<{ count: number }>('SELECT COUNT(*)::int AS count FROM deal_transitions');
    expect(leftovers.rows[0].count).toBe(0);

    // Rejouer le fichier reste idempotent.
    const migration = (await loadMigrations()).find((item) => item.version === '0052_deal_transitions');
    expect(migration).toBeDefined();
    await db.exec?.(migration!.sql);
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
    expect(result.applied).toEqual(['0001_reference_data', '0002_search_indexes', '0003_teams_rbac', '0004_integrity', '0005_queue', '0006_call_sessions', '0007_chat', '0008_scripts_context', '0009_call_reviews', '0010_import_jobs', '0011_perf_indexes', '0012_contact_anonymization', '0013_training', '0014_contact_preferences', '0015_chat_direct', '0016_brief_sections', '0017_partial_certification', '0018_chat_message_lifecycle', '0019_city_aliases', '0020_candidate_tests', '0021_module_configurations', '0022_cooldown_30_days', '0023_production_cases', '0024_catalog_offers', '0025_payments', '0026_manager_scopes', '0027_module_statuses', '0028_training_v2_schema', '0029_training_v2_seed_legacy', '0030_payment_rejection_reason', '0031_payment_reversals', '0032_prospecting_sessions', '0033_prospecting_session_skips', '0034_contact_channels', '0035_chat_leave_requests', '0036_recruitment', '0037_chat_user_prefs', '0038_chat_lot2', '0039_chat_lot3', '0040_chat_lot4a', '0041_chat_lot4b', '0042_chat_lot4c', '0043_chat_lot4d', '0044_mfa', '0045_password_reset', '0046_ops_backup_runs', '0047_assignment_batches', '0048_team_members_backfill', '0049_manager_all_countries', '0050_queue_next_indexes', '0051_contact_lifecycle_checks', '0052_deal_transitions', '0053_state_guards', '0054_ops_state_checks', '0055_contact_stage_machine', '0056_queue_call_state_machines', '0057_contact_queue_cleanup_reasons', '0058_demo_requests', '0059_portfolio', '0060_onboarding']);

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

    expect(result.pending).toEqual(['0000_baseline', '0001_reference_data', '0002_search_indexes', '0003_teams_rbac', '0004_integrity', '0005_queue', '0006_call_sessions', '0007_chat', '0008_scripts_context', '0009_call_reviews', '0010_import_jobs', '0011_perf_indexes', '0012_contact_anonymization', '0013_training', '0014_contact_preferences', '0015_chat_direct', '0016_brief_sections', '0017_partial_certification', '0018_chat_message_lifecycle', '0019_city_aliases', '0020_candidate_tests', '0021_module_configurations', '0022_cooldown_30_days', '0023_production_cases', '0024_catalog_offers', '0025_payments', '0026_manager_scopes', '0027_module_statuses', '0028_training_v2_schema', '0029_training_v2_seed_legacy', '0030_payment_rejection_reason', '0031_payment_reversals', '0032_prospecting_sessions', '0033_prospecting_session_skips', '0034_contact_channels', '0035_chat_leave_requests', '0036_recruitment', '0037_chat_user_prefs', '0038_chat_lot2', '0039_chat_lot3', '0040_chat_lot4a', '0041_chat_lot4b', '0042_chat_lot4c', '0043_chat_lot4d', '0044_mfa', '0045_password_reset', '0046_ops_backup_runs', '0047_assignment_batches', '0048_team_members_backfill', '0049_manager_all_countries', '0050_queue_next_indexes', '0051_contact_lifecycle_checks', '0052_deal_transitions', '0053_state_guards', '0054_ops_state_checks', '0055_contact_stage_machine', '0056_queue_call_state_machines', '0057_contact_queue_cleanup_reasons', '0058_demo_requests', '0059_portfolio', '0060_onboarding']);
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
         VALUES (1, 1, 'in_call', 'interesse')`,
      ),
    ).rejects.toThrow(/call_sessions_next_step_required_check/);

    await db.query(
      `INSERT INTO call_sessions (contact_id, user_id, state, disposition, anonymized_at)
       VALUES (1, 1, 'in_call', 'interesse', NOW())`,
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

  it('crée le domaine formation et applique la règle des certifications legacy (0013)', async () => {
    const db = await newDb();

    // On rejoue la base JUSQU'À 0012 pour figer l'état « avant la formation ».
    const dir = await mkdtemp(path.join(tmpdir(), 'crm-training-'));
    tempDirs.push(dir);
    const all = await loadMigrations();
    for (const migration of all.filter((item) => item.version < '0013_training')) {
      await writeFile(path.join(dir, migration.filename), migration.sql, 'utf8');
    }
    await runMigrations(db, { dir, lock: false });

    // Deux comptes existent AVANT la migration de formation.
    await db.query(
      "INSERT INTO users (name, email, password, role) VALUES ('Avant Agent', 'avant-0013@test.ch', 'x', 'agent')",
    );
    await db.query(
      "INSERT INTO users (name, email, password, role) VALUES ('Avant Admin', 'avant-admin-0013@test.ch', 'x', 'admin')",
    );

    const training = all.find((item) => item.version === '0013_training');
    expect(training).toBeDefined();
    await db.exec?.(training!.sql);

    // Les comptes PRÉEXISTANTS sont certifiés N1 legacy : actifs, sans
    // expiration, sans note (aucune évaluation n'a eu lieu).
    const legacy = await db.query<{
      user_id: number;
      level: string;
      source: string;
      status: string;
      expires_at: Date | null;
      score: number | null;
    }>(
      'SELECT user_id, level, source, status, expires_at, score FROM training_certifications ORDER BY user_id',
    );
    expect(legacy.rows).toHaveLength(2);
    for (const row of legacy.rows) {
      expect(row.level).toBe('N1');
      expect(row.source).toBe('legacy');
      expect(row.status).toBe('active');
      expect(row.expires_at).toBeNull();
      expect(row.score).toBeNull();
    }

    // Un compte créé APRÈS la migration n'a AUCUNE certification : c'est
    // exactement lui que le gate de phoning doit bloquer.
    await db.query(
      "INSERT INTO users (name, email, password, role) VALUES ('Apres Agent', 'apres-0013@test.ch', 'x', 'agent')",
    );
    const after = await db.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count
         FROM training_certifications c
         JOIN users u ON u.id = c.user_id
        WHERE u.email = 'apres-0013@test.ch'`,
    );
    expect(after.rows[0].count).toBe(0);

    // Rejouer la migration ne duplique pas la certification legacy, et ne
    // certifie PAS le compte créé après la migration (frontière de dates).
    await db.exec?.(training!.sql);
    const again = await db.query<{ count: number }>(
      'SELECT COUNT(*)::int AS count FROM training_certifications',
    );
    expect(again.rows[0].count).toBe(2);
    const stillNone = await db.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count
         FROM training_certifications c
         JOIN users u ON u.id = c.user_id
        WHERE u.email = 'apres-0013@test.ch'`,
    );
    expect(stillNone.rows[0].count).toBe(0);

    // Les index de lecture du domaine existent réellement.
    const indexes = await db.query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes
        WHERE schemaname = 'public' AND tablename LIKE 'training\_%'
        ORDER BY indexname`,
    );
    expect(indexes.rows.map((row) => row.indexname)).toEqual(
      expect.arrayContaining([
        'idx_training_certifications_expiry',
        'idx_training_certifications_level_status',
        'idx_training_certifications_user_status',
        'idx_training_lesson_progress_user_status',
        'idx_training_lessons_module_order',
        'idx_training_module_progress_user_status',
        'idx_training_modules_catalogue',
        'idx_training_questions_quiz_order',
        'training_lessons_key_uq',
        'training_modules_key_uq',
        'training_questions_key_uq',
        'training_quizzes_module_uq',
      ]),
    );

    // Les vocabulaires fermés sont appliqués par la base elle-même.
    await expect(
      db.query(
        "INSERT INTO training_modules (key, title, objective, language) VALUES ('x', 't', 'o', 'xx')",
      ),
    ).rejects.toThrow(/training_modules_language_check/);

    await expect(
      db.query(
        `INSERT INTO training_certifications (user_id, level, source, status)
         VALUES (1, 'N1', 'legacy', 'revoked')`,
      ),
    ).rejects.toThrow(/training_certifications_revoked_at_check/);

    // Un module supprimé emporte ses leçons (cascade).
    await db.query(
      `INSERT INTO training_modules (key, title, objective, order_index)
       VALUES ('m-cascade', 'Module cascade', 'Objectif', 99)`,
    );
    const moduleId = await db.query<{ id: number }>(
      "SELECT id FROM training_modules WHERE key = 'm-cascade'",
    );
    await db.query(
      `INSERT INTO training_lessons (module_id, key, title, body)
       VALUES ($1, 'm-cascade-lecon', 'Leçon', 'corps')`,
      [moduleId.rows[0].id],
    );
    await db.query('DELETE FROM training_modules WHERE id = $1', [moduleId.rows[0].id]);
    const orphans = await db.query<{ count: number }>(
      'SELECT COUNT(*)::int AS count FROM training_lessons WHERE module_id = $1',
      [moduleId.rows[0].id],
    );
    expect(orphans.rows[0].count).toBe(0);
  });

  it('crée les préférences de prospect et les vues enregistrées par utilisateur (0014)', async () => {
    const db = await newDb();
    await runMigrations(db, { lock: false });

    await db.query("INSERT INTO users (name, email, password, role) VALUES ('Agent 14', 'agent-0014@test.ch', 'x', 'agent')");
    await db.query("INSERT INTO users (name, email, password, role) VALUES ('Autre 14', 'autre-0014@test.ch', 'x', 'agent')");
    await db.query("INSERT INTO contacts (business_name) VALUES ('Prospect 0014')");

    // Masquage : une seule ligne par couple (user, prospect), et un UPSERT
    // idempotent met à jour la date au lieu de dupliquer.
    const first = await db.query<{ hidden_at: Date }>(
      `INSERT INTO contact_preferences (user_id, contact_id, hidden_at)
       VALUES (1, 1, '2026-01-01T08:00:00Z')
       RETURNING hidden_at`,
    );
    expect(first.rows).toHaveLength(1);
    await expect(
      db.query('INSERT INTO contact_preferences (user_id, contact_id) VALUES (1, 1)'),
    ).rejects.toThrow(/contact_preferences_user_contact_uq/);
    await db.query(
      `INSERT INTO contact_preferences (user_id, contact_id, hidden_at)
       VALUES (1, 1, '2026-01-02T08:00:00Z')
       ON CONFLICT (user_id, contact_id) DO UPDATE SET hidden_at = EXCLUDED.hidden_at`,
    );
    const prefs = await db.query<{ count: number; hidden_at: Date }>(
      'SELECT COUNT(*)::int AS count, MAX(hidden_at) AS hidden_at FROM contact_preferences',
    );
    expect(prefs.rows[0].count).toBe(1);
    // `timestamp` est sans fuseau : on compare l'ORDRE des dates, pas une
    // heure UTC qui dépend du fuseau de la session PGlite.
    expect(new Date(prefs.rows[0].hidden_at).getTime()).toBeGreaterThan(
      new Date(first.rows[0].hidden_at).getTime(),
    );

    // Le masquage est PERSONNEL : un autre utilisateur peut masquer le même
    // prospect sans conflit, et supprimer son compte emporte sa préférence.
    await db.query('INSERT INTO contact_preferences (user_id, contact_id) VALUES (2, 1)');
    const all = await db.query<{ count: number }>('SELECT COUNT(*)::int AS count FROM contact_preferences');
    expect(all.rows[0].count).toBe(2);

    // Vues : nom unique par utilisateur, mais deux utilisateurs peuvent avoir
    // la même vue ; les filtres doivent être un objet JSON.
    await db.query(
      `INSERT INTO contact_saved_views (user_id, name, filters, is_default)
       VALUES (1, 'Mes rendez-vous', '{"stage":"rdv"}'::jsonb, TRUE)`,
    );
    await expect(
      db.query(
        `INSERT INTO contact_saved_views (user_id, name, filters)
         VALUES (1, 'Mes rendez-vous', '{}'::jsonb)`,
      ),
    ).rejects.toThrow(/contact_saved_views_user_name_uq/);
    await db.query(
      `INSERT INTO contact_saved_views (user_id, name, filters)
       VALUES (2, 'Mes rendez-vous', '{"city":"Lausanne"}'::jsonb)`,
    );
    await expect(
      db.query(
        `INSERT INTO contact_saved_views (user_id, name, filters)
         VALUES (1, 'Tableau interdit', '[]'::jsonb)`,
      ),
    ).rejects.toThrow(/contact_saved_views_filters_object_check/);

    // Au plus UNE vue par défaut par utilisateur (index partiel).
    await expect(
      db.query(
        `INSERT INTO contact_saved_views (user_id, name, filters, is_default)
         VALUES (1, 'Deuxième défaut', '{}'::jsonb, TRUE)`,
      ),
    ).rejects.toThrow(/idx_contact_saved_views_one_default/);

    // Supprimer un compte emporte SES préférences et SES vues — jamais celles
    // des autres utilisateurs.
    await db.query('DELETE FROM users WHERE id = 2');
    const left = await db.query<{ count: number }>('SELECT COUNT(*)::int AS count FROM contact_preferences');
    expect(left.rows[0].count).toBe(1);
    const viewsLeft = await db.query<{ count: number }>('SELECT COUNT(*)::int AS count FROM contact_saved_views');
    expect(viewsLeft.rows[0].count).toBe(1);

    // Rejouer 0014 sur une base déjà migrée reste idempotent.
    const migration = (await loadMigrations()).find(
      (item) => item.version === '0014_contact_preferences',
    );
    expect(migration).toBeDefined();
    await db.exec?.(migration!.sql);
    const after = await db.query<{ count: number }>('SELECT COUNT(*)::int AS count FROM contact_saved_views');
    expect(after.rows[0].count).toBe(1);
  });
});

describe('Lot 3 — fondations messagerie (0039)', { timeout: MIGRATION_TIMEOUT }, () => {
  it('crée les brouillons, backfill notify_level et garantit les index conditionnels', async () => {
    const db = await newDb();
    await runMigrations(db, { lock: false });

    // -----------------------------------------------------------------------
    // chat_drafts : colonnes exactes, PK, CHECK du corps.
    // -----------------------------------------------------------------------
    const draftColumns = await db.query<{ column_name: string }>(
      `SELECT column_name
         FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'chat_drafts'`,
    );
    expect(draftColumns.rows.map((row) => row.column_name).sort()).toEqual([
      'body',
      'channel_id',
      'created_at',
      'id',
      'parent_message_id',
      'updated_at',
      'user_id',
    ]);

    const draftPk = await db.query<{ def: string }>(
      "SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'chat_drafts_pkey'",
    );
    expect(draftPk.rows[0]?.def).toContain('PRIMARY KEY (id)');

    const draftChecks = await db.query<{ conname: string; def: string }>(
      `SELECT conname, pg_get_constraintdef(oid) AS def
         FROM pg_constraint
        WHERE conrelid = 'chat_drafts'::regclass AND contype = 'c'
        ORDER BY conname`,
    );
    const draftCheck = draftChecks.rows.find((row) => row.conname === 'chat_drafts_body_check');
    expect(draftCheck?.def).toContain('char_length(body)');
    expect(draftCheck?.def).toContain('2000');

    // Unicité par contexte : deux index PARTIELS, car NULL est distinct en SQL.
    const draftIndexes = await db.query<{ indexname: string; indexdef: string }>(
      `SELECT indexname, indexdef
         FROM pg_indexes
        WHERE schemaname = 'public' AND tablename = 'chat_drafts'
        ORDER BY indexname`,
    );
    const draftIndexesByName = new Map(
      draftIndexes.rows.map((row) => [row.indexname, row.indexdef]),
    );
    expect(draftIndexesByName.get('chat_drafts_root_uq')).toContain('UNIQUE');
    expect(draftIndexesByName.get('chat_drafts_root_uq')).toContain(
      'WHERE (parent_message_id IS NULL)',
    );
    expect(draftIndexesByName.get('chat_drafts_thread_uq')).toContain('UNIQUE');
    expect(draftIndexesByName.get('chat_drafts_thread_uq')).toContain(
      'WHERE (parent_message_id IS NOT NULL)',
    );
    expect(draftIndexesByName.get('idx_chat_drafts_user_updated')).toMatch(
      /\(user_id, updated_at DESC\)/,
    );
    expect(draftIndexesByName.get('idx_chat_drafts_updated_at')).toContain('(updated_at)');

    // -----------------------------------------------------------------------
    // Index partiel des pièces jointes orphelines.
    // -----------------------------------------------------------------------
    const orphanIndex = await db.query<{ indexdef: string }>(
      "SELECT indexdef FROM pg_indexes WHERE indexname = 'idx_chat_attachments_orphans'",
    );
    expect(orphanIndex.rows[0]?.indexdef).toContain('(created_at)');
    expect(orphanIndex.rows[0]?.indexdef).toContain('WHERE (message_id IS NULL)');

    // -----------------------------------------------------------------------
    // notify_level : défaut 'all', NOT NULL, vocabulaire fermé.
    // -----------------------------------------------------------------------
    const notifyColumn = await db.query<{
      data_type: string;
      is_nullable: string;
      column_default: string | null;
    }>(
      `SELECT data_type, is_nullable, column_default
         FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'chat_channel_prefs'
          AND column_name = 'notify_level'`,
    );
    expect(notifyColumn.rows).toHaveLength(1);
    expect(notifyColumn.rows[0].data_type).toBe('text');
    expect(notifyColumn.rows[0].is_nullable).toBe('NO');
    expect(notifyColumn.rows[0].column_default).toContain("'all'");

    const notifyCheck = await db.query<{ def: string }>(
      "SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'chat_channel_prefs_notify_level_check'",
    );
    expect(notifyCheck.rows[0]?.def).toContain('notify_level');
    expect(notifyCheck.rows[0]?.def).toContain("'mentions'");
    expect(notifyCheck.rows[0]?.def).toContain("'none'");

    // -----------------------------------------------------------------------
    // Backfill : une ligne déjà en sourdine passe à 'none', une ligne active
    // reste à 'all'. On insère APRÈS la migration : la colonne prend son
    // défaut, puis le rejeu de 0039 applique le backfill.
    // -----------------------------------------------------------------------
    await db.query(
      "INSERT INTO users (name, email, password, role) VALUES ('Brouillon A', 'draft-a-0039@test.ch', 'x', 'agent')",
    );
    await db.query(
      "INSERT INTO users (name, email, password, role) VALUES ('Brouillon B', 'draft-b-0039@test.ch', 'x', 'agent')",
    );
    await db.query(
      "INSERT INTO users (name, email, password, role) VALUES ('Brouillon C', 'draft-c-0039@test.ch', 'x', 'agent')",
    );
    await db.query(
      'INSERT INTO chat_channel_prefs (channel_id, user_id, muted_at) VALUES (1, 1, NOW())',
    );
    await db.query('INSERT INTO chat_channel_prefs (channel_id, user_id) VALUES (1, 2)');

    const migration = (await loadMigrations()).find(
      (item) => item.version === '0039_chat_lot3',
    );
    expect(migration).toBeDefined();
    await db.exec?.(migration!.sql);

    const levels = await db.query<{ user_id: number; notify_level: string }>(
      'SELECT user_id, notify_level FROM chat_channel_prefs ORDER BY user_id',
    );
    expect(levels.rows).toEqual([
      { user_id: 1, notify_level: 'none' },
      { user_id: 2, notify_level: 'all' },
    ]);

    // Un choix explicite n'est jamais écrasé par un rejeu (garde 'all').
    await db.query(
      "UPDATE chat_channel_prefs SET notify_level = 'mentions' WHERE user_id = 1",
    );
    await db.exec?.(migration!.sql);
    const explicit = await db.query<{ notify_level: string }>(
      'SELECT notify_level FROM chat_channel_prefs WHERE user_id = 1',
    );
    expect(explicit.rows[0].notify_level).toBe('mentions');

    // Le vocabulaire est appliqué par la base.
    await expect(
      db.query(
        "INSERT INTO chat_channel_prefs (channel_id, user_id, notify_level) VALUES (1, 3, 'sometimes')",
      ),
    ).rejects.toThrow(/chat_channel_prefs_notify_level_check/);

    // -----------------------------------------------------------------------
    // Brouillons : unicité canal/fil, bornes du corps, cascades.
    // -----------------------------------------------------------------------
    const root = await db.query<{ id: number }>(
      `INSERT INTO chat_drafts (user_id, channel_id, body)
       VALUES (1, 1, 'Brouillon canal') RETURNING id`,
    );
    expect(root.rows[0].id).toBeGreaterThan(0);

    // Un second brouillon de canal pour le même utilisateur est refusé.
    await expect(
      db.query(
        `INSERT INTO chat_drafts (user_id, channel_id, body)
         VALUES (1, 1, 'Doublon')`,
      ),
    ).rejects.toThrow(/chat_drafts_root_uq/);

    // Un autre utilisateur peut avoir son propre brouillon de canal.
    await db.query(
      `INSERT INTO chat_drafts (user_id, channel_id, body)
       VALUES (2, 1, 'Brouillon canal B')`,
    );

    const message = await db.query<{ id: number }>(
      "INSERT INTO chat_messages (channel_id, body) VALUES (1, 'Racine fil') RETURNING id",
    );
    const parentId = message.rows[0].id;
    await db.query(
      `INSERT INTO chat_drafts (user_id, channel_id, parent_message_id, body)
       VALUES (1, 1, $1, 'Brouillon fil')`,
      [parentId],
    );
    await expect(
      db.query(
        `INSERT INTO chat_drafts (user_id, channel_id, parent_message_id, body)
         VALUES (1, 1, $1, 'Doublon fil')`,
        [parentId],
      ),
    ).rejects.toThrow(/chat_drafts_thread_uq/);

    // Corps vide et corps trop long refusés (1..2000 caractères).
    await expect(
      db.query(`INSERT INTO chat_drafts (user_id, channel_id, body) VALUES (3, 1, '')`),
    ).rejects.toThrow(/chat_drafts_body_check/);
    await expect(
      db.query(`INSERT INTO chat_drafts (user_id, channel_id, body) VALUES (3, 1, $1)`, [
        'x'.repeat(2001),
      ]),
    ).rejects.toThrow(/chat_drafts_body_check/);

    // Supprimer le message racine emporte le brouillon de fil, pas ceux du canal.
    await db.query('DELETE FROM chat_messages WHERE id = $1', [parentId]);
    const remaining = await db.query<{ roots: number; threads: number }>(
      `SELECT
         (SELECT COUNT(*)::int FROM chat_drafts WHERE parent_message_id IS NULL) AS roots,
         (SELECT COUNT(*)::int FROM chat_drafts WHERE parent_message_id IS NOT NULL) AS threads`,
    );
    expect(remaining.rows[0]).toEqual({ roots: 2, threads: 0 });

    // -----------------------------------------------------------------------
    // pg_trgm : le bloc est GARDÉ. Si l'extension n'est pas installée (cas de
    // PGlite), aucun index trgm ne doit exister — et la migration ne lève pas.
    // -----------------------------------------------------------------------
    const trgm = await db.query<{ count: number }>(
      "SELECT COUNT(*)::int AS count FROM pg_extension WHERE extname = 'pg_trgm'",
    );
    const trgmIndex = await db.query<{ indexdef: string }>(
      "SELECT indexdef FROM pg_indexes WHERE indexname = 'idx_chat_messages_body_trgm'",
    );
    if (trgm.rows[0].count === 0) {
      expect(trgmIndex.rows).toHaveLength(0);
    } else {
      expect(trgmIndex.rows[0]?.indexdef).toContain('USING gin');
      expect(trgmIndex.rows[0]?.indexdef).toContain('gin_trgm_ops');
      expect(trgmIndex.rows[0]?.indexdef).toContain('WHERE (deleted_at IS NULL)');
    }

    // Rejouer 0039 sur une base déjà migrée et peuplée est idempotent.
    await db.exec?.(migration!.sql);
    const draftsAfter = await db.query<{ count: number }>(
      'SELECT COUNT(*)::int AS count FROM chat_drafts',
    );
    expect(draftsAfter.rows[0].count).toBe(2);
  });
});

describe('Lot 4a — fondations messagerie (0040)', { timeout: MIGRATION_TIMEOUT }, () => {
  it('crée curseurs de fil, signets, épingles et index de recherche', async () => {
    const db = await newDb();
    await runMigrations(db, { lock: false });

    // -----------------------------------------------------------------------
    // Colonnes exactes des trois tables additives.
    // -----------------------------------------------------------------------
    const threadColumns = await db.query<{ column_name: string }>(
      `SELECT column_name
         FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'chat_thread_reads'`,
    );
    expect(threadColumns.rows.map((row) => row.column_name).sort()).toEqual([
      'last_read_message_id',
      'root_message_id',
      'updated_at',
      'user_id',
    ]);

    const bookmarkColumns = await db.query<{ column_name: string }>(
      `SELECT column_name
         FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'chat_message_bookmarks'`,
    );
    expect(bookmarkColumns.rows.map((row) => row.column_name).sort()).toEqual([
      'created_at',
      'message_id',
      'user_id',
    ]);

    const pinColumns = await db.query<{ column_name: string }>(
      `SELECT column_name
         FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'chat_channel_pins'`,
    );
    expect(pinColumns.rows.map((row) => row.column_name).sort()).toEqual([
      'channel_id',
      'message_id',
      'pinned_at',
      'pinned_by',
    ]);

    // -----------------------------------------------------------------------
    // Clés primaires composites.
    // -----------------------------------------------------------------------
    const pkDefs = await db.query<{ conname: string; def: string }>(
      `SELECT conname, pg_get_constraintdef(oid) AS def
         FROM pg_constraint
        WHERE conname IN (
          'chat_thread_reads_pkey',
          'chat_message_bookmarks_pkey',
          'chat_channel_pins_pkey'
        )`,
    );
    const pkByName = new Map(pkDefs.rows.map((row) => [row.conname, row.def]));
    expect(pkByName.get('chat_thread_reads_pkey')).toContain(
      'PRIMARY KEY (user_id, root_message_id)',
    );
    expect(pkByName.get('chat_message_bookmarks_pkey')).toContain(
      'PRIMARY KEY (user_id, message_id)',
    );
    expect(pkByName.get('chat_channel_pins_pkey')).toContain(
      'PRIMARY KEY (channel_id, message_id)',
    );

    // -----------------------------------------------------------------------
    // Clés étrangères et règles de suppression.
    // -----------------------------------------------------------------------
    const fkDefs = await db.query<{ conname: string; def: string }>(
      `SELECT conname, pg_get_constraintdef(oid) AS def
         FROM pg_constraint
        WHERE conname IN (
          'chat_thread_reads_user_id_fkey',
          'chat_thread_reads_root_message_id_fkey',
          'chat_message_bookmarks_user_id_fkey',
          'chat_message_bookmarks_message_id_fkey',
          'chat_channel_pins_channel_id_fkey',
          'chat_channel_pins_message_id_fkey',
          'chat_channel_pins_pinned_by_fkey'
        )`,
    );
    const fkByName = new Map(fkDefs.rows.map((row) => [row.conname, row.def]));
    expect(fkByName.get('chat_thread_reads_user_id_fkey')).toContain(
      'REFERENCES users(id) ON DELETE CASCADE',
    );
    expect(fkByName.get('chat_thread_reads_root_message_id_fkey')).toContain(
      'REFERENCES chat_messages(id) ON DELETE CASCADE',
    );
    expect(fkByName.get('chat_message_bookmarks_user_id_fkey')).toContain(
      'REFERENCES users(id) ON DELETE CASCADE',
    );
    expect(fkByName.get('chat_message_bookmarks_message_id_fkey')).toContain(
      'REFERENCES chat_messages(id) ON DELETE CASCADE',
    );
    expect(fkByName.get('chat_channel_pins_channel_id_fkey')).toContain(
      'REFERENCES chat_channels(id) ON DELETE CASCADE',
    );
    expect(fkByName.get('chat_channel_pins_message_id_fkey')).toContain(
      'REFERENCES chat_messages(id) ON DELETE CASCADE',
    );
    expect(fkByName.get('chat_channel_pins_pinned_by_fkey')).toContain(
      'REFERENCES users(id) ON DELETE SET NULL',
    );

    // -----------------------------------------------------------------------
    // Index de lecture, de keyset et de recherche.
    // -----------------------------------------------------------------------
    const indexes = await db.query<{ indexname: string; indexdef: string }>(
      `SELECT indexname, indexdef
         FROM pg_indexes
        WHERE schemaname = 'public'
          AND indexname IN (
            'idx_chat_thread_reads_root',
            'idx_chat_message_bookmarks_user_created',
            'idx_chat_message_bookmarks_message',
            'idx_chat_channel_pins_channel_pinned',
            'idx_chat_channel_pins_message',
            'idx_chat_messages_author_id_desc',
            'idx_chat_messages_channel_created'
          )`,
    );
    const indexByName = new Map(indexes.rows.map((row) => [row.indexname, row.indexdef]));
    expect(indexByName.get('idx_chat_thread_reads_root')).toContain('(root_message_id)');
    expect(indexByName.get('idx_chat_message_bookmarks_user_created')).toContain(
      'created_at DESC, message_id DESC',
    );
    expect(indexByName.get('idx_chat_message_bookmarks_message')).toContain('(message_id)');
    expect(indexByName.get('idx_chat_channel_pins_channel_pinned')).toContain(
      'channel_id, pinned_at DESC',
    );
    expect(indexByName.get('idx_chat_channel_pins_message')).toContain('(message_id)');
    expect(indexByName.get('idx_chat_messages_author_id_desc')).toContain('(author_id, id DESC)');
    expect(indexByName.get('idx_chat_messages_channel_created')).toContain(
      '(channel_id, created_at)',
    );

    // -----------------------------------------------------------------------
    // Comportement : défauts, unicité des PK, cascades et SET NULL.
    // -----------------------------------------------------------------------
    await db.query(
      "INSERT INTO users (name, email, password, role) VALUES ('Lot4a A', 'lot4a-a@test.ch', 'x', 'agent')",
    );
    await db.query(
      "INSERT INTO users (name, email, password, role) VALUES ('Lot4a B', 'lot4a-b@test.ch', 'x', 'agent')",
    );
    const root = await db.query<{ id: number }>(
      "INSERT INTO chat_messages (channel_id, author_id, body) VALUES (1, 1, 'Racine Lot 4a') RETURNING id",
    );
    const second = await db.query<{ id: number }>(
      "INSERT INTO chat_messages (channel_id, author_id, body) VALUES (1, 1, 'Autre Lot 4a') RETURNING id",
    );
    const rootId = root.rows[0].id;
    const secondId = second.rows[0].id;

    // Curseur : défaut 0, un seul curseur par (utilisateur, racine).
    const threadRead = await db.query<{ last_read_message_id: number }>(
      'INSERT INTO chat_thread_reads (user_id, root_message_id) VALUES (1, $1) RETURNING last_read_message_id',
      [rootId],
    );
    expect(threadRead.rows[0].last_read_message_id).toBe(0);
    await expect(
      db.query('INSERT INTO chat_thread_reads (user_id, root_message_id) VALUES (1, $1)', [rootId]),
    ).rejects.toThrow(/chat_thread_reads_pkey/);

    // Signets : PK de toggle, deux messages distincts autorisés.
    await db.query('INSERT INTO chat_message_bookmarks (user_id, message_id) VALUES (1, $1)', [rootId]);
    await db.query('INSERT INTO chat_message_bookmarks (user_id, message_id) VALUES (1, $1)', [secondId]);
    await expect(
      db.query('INSERT INTO chat_message_bookmarks (user_id, message_id) VALUES (1, $1)', [rootId]),
    ).rejects.toThrow(/chat_message_bookmarks_pkey/);

    // Épingles : PK (canal, message), auteur facultatif.
    await db.query('INSERT INTO chat_channel_pins (channel_id, message_id, pinned_by) VALUES (1, $1, 1)', [rootId]);
    await db.query('INSERT INTO chat_channel_pins (channel_id, message_id) VALUES (1, $1)', [secondId]);
    await expect(
      db.query('INSERT INTO chat_channel_pins (channel_id, message_id) VALUES (1, $1)', [rootId]),
    ).rejects.toThrow(/chat_channel_pins_pkey/);

    // Purger l'auteur : son curseur et ses signets partent, l'épingle reste
    // mais `pinned_by` devient NULL (l'audit de l'épingle est conservé).
    await db.query('DELETE FROM users WHERE id = 1');
    const pinned = await db.query<{ pinned_by: number | null }>(
      'SELECT pinned_by FROM chat_channel_pins WHERE channel_id = 1 AND message_id = $1',
      [rootId],
    );
    expect(pinned.rows).toEqual([{ pinned_by: null }]);
    const authorRows = await db.query<{ threads: number; bookmarks: number }>(
      `SELECT
         (SELECT COUNT(*)::int FROM chat_thread_reads) AS threads,
         (SELECT COUNT(*)::int FROM chat_message_bookmarks) AS bookmarks`,
    );
    expect(authorRows.rows[0]).toEqual({ threads: 0, bookmarks: 0 });

    // Purger un message racine : curseurs et épingles du message partent.
    await db.query('DELETE FROM chat_messages WHERE id = $1', [rootId]);
    const messageRows = await db.query<{ pins: number }>(
      'SELECT COUNT(*)::int AS pins FROM chat_channel_pins WHERE message_id = $1',
      [rootId],
    );
    expect(messageRows.rows[0].pins).toBe(0);

    // Rejouer 0040 sur une base déjà migrée et peuplée est idempotent.
    const migration = (await loadMigrations()).find(
      (item) => item.version === '0040_chat_lot4a',
    );
    expect(migration).toBeDefined();
    const remainingBefore = await db.query<{ count: number }>(
      'SELECT COUNT(*)::int AS count FROM chat_channel_pins',
    );
    await db.exec?.(migration!.sql);
    const remainingAfter = await db.query<{ count: number }>(
      'SELECT COUNT(*)::int AS count FROM chat_channel_pins',
    );
    expect(remainingAfter.rows[0].count).toBe(remainingBefore.rows[0].count);
  });
});

describe('Lot 4b — fondations messagerie (0041)', { timeout: MIGRATION_TIMEOUT }, () => {
  it('crée les signalements, la préférence globale et le marqueur explicite', async () => {
    const db = await newDb();
    await runMigrations(db, { lock: false });

    // -----------------------------------------------------------------------
    // chat_message_reports : colonnes exactes et clé primaire.
    // -----------------------------------------------------------------------
    const reportColumns = await db.query<{ column_name: string }>(
      `SELECT column_name
         FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'chat_message_reports'`,
    );
    expect(reportColumns.rows.map((row) => row.column_name).sort()).toEqual([
      'created_at',
      'id',
      'message_id',
      'note',
      'reason',
      'reporter_id',
      'resolution_note',
      'resolved_at',
      'resolved_by',
      'status',
    ]);

    const reportPk = await db.query<{ def: string }>(
      "SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'chat_message_reports_pkey'",
    );
    expect(reportPk.rows[0]?.def).toContain('PRIMARY KEY (id)');

    // Clés étrangères : cascade sur le message, SET NULL sur les comptes.
    const reportFks = await db.query<{ conname: string; def: string }>(
      `SELECT conname, pg_get_constraintdef(oid) AS def
         FROM pg_constraint
        WHERE conrelid = 'chat_message_reports'::regclass AND contype = 'f'`,
    );
    const fkByName = new Map(reportFks.rows.map((row) => [row.conname, row.def]));
    expect(fkByName.get('chat_message_reports_message_id_fkey')).toContain(
      'REFERENCES chat_messages(id) ON DELETE CASCADE',
    );
    expect(fkByName.get('chat_message_reports_reporter_id_fkey')).toContain(
      'REFERENCES users(id) ON DELETE SET NULL',
    );
    expect(fkByName.get('chat_message_reports_resolved_by_fkey')).toContain(
      'REFERENCES users(id) ON DELETE SET NULL',
    );

    // Contraintes de vocabulaire et bornes des notes.
    const reportChecks = await db.query<{ conname: string; def: string }>(
      `SELECT conname, pg_get_constraintdef(oid) AS def
         FROM pg_constraint
        WHERE conrelid = 'chat_message_reports'::regclass AND contype = 'c'`,
    );
    const checkByName = new Map(reportChecks.rows.map((row) => [row.conname, row.def]));
    expect(checkByName.get('chat_message_reports_reason_check')).toContain("'harassment'");
    expect(checkByName.get('chat_message_reports_reason_check')).toContain("'offensive'");
    expect(checkByName.get('chat_message_reports_status_check')).toContain("'dismissed'");
    expect(checkByName.get('chat_message_reports_note_check')).toContain('500');
    expect(checkByName.get('chat_message_reports_resolution_note_check')).toContain('500');

    // Index : unicité pending partielle, file de modération, message.
    const reportIndexes = await db.query<{ indexname: string; indexdef: string }>(
      `SELECT indexname, indexdef
         FROM pg_indexes
        WHERE schemaname = 'public' AND tablename = 'chat_message_reports'`,
    );
    const indexByName = new Map(reportIndexes.rows.map((row) => [row.indexname, row.indexdef]));
    expect(indexByName.get('chat_message_reports_one_pending_uq')).toContain('UNIQUE');
    expect(indexByName.get('chat_message_reports_one_pending_uq')).toContain(
      '(reporter_id, message_id)',
    );
    expect(indexByName.get('chat_message_reports_one_pending_uq')).toContain(
      "status = 'pending'",
    );
    expect(indexByName.get('idx_chat_message_reports_status_created')).toContain(
      '(status, created_at)',
    );
    expect(indexByName.get('idx_chat_message_reports_message')).toContain('(message_id)');

    // -----------------------------------------------------------------------
    // users.chat_notify_default : défaut 'all', contrainte fermée.
    // -----------------------------------------------------------------------
    const notifyDefault = await db.query<{
      data_type: string;
      is_nullable: string;
      column_default: string | null;
    }>(
      `SELECT data_type, is_nullable, column_default
         FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'users'
          AND column_name = 'chat_notify_default'`,
    );
    expect(notifyDefault.rows).toHaveLength(1);
    expect(notifyDefault.rows[0].data_type).toBe('text');
    expect(notifyDefault.rows[0].is_nullable).toBe('NO');
    expect(notifyDefault.rows[0].column_default).toContain("'all'");

    const userCheck = await db.query<{ def: string }>(
      "SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'users_chat_notify_default_check'",
    );
    expect(userCheck.rows[0]?.def).toContain('chat_notify_default');
    expect(userCheck.rows[0]?.def).toContain("'mentions'");
    expect(userCheck.rows[0]?.def).toContain("'none'");

    // -----------------------------------------------------------------------
    // chat_channel_prefs.notify_level_explicit : booléen FALSE par défaut.
    // -----------------------------------------------------------------------
    const explicitColumn = await db.query<{
      data_type: string;
      is_nullable: string;
      column_default: string | null;
    }>(
      `SELECT data_type, is_nullable, column_default
         FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'chat_channel_prefs'
          AND column_name = 'notify_level_explicit'`,
    );
    expect(explicitColumn.rows).toHaveLength(1);
    expect(explicitColumn.rows[0].data_type).toBe('boolean');
    expect(explicitColumn.rows[0].is_nullable).toBe('NO');
    expect(explicitColumn.rows[0].column_default).toContain('false');

    // -----------------------------------------------------------------------
    // Comportement : défauts de compte, backfill, unicité pending, cascades.
    // -----------------------------------------------------------------------
    const userA = await db.query<{ id: number; chat_notify_default: string }>(
      `INSERT INTO users (name, email, password, role)
       VALUES ('Lot4b A', 'lot4b-a@test.ch', 'x', 'agent')
       RETURNING id, chat_notify_default`,
    );
    const userB = await db.query<{ id: number }>(
      `INSERT INTO users (name, email, password, role)
       VALUES ('Lot4b B', 'lot4b-b@test.ch', 'x', 'agent')
       RETURNING id`,
    );
    const userC = await db.query<{ id: number }>(
      `INSERT INTO users (name, email, password, role)
       VALUES ('Lot4b C', 'lot4b-c@test.ch', 'x', 'agent')
       RETURNING id`,
    );
    expect(userA.rows[0].chat_notify_default).toBe('all');
    await expect(
      db.query(`UPDATE users SET chat_notify_default = 'sometimes' WHERE id = $1`, [
        userC.rows[0].id,
      ]),
    ).rejects.toThrow(/users_chat_notify_default_check/);

    // Lignes historiques : sourdine → TRUE, choix non-défaut → TRUE, défaut → FALSE.
    await db.query(
      `INSERT INTO chat_channel_prefs (channel_id, user_id, notify_level, muted_at)
       VALUES
         (1, $1, 'all', NOW()),
         (1, $2, 'mentions', NULL),
         (1, $3, 'all', NULL)`,
      [userA.rows[0].id, userB.rows[0].id, userC.rows[0].id],
    );

    const migration = (await loadMigrations()).find(
      (item) => item.version === '0041_chat_lot4b',
    );
    expect(migration).toBeDefined();
    await db.exec?.(migration!.sql);

    const explicitFlags = await db.query<{ user_id: number; notify_level_explicit: boolean }>(
      'SELECT user_id, notify_level_explicit FROM chat_channel_prefs ORDER BY user_id',
    );
    expect(explicitFlags.rows).toEqual([
      { user_id: userA.rows[0].id, notify_level_explicit: true },
      { user_id: userB.rows[0].id, notify_level_explicit: true },
      { user_id: userC.rows[0].id, notify_level_explicit: false },
    ]);

    const message = await db.query<{ id: number }>(
      "INSERT INTO chat_messages (channel_id, author_id, body) VALUES (1, $1, 'Message signalé') RETURNING id",
      [userA.rows[0].id],
    );
    const messageId = message.rows[0].id;

    // Un seul signalement pending par (signalant, message).
    const firstReport = await db.query<{ id: number; status: string }>(
      `INSERT INTO chat_message_reports (message_id, reporter_id, reason, note)
       VALUES ($1, $2, 'spam', 'Publicité répétée')
       RETURNING id, status`,
      [messageId, userA.rows[0].id],
    );
    expect(firstReport.rows[0].status).toBe('pending');
    await expect(
      db.query(
        `INSERT INTO chat_message_reports (message_id, reporter_id, reason)
         VALUES ($1, $2, 'spam')`,
        [messageId, userA.rows[0].id],
      ),
    ).rejects.toThrow(/chat_message_reports_one_pending_uq/);

    // Un autre signalant peut ouvrir son propre signalement pending.
    const secondReport = await db.query<{ id: number }>(
      `INSERT INTO chat_message_reports (message_id, reporter_id, reason)
       VALUES ($1, $2, 'harassment') RETURNING id`,
      [messageId, userB.rows[0].id],
    );

    // Motifs, statuts et notes restent bornés par la base.
    await expect(
      db.query(
        `INSERT INTO chat_message_reports (message_id, reporter_id, reason)
         VALUES ($1, $2, 'insult')`,
        [messageId, userC.rows[0].id],
      ),
    ).rejects.toThrow(/chat_message_reports_reason_check/);
    await expect(
      db.query(
        `INSERT INTO chat_message_reports (message_id, reporter_id, reason, note)
         VALUES ($1, $2, 'other', $3)`,
        [messageId, userC.rows[0].id, 'x'.repeat(501)],
      ),
    ).rejects.toThrow(/chat_message_reports_note_check/);
    await expect(
      db.query(`UPDATE chat_message_reports SET status = 'open' WHERE id = $1`, [
        secondReport.rows[0].id,
      ]),
    ).rejects.toThrow(/chat_message_reports_status_check/);
    await expect(
      db.query(`UPDATE chat_message_reports SET resolution_note = $2 WHERE id = $1`, [
        secondReport.rows[0].id,
        'x'.repeat(501),
      ]),
    ).rejects.toThrow(/chat_message_reports_resolution_note_check/);

    // Résoudre le premier signalement libère la contrainte pending.
    await db.query(
      `UPDATE chat_message_reports
          SET status = 'resolved', resolved_by = $2, resolved_at = NOW(),
              resolution_note = 'Traité par un admin'
        WHERE id = $1`,
      [firstReport.rows[0].id, userC.rows[0].id],
    );
    await db.query(
      `INSERT INTO chat_message_reports (message_id, reporter_id, reason)
       VALUES ($1, $2, 'offensive')`,
      [messageId, userA.rows[0].id],
    );

    // Purger un signalant laisse le signalement, avec reporter_id NULL.
    await db.query('DELETE FROM users WHERE id = $1', [userB.rows[0].id]);
    const orphanedReport = await db.query<{ reporter_id: number | null }>(
      'SELECT reporter_id FROM chat_message_reports WHERE id = $1',
      [secondReport.rows[0].id],
    );
    expect(orphanedReport.rows[0].reporter_id).toBeNull();

    // Supprimer le message emporte tous ses signalements.
    await db.query('DELETE FROM chat_messages WHERE id = $1', [messageId]);
    const remainingReports = await db.query<{ count: number }>(
      'SELECT COUNT(*)::int AS count FROM chat_message_reports',
    );
    expect(remainingReports.rows[0].count).toBe(0);

    // Rejouer 0041 sur une base déjà migrée et peuplée est idempotent : les
    // compteurs et les marqueurs explicites ne bougent pas.
    const flagsBefore = await db.query<{ user_id: number; notify_level_explicit: boolean }>(
      'SELECT user_id, notify_level_explicit FROM chat_channel_prefs ORDER BY user_id',
    );
    await db.exec?.(migration!.sql);
    const flagsAfter = await db.query<{ user_id: number; notify_level_explicit: boolean }>(
      'SELECT user_id, notify_level_explicit FROM chat_channel_prefs ORDER BY user_id',
    );
    expect(flagsAfter.rows).toEqual(flagsBefore.rows);
  });
});

describe('Lot 4c — fondations messagerie (0042)', { timeout: MIGRATION_TIMEOUT }, () => {
  it('ajoute la provenance de transfert, les notes vocales et l’index de rétention', async () => {
    const db = await newDb();
    await runMigrations(db, { lock: false });

    // -----------------------------------------------------------------------
    // chat_messages : deux colonnes nullables + FKs SET NULL.
    // -----------------------------------------------------------------------
    const forwardedColumns = await db.query<{
      column_name: string;
      data_type: string;
      is_nullable: string;
    }>(
      `SELECT column_name, data_type, is_nullable
         FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'chat_messages'
          AND column_name IN ('forwarded_from_message_id', 'forwarded_from_author_id')
        ORDER BY column_name`,
    );
    expect(forwardedColumns.rows).toEqual([
      { column_name: 'forwarded_from_author_id', data_type: 'integer', is_nullable: 'YES' },
      { column_name: 'forwarded_from_message_id', data_type: 'integer', is_nullable: 'YES' },
    ]);

    const forwardFks = await db.query<{ conname: string; def: string }>(
      `SELECT conname, pg_get_constraintdef(oid) AS def
         FROM pg_constraint
        WHERE conrelid = 'chat_messages'::regclass AND contype = 'f'`,
    );
    const fkByName = new Map(forwardFks.rows.map((row) => [row.conname, row.def]));
    const bySource = [...fkByName.values()].find(
      (def) => def.includes('forwarded_from_message_id') && def.includes('chat_messages(id)'),
    );
    expect(bySource).toContain('ON DELETE SET NULL');
    const byAuthor = [...fkByName.values()].find(
      (def) => def.includes('forwarded_from_author_id') && def.includes('users(id)'),
    );
    expect(byAuthor).toContain('ON DELETE SET NULL');

    // Index partiel : les messages non transférés ne sont pas indexés.
    const forwardIndex = await db.query<{ indexdef: string }>(
      `SELECT indexdef FROM pg_indexes
        WHERE schemaname = 'public' AND tablename = 'chat_messages'
          AND indexname = 'idx_chat_messages_forwarded_from_message'`,
    );
    expect(forwardIndex.rows).toHaveLength(1);
    expect(forwardIndex.rows[0].indexdef).toContain('(forwarded_from_message_id)');
    expect(forwardIndex.rows[0].indexdef).toContain(
      'WHERE (forwarded_from_message_id IS NOT NULL)',
    );

    // -----------------------------------------------------------------------
    // Contrainte MIME : les trois formats audio sont acceptés, images gardées.
    // -----------------------------------------------------------------------
    const mimeCheck = await db.query<{ def: string }>(
      "SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'chat_attachments_mime_check'",
    );
    for (const mime of [
      'image/jpeg',
      'image/png',
      'image/webp',
      'audio/webm',
      'audio/mp4',
      'audio/ogg',
    ]) {
      expect(mimeCheck.rows[0]?.def, mime).toContain(mime);
    }

    // -----------------------------------------------------------------------
    // Rétention : index partiel sur les seuls signalements traités.
    // -----------------------------------------------------------------------
    const retentionIndex = await db.query<{ indexdef: string }>(
      `SELECT indexdef FROM pg_indexes
        WHERE schemaname = 'public' AND tablename = 'chat_message_reports'
          AND indexname = 'idx_chat_message_reports_status_resolved'`,
    );
    expect(retentionIndex.rows).toHaveLength(1);
    expect(retentionIndex.rows[0].indexdef).toContain('(status, resolved_at)');
    expect(retentionIndex.rows[0].indexdef).toContain("'resolved'");
    expect(retentionIndex.rows[0].indexdef).toContain("'dismissed'");

    // -----------------------------------------------------------------------
    // Comportement : copie transférée, SET NULL sur source et auteur,
    // insertion audio acceptée, MIME inconnu refusé, rejeu idempotent.
    // -----------------------------------------------------------------------
    const author = await db.query<{ id: number }>(
      `INSERT INTO users (name, email, password, role)
       VALUES ('Lot4c Auteur', 'lot4c-auteur@test.ch', 'x', 'agent')
       RETURNING id`,
    );
    const authorId = author.rows[0].id;
    const source = await db.query<{ id: number }>(
      `INSERT INTO chat_messages (channel_id, author_id, body)
       VALUES (1, $1, 'Message à transférer')
       RETURNING id`,
      [authorId],
    );
    const sourceId = source.rows[0].id;
    const copy = await db.query<{
      id: number;
      forwarded_from_message_id: number | null;
      forwarded_from_author_id: number | null;
    }>(
      `INSERT INTO chat_messages
         (channel_id, author_id, body, forwarded_from_message_id, forwarded_from_author_id)
       VALUES (1, $1, 'Message à transférer', $2, $1)
       RETURNING id, forwarded_from_message_id, forwarded_from_author_id`,
      [authorId, sourceId],
    );
    expect(copy.rows[0].forwarded_from_message_id).toBe(sourceId);
    expect(copy.rows[0].forwarded_from_author_id).toBe(authorId);

    // Supprimer la source laisse la copie, provenance remise à NULL.
    await db.query('DELETE FROM chat_messages WHERE id = $1', [sourceId]);
    const afterSourceDelete = await db.query<{ forwarded_from_message_id: number | null }>(
      'SELECT forwarded_from_message_id FROM chat_messages WHERE id = $1',
      [copy.rows[0].id],
    );
    expect(afterSourceDelete.rows[0].forwarded_from_message_id).toBeNull();

    // Purger l'auteur d'origine laisse aussi la copie.
    await db.query('DELETE FROM users WHERE id = $1', [authorId]);
    const afterAuthorDelete = await db.query<{ forwarded_from_author_id: number | null }>(
      'SELECT forwarded_from_author_id FROM chat_messages WHERE id = $1',
      [copy.rows[0].id],
    );
    expect(afterAuthorDelete.rows[0].forwarded_from_author_id).toBeNull();

    // Notes vocales : chaque conteneur accepté par la contrainte.
    const uploader = await db.query<{ id: number }>(
      `INSERT INTO users (name, email, password, role)
       VALUES ('Lot4c Uploader', 'lot4c-uploader@test.ch', 'x', 'agent')
       RETURNING id`,
    );
    const uploaderId = uploader.rows[0].id;
    for (const [mime, hex] of [
      ['audio/webm', '1a45dfa30000'],
      ['audio/mp4', '0000001866747970'],
      ['audio/ogg', '4f676753'],
    ] as const) {
      await db.query(
        `INSERT INTO chat_attachments (channel_id, uploader_id, filename, mime, size, data)
         VALUES (1, $1, $2, $3, length(decode($4, 'hex')), decode($4, 'hex'))`,
        [uploaderId, `note.${mime.split('/')[1]}`, mime, hex],
      );
    }
    await expect(
      db.query(
        `INSERT INTO chat_attachments (channel_id, uploader_id, filename, mime, size, data)
         VALUES (1, $1, 'faux.bin', 'application/octet-stream', 1, decode('00', 'hex'))`,
        [uploaderId],
      ),
    ).rejects.toThrow(/chat_attachments_mime_check/);

    // Rejouer 0042 sur une base déjà migrée et peuplée est idempotent.
    const migration = (await loadMigrations()).find(
      (item) => item.version === '0042_chat_lot4c',
    );
    expect(migration).toBeDefined();
    await db.exec?.(migration!.sql);
    const attachmentsAfter = await db.query<{ count: number }>(
      'SELECT COUNT(*)::int AS count FROM chat_attachments',
    );
    expect(attachmentsAfter.rows[0].count).toBe(3);
  });
});

describe('Lot 4d — fondations stockage (0043)', { timeout: MIGRATION_TIMEOUT }, () => {
  it('ajoute le support db/s3, le type, les métadonnées et les index', async () => {
    const db = await newDb();
    await runMigrations(db, { lock: false });

    // -----------------------------------------------------------------------
    // Colonnes : defaults historiques et `data` désormais nullable.
    // -----------------------------------------------------------------------
    const columns = await db.query<{
      column_name: string;
      data_type: string;
      is_nullable: string;
      column_default: string | null;
    }>(
      `SELECT column_name, data_type, is_nullable, column_default
         FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'chat_attachments'
          AND column_name IN ('data', 'kind', 'sha256', 'storage_driver', 'storage_key')
        ORDER BY column_name`,
    );
    const byColumn = new Map(columns.rows.map((row) => [row.column_name, row]));
    expect(byColumn.get('data')?.data_type).toBe('bytea');
    expect(byColumn.get('data')?.is_nullable).toBe('YES');
    expect(byColumn.get('kind')?.data_type).toBe('text');
    expect(byColumn.get('kind')?.is_nullable).toBe('NO');
    expect(byColumn.get('kind')?.column_default).toContain("'image'");
    expect(byColumn.get('storage_driver')?.data_type).toBe('text');
    expect(byColumn.get('storage_driver')?.is_nullable).toBe('NO');
    expect(byColumn.get('storage_driver')?.column_default).toContain("'db'");
    expect(byColumn.get('storage_key')?.is_nullable).toBe('YES');
    expect(byColumn.get('sha256')?.is_nullable).toBe('YES');

    // -----------------------------------------------------------------------
    // Contraintes : vocabulaires, cohérence et intégrité.
    // -----------------------------------------------------------------------
    const checks = await db.query<{ conname: string; def: string }>(
      `SELECT conname, pg_get_constraintdef(oid) AS def
         FROM pg_constraint
        WHERE conrelid = 'chat_attachments'::regclass AND contype = 'c'`,
    );
    const checkByName = new Map(checks.rows.map((row) => [row.conname, row.def]));
    expect(checkByName.get('chat_attachments_storage_driver_check')).toContain("'s3'");
    expect(checkByName.get('chat_attachments_kind_check')).toContain("'file'");
    const storageCheck = checkByName.get('chat_attachments_storage_check');
    expect(storageCheck).toContain("storage_driver = 'db'");
    expect(storageCheck).toContain('data IS NOT NULL');
    expect(storageCheck).toContain("storage_driver = 's3'");
    expect(storageCheck).toContain('storage_key IS NOT NULL');
    expect(checkByName.get('chat_attachments_sha256_check')).toContain('{64}');
    const sizeCheck = checkByName.get('chat_attachments_size_check');
    expect(sizeCheck).toContain('2097152');
    expect(sizeCheck).toContain('10485760');
    const mimeCheck = checkByName.get('chat_attachments_mime_check');
    expect(mimeCheck).toContain('application/pdf');
    expect(mimeCheck).toContain('application/zip');

    // -----------------------------------------------------------------------
    // Index : quota par uploader + unicité PARTIELLE des clés S3.
    // -----------------------------------------------------------------------
    const indexes = await db.query<{ indexname: string; indexdef: string }>(
      `SELECT indexname, indexdef
         FROM pg_indexes
        WHERE schemaname = 'public' AND tablename = 'chat_attachments'
          AND indexname IN (
            'idx_chat_attachments_uploader_created',
            'chat_attachments_storage_key_uq'
          )`,
    );
    const indexByName = new Map(indexes.rows.map((row) => [row.indexname, row.indexdef]));
    expect(indexByName.get('idx_chat_attachments_uploader_created')).toContain(
      '(uploader_id, created_at)',
    );
    expect(indexByName.get('chat_attachments_storage_key_uq')).toContain('UNIQUE');
    expect(indexByName.get('chat_attachments_storage_key_uq')).toContain('(storage_key)');
    expect(indexByName.get('chat_attachments_storage_key_uq')).toContain(
      'WHERE (storage_key IS NOT NULL)',
    );

    // -----------------------------------------------------------------------
    // Comportement : défauts, backfill kind, cohérence db/s3, bornes.
    // -----------------------------------------------------------------------
    const uploader = await db.query<{ id: number }>(
      `INSERT INTO users (name, email, password, role)
       VALUES ('Lot4d Uploader', 'lot4d-uploader@test.ch', 'x', 'agent')
       RETURNING id`,
    );
    const uploaderId = uploader.rows[0].id;
    const SHA = 'a'.repeat(64);

    // Ligne db par défaut : storage_driver/kind sont posés par la base.
    const image = await db.query<{
      id: number;
      storage_driver: string;
      kind: string;
      has_data: boolean;
    }>(
      `INSERT INTO chat_attachments
         (channel_id, uploader_id, filename, mime, size, data)
       VALUES (1, $1, 'photo.png', 'image/png', 4, decode('89504e47', 'hex'))
       RETURNING id, storage_driver, kind, data IS NOT NULL AS has_data`,
      [uploaderId],
    );
    expect(image.rows[0]).toMatchObject({
      storage_driver: 'db',
      kind: 'image',
      has_data: true,
    });

    // Backfill : une ligne mal typée est réalignée sur son MIME au rejeu.
    const audio = await db.query<{ id: number }>(
      `INSERT INTO chat_attachments
         (channel_id, uploader_id, filename, mime, kind, size, data)
       VALUES (1, $1, 'note.webm', 'audio/webm', 'image', 4, decode('1a45dfa3', 'hex'))
       RETURNING id`,
      [uploaderId],
    );
    const migration = (await loadMigrations()).find(
      (item) => item.version === '0043_chat_lot4d',
    );
    expect(migration).toBeDefined();
    await db.exec?.(migration!.sql);
    const backfilled = await db.query<{ kind: string }>(
      'SELECT kind FROM chat_attachments WHERE id = $1',
      [audio.rows[0].id],
    );
    expect(backfilled.rows[0].kind).toBe('audio');

    // Fichier PDF de 3 Mio : accepté en kind 'file' (borne 10 Mio).
    const file = await db.query<{ id: number; kind: string }>(
      `INSERT INTO chat_attachments
         (channel_id, uploader_id, filename, mime, kind, size, data)
       VALUES (1, $1, 'contrat.pdf', 'application/pdf', 'file', 3000000, decode('25504446', 'hex'))
       RETURNING id, kind`,
      [uploaderId],
    );
    expect(file.rows[0].kind).toBe('file');

    // Ligne S3 : data NULL + clé + sha256 hex valide.
    await db.query(
      `INSERT INTO chat_attachments
         (channel_id, uploader_id, filename, mime, kind, size,
          storage_driver, storage_key, sha256)
       VALUES (1, $1, 'contrat.pdf', 'application/pdf', 'file', 3000000,
               's3', 'chat/1/objet-1', $2)`,
      [uploaderId, SHA],
    );

    // Une même clé S3 ne peut pas appartenir à deux lignes.
    await expect(
      db.query(
        `INSERT INTO chat_attachments
           (channel_id, uploader_id, filename, mime, kind, size,
            storage_driver, storage_key, sha256)
         VALUES (1, $1, 'autre.pdf', 'application/pdf', 'file', 4,
                 's3', 'chat/1/objet-1', $2)`,
        [uploaderId, SHA],
      ),
    ).rejects.toThrow(/chat_attachments_storage_key_uq/);

    // db sans octets, s3 avec octets, s3 sans clé : cohérence refusée.
    await expect(
      db.query(
        `INSERT INTO chat_attachments
           (channel_id, uploader_id, filename, mime, size, storage_driver)
         VALUES (1, $1, 'vide.png', 'image/png', 4, 'db')`,
        [uploaderId],
      ),
    ).rejects.toThrow(/chat_attachments_storage_check/);
    await expect(
      db.query(
        `INSERT INTO chat_attachments
           (channel_id, uploader_id, filename, mime, size, data, storage_driver, storage_key)
         VALUES (1, $1, 'double.png', 'image/png', 4, decode('00', 'hex'), 's3', 'chat/1/objet-2')`,
        [uploaderId],
      ),
    ).rejects.toThrow(/chat_attachments_storage_check/);
    await expect(
      db.query(
        `INSERT INTO chat_attachments
           (channel_id, uploader_id, filename, mime, size, storage_driver)
         VALUES (1, $1, 'sans-cle.png', 'image/png', 4, 's3')`,
        [uploaderId],
      ),
    ).rejects.toThrow(/chat_attachments_storage_check/);

    // Vocabulaires et empreinte.
    await expect(
      db.query(
        `INSERT INTO chat_attachments
           (channel_id, uploader_id, filename, mime, size, storage_driver, storage_key)
         VALUES (1, $1, 'ftp.png', 'image/png', 4, 'ftp', 'chat/1/objet-3')`,
        [uploaderId],
      ),
    ).rejects.toThrow(/chat_attachments_(storage_driver|storage)_check/);
    await expect(
      db.query(
        `INSERT INTO chat_attachments
           (channel_id, uploader_id, filename, mime, kind, size, data)
         VALUES (1, $1, 'video.mp4', 'image/png', 'video', 4, decode('00', 'hex'))`,
        [uploaderId],
      ),
    ).rejects.toThrow(/chat_attachments_kind_check/);
    await expect(
      db.query(
        `INSERT INTO chat_attachments
           (channel_id, uploader_id, filename, mime, size, data, sha256)
         VALUES (1, $1, 'photo.png', 'image/png', 4, decode('00', 'hex'), 'pas-un-sha')`,
        [uploaderId],
      ),
    ).rejects.toThrow(/chat_attachments_sha256_check/);

    // Bornes dépendantes du type : image 2 Mio, fichier 10 Mio.
    await expect(
      db.query(
        `INSERT INTO chat_attachments
           (channel_id, uploader_id, filename, mime, size, data)
         VALUES (1, $1, 'trop.png', 'image/png', 2097153, decode('00', 'hex'))`,
        [uploaderId],
      ),
    ).rejects.toThrow(/chat_attachments_size_check/);
    await expect(
      db.query(
        `INSERT INTO chat_attachments
           (channel_id, uploader_id, filename, mime, kind, size, data)
         VALUES (1, $1, 'trop.pdf', 'application/pdf', 'file', 10485761, decode('00', 'hex'))`,
        [uploaderId],
      ),
    ).rejects.toThrow(/chat_attachments_size_check/);

    // ZIP accepté, format inconnu refusé.
    await db.query(
      `INSERT INTO chat_attachments
         (channel_id, uploader_id, filename, mime, kind, size, data)
       VALUES (1, $1, 'archive.zip', 'application/zip', 'file', 4, decode('504b0304', 'hex'))`,
      [uploaderId],
    );
    await expect(
      db.query(
        `INSERT INTO chat_attachments
           (channel_id, uploader_id, filename, mime, size, data)
         VALUES (1, $1, 'image.gif', 'image/gif', 4, decode('47494638', 'hex'))`,
        [uploaderId],
      ),
    ).rejects.toThrow(/chat_attachments_mime_check/);

    // Rejeu idempotent : aucune ligne perdue, kind déjà correct inchangé.
    const countBefore = await db.query<{ count: number }>(
      'SELECT COUNT(*)::int AS count FROM chat_attachments',
    );
    await db.exec?.(migration!.sql);
    const countAfter = await db.query<{ count: number }>(
      'SELECT COUNT(*)::int AS count FROM chat_attachments',
    );
    expect(countAfter.rows[0].count).toBe(countBefore.rows[0].count);
    const finalKinds = await db.query<{ id: number; kind: string }>(
      'SELECT id, kind FROM chat_attachments ORDER BY id',
    );
    expect(finalKinds.rows).toEqual(
      expect.arrayContaining([
        { id: image.rows[0].id, kind: 'image' },
        { id: audio.rows[0].id, kind: 'audio' },
        { id: file.rows[0].id, kind: 'file' },
      ]),
    );
  });
});

describe('V2.3 — référentiel des villes (0019)', { timeout: MIGRATION_TIMEOUT }, () => {
  it('crée city_aliases, sème les alias historiques et n’affecte aucun prospect', async () => {
    const db = await newDb();
    await runMigrations(db, { lock: false });

    const columns = await db.query<{ column_name: string }>(
      `SELECT column_name
         FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'city_aliases'`,
    );
    expect(columns.rows.map((row) => row.column_name).sort()).toEqual([
      'alias',
      'alias_key',
      'canonical',
      'created_at',
      'created_by',
    ]);

    const seeded = await db.query<{ alias_key: string; canonical: string }>(
      'SELECT alias_key, canonical FROM city_aliases ORDER BY alias_key',
    );
    expect(seeded.rows.length).toBeGreaterThanOrEqual(9);
    expect(seeded.rows.find((row) => row.alias_key === 'neuchatel')?.canonical).toBe('Neuchâtel');
    expect(seeded.rows.find((row) => row.alias_key === 'chez le bart')?.canonical).toBe('Chez-le-Bart');

    // Un alias ajouté par un admin n'est jamais écrasé par un rejeu.
    await db.query(
      `INSERT INTO city_aliases (alias_key, alias, canonical)
       VALUES ('ville test', 'Ville test', 'Ville Canonique')`,
    );
    await db.query(
      `INSERT INTO contacts (business_name, city) VALUES ('Prospect ville', ' Neuchatel ')`,
    );

    const migration = (await loadMigrations()).find(
      (item) => item.version === '0019_city_aliases',
    );
    expect(migration).toBeDefined();
    await db.exec?.(migration!.sql);

    const contact = await db.query<{ city: string; assigned_to: number | null }>(
      "SELECT city, assigned_to FROM contacts WHERE business_name = 'Prospect ville'",
    );
    expect(contact.rows[0].city).toBe('Neuchâtel');
    // D14 : aucune règle de couverture — la migration ne choisit pas d'agent.
    expect(contact.rows[0].assigned_to).toBeNull();

    const custom = await db.query<{ canonical: string }>(
      "SELECT canonical FROM city_aliases WHERE alias_key = 'ville test'",
    );
    expect(custom.rows[0].canonical).toBe('Ville Canonique');

    const count = await db.query<{ count: number }>(
      'SELECT COUNT(*)::int AS count FROM city_aliases',
    );
    expect(count.rows[0].count).toBeGreaterThanOrEqual(10);
  });
});

describe('V2.3 — tests candidats et cooldowns (0020)', { timeout: MIGRATION_TIMEOUT }, () => {
  it('crée les tables, un seul test actif par candidat et un seul cooldown actif par prospect', async () => {
    const db = await newDb();
    await runMigrations(db, { lock: false });

    const testColumns = await db.query<{ column_name: string }>(
      `SELECT column_name
         FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'candidate_tests'`,
    );
    expect(testColumns.rows.map((row) => row.column_name).sort()).toEqual([
      'campaign_id',
      'candidate_user_id',
      'created_at',
      'created_by',
      'decided_at',
      'decided_by',
      'decision_note',
      'id',
      'prospects_total',
      'status',
      'target_prospects',
    ]);

    const cooldownColumns = await db.query<{ column_name: string }>(
      `SELECT column_name
         FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'contact_cooldowns'`,
    );
    expect(cooldownColumns.rows.map((row) => row.column_name).sort()).toEqual([
      'candidate_test_id',
      'contact_id',
      'created_at',
      'id',
      'reason',
      'released_at',
      'released_by',
      'started_at',
      'until',
      'user_id',
    ]);

    const user = await db.query<{ id: number }>(
      `INSERT INTO users (name, email, password, role)
       VALUES ('Candidat test', 'candidat-0020@test.ch', 'x', 'agent') RETURNING id`,
    );
    const candidateId = Number(user.rows[0].id);
    const contact = await db.query<{ id: number }>(
      `INSERT INTO contacts (business_name, city) VALUES ('Prospect cooldown', 'Lausanne') RETURNING id`,
    );
    const contactId = Number(contact.rows[0].id);
    const campaignA = await db.query<{ id: number }>(
      `INSERT INTO campaigns (name, status) VALUES ('Test candidat A', 'active') RETURNING id`,
    );
    const campaignB = await db.query<{ id: number }>(
      `INSERT INTO campaigns (name, status) VALUES ('Test candidat B', 'active') RETURNING id`,
    );

    await db.query(
      `INSERT INTO candidate_tests (candidate_user_id, campaign_id, target_prospects)
       VALUES ($1, $2, 100)`,
      [candidateId, Number(campaignA.rows[0].id)],
    );
    await expect(
      db.query(
        `INSERT INTO candidate_tests (candidate_user_id, campaign_id)
         VALUES ($1, $2)`,
        [candidateId, Number(campaignB.rows[0].id)],
      ),
    ).rejects.toThrow(/candidate_tests_one_active_uq/);

    // Une décision sans date est refusée.
    await expect(
      db.query(
        `INSERT INTO candidate_tests (candidate_user_id, campaign_id, status)
         VALUES ($1, $2, 'accepted')`,
        [candidateId, Number(campaignB.rows[0].id)],
      ),
    ).rejects.toThrow(/candidate_tests_decision_check/);

    await db.query(
      `INSERT INTO contact_cooldowns (contact_id, candidate_test_id, user_id)
       VALUES ($1, 1, $2)`,
      [contactId, candidateId],
    );
    const active = await db.query<{ until: string | null }>(
      'SELECT until FROM contact_cooldowns WHERE contact_id = $1',
      [contactId],
    );
    // P12/D24 : 30 jours par défaut, pas NULL.
    expect(active.rows[0].until).not.toBeNull();
    await expect(
      db.query(
        `INSERT INTO contact_cooldowns (contact_id, user_id)
         VALUES ($1, $2)`,
        [contactId, candidateId],
      ),
    ).rejects.toThrow(/contact_cooldowns_one_active_uq/);

    await db.query(
      `UPDATE contact_cooldowns
          SET released_at = NOW(), released_by = $2
        WHERE contact_id = $1`,
      [contactId, candidateId],
    );
    await db.query(
      `INSERT INTO contact_cooldowns (contact_id, user_id)
       VALUES ($1, $2)`,
      [contactId, candidateId],
    );
    const all = await db.query<{ count: number }>(
      'SELECT COUNT(*)::int AS count FROM contact_cooldowns WHERE contact_id = $1',
      [contactId],
    );
    expect(all.rows[0].count).toBe(2);
  });
});

describe('V2.3 — modules D20/D21 (0021)', { timeout: MIGRATION_TIMEOUT }, () => {
  it('crée module_configurations, applique les statuts finaux after_sales actif / commissions désactivé', async () => {
    const db = await newDb();
    await runMigrations(db, { lock: false });

    const columns = await db.query<{ column_name: string }>(
      `SELECT column_name
         FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'module_configurations'`,
    );
    expect(columns.rows.map((row) => row.column_name).sort()).toEqual([
      'config',
      'module',
      'status',
      'updated_at',
      'updated_by',
    ]);

    const rows = await db.query<{ module: string; status: string; config: unknown }>(
      'SELECT module, status, config FROM module_configurations ORDER BY module',
    );
    // 0021 sème unconfigured, puis 0027 fixe l'état final décidé.
    expect(rows.rows).toEqual([
      { module: 'after_sales', status: 'active', config: {} },
      { module: 'commissions', status: 'disabled', config: {} },
    ]);

    // Statut inconnu refusé, config non-objet refusée.
    await expect(
      db.query(
        `UPDATE module_configurations SET status = 'ready' WHERE module = 'after_sales'`,
      ),
    ).rejects.toThrow(/module_configurations_status_check/);
    await expect(
      db.query(
        `UPDATE module_configurations SET config = '[]'::jsonb WHERE module = 'after_sales'`,
      ),
    ).rejects.toThrow(/module_configurations_config_object_check/);

    // Rejouer la migration ne réinitialise pas un état déjà décidé.
    await db.query(
      `UPDATE module_configurations SET status = 'draft' WHERE module = 'commissions'`,
    );
    const migration = (await loadMigrations()).find(
      (item) => item.version === '0021_module_configurations',
    );
    expect(migration).toBeDefined();
    await db.exec?.(migration!.sql);
    const commissions = await db.query<{ status: string }>(
      "SELECT status FROM module_configurations WHERE module = 'commissions'",
    );
    expect(commissions.rows[0].status).toBe('draft');
  });
});

describe('V2.3 — production, catalogue, paiements, manager (0023-0026)', { timeout: MIGRATION_TIMEOUT }, () => {
  it('applique les contraintes de workflow, devise, paiement et scope pays', async () => {
    const db = await newDb();
    await runMigrations(db, { lock: false });

    await db.query(
      `INSERT INTO users (name, email, password, role, country)
       VALUES ('Manager test', 'manager-0026@test.ch', 'x', 'manager', 'CH')`,
    );
    await expect(
      db.query(`UPDATE users SET role = 'superadmin' WHERE email = 'manager-0026@test.ch'`),
    ).rejects.toThrow(/users_role_check/);
    await expect(
      db.query(`UPDATE users SET country = 'XX' WHERE email = 'manager-0026@test.ch'`),
    ).rejects.toThrow(/users_country_check/);

    const contact = await db.query<{ id: number }>(
      `INSERT INTO contacts (business_name) VALUES ('Prospect pays') RETURNING id`,
    );
    const contactId = contact.rows[0].id;
    await db.query(`UPDATE contacts SET country = 'FR' WHERE id = $1`, [contactId]);
    await expect(
      db.query(`UPDATE contacts SET country = 'XX' WHERE id = $1`, [contactId]),
    ).rejects.toThrow(/contacts_country_check/);

    await expect(
      db.query(`INSERT INTO offers (name, unit_price, currency) VALUES ('Offre USD', 10, 'USD')`),
    ).rejects.toThrow(/offers_currency_check/);

    const user = await db.query<{ id: number }>(
      `INSERT INTO users (name, email, password, role, country)
       VALUES ('Admin 0026', 'admin-0026@test.ch', 'x', 'admin', 'CH') RETURNING id`,
    );
    const deal = await db.query<{ id: number }>(
      `INSERT INTO deals (contact_id, amount, status) VALUES ($1, 100, 'signe') RETURNING id`,
      [contactId],
    );
    await expect(
      db.query(
        `INSERT INTO payments (deal_id, contact_id, amount, status)
         VALUES ($1, $2, 10, 'unknown')`,
        [deal.rows[0].id, contactId],
      ),
    ).rejects.toThrow(/payments_status_check/);
    await db.query(
      `INSERT INTO payments (deal_id, contact_id, amount, status, created_by)
       VALUES ($1, $2, 10, 'pending', $3)`,
      [deal.rows[0].id, contactId, user.rows[0].id],
    );

    await db.query(
      `INSERT INTO production_cases (deal_id, contact_id, deal_label, status)
       VALUES ($1, $2, 'Prospect pays', 'a_faire')`,
      [deal.rows[0].id, contactId],
    );
    await expect(
      db.query(`UPDATE production_cases SET status = 'inventé' WHERE deal_id = $1`, [deal.rows[0].id]),
    ).rejects.toThrow(/production_cases_status_check/);
  });
});

describe('Auth forte, exploitation et attribution — fondations (0044 à 0047)', { timeout: MIGRATION_TIMEOUT }, () => {
  it('crée les tables, contraintes et index puis respecte les invariants', async () => {
    const db = await newDb();
    await runMigrations(db, { lock: false });

    const columnsOf = async (table: string): Promise<string[]> => {
      const result = await db.query<{ column_name: string }>(
        `SELECT column_name
           FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = $1
          ORDER BY column_name`,
        [table],
      );
      return result.rows.map((row) => row.column_name);
    };

    // -----------------------------------------------------------------------
    // Colonnes exactes des quatre tables additives.
    // -----------------------------------------------------------------------
    expect(await columnsOf('user_totp')).toEqual([
      'created_at',
      'enabled_at',
      'failed_attempts',
      'last_used_step',
      'locked_until',
      'pending_secret_encrypted',
      'pending_ticket_id',
      'secret_encrypted',
      'updated_at',
      'user_id',
    ]);
    expect(await columnsOf('user_recovery_codes')).toEqual([
      'code_hash',
      'created_at',
      'id',
      'used_at',
      'user_id',
    ]);
    expect(await columnsOf('password_reset_tokens')).toEqual([
      'created_at',
      'expires_at',
      'id',
      'requested_ip_hash',
      'token_hash',
      'used_at',
      'user_id',
    ]);
    expect(await columnsOf('ops_backup_runs')).toEqual([
      'created_at',
      'error',
      'finished_at',
      'id',
      'kind',
      'object_prefix',
      'sha256',
      'size_bytes',
      'started_at',
      'status',
    ]);

    // -----------------------------------------------------------------------
    // Types, nullabilité et defaults du TOTP.
    // -----------------------------------------------------------------------
    const totpColumns = await db.query<{
      column_name: string;
      data_type: string;
      is_nullable: string;
      column_default: string | null;
    }>(
      `SELECT column_name, data_type, is_nullable, column_default
         FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'user_totp'`,
    );
    const totpByColumn = new Map(totpColumns.rows.map((row) => [row.column_name, row]));
    expect(totpByColumn.get('user_id')?.is_nullable).toBe('NO');
    expect(totpByColumn.get('secret_encrypted')?.is_nullable).toBe('YES');
    expect(totpByColumn.get('pending_secret_encrypted')?.is_nullable).toBe('YES');
    expect(totpByColumn.get('pending_ticket_id')?.is_nullable).toBe('YES');
    expect(totpByColumn.get('enabled_at')?.is_nullable).toBe('YES');
    expect(totpByColumn.get('locked_until')?.is_nullable).toBe('YES');
    expect(totpByColumn.get('last_used_step')?.data_type).toBe('bigint');
    expect(totpByColumn.get('last_used_step')?.is_nullable).toBe('NO');
    expect(totpByColumn.get('last_used_step')?.column_default).toBe('0');
    expect(totpByColumn.get('failed_attempts')?.data_type).toBe('integer');
    expect(totpByColumn.get('failed_attempts')?.is_nullable).toBe('NO');
    expect(totpByColumn.get('failed_attempts')?.column_default).toBe('0');
    expect(totpByColumn.get('created_at')?.is_nullable).toBe('NO');
    expect(totpByColumn.get('updated_at')?.is_nullable).toBe('NO');
    expect(totpByColumn.get('created_at')?.column_default).toContain('now()');

    // PK = FK vers users en cascade.
    const totpConstraints = await db.query<{ contype: string; def: string }>(
      `SELECT contype, pg_get_constraintdef(oid) AS def
         FROM pg_constraint
        WHERE conrelid = 'user_totp'::regclass`,
    );
    const totpPk = totpConstraints.rows.find((row) => row.contype === 'p');
    expect(totpPk?.def).toBe('PRIMARY KEY (user_id)');
    const totpFk = totpConstraints.rows.find((row) => row.contype === 'f');
    expect(totpFk?.def).toContain('FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE');

    // -----------------------------------------------------------------------
    // Contraintes des trois autres tables.
    // -----------------------------------------------------------------------
    const recoveryConstraints = await db.query<{ contype: string; def: string }>(
      `SELECT contype, pg_get_constraintdef(oid) AS def
         FROM pg_constraint
        WHERE conrelid = 'user_recovery_codes'::regclass`,
    );
    expect(recoveryConstraints.rows.find((row) => row.contype === 'p')?.def).toBe(
      'PRIMARY KEY (id)',
    );
    expect(recoveryConstraints.rows.find((row) => row.contype === 'f')?.def).toContain(
      'FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE',
    );

    const resetConstraints = await db.query<{ contype: string; def: string }>(
      `SELECT contype, pg_get_constraintdef(oid) AS def
         FROM pg_constraint
        WHERE conrelid = 'password_reset_tokens'::regclass`,
    );
    expect(resetConstraints.rows.find((row) => row.contype === 'p')?.def).toBe(
      'PRIMARY KEY (id)',
    );
    expect(resetConstraints.rows.find((row) => row.contype === 'f')?.def).toContain(
      'FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE',
    );
    const tokenUnique = resetConstraints.rows.find((row) => row.contype === 'u');
    expect(tokenUnique?.def).toBe('UNIQUE (token_hash)');

    const runConstraints = await db.query<{ conname: string; def: string }>(
      `SELECT conname, pg_get_constraintdef(oid) AS def
         FROM pg_constraint
        WHERE conrelid = 'ops_backup_runs'::regclass AND contype = 'c'`,
    );
    const checksByName = new Map(runConstraints.rows.map((row) => [row.conname, row.def]));
    expect(checksByName.get('ops_backup_runs_kind_check')).toContain("'database'");
    expect(checksByName.get('ops_backup_runs_kind_check')).toContain("'restore_drill'");
    expect(checksByName.get('ops_backup_runs_status_check')).toContain("'running'");
    expect(checksByName.get('ops_backup_runs_status_check')).toContain("'success'");
    expect(checksByName.get('ops_backup_runs_status_check')).toContain("'failed'");

    // -----------------------------------------------------------------------
    // Index : partiel des codes, jetons par compte et dernier run par type.
    // -----------------------------------------------------------------------
    const indexDef = async (name: string): Promise<string | undefined> => {
      const result = await db.query<{ indexdef: string }>(
        `SELECT indexdef
           FROM pg_indexes
          WHERE schemaname = 'public' AND indexname = $1`,
        [name],
      );
      return result.rows[0]?.indexdef;
    };
    const unusedCodesIndex = await indexDef('idx_user_recovery_codes_unused');
    expect(unusedCodesIndex).toContain('(user_id)');
    expect(unusedCodesIndex).toContain('WHERE (used_at IS NULL)');
    expect(await indexDef('idx_password_reset_tokens_user_expires')).toContain(
      '(user_id, expires_at)',
    );
    expect(await indexDef('idx_ops_backup_runs_kind_started')).toContain(
      '(kind, started_at DESC)',
    );

    // -----------------------------------------------------------------------
    // Comportement : defaults, unicité, vocabulaires, cascade et rejeu.
    // -----------------------------------------------------------------------
    const user = await db.query<{ id: number }>(
      `INSERT INTO users (name, email, password, role)
       VALUES ('MFA Fondation', 'mfa-0044@test.ch', 'x', 'admin')
       RETURNING id`,
    );
    const userId = user.rows[0].id;

    const totp = await db.query<{ last_used_step: number; failed_attempts: number }>(
      `INSERT INTO user_totp (user_id) VALUES ($1)
       RETURNING last_used_step::int AS last_used_step, failed_attempts`,
      [userId],
    );
    expect(totp.rows[0]).toEqual({ last_used_step: 0, failed_attempts: 0 });
    await expect(
      db.query('INSERT INTO user_totp (user_id) VALUES ($1)', [userId]),
    ).rejects.toThrow(/user_totp_pkey/);

    await db.query(
      `INSERT INTO user_recovery_codes (user_id, code_hash)
       VALUES ($1, 'hash-1'), ($1, 'hash-2')`,
      [userId],
    );
    await db.query(
      "UPDATE user_recovery_codes SET used_at = NOW() WHERE user_id = $1 AND code_hash = 'hash-1'",
      [userId],
    );
    const unused = await db.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count
         FROM user_recovery_codes
        WHERE user_id = $1 AND used_at IS NULL`,
      [userId],
    );
    expect(unused.rows[0].count).toBe(1);

    await db.query(
      `INSERT INTO password_reset_tokens (user_id, token_hash, expires_at)
       VALUES ($1, 'sha256-token-1', NOW() + INTERVAL '30 minutes')`,
      [userId],
    );
    await expect(
      db.query(
        `INSERT INTO password_reset_tokens (user_id, token_hash, expires_at)
         VALUES ($1, 'sha256-token-1', NOW() + INTERVAL '30 minutes')`,
        [userId],
      ),
    ).rejects.toThrow(/password_reset_tokens_token_hash_key/);

    const run = await db.query<{
      kind: string;
      status: string;
      size_bytes: number;
      started: boolean;
    }>(
      `INSERT INTO ops_backup_runs (kind, status, object_prefix, size_bytes, sha256)
       VALUES ('database', 'success', 'backups/2026-11-03', 1024, repeat('a', 64))
       RETURNING kind, status, size_bytes::int AS size_bytes, started_at IS NOT NULL AS started`,
    );
    expect(run.rows[0]).toEqual({
      kind: 'database',
      status: 'success',
      size_bytes: 1024,
      started: true,
    });
    const drill = await db.query<{ kind: string; status: string }>(
      `INSERT INTO ops_backup_runs (kind, status)
       VALUES ('restore_drill', 'running') RETURNING kind, status`,
    );
    expect(drill.rows[0]).toEqual({ kind: 'restore_drill', status: 'running' });
    await expect(
      db.query("INSERT INTO ops_backup_runs (kind, status) VALUES ('other', 'running')"),
    ).rejects.toThrow(/ops_backup_runs_kind_check/);
    await expect(
      db.query("INSERT INTO ops_backup_runs (kind, status) VALUES ('database', 'other')"),
    ).rejects.toThrow(/ops_backup_runs_status_check/);

    // Rejeu strictement idempotent des trois fichiers.
    for (const version of ['0044_mfa', '0045_password_reset', '0046_ops_backup_runs']) {
      const migration = (await loadMigrations()).find((item) => item.version === version);
      expect(migration).toBeDefined();
      await db.exec?.(migration!.sql);
    }
    const totpCount = await db.query<{ count: number }>(
      'SELECT COUNT(*)::int AS count FROM user_totp WHERE user_id = $1',
      [userId],
    );
    expect(totpCount.rows[0].count).toBe(1);

    // Cascade : supprimer le compte efface secret, codes et jetons.
    await db.query('DELETE FROM users WHERE id = $1', [userId]);
    const leftovers = await db.query<{ totp: number; codes: number; tokens: number }>(
      `SELECT
         (SELECT COUNT(*)::int FROM user_totp) AS totp,
         (SELECT COUNT(*)::int FROM user_recovery_codes) AS codes,
         (SELECT COUNT(*)::int FROM password_reset_tokens) AS tokens`,
    );
    expect(leftovers.rows[0]).toEqual({ totp: 0, codes: 0, tokens: 0 });
  });

  it('crée le journal des lots d’attribution et relie batch_id (0047)', async () => {
    const db = await newDb();
    await runMigrations(db, { lock: false });

    const [user] = (
      await db.query<{ id: number }>(
        "INSERT INTO users (name, email, password) VALUES ('Badge 0047', 'badge-0047@test.ch', 'x') RETURNING id",
      )
    ).rows;
    const [contact] = (
      await db.query<{ id: number }>(
        "INSERT INTO contacts (business_name) VALUES ('Contact 0047') RETURNING id",
      )
    ).rows;

    // L'UUID est fourni par l'application : la base ne requiert aucune extension.
    const [batch] = (
      await db.query<{ id: string }>(
        `INSERT INTO contact_assignment_batches
           (id, created_by, target_user_id, filters, matched, changed)
         VALUES ('00000000-0000-4000-8000-000000000047', $1, $1, '{"stage":"identifie"}'::jsonb, 3, 2)
         RETURNING id`,
        [user.id],
      )
    ).rows;
    expect(batch.id).toBe('00000000-0000-4000-8000-000000000047');

    const [assignment] = (
      await db.query<{ id: number; batch_id: string }>(
        `INSERT INTO contact_assignments (contact_id, to_user_id, assigned_by, reason, batch_id)
         VALUES ($1, $2, $2, 'filter_assign', $3)
         RETURNING id, batch_id`,
        [contact.id, user.id, batch.id],
      )
    ).rows;
    expect(assignment.batch_id).toBe(batch.id);

    // Les index de lecture existent réellement.
    const indexes = await db.query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes
        WHERE schemaname = 'public'
          AND indexname IN (
            'idx_contact_assignment_batches_created',
            'idx_contact_assignment_batches_target',
            'idx_contact_assignments_batch'
          )
        ORDER BY indexname`,
    );
    expect(indexes.rows.map((row) => row.indexname)).toEqual([
      'idx_contact_assignment_batches_created',
      'idx_contact_assignment_batches_target',
      'idx_contact_assignments_batch',
    ]);

    // FK vers users et vers le lot : toutes en SET NULL, jamais CASCADE.
    const foreignKeys = await db.query<{ conname: string; confdeltype: string }>(
      `SELECT conname, confdeltype
         FROM pg_constraint
        WHERE contype = 'f'
          AND conrelid IN ('contact_assignment_batches'::regclass, 'contact_assignments'::regclass)
          AND confrelid IN ('users'::regclass, 'contact_assignment_batches'::regclass)`,
    );
    expect(foreignKeys.rows).toHaveLength(7);
    expect(foreignKeys.rows.every((row) => row.confdeltype === 'n')).toBe(true);

    // Compte purgé : le lot et le mouvement survivent, leurs références sont nulles.
    await db.query('DELETE FROM users WHERE id = $1', [user.id]);
    const clearedBatch = await db.query<{
      created_by: number | null;
      target_user_id: number | null;
    }>(
      'SELECT created_by, target_user_id FROM contact_assignment_batches WHERE id = $1',
      [batch.id],
    );
    expect(clearedBatch.rows[0]).toEqual({ created_by: null, target_user_id: null });
    const keptAssignment = await db.query<{
      batch_id: string | null;
      to_user_id: number | null;
    }>('SELECT batch_id, to_user_id FROM contact_assignments WHERE id = $1', [assignment.id]);
    expect(keptAssignment.rows[0]).toEqual({ batch_id: batch.id, to_user_id: null });

    // Lot supprimé : l'historique d'ownership reste, sans lien mort.
    await db.query('DELETE FROM contact_assignment_batches WHERE id = $1', [batch.id]);
    const orphaned = await db.query<{ batch_id: string | null }>(
      'SELECT batch_id FROM contact_assignments WHERE id = $1',
      [assignment.id],
    );
    expect(orphaned.rows[0].batch_id).toBeNull();
  });
});

describe('Membres d’équipe — backfill 0048', { timeout: MIGRATION_TIMEOUT }, () => {
  it('insère les appartenances manquantes sans écraser ni supprimer aucune ligne', async () => {
    const db = await newDb();
    await runMigrations(db, { lock: false });

    const migration = (await loadMigrations()).find(
      (item) => item.version === '0048_team_members_backfill',
    );
    expect(migration).toBeDefined();

    const [teamA] = (
      await db.query<{ id: number }>("INSERT INTO teams (name) VALUES ('Backfill A') RETURNING id")
    ).rows;
    const [teamB] = (
      await db.query<{ id: number }>("INSERT INTO teams (name) VALUES ('Backfill B') RETURNING id")
    ).rows;
    const [userA] = (
      await db.query<{ id: number }>(
        "INSERT INTO users (name, email, password, team_id) VALUES ('Backfill A', 'backfill-a@test.ch', 'x', $1) RETURNING id",
        [teamA.id],
      )
    ).rows;
    const [userB] = (
      await db.query<{ id: number }>(
        "INSERT INTO users (name, email, password, team_id) VALUES ('Backfill B', 'backfill-b@test.ch', 'x', $1) RETURNING id",
        [teamB.id],
      )
    ).rows;
    const [userNone] = (
      await db.query<{ id: number }>(
        "INSERT INTO users (name, email, password, team_id) VALUES ('Sans équipe', 'backfill-none@test.ch', 'x', NULL) RETURNING id",
      )
    ).rows;

    // B a déjà une appartenance avec un rôle explicite : le backfill ne doit
    // pas l'écraser. A est aussi membre secondaire de B : cette ligne doit
    // survivre (on ne supprime rien).
    await db.query(
      "INSERT INTO team_members (team_id, user_id, role_in_team) VALUES ($1, $2, 'admin'), ($1, $3, 'agent')",
      [teamB.id, userB.id, userA.id],
    );

    await db.exec?.(migration!.sql);

    const rows = await db.query<{ team_id: number; user_id: number; role_in_team: string }>(
      'SELECT team_id, user_id, role_in_team FROM team_members ORDER BY team_id, user_id',
    );
    expect(rows.rows).toEqual([
      { team_id: teamA.id, user_id: userA.id, role_in_team: 'agent' },
      { team_id: teamB.id, user_id: userA.id, role_in_team: 'agent' },
      { team_id: teamB.id, user_id: userB.id, role_in_team: 'admin' },
    ]);

    // Le compte sans équipe n'est pas inventé.
    const invented = await db.query<{ count: number }>(
      'SELECT COUNT(*)::int AS count FROM team_members WHERE user_id = $1',
      [userNone.id],
    );
    expect(invented.rows[0].count).toBe(0);

    // Rejouer la migration est idempotent : mêmes lignes, mêmes rôles.
    await db.exec?.(migration!.sql);
    const replayed = await db.query<{ team_id: number; user_id: number; role_in_team: string }>(
      'SELECT team_id, user_id, role_in_team FROM team_members ORDER BY team_id, user_id',
    );
    expect(replayed.rows).toEqual(rows.rows);
  });

  it('0054 ferme les vocabulaires ops et prépare le lease de l’outbox', async () => {
    const db = await newDb();
    await runMigrations(db, { lock: false });

    // Rendez-vous : seuls les quatre états du code passent.
    await db.query("INSERT INTO meetings (at, status) VALUES (NOW(), 'planifie')");
    await expect(
      db.query("INSERT INTO meetings (at, status) VALUES (NOW(), 'termine')"),
    ).rejects.toThrow(/meetings_status_check/);

    // Demandes : open/answered/closed uniquement (liste UI fermée).
    await db.query("INSERT INTO admin_requests (status) VALUES ('open')");
    await expect(
      db.query("INSERT INTO admin_requests (status) VALUES ('pending')"),
    ).rejects.toThrow(/admin_requests_status_check/);

    // Parrainages : vocabulaire canonique (les libellés legacy sont mappés à
    // l'écriture depuis 0001 et par la route).
    await db.query("INSERT INTO referrals (status) VALUES ('en_attente')");
    await expect(
      db.query("INSERT INTO referrals (status) VALUES ('convertie')"),
    ).rejects.toThrow(/referrals_status_check/);

    // Alertes : un acquittement sans auteur est refusé ; avec auteur il passe.
    await expect(
      db.query("INSERT INTO alerts (rule_code, summary, acked_at) VALUES ('r', 's', NOW())"),
    ).rejects.toThrow(/alerts_ack_requires_actor_check/);
    await db.query(
      "INSERT INTO users (name, email, password) VALUES ('Ack', 'ack-0054@test.ch', 'x')",
    );
    await db.query(
      "INSERT INTO alerts (rule_code, summary, acked_at, acked_by, status) VALUES ('r', 's', NOW(), 1, 'acked')",
    );

    // Outbox : colonnes de lease + index du claim.
    const columns = await db.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns
        WHERE table_name = 'email_outbox'
          AND column_name IN ('claimed_at', 'locked_by', 'retry_after')
        ORDER BY column_name`,
    );
    expect(columns.rows.map((row) => row.column_name)).toEqual([
      'claimed_at',
      'locked_by',
      'retry_after',
    ]);

    const indexes = await db.query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes
        WHERE schemaname = 'public' AND indexname = 'idx_email_outbox_claim_due'`,
    );
    expect(indexes.rows.map((row) => row.indexname)).toEqual(['idx_email_outbox_claim_due']);

    // Rejouer le fichier ne casse rien (UPDATE de normalisation inclus).
    const migration = (await loadMigrations()).find((item) => item.version === '0054_ops_state_checks');
    expect(migration).toBeDefined();
    await db.exec?.(migration!.sql);
  });

  it('0055 outille la machine prospect : vocabulaire, cycle de vie et idempotence', async () => {
    const db = await newDb();
    await runMigrations(db, { lock: false });

    // Colonnes du journal d'étapes ajoutées par 0055.
    const columns = await db.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns
        WHERE table_name = 'contact_stage_history'
          AND column_name IN ('reason', 'system', 'idempotency_key')
        ORDER BY column_name`,
    );
    expect(columns.rows.map((row) => row.column_name)).toEqual([
      'idempotency_key', 'reason', 'system',
    ]);

    // Les deux contraintes de cycle de vie sont validées, pas seulement posées.
    const constraints = await db.query<{ conname: string; convalidated: boolean }>(
      `SELECT conname, convalidated
         FROM pg_constraint
        WHERE conrelid = 'contacts'::regclass
          AND conname IN ('contacts_stage_check', 'contacts_anonymized_not_merged_check')
        ORDER BY conname`,
    );
    expect(constraints.rows).toEqual([
      { conname: 'contacts_anonymized_not_merged_check', convalidated: true },
      { conname: 'contacts_stage_check', convalidated: true },
    ]);

    await db.query(
      "INSERT INTO users (name, email, password) VALUES ('Machine', 'machine-0055@test.ch', 'x') RETURNING id",
    );
    const inserted = await db.query<{ id: number }>(
      "INSERT INTO contacts (business_name, stage, assigned_to) VALUES ('Prospect 0055', 'identifie', 1) RETURNING id",
    );
    const contactId = inserted.rows[0].id;

    // Vocabulaire fermé sur les nouvelles écritures.
    await expect(
      db.query("INSERT INTO contacts (business_name, stage) VALUES ('Hors pipeline', 'inconnu')"),
    ).rejects.toThrow(/contacts_stage_check/);

    // Une fiche anonymisée ne peut pas être aussi fusionnée.
    await expect(
      db.query(
        'UPDATE contacts SET anonymized_at = NOW(), archived_at = NOW(), merged_into = 1 WHERE id = $1',
        [contactId],
      ),
    ).rejects.toThrow(/contacts_anonymized_not_merged_check/);

    // Idempotence du journal : une clé ne désigne qu'une transition.
    await db.query(
      "INSERT INTO contact_stage_history (contact_id, from_stage, to_stage, idempotency_key) VALUES ($1, 'identifie', 'contacte', 'k-0055')",
      [contactId],
    );
    await expect(
      db.query(
        "INSERT INTO contact_stage_history (contact_id, from_stage, to_stage, idempotency_key) VALUES ($1, 'contacte', 'interesse', 'k-0055')",
        [contactId],
      ),
    ).rejects.toThrow(/contact_stage_history_idempotency_uq/);

    // `system` a un défaut false : les insertions historiques restent valides.
    const history = await db.query<{ system: boolean }>(
      'SELECT system FROM contact_stage_history WHERE contact_id = $1',
      [contactId],
    );
    expect(history.rows[0].system).toBe(false);

    // Index de lecture du pipeline actif.
    const indexes = await db.query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes
        WHERE schemaname = 'public' AND indexname = 'idx_contacts_stage_active'`,
    );
    expect(indexes.rows.map((row) => row.indexname)).toEqual(['idx_contacts_stage_active']);

    // Rejouer le fichier ne casse rien.
    const migration = (await loadMigrations()).find((item) => item.version === '0055_contact_stage_machine');
    expect(migration).toBeDefined();
    await db.exec?.(migration!.sql);
  });
});
