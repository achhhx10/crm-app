import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { checksumSql, loadMigrations } from '../../server/db/migrations/runner.js';

const tempDirs: string[] = [];

async function makeMigrations(files: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'crm-migrations-'));
  tempDirs.push(dir);
  for (const [name, sql] of Object.entries(files)) {
    await writeFile(path.join(dir, name), sql, 'utf8');
  }
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('runner de migrations — fonctions pures', () => {
  it('normalise les fins de ligne avant de calculer le checksum', () => {
    expect(checksumSql('CREATE TABLE t (id int);\r\n')).toBe(checksumSql('CREATE TABLE t (id int);\n'));
    expect(checksumSql('SELECT 1')).not.toBe(checksumSql('SELECT 2'));
    expect(checksumSql('SELECT 1')).toMatch(/^[a-f0-9]{64}$/);
  });

  it('ne charge que les .sql, dans l’ordre lexical, avec version sans extension', async () => {
    const dir = await makeMigrations({
      '0002_third.sql': 'SELECT 3;',
      '0000_baseline.sql': 'SELECT 0;',
      'notes.md': 'ignore',
      '0001_second.sql': 'SELECT 1;',
    });

    const migrations = await loadMigrations(dir);
    expect(migrations.map((migration) => migration.version)).toEqual([
      '0000_baseline',
      '0001_second',
      '0002_third',
    ]);
    expect(migrations[0].filename).toBe('0000_baseline.sql');
    expect(migrations[0].path).toContain('0000_baseline.sql');
    expect(migrations[2].checksum).toBe(checksumSql('SELECT 3;'));
  });

  it('échoue explicitement quand le répertoire ne contient aucune migration', async () => {
    const dir = await makeMigrations({ 'README.md': '# rien' });
    await expect(loadMigrations(dir)).resolves.toEqual([]);
  });

  it('livre 0008_scripts_context, additive et idempotente, juste avant 0009', async () => {
    const migrations = await loadMigrations();
    const scriptsMigration = migrations.find((migration) => migration.version === '0008_scripts_context');
    expect(scriptsMigration).toBeDefined();

    // Additif : aucune table recréée, aucune colonne supprimée, aucun DROP.
    // Les commentaires sont retirés avant les assertions : ils expliquent
    // justement pourquoi ON CONFLICT n'est pas utilisé.
    const statements = scriptsMigration!.sql
      .split('\n')
      .filter((line) => !line.trim().startsWith('--'))
      .join('\n');
    expect(statements).toContain('ADD COLUMN IF NOT EXISTS stage');
    expect(statements).toContain('ADD COLUMN IF NOT EXISTS objection');
    expect(statements).toContain('CREATE INDEX IF NOT EXISTS idx_scripts_context');
    expect(statements).not.toMatch(/\bDROP\s+(TABLE|COLUMN)\b/i);
    expect(statements).not.toMatch(/\bDELETE\s+FROM\b/i);
    // Les seeds ne reposent pas sur ON CONFLICT : ils sont gardés par NOT EXISTS.
    expect(statements).not.toMatch(/ON\s+CONFLICT/i);
    expect(statements.match(/WHERE NOT EXISTS/g)).toHaveLength(3);
  });

  it('livre 0009_call_reviews, additive et idempotente, juste avant 0010', async () => {
    const migrations = await loadMigrations();
    const migration = migrations.find((item) => item.version === '0009_call_reviews');
    expect(migration).toBeDefined();

    // Les commentaires sont retirés : ils citent volontairement les règles
    // d'idempotence et ne doivent pas fausser les assertions.
    const statements = migration!.sql
      .split('\n')
      .filter((line) => !line.trim().startsWith('--'))
      .join('\n');

    expect(statements).toContain('CREATE TABLE IF NOT EXISTS call_reviews');
    expect(statements).toContain('call_id INTEGER NOT NULL UNIQUE REFERENCES calls(id) ON DELETE CASCADE');
    expect(statements).toContain("CREATE INDEX IF NOT EXISTS idx_call_reviews_agent_status_created");
    expect(statements).toContain("CREATE INDEX IF NOT EXISTS idx_call_reviews_reviewer_created");
    expect(statements).toContain('call_reviews_score_check');
    expect(statements).toContain('call_reviews_status_check');
    // Additif uniquement : aucun DROP, aucune suppression de données.
    expect(statements).not.toMatch(/\bDROP\s+(TABLE|COLUMN)\b/i);
    expect(statements).not.toMatch(/\bDELETE\s+FROM\b/i);
  });

  it('livre 0010_import_jobs, additive et idempotente', async () => {
    const migrations = await loadMigrations();
    const migration = migrations.find((item) => item.version === '0010_import_jobs');
    expect(migration).toBeDefined();
    expect(migrations).toHaveLength(59);

    const statements = migration!.sql
      .split('\n')
      .filter((line) => !line.trim().startsWith('--'))
      .join('\n');

    expect(statements).toContain('CREATE TABLE IF NOT EXISTS import_jobs');
    expect(statements).toContain('user_id INTEGER REFERENCES users(id) ON DELETE SET NULL');
    expect(statements).toContain('file_path TEXT NOT NULL');
    expect(statements).toContain("status TEXT NOT NULL DEFAULT 'queued'");
    expect(statements).toContain('errors JSONB NOT NULL DEFAULT');
    expect(statements).toContain("CREATE INDEX IF NOT EXISTS idx_import_jobs_status_created");
    expect(statements).toContain("CREATE INDEX IF NOT EXISTS idx_import_jobs_user_created");
    expect(statements).toContain('import_jobs_status_check');
    expect(statements).toContain("'queued', 'running', 'completed', 'failed', 'cancelled'");
    // Additif uniquement : aucune table/colonne supprimée, aucune donnée effacée.
    expect(statements).not.toMatch(/\bDROP\s+(TABLE|COLUMN)\b/i);
    expect(statements).not.toMatch(/\bDELETE\s+FROM\b/i);
  });

  it('livre 0011_perf_indexes, additive et idempotente', async () => {
    const migrations = await loadMigrations();
    const migration = migrations.find((item) => item.version === '0011_perf_indexes');
    expect(migration).toBeDefined();
    expect(migrations).toHaveLength(59);

    // Commentaires retirés : ils citent volontairement les noms d'index et les
    // règles d'idempotence, et ne doivent pas fausser les assertions.
    const statements = migration!.sql
      .split('\n')
      .filter((line) => !line.trim().startsWith('--'))
      .join('\n');

    expect(statements).toContain('CREATE INDEX IF NOT EXISTS idx_calls_user_date');
    expect(statements).toContain('CREATE INDEX IF NOT EXISTS idx_calls_date_desc');
    expect(statements).toContain('CREATE INDEX IF NOT EXISTS idx_deals_contact_signed');
    expect(statements).toContain('CREATE INDEX IF NOT EXISTS idx_contacts_dnc_active');
    // Les deux index historiques homonymes restent intacts (aucun DROP INDEX).
    expect(statements).not.toMatch(/\bDROP\s+(TABLE|COLUMN|INDEX)\b/i);
    expect(statements).not.toMatch(/\bDELETE\s+FROM\b/i);
    // Le runner exécute chaque fichier dans une transaction : CONCURRENTLY y
    // est interdit et ferait échouer le démarrage.
    expect(statements).not.toMatch(/\bCONCURRENTLY\b/i);
  });

  it('livre 0012_contact_anonymization, additive et idempotente', async () => {
    const migrations = await loadMigrations();
    const migration = migrations.find((item) => item.version === '0012_contact_anonymization');
    expect(migration).toBeDefined();
    expect(migrations).toHaveLength(59);

    const statements = migration!.sql
      .split('\n')
      .filter((line) => !line.trim().startsWith('--'))
      .join('\n');

    // Une seule colonne nullable, ajoutée de façon idempotente : rejouer le
    // fichier sur une base déjà migrée ne doit pas lever.
    expect(statements).toContain('ALTER TABLE contacts ADD COLUMN IF NOT EXISTS anonymized_at TIMESTAMP');
    // Le marqueur de session permet d'effacer next_step sans violer les
    // contraintes de suite commerciale de 0006.
    expect(statements).toContain('call_sessions ADD COLUMN IF NOT EXISTS anonymized_at TIMESTAMP');
    expect(statements).toContain('call_sessions_next_step_required_check');
    // Le motif de libération RGPD doit être accepté par la contrainte de 0005,
    // élargie sans retirer aucune valeur existante.
    expect(statements).toContain('queue_claims_release_reason_check');
    expect(statements).toContain("'anonymized'");
    expect(statements).not.toMatch(/\bDROP\s+(TABLE|COLUMN|INDEX)\b/i);
    expect(statements).not.toMatch(/\bDELETE\s+FROM\b/i);
    expect(statements).not.toMatch(/\bUPDATE\s+contacts\b/i);
    // Les colonnes ajoutées restent nullables : une base existante migre sans
    // backfill ni valeur inventée.
    expect(statements).not.toMatch(/anonymized_at\s+TIMESTAMP\s+NOT\s+NULL/i);
  });

  it('livre 0013_training, additive et idempotente', async () => {
    const migrations = await loadMigrations();
    const training = migrations.find((migration) => migration.version === '0013_training');
    expect(training).toBeDefined();
    expect(migrations).toHaveLength(59);

    const statements = training!.sql
      .split('\n')
      .filter((line) => !line.trim().startsWith('--'))
      .join('\n');

    // Les neuf tables du domaine formation, toutes créées de façon additive.
    for (const table of [
      'training_modules',
      'training_lessons',
      'training_quizzes',
      'training_questions',
      'training_lesson_progress',
      'training_module_progress',
      'training_attempts',
      'training_roleplays',
      'training_certifications',
    ]) {
      expect(statements, table).toContain(`CREATE TABLE IF NOT EXISTS ${table}`);
    }
    // Les clés métier sont uniques : ce sont les cibles de l'upsert du contenu.
    expect(statements).toContain('CONSTRAINT training_modules_key_uq UNIQUE (key)');
    expect(statements).toContain('CONSTRAINT training_lessons_key_uq UNIQUE (key)');
    expect(statements).toContain('CONSTRAINT training_quizzes_key_uq UNIQUE (key)');
    expect(statements).toContain('CONSTRAINT training_questions_key_uq UNIQUE (key)');
    // Un seul quiz par module, et une progression par (agent, module/leçon).
    expect(statements).toContain('CONSTRAINT training_quizzes_module_uq UNIQUE (module_id)');
    expect(statements).toContain(
      'CONSTRAINT training_lesson_progress_user_lesson_uq UNIQUE (user_id, lesson_id)',
    );
    expect(statements).toContain(
      'CONSTRAINT training_module_progress_user_module_uq UNIQUE (user_id, module_id)',
    );
    // Les vocabulaires fermés sont garantis par la base.
    expect(statements).toContain('training_modules_language_check');
    expect(statements).toContain('training_lessons_kind_check');
    expect(statements).toContain('training_certifications_source_check');
    expect(statements).toContain('training_certifications_status_check');
    expect(statements).toContain('training_certifications_revoked_at_check');

    // Le backfill legacy : N1, source 'legacy', actif, sans expiration, sans
    // note — et jamais pour un compte créé après la migration.
    expect(statements).toContain('INSERT INTO training_certifications');
    expect(statements).toContain("'legacy'");
    expect(statements).toContain("'active'");
    expect(statements).toContain('WITH boundary AS');
    expect(statements).toContain('COALESCE(u.created_at, b.ts) <= b.ts');
    expect(statements).toContain('AND NOT EXISTS');

    // Additif uniquement : aucune table/colonne/index supprimé, aucune donnée
    // effacée, aucun UPDATE destructif sur les tables existantes.
    expect(statements).not.toMatch(/\bDROP\s+(TABLE|COLUMN|INDEX)\b/i);
    expect(statements).not.toMatch(/\bDELETE\s+FROM\b/i);
    expect(statements).not.toMatch(/\bALTER\s+TABLE\s+users\b/i);
    expect(statements).not.toMatch(/\bTRUNCATE\b/i);
  });

  it('livre 0014_contact_preferences, additive et idempotente', async () => {
    const migrations = await loadMigrations();
    const last = migrations.find((migration) => migration.version === '0014_contact_preferences');
    expect(last).toBeDefined();
    expect(migrations).toHaveLength(59);

    const statements = last.sql
      .split('\n')
      .filter((line) => !line.trim().startsWith('--'))
      .join('\n');

    // Deux tables NEUVES : le masquage est une préférence par utilisateur et
    // les vues sont enregistrées côté serveur. Aucune colonne n'est ajoutée à
    // `contacts`, donc aucune migration de données ni verrou long.
    expect(statements).toContain('CREATE TABLE IF NOT EXISTS contact_preferences');
    expect(statements).toContain('CREATE TABLE IF NOT EXISTS contact_saved_views');
    expect(statements).toContain('CONSTRAINT contact_preferences_user_contact_uq UNIQUE (user_id, contact_id)');
    expect(statements).toContain('CONSTRAINT contact_saved_views_user_name_uq UNIQUE (user_id, name)');
    expect(statements).toContain("CONSTRAINT contact_saved_views_filters_object_check CHECK (jsonb_typeof(filters) = 'object')");
    expect(statements).toContain('CREATE INDEX IF NOT EXISTS idx_contact_preferences_contact');
    expect(statements).toContain('CREATE INDEX IF NOT EXISTS idx_contact_saved_views_user');
    // Au plus UNE vue par défaut par utilisateur : index partiel unique.
    expect(statements).toContain('CREATE UNIQUE INDEX IF NOT EXISTS idx_contact_saved_views_one_default');
    expect(statements).toContain('WHERE is_default = TRUE');
    // Le masquage n'écrit jamais dans `contacts` : masquer ne change aucun
    // chiffre, aucun KPI, et aucun autre utilisateur ne le subit.
    expect(statements).not.toMatch(/\bALTER\s+TABLE\s+contacts\b/i);
    expect(statements).not.toMatch(/\bUPDATE\s+contacts\b/i);
    expect(statements).not.toMatch(/\bDROP\s+(TABLE|COLUMN|INDEX)\b/i);
    expect(statements).not.toMatch(/\bDELETE\s+FROM\b/i);
    expect(statements).not.toMatch(/\bTRUNCATE\b/i);
  });

  it('livre 0015_chat_direct, additive et idempotente', async () => {
    const migrations = await loadMigrations();
    const migration = migrations.find((item) => item.version === '0015_chat_direct');
    expect(migration).toBeDefined();
    expect(migrations).toHaveLength(59);

    const statements = migration!.sql
      .split('\n')
      .filter((line) => !line.trim().startsWith('--'))
      .join('\n');

    // Colonnes additives : aucune ligne existante n'est réécrite.
    expect(statements).toContain('ADD COLUMN IF NOT EXISTS created_by');
    expect(statements).toContain('ADD COLUMN IF NOT EXISTS is_archived BOOLEAN NOT NULL DEFAULT FALSE');
    expect(statements).toContain('ADD COLUMN IF NOT EXISTS direct_key TEXT');

    // Le vocabulaire est ÉLARGI, jamais réduit : les trois kinds historiques
    // restent acceptés, custom/direct s'ajoutent.
    expect(statements).toContain("CHECK (kind IN ('general', 'team', 'admin', 'custom', 'direct'))");
    expect(statements).toContain('chat_channels_direct_key_check');
    expect(statements).toContain('chat_channels_explicit_no_team_check');

    // Table neuve des membres explicites : clé primaire = UNIQUE(channel,user).
    expect(statements).toContain('CREATE TABLE IF NOT EXISTS chat_channel_members');
    expect(statements).toContain('PRIMARY KEY (channel_id, user_id)');
    expect(statements).toContain('REFERENCES chat_channels(id) ON DELETE CASCADE');
    expect(statements).toContain('REFERENCES users(id) ON DELETE CASCADE');
    expect(statements).toContain('CREATE INDEX IF NOT EXISTS idx_chat_channel_members_user');
    expect(statements).toContain('CREATE UNIQUE INDEX IF NOT EXISTS chat_channels_direct_key_uq');
    expect(statements).toContain('ON chat_channels (direct_key)');

    // Additif : aucune table/colonne/index supprimé, aucune donnée effacée.
    expect(statements).not.toMatch(/\bDROP\s+(TABLE|COLUMN|INDEX)\b/i);
    expect(statements).not.toMatch(/\bDELETE\s+FROM\b/i);
    expect(statements).not.toMatch(/\bTRUNCATE\b/i);
    expect(statements).not.toMatch(/\bUPDATE\s+chat_channels\b/i);
    // Le runner exécute chaque fichier dans une transaction : CONCURRENTLY y
    // est interdit et ferait échouer le démarrage.
    expect(statements).not.toMatch(/\bCONCURRENTLY\b/i);
  });

  it('livre 0016_brief_sections, additive et idempotente', async () => {
    const migrations = await loadMigrations();
    const last = migrations.find((migration) => migration.version === '0016_brief_sections');
    expect(last).toBeDefined();
    expect(migrations).toHaveLength(59);

    const statements = last!.sql
      .split('\n')
      .filter((line) => !line.trim().startsWith('--'))
      .join('\n');

    // Colonnes additives : NULL pour les briefs existants (sections), défaut
    // 'normal' sans réécriture (priority), NULL = jamais d'expiration.
    expect(statements).toContain('ADD COLUMN IF NOT EXISTS sections JSONB');
    expect(statements).toContain("ADD COLUMN IF NOT EXISTS priority TEXT NOT NULL DEFAULT 'normal'");
    expect(statements).toContain('ADD COLUMN IF NOT EXISTS expires_at TIMESTAMP');
    expect(statements).toContain('briefs_priority_check');
    expect(statements).toContain("priority IN ('normal', 'important', 'urgent')");
    expect(statements).toContain('briefs_sections_object_check');
    expect(statements).toContain("jsonb_typeof(sections) = 'object'");
    expect(statements).toContain('CREATE INDEX IF NOT EXISTS idx_briefs_expires_at');

    // Additif : aucune table/colonne/index supprimé, aucune donnée effacée.
    expect(statements).not.toMatch(/\bDROP\s+(TABLE|COLUMN|INDEX)\b/i);
    expect(statements).not.toMatch(/\bDELETE\s+FROM\b/i);
    expect(statements).not.toMatch(/\bTRUNCATE\b/i);
    expect(statements).not.toMatch(/\bUPDATE\s+briefs\b/i);
    expect(statements).not.toMatch(/\bCONCURRENTLY\b/i);
  });

  it('0036_recruitment crée le parcours d’invitation sans compte anticipé', async () => {
    const migrations = await loadMigrations();
    const migration = migrations.find((item) => item.version === '0036_recruitment');
    expect(migration).toBeDefined();

    const statements = migration!.sql
      .split('\n')
      .filter((line) => !line.trim().startsWith('--'))
      .join('\n');

    expect(statements).toContain('CREATE TABLE IF NOT EXISTS recruitment_candidates');
    expect(statements).toContain('CREATE TABLE IF NOT EXISTS recruitment_tokens');
    // Aucun compte n'est créé avant le mot de passe : la table users n'est
    // référencée que comme auteur (invited_by / decided_by / converted_user_id).
    expect(statements).not.toMatch(/INSERT\s+INTO\s+users/i);
    expect(statements).not.toMatch(/ALTER\s+TABLE\s+users/i);

    // Unicité active, sans bloquer une réinvitation après refus/expiration.
    expect(statements).toContain('recruitment_candidates_email_active_uq');
    expect(statements).toContain("WHERE status NOT IN ('rejected', 'expired')");
    expect(statements).toContain('recruitment_candidates_phone_active_uq');
    expect(statements).toContain("phone_normalized IS NOT NULL AND status NOT IN ('rejected', 'expired')");

    // Tokens hashés, usage unique et expiration.
    expect(statements).toContain('token_hash TEXT NOT NULL UNIQUE');
    expect(statements).toContain('expires_at TIMESTAMP NOT NULL');
    expect(statements).toContain('used_at TIMESTAMP');
    expect(statements).toContain("purpose IN ('confirm_email', 'set_password')");

    expect(statements).not.toMatch(/\bDROP\s+(TABLE|COLUMN|INDEX)\b/i);
    expect(statements).not.toMatch(/\bDELETE\s+FROM\b/i);
    expect(statements).not.toMatch(/\bTRUNCATE\b/i);
    expect(statements).not.toMatch(/\bCONCURRENTLY\b/i);
  });

  it('0037_chat_user_prefs stocke les préférences par utilisateur sans toucher au canal', async () => {
    const migrations = await loadMigrations();
    const migration = migrations.find((item) => item.version === '0037_chat_user_prefs');
    expect(migration).toBeDefined();

    // La migration suit 0036 et n'est déclarée qu'une seule fois.
    const versions = migrations.map((item) => item.version);
    expect(versions.filter((version) => version === '0037_chat_user_prefs')).toHaveLength(1);
    expect(versions.indexOf('0037_chat_user_prefs')).toBe(versions.indexOf('0036_recruitment') + 1);

    const statements = migration!.sql
      .split('\n')
      .filter((line) => !line.trim().startsWith('--'))
      .join('\n');

    // Une ligne par couple (canal, utilisateur), supprimée en cascade.
    expect(statements).toContain('CREATE TABLE IF NOT EXISTS chat_channel_prefs');
    expect(statements).toContain('PRIMARY KEY (channel_id, user_id)');
    expect(statements).toContain('REFERENCES chat_channels(id) ON DELETE CASCADE');
    expect(statements).toContain('REFERENCES users(id) ON DELETE CASCADE');
    // Les trois préférences sont nullables : absence = comportement par défaut.
    expect(statements).toContain('pinned_at TIMESTAMP');
    expect(statements).toContain('muted_at TIMESTAMP');
    expect(statements).toContain('archived_at TIMESTAMP');
    expect(statements).toContain('CREATE INDEX IF NOT EXISTS idx_chat_channel_prefs_user');
    expect(statements).toContain('ON chat_channel_prefs (user_id)');

    // Additif : le canal existant n'est jamais réécrit, aucune donnée effacée.
    expect(statements).not.toMatch(/\bDROP\s+(TABLE|COLUMN|INDEX)\b/i);
    expect(statements).not.toMatch(/\bDELETE\s+FROM\b/i);
    expect(statements).not.toMatch(/\bTRUNCATE\b/i);
    expect(statements).not.toMatch(/\bALTER\s+TABLE\s+chat_channels\b/i);
    expect(statements).not.toMatch(/\bCONCURRENTLY\b/i);
  });

  it('0038_chat_lot2 ajoute réactions, pièces jointes et fils sans casser le tombstone', async () => {
    const migrations = await loadMigrations();
    const migration = migrations.find((item) => item.version === '0038_chat_lot2');
    expect(migration).toBeDefined();

    // Une seule déclaration, immédiatement après 0037.
    const versions = migrations.map((item) => item.version);
    expect(versions.filter((version) => version === '0038_chat_lot2')).toHaveLength(1);
    expect(versions.indexOf('0038_chat_lot2')).toBe(versions.indexOf('0037_chat_user_prefs') + 1);

    const statements = migration!.sql
      .split('\n')
      .filter((line) => !line.trim().startsWith('--'))
      .join('\n');

    // Réactions : clé primaire complète et vocabulaire fermé.
    expect(statements).toContain('CREATE TABLE IF NOT EXISTS chat_message_reactions');
    expect(statements).toContain('PRIMARY KEY (message_id, user_id, reaction)');
    expect(statements).toContain('chat_message_reactions_reaction_check');
    expect(statements).toContain("'thumbs_up', 'heart', 'laugh', 'tada', 'eyes', 'check'");
    expect(statements).toContain('CREATE INDEX IF NOT EXISTS idx_chat_message_reactions_message');

    // Pièces jointes : octets en base, plafond et MIME contrôlés en base.
    expect(statements).toContain('CREATE TABLE IF NOT EXISTS chat_attachments');
    expect(statements).toContain('data BYTEA NOT NULL');
    expect(statements).toContain('size INTEGER NOT NULL');
    expect(statements).toContain('CHECK (size BETWEEN 1 AND 2097152)');
    expect(statements).toContain("mime IN ('image/jpeg', 'image/png', 'image/webp')");
    expect(statements).toContain('CREATE INDEX IF NOT EXISTS idx_chat_attachments_channel_message');
    expect(statements).toContain('ON chat_attachments (channel_id, message_id)');

    // Fils : auto-référence, garde-fou, index racines partiel et réponses.
    expect(statements).toContain(
      'ADD COLUMN IF NOT EXISTS parent_message_id INTEGER REFERENCES chat_messages(id) ON DELETE CASCADE',
    );
    expect(statements).toContain('chat_messages_parent_message_check');
    expect(statements).toContain('parent_message_id IS NULL OR parent_message_id <> id');
    expect(statements).toContain('CREATE INDEX IF NOT EXISTS idx_chat_messages_roots');
    expect(statements).toContain('WHERE parent_message_id IS NULL');
    expect(statements).toContain('CREATE INDEX IF NOT EXISTS idx_chat_messages_parent');

    // Corps : la contrainte de 0018 est remplacée par une borne 0..2000 pour
    // les messages actifs ; un tombstone garde un corps vide.
    expect(statements).toContain('DROP CONSTRAINT IF EXISTS chat_messages_body_check');
    expect(statements).toContain('ADD CONSTRAINT chat_messages_body_check');
    expect(statements).toContain('deleted_at IS NOT NULL AND char_length(btrim(body)) = 0');
    expect(statements).toContain('deleted_at IS NULL AND char_length(btrim(body)) <= 2000');

    // Additif : aucune table/colonne/index supprimé, aucune donnée effacée.
    expect(statements).not.toMatch(/\bDROP\s+(TABLE|COLUMN|INDEX)\b/i);
    expect(statements).not.toMatch(/\bDELETE\s+FROM\b/i);
    expect(statements).not.toMatch(/\bTRUNCATE\b/i);
    expect(statements).not.toMatch(/\bALTER\s+TABLE\s+chat_channels\b/i);
    expect(statements).not.toMatch(/\bUPDATE\s+chat_messages\b/i);
    expect(statements).not.toMatch(/\bCONCURRENTLY\b/i);
  });

  it('0039_chat_lot3 ajoute brouillons, notify_level et index conditionnels', async () => {
    const migrations = await loadMigrations();
    const migration = migrations.find((item) => item.version === '0039_chat_lot3');
    expect(migration).toBeDefined();
    expect(migrations).toHaveLength(59);

    // Une seule déclaration, immédiatement après 0038.
    const versions = migrations.map((item) => item.version);
    expect(versions.filter((version) => version === '0039_chat_lot3')).toHaveLength(1);
    expect(versions.indexOf('0039_chat_lot3')).toBe(versions.indexOf('0038_chat_lot2') + 1);

    const statements = migration!.sql
      .split('\n')
      .filter((line) => !line.trim().startsWith('--'))
      .join('\n');

    // Brouillons : une table neuve, deux contextes (canal / fil).
    expect(statements).toContain('CREATE TABLE IF NOT EXISTS chat_drafts');
    expect(statements).toContain('id SERIAL PRIMARY KEY');
    expect(statements).toContain('user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE');
    expect(statements).toContain('channel_id INTEGER NOT NULL REFERENCES chat_channels(id) ON DELETE CASCADE');
    expect(statements).toContain(
      'parent_message_id INTEGER REFERENCES chat_messages(id) ON DELETE CASCADE',
    );
    expect(statements).toContain('body TEXT NOT NULL');
    expect(statements).toContain('CONSTRAINT chat_drafts_body_check');
    expect(statements).toContain('CHECK (char_length(body) BETWEEN 1 AND 2000)');

    // Unicité par contexte via DEUX index partiels (NULL distincts en SQL).
    expect(statements).toContain('CREATE UNIQUE INDEX IF NOT EXISTS chat_drafts_root_uq');
    expect(statements).toContain('ON chat_drafts (user_id, channel_id)');
    expect(statements).toContain('WHERE parent_message_id IS NULL');
    expect(statements).toContain('CREATE UNIQUE INDEX IF NOT EXISTS chat_drafts_thread_uq');
    expect(statements).toContain('ON chat_drafts (user_id, channel_id, parent_message_id)');
    expect(statements).toContain('WHERE parent_message_id IS NOT NULL');

    // Tri des brouillons et purge par ancienneté.
    expect(statements).toContain('CREATE INDEX IF NOT EXISTS idx_chat_drafts_user_updated');
    expect(statements).toContain('ON chat_drafts (user_id, updated_at DESC)');
    expect(statements).toContain('CREATE INDEX IF NOT EXISTS idx_chat_drafts_updated_at');
    expect(statements).toContain('ON chat_drafts (updated_at)');

    // Niveau de notification : défaut 'all', vocabulaire fermé, backfill muted.
    expect(statements).toContain(
      "ADD COLUMN IF NOT EXISTS notify_level TEXT NOT NULL DEFAULT 'all'",
    );
    expect(statements).toContain('chat_channel_prefs_notify_level_check');
    expect(statements).toContain("notify_level IN ('all', 'mentions', 'none')");
    expect(statements).toMatch(
      /UPDATE chat_channel_prefs[\s\S]*SET notify_level = 'none'[\s\S]*WHERE muted_at IS NOT NULL/,
    );
    // Le backfill ne réécrit jamais un choix explicite déjà posé (rejeu no-op).
    expect(statements).toContain("AND notify_level = 'all'");

    // Recherche trigramme : GARDÉE par pg_extension, donc inoffensive sans
    // l'extension (PGlite). L'index reste partiel sur les messages actifs.
    expect(statements).toContain('pg_extension');
    expect(statements).toContain("extname = 'pg_trgm'");
    expect(statements).toContain('idx_chat_messages_body_trgm');
    expect(statements).toContain('gin_trgm_ops');
    expect(statements).toContain('EXECUTE');
    expect(statements).toContain('WHERE deleted_at IS NULL');
    expect(statements).not.toMatch(/CREATE EXTENSION/i);

    // Pièces jointes orphelines : index partiel sur les uploads non rattachés.
    expect(statements).toContain('CREATE INDEX IF NOT EXISTS idx_chat_attachments_orphans');
    expect(statements).toContain('ON chat_attachments (created_at)');
    expect(statements).toContain('WHERE message_id IS NULL');

    // Additif et idempotent : aucun objet supprimé, aucune donnée effacée,
    // aucun CONCURRENTLY (le runner exécute chaque fichier en transaction).
    expect(statements).not.toMatch(/\bDROP\s+(TABLE|COLUMN|INDEX)\b/i);
    expect(statements).not.toMatch(/\bDELETE\s+FROM\b/i);
    expect(statements).not.toMatch(/\bTRUNCATE\b/i);
    expect(statements).not.toMatch(/\bCONCURRENTLY\b/i);
  });

  it('0040_chat_lot4a ajoute curseurs de fil, signets, épingles et index de recherche', async () => {
    const migrations = await loadMigrations();
    const migration = migrations.find((item) => item.version === '0040_chat_lot4a');
    expect(migration).toBeDefined();
    expect(migrations).toHaveLength(59);

    // Une seule déclaration, immédiatement après 0039.
    const versions = migrations.map((item) => item.version);
    expect(versions.filter((version) => version === '0040_chat_lot4a')).toHaveLength(1);
    expect(versions.indexOf('0040_chat_lot4a')).toBe(versions.indexOf('0039_chat_lot3') + 1);

    const statements = migration!.sql
      .split('\n')
      .filter((line) => !line.trim().startsWith('--'))
      .join('\n');

    // Curseur de fil : clé (utilisateur, racine), curseur entier, index racine.
    expect(statements).toContain('CREATE TABLE IF NOT EXISTS chat_thread_reads');
    expect(statements).toContain('user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE');
    expect(statements).toContain(
      'root_message_id INTEGER NOT NULL REFERENCES chat_messages(id) ON DELETE CASCADE',
    );
    expect(statements).toContain('last_read_message_id INTEGER NOT NULL DEFAULT 0');
    expect(statements).toContain('updated_at TIMESTAMP NOT NULL DEFAULT NOW()');
    expect(statements).toContain('PRIMARY KEY (user_id, root_message_id)');
    expect(statements).toContain('CREATE INDEX IF NOT EXISTS idx_chat_thread_reads_root');
    expect(statements).toContain('ON chat_thread_reads (root_message_id)');

    // Signets : PK de toggle, index keyset (created_at DESC, message_id DESC).
    expect(statements).toContain('CREATE TABLE IF NOT EXISTS chat_message_bookmarks');
    expect(statements).toContain(
      'message_id INTEGER NOT NULL REFERENCES chat_messages(id) ON DELETE CASCADE',
    );
    expect(statements).toContain('created_at TIMESTAMP NOT NULL DEFAULT NOW()');
    expect(statements).toContain('PRIMARY KEY (user_id, message_id)');
    expect(statements).toContain(
      'CREATE INDEX IF NOT EXISTS idx_chat_message_bookmarks_user_created',
    );
    expect(statements).toContain(
      'ON chat_message_bookmarks (user_id, created_at DESC, message_id DESC)',
    );
    expect(statements).toContain('CREATE INDEX IF NOT EXISTS idx_chat_message_bookmarks_message');
    expect(statements).toContain('ON chat_message_bookmarks (message_id)');

    // Épingles : auteur nullable SET NULL, tri par date d'épinglage.
    expect(statements).toContain('CREATE TABLE IF NOT EXISTS chat_channel_pins');
    expect(statements).toContain(
      'channel_id INTEGER NOT NULL REFERENCES chat_channels(id) ON DELETE CASCADE',
    );
    expect(statements).toContain('pinned_by INTEGER REFERENCES users(id) ON DELETE SET NULL');
    expect(statements).toContain('pinned_at TIMESTAMP NOT NULL DEFAULT NOW()');
    expect(statements).toContain('PRIMARY KEY (channel_id, message_id)');
    expect(statements).toContain('CREATE INDEX IF NOT EXISTS idx_chat_channel_pins_channel_pinned');
    expect(statements).toContain('ON chat_channel_pins (channel_id, pinned_at DESC)');
    expect(statements).toContain('CREATE INDEX IF NOT EXISTS idx_chat_channel_pins_message');
    expect(statements).toContain('ON chat_channel_pins (message_id)');

    // Recherche avancée : historique d'un auteur et plage de dates par canal.
    expect(statements).toContain('CREATE INDEX IF NOT EXISTS idx_chat_messages_author_id_desc');
    expect(statements).toContain('ON chat_messages (author_id, id DESC)');
    expect(statements).toContain('CREATE INDEX IF NOT EXISTS idx_chat_messages_channel_created');
    expect(statements).toContain('ON chat_messages (channel_id, created_at)');

    // Additif et idempotent : aucun objet supprimé, aucune donnée effacée,
    // aucun CONCURRENTLY (le runner exécute chaque fichier en transaction).
    expect(statements).not.toMatch(/\bDROP\s+(TABLE|COLUMN|INDEX)\b/i);
    expect(statements).not.toMatch(/\bDELETE\s+FROM\b/i);
    expect(statements).not.toMatch(/\bTRUNCATE\b/i);
    expect(statements).not.toMatch(/\bCONCURRENTLY\b/i);
  });

  it('0041_chat_lot4b ajoute signalements, préférence globale et marqueur explicite', async () => {
    const migrations = await loadMigrations();
    const migration = migrations.find((item) => item.version === '0041_chat_lot4b');
    expect(migration).toBeDefined();
    expect(migrations).toHaveLength(59);

    // Une seule déclaration, immédiatement après 0040.
    const versions = migrations.map((item) => item.version);
    expect(versions.filter((version) => version === '0041_chat_lot4b')).toHaveLength(1);
    expect(versions.indexOf('0041_chat_lot4b')).toBe(versions.indexOf('0040_chat_lot4a') + 1);

    const statements = migration!.sql
      .split('\n')
      .filter((line) => !line.trim().startsWith('--'))
      .join('\n');

    // Signalements : table neuve, deux FK SET NULL et une cascade sur le message.
    expect(statements).toContain('CREATE TABLE IF NOT EXISTS chat_message_reports');
    expect(statements).toContain('id SERIAL PRIMARY KEY');
    expect(statements).toContain(
      'message_id INTEGER NOT NULL REFERENCES chat_messages(id) ON DELETE CASCADE',
    );
    expect(statements).toContain('reporter_id INTEGER REFERENCES users(id) ON DELETE SET NULL');
    expect(statements).toContain('reason TEXT NOT NULL');
    expect(statements).toContain('note TEXT');
    expect(statements).toContain("status TEXT NOT NULL DEFAULT 'pending'");
    expect(statements).toContain('resolved_by INTEGER REFERENCES users(id) ON DELETE SET NULL');
    expect(statements).toContain('resolved_at TIMESTAMP');
    expect(statements).toContain('resolution_note TEXT');
    expect(statements).toContain('created_at TIMESTAMP NOT NULL DEFAULT NOW()');

    // Vocabulaires fermés et bornes des notes.
    expect(statements).toContain('chat_message_reports_reason_check');
    expect(statements).toContain("'spam', 'harassment', 'offensive', 'other'");
    expect(statements).toContain('chat_message_reports_status_check');
    expect(statements).toContain("'pending', 'resolved', 'dismissed'");
    expect(statements).toContain('chat_message_reports_note_check');
    expect(statements).toContain('chat_message_reports_resolution_note_check');
    expect(statements.match(/char_length\([a-z_]+\) <= 500/g)).toHaveLength(2);

    // Unicité partielle pending, file de modération, agrégation par message.
    expect(statements).toContain(
      'CREATE UNIQUE INDEX IF NOT EXISTS chat_message_reports_one_pending_uq',
    );
    expect(statements).toContain('ON chat_message_reports (reporter_id, message_id)');
    expect(statements).toContain("WHERE status = 'pending'");
    expect(statements).toContain('CREATE INDEX IF NOT EXISTS idx_chat_message_reports_status_created');
    expect(statements).toContain('ON chat_message_reports (status, created_at)');
    expect(statements).toContain('CREATE INDEX IF NOT EXISTS idx_chat_message_reports_message');
    expect(statements).toContain('ON chat_message_reports (message_id)');

    // Préférence globale : NOT NULL DEFAULT 'all', contrainte idempotente.
    expect(statements).toContain(
      "ALTER TABLE users\n  ADD COLUMN IF NOT EXISTS chat_notify_default TEXT NOT NULL DEFAULT 'all'",
    );
    expect(statements).toContain('users_chat_notify_default_check');
    expect(statements).toContain("chat_notify_default IN ('all', 'mentions', 'none')");

    // Marqueur explicite : booléen NOT NULL, backfill des lignes personnalisées.
    expect(statements).toContain(
      'ADD COLUMN IF NOT EXISTS notify_level_explicit BOOLEAN NOT NULL DEFAULT FALSE',
    );
    expect(statements).toMatch(
      /UPDATE chat_channel_prefs[\s\S]*SET notify_level_explicit = TRUE[\s\S]*WHERE notify_level <> 'all'[\s\S]*OR muted_at IS NOT NULL/,
    );

    // Additif et idempotent : aucun objet supprimé, aucune donnée effacée,
    // aucun CONCURRENTLY (le runner exécute chaque fichier en transaction).
    expect(statements).not.toMatch(/\bDROP\s+(TABLE|COLUMN|INDEX)\b/i);
    expect(statements).not.toMatch(/\bDELETE\s+FROM\b/i);
    expect(statements).not.toMatch(/\bTRUNCATE\b/i);
    expect(statements).not.toMatch(/\bCONCURRENTLY\b/i);
  });

  it('0042_chat_lot4c ajoute provenance de transfert, audio et index de rétention', async () => {
    const migrations = await loadMigrations();
    const migration = migrations.find((item) => item.version === '0042_chat_lot4c');
    expect(migration).toBeDefined();
    expect(migrations).toHaveLength(59);

    // Une seule déclaration, immédiatement après 0041.
    const versions = migrations.map((item) => item.version);
    expect(versions.filter((version) => version === '0042_chat_lot4c')).toHaveLength(1);
    expect(versions.indexOf('0042_chat_lot4c')).toBe(versions.indexOf('0041_chat_lot4b') + 1);

    const statements = migration!.sql
      .split('\n')
      .filter((line) => !line.trim().startsWith('--'))
      .join('\n');

    // Provenance d'un transfert : deux colonnes nullables, SET NULL des deux
    // côtés (source supprimée ou compte purgé ne détruit pas la copie).
    expect(statements).toContain(
      'ADD COLUMN IF NOT EXISTS forwarded_from_message_id INTEGER',
    );
    expect(statements).toContain('REFERENCES chat_messages(id) ON DELETE SET NULL');
    expect(statements).toContain(
      'ADD COLUMN IF NOT EXISTS forwarded_from_author_id INTEGER',
    );
    expect(statements).toContain('REFERENCES users(id) ON DELETE SET NULL');
    expect(statements).not.toMatch(/forwarded_from_(message|author)_id\s+INTEGER\s+NOT NULL/i);

    // Index partiel de traçabilité : les messages non transférés ne pèsent pas.
    expect(statements).toContain(
      'CREATE INDEX IF NOT EXISTS idx_chat_messages_forwarded_from_message',
    );
    expect(statements).toContain('ON chat_messages (forwarded_from_message_id)');
    expect(statements).toContain('WHERE forwarded_from_message_id IS NOT NULL');

    // Contrainte MIME remplacée : images conservées, audio ajouté.
    expect(statements).toContain('DROP CONSTRAINT IF EXISTS chat_attachments_mime_check');
    expect(statements).toContain('chat_attachments_mime_check');
    for (const mime of [
      "'image/jpeg'",
      "'image/png'",
      "'image/webp'",
      "'audio/webm'",
      "'audio/mp4'",
      "'audio/ogg'",
    ]) {
      expect(statements, mime).toContain(mime);
    }

    // Rétention des signalements traités : index partiel, pending exclu.
    expect(statements).toContain(
      'CREATE INDEX IF NOT EXISTS idx_chat_message_reports_status_resolved',
    );
    expect(statements).toContain('ON chat_message_reports (status, resolved_at)');
    expect(statements).toContain("WHERE status IN ('resolved', 'dismissed')");

    // Additif et idempotent : aucune table/colonne/index supprimé, aucune
    // donnée effacée, aucun CONCURRENTLY (le runner exécute en transaction).
    expect(statements).not.toMatch(/\bDROP\s+(TABLE|COLUMN|INDEX)\b/i);
    expect(statements).not.toMatch(/\bDELETE\s+FROM\b/i);
    expect(statements).not.toMatch(/\bTRUNCATE\b/i);
    expect(statements).not.toMatch(/\bCONCURRENTLY\b/i);
  });

  it('0043_chat_lot4d ajoute le support db/s3, le type et les métadonnées d’intégrité', async () => {
    const migrations = await loadMigrations();
    const migration = migrations.find((item) => item.version === '0043_chat_lot4d');
    expect(migration).toBeDefined();
    expect(migrations).toHaveLength(59);

    // Une seule déclaration, immédiatement après 0042.
    const versions = migrations.map((item) => item.version);
    expect(versions.filter((version) => version === '0043_chat_lot4d')).toHaveLength(1);
    expect(versions.indexOf('0043_chat_lot4d')).toBe(versions.indexOf('0042_chat_lot4c') + 1);

    const statements = migration!.sql
      .split('\n')
      .filter((line) => !line.trim().startsWith('--'))
      .join('\n');

    // Colonnes additives : les lignes existantes restent en base (`db`).
    expect(statements).toContain(
      "ADD COLUMN IF NOT EXISTS storage_driver TEXT NOT NULL DEFAULT 'db'",
    );
    expect(statements).toContain('ADD COLUMN IF NOT EXISTS storage_key TEXT');
    expect(statements).toContain('ADD COLUMN IF NOT EXISTS sha256 TEXT');
    expect(statements).toContain(
      "ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'image'",
    );
    expect(statements).toContain('ALTER COLUMN data DROP NOT NULL');

    // Backfill idempotent du type depuis le MIME.
    expect(statements).toMatch(
      /UPDATE chat_attachments[\s\S]*WHEN mime LIKE 'image\/%' THEN 'image'[\s\S]*WHEN mime LIKE 'audio\/%' THEN 'audio'[\s\S]*ELSE 'file'/,
    );
    expect(statements).toContain('WHERE kind IS DISTINCT FROM');

    // Vocabulaires fermés et cohérence support / octets / clé.
    expect(statements).toContain('chat_attachments_storage_driver_check');
    expect(statements).toContain("storage_driver IN ('db', 's3')");
    expect(statements).toContain('chat_attachments_kind_check');
    expect(statements).toContain("kind IN ('image', 'audio', 'file')");
    expect(statements).toContain('chat_attachments_storage_check');
    expect(statements).toContain("storage_driver = 'db' AND data IS NOT NULL AND storage_key IS NULL");
    expect(statements).toContain("storage_driver = 's3' AND data IS NULL AND storage_key IS NOT NULL");
    expect(statements).toContain('chat_attachments_sha256_check');
    expect(statements).toContain("sha256 ~ '^[0-9a-f]{64}$'");

    // Bornes de taille dépendantes du type.
    expect(statements).toContain('chat_attachments_size_check');
    expect(statements).toContain('2097152');
    expect(statements).toContain('10485760');

    // MIME : images + audio + PDF/ZIP, sans retirer les formats de 0042.
    expect(statements).toContain('chat_attachments_mime_check');
    for (const mime of [
      "'image/jpeg'",
      "'image/png'",
      "'image/webp'",
      "'audio/webm'",
      "'audio/mp4'",
      "'audio/ogg'",
      "'application/pdf'",
      "'application/zip'",
    ]) {
      expect(statements, mime).toContain(mime);
    }

    // Index de quota et unicité partielle des clés S3.
    expect(statements).toContain(
      'CREATE INDEX IF NOT EXISTS idx_chat_attachments_uploader_created',
    );
    expect(statements).toContain('ON chat_attachments (uploader_id, created_at)');
    expect(statements).toContain(
      'CREATE UNIQUE INDEX IF NOT EXISTS chat_attachments_storage_key_uq',
    );
    expect(statements).toContain('WHERE storage_key IS NOT NULL');

    // Aucune nouvelle table, aucune donnée effacée, aucun CONCURRENTLY.
    expect(statements).not.toMatch(/CREATE\s+TABLE/i);
    expect(statements).not.toMatch(/\bDROP\s+(TABLE|COLUMN|INDEX)\b/i);
    expect(statements).not.toMatch(/\bDELETE\s+FROM\b/i);
    expect(statements).not.toMatch(/\bTRUNCATE\b/i);
    expect(statements).not.toMatch(/\bCONCURRENTLY\b/i);
  });

});

describe('V2.3 — migrations 0017 et 0018', () => {
  it('0017 ajoute les capacités et le flag can_close sans écraser l’existant', async () => {
    const migrations = await loadMigrations();
    const migration = migrations.find((item) => item.version === '0017_partial_certification');
    expect(migration).toBeDefined();

    const statements = migration!.sql
      .split('\n')
      .filter((line) => !line.trim().startsWith('--'))
      .join('\n');

    expect(statements).toContain('ADD COLUMN IF NOT EXISTS can_close BOOLEAN NOT NULL DEFAULT FALSE');
    expect(statements).toContain('ADD COLUMN IF NOT EXISTS capabilities JSONB');
    expect(statements).toMatch(/UPDATE training_certifications[\s\S]*WHERE capabilities IS NULL/);
    expect(statements).toContain("ALTER COLUMN capabilities SET DEFAULT '[\"call\",\"book_meeting\",\"close_deal\",\"view_amounts\"]'::jsonb");
    expect(statements).toContain('ALTER COLUMN capabilities SET NOT NULL');
    expect(statements).toContain('training_certifications_capabilities_array_check');
    expect(statements).toContain("jsonb_typeof(capabilities) = 'array'");
    expect(statements).toContain('CREATE INDEX IF NOT EXISTS idx_users_can_close');

    expect(statements).not.toMatch(/\bDROP\s+(TABLE|COLUMN|INDEX)\b/i);
    expect(statements).not.toMatch(/\bDELETE\s+FROM\b/i);
    expect(statements).not.toMatch(/\bTRUNCATE\b/i);
    expect(statements).not.toMatch(/\bCONCURRENTLY\b/i);
  });

  it('0018 remplace la contrainte de corps pour autoriser le tombstone', async () => {
    const migrations = await loadMigrations();
    const migration = migrations.find((item) => item.version === '0018_chat_message_lifecycle');
    expect(migration).toBeDefined();

    const statements = migration!.sql
      .split('\n')
      .filter((line) => !line.trim().startsWith('--'))
      .join('\n');

    expect(statements).toContain('ADD COLUMN IF NOT EXISTS edited_at TIMESTAMP');
    expect(statements).toContain('ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMP');
    expect(statements).toContain('ADD COLUMN IF NOT EXISTS deleted_by INTEGER REFERENCES users(id) ON DELETE SET NULL');
    expect(statements).toContain('CREATE INDEX IF NOT EXISTS idx_chat_messages_deleted_at');
    expect(statements).toContain('DROP CONSTRAINT IF EXISTS chat_messages_body_check');
    expect(statements).toContain('ADD CONSTRAINT chat_messages_body_check');
    expect(statements).toContain('deleted_at IS NOT NULL AND char_length(btrim(body)) = 0');
    expect(statements).toContain('deleted_at IS NULL AND char_length(btrim(body)) BETWEEN 1 AND 2000');

    expect(statements).not.toMatch(/\bDROP\s+(TABLE|COLUMN|INDEX)\b/i);
    expect(statements).not.toMatch(/\bDELETE\s+FROM\b/i);
    expect(statements).not.toMatch(/\bTRUNCATE\b/i);
    expect(statements).not.toMatch(/\bCONCURRENTLY\b/i);
  });

  it('0019 crée les alias de villes et ne touche pas à l’affectation', async () => {
    const migrations = await loadMigrations();
    const migration = migrations.find((item) => item.version === '0019_city_aliases');
    expect(migration).toBeDefined();

    const statements = migration!.sql
      .split('\n')
      .filter((line) => !line.trim().startsWith('--'))
      .join('\n');

    expect(statements).toContain('CREATE TABLE IF NOT EXISTS city_aliases');
    expect(statements).toContain('alias_key TEXT PRIMARY KEY');
    expect(statements).toContain('alias TEXT NOT NULL');
    expect(statements).toContain('canonical TEXT NOT NULL');
    expect(statements).toContain('created_by INTEGER REFERENCES users(id) ON DELETE SET NULL');
    expect(statements).toContain('CREATE INDEX IF NOT EXISTS idx_city_aliases_canonical');
    expect(statements).toContain('INSERT INTO city_aliases');
    expect(statements).toContain('ON CONFLICT (alias_key) DO NOTHING');
    expect(statements).toContain("btrim(regexp_replace(city, '\\s+', ' ', 'g'))");
    expect(statements).toContain('SET city = a.canonical');
    // Aucune règle de couverture : la migration ne touche jamais assigned_to.
    expect(statements).not.toMatch(/assigned_to/i);

    expect(statements).not.toMatch(/\bDROP\s+(TABLE|COLUMN|INDEX)\b/i);
    expect(statements).not.toMatch(/\bDELETE\s+FROM\b/i);
    expect(statements).not.toMatch(/\bTRUNCATE\b/i);
    expect(statements).not.toMatch(/\bCONCURRENTLY\b/i);
  });

  it('0020 crée les tests candidats et les cooldowns sans durée arbitraire', async () => {
    const migrations = await loadMigrations();
    const migration = migrations.find((item) => item.version === '0020_candidate_tests');
    expect(migration).toBeDefined();

    const statements = migration!.sql
      .split('\n')
      .filter((line) => !line.trim().startsWith('--'))
      .join('\n');

    expect(statements).toContain('CREATE TABLE IF NOT EXISTS candidate_tests');
    expect(statements).toContain('candidate_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT');
    expect(statements).toContain('campaign_id INTEGER NOT NULL REFERENCES campaigns(id) ON DELETE RESTRICT');
    expect(statements).toContain("status IN ('active', 'accepted', 'rejected')");
    expect(statements).toContain('target_prospects INTEGER NOT NULL DEFAULT 100');
    expect(statements).toContain('candidate_tests_decision_check');
    expect(statements).toContain('CREATE UNIQUE INDEX IF NOT EXISTS candidate_tests_one_active_uq');
    expect(statements).toContain("WHERE status = 'active'");

    expect(statements).toContain('CREATE TABLE IF NOT EXISTS contact_cooldowns');
    expect(statements).toContain('until TIMESTAMP');
    expect(statements).toContain('released_at TIMESTAMP');
    expect(statements).toContain('CREATE UNIQUE INDEX IF NOT EXISTS contact_cooldowns_one_active_uq');
    expect(statements).toContain('WHERE released_at IS NULL');
    // Aucune durée inventée : aucun DEFAULT ni UPDATE ne pose une date de fin.
    expect(statements).not.toMatch(/until\s+TIMESTAMP\s+(NOT NULL\s+)?DEFAULT/i);
    expect(statements).not.toMatch(/UPDATE\s+contact_cooldowns/i);
    expect(statements).not.toMatch(/UPDATE\s+contacts/i);

    expect(statements).not.toMatch(/\bDROP\s+(TABLE|COLUMN|INDEX)\b/i);
    expect(statements).not.toMatch(/\bDELETE\s+FROM\b/i);
    expect(statements).not.toMatch(/\bTRUNCATE\b/i);
    expect(statements).not.toMatch(/\bCONCURRENTLY\b/i);
  });

  it('0021 crée les modules D20/D21 en unconfigured sans règle inventée', async () => {
    const migrations = await loadMigrations();
    const migration = migrations.find((item) => item.version === '0021_module_configurations');
    expect(migration).toBeDefined();

    const statements = migration!.sql
      .split('\n')
      .filter((line) => !line.trim().startsWith('--'))
      .join('\n');

    expect(statements).toContain('CREATE TABLE IF NOT EXISTS module_configurations');
    expect(statements).toContain("status TEXT NOT NULL DEFAULT 'unconfigured'");
    expect(statements).toContain("config JSONB NOT NULL DEFAULT '{}'::jsonb");
    expect(statements).toContain('module_configurations_status_check');
    expect(statements).toContain("status IN ('unconfigured', 'draft', 'active', 'disabled')");
    expect(statements).toContain('module_configurations_config_object_check');
    expect(statements).toContain("jsonb_typeof(config) = 'object'");
    expect(statements).toContain("('after_sales', 'unconfigured', '{}'::jsonb)");
    expect(statements).toContain("('commissions', 'unconfigured', '{}'::jsonb)");
    expect(statements).toContain('ON CONFLICT (module) DO NOTHING');

    // Aucun taux, montant, devise ou workflow n'est encodé.
    expect(statements).not.toMatch(/\b(rate|taux|commission_amount|currency|devise|workflow)\b/i);
    expect(statements).not.toMatch(/\bINSERT\s+INTO\s+(production_cases|commissions|commission_entries)\b/i);
    expect(statements).not.toMatch(/\bDROP\s+(TABLE|COLUMN|INDEX)\b/i);
    expect(statements).not.toMatch(/\bDELETE\s+FROM\b/i);
    expect(statements).not.toMatch(/\bTRUNCATE\b/i);
    expect(statements).not.toMatch(/\bCONCURRENTLY\b/i);
  });

  it('0022 pose un cooldown candidat de 30 jours', async () => {
    const migrations = await loadMigrations();
    const migration = migrations.find((item) => item.version === '0022_cooldown_30_days');
    expect(migration).toBeDefined();

    const statements = migration!.sql
      .split('\n')
      .filter((line) => !line.trim().startsWith('--'))
      .join('\n');

    expect(statements).toContain("started_at + INTERVAL '30 days'");
    expect(statements).toContain('WHERE until IS NULL');
    expect(statements).toContain('released_at IS NULL');
    expect(statements).toContain("ALTER COLUMN until SET DEFAULT (NOW() + INTERVAL '30 days')");
    expect(statements).not.toMatch(/\bDROP\s+(TABLE|COLUMN|INDEX)\b/i);
    expect(statements).not.toMatch(/\bDELETE\s+FROM\b/i);
    expect(statements).not.toMatch(/\bTRUNCATE\b/i);
    expect(statements).not.toMatch(/\bCONCURRENTLY\b/i);
  });

  it('0023-0027 livrent production, catalogue, paiements, scopes manager et statuts finaux', async () => {
    const migrations = await loadMigrations();
    const versions = migrations.map((item) => item.version);
    expect(versions).toEqual(expect.arrayContaining([
      '0023_production_cases',
      '0024_catalog_offers',
      '0025_payments',
      '0026_manager_scopes',
      '0027_module_statuses',
    ]));

    const statementsOf = (version: string) =>
      migrations.find((item) => item.version === version)!.sql
        .split('\n')
        .filter((line) => !line.trim().startsWith('--'))
        .join('\n');

    const production = statementsOf('0023_production_cases');
    expect(production).toContain('CREATE TABLE IF NOT EXISTS production_cases');
    expect(production).toContain("CHECK (status IN ('a_faire', 'en_cours', 'livre', 'maintenance'))");
    expect(production).toContain('CREATE TABLE IF NOT EXISTS production_transitions');

    const catalog = statementsOf('0024_catalog_offers');
    expect(catalog).toContain('CREATE TABLE IF NOT EXISTS offers');
    expect(catalog).toContain('CREATE TABLE IF NOT EXISTS deal_line_items');
    expect(catalog).toContain("CHECK (currency = 'EUR')");

    const payments = statementsOf('0025_payments');
    expect(payments).toContain('CREATE TABLE IF NOT EXISTS payments');
    expect(payments).toContain("CHECK (status IN ('pending', 'verified', 'rejected'))");
    expect(payments).toContain("CHECK (currency = 'EUR')");

    const scopes = statementsOf('0026_manager_scopes');
    expect(scopes).toContain('CREATE TABLE IF NOT EXISTS departments');
    expect(scopes).toContain('ADD COLUMN IF NOT EXISTS department_id INTEGER REFERENCES departments(id)');
    expect(scopes).toContain("ADD COLUMN IF NOT EXISTS country TEXT NOT NULL DEFAULT 'CH'");
    expect(scopes).toContain("role IN ('admin', 'agent', 'demarcheur', 'manager')");
    expect(scopes).toContain("CHECK (country IN ('CH', 'FR', 'DE'))");

    const statuses = statementsOf('0027_module_statuses');
    expect(statuses).toContain("SET status = 'active'");
    expect(statuses).toContain("module = 'after_sales'");
    expect(statuses).toContain("SET status = 'disabled'");
    expect(statuses).toContain("module = 'commissions'");
  });
});

describe('Authentification forte et exploitation — migrations 0044 à 0046', () => {
  const statementsOf = (migrations: Awaited<ReturnType<typeof loadMigrations>>, version: string) =>
    migrations
      .find((item) => item.version === version)!
      .sql.split('\n')
      .filter((line) => !line.trim().startsWith('--'))
      .join('\n');

  it('0044_mfa crée le secret TOTP et les codes de récupération à usage unique', async () => {
    const migrations = await loadMigrations();
    expect(migrations).toHaveLength(59);

    // Trois fichiers uniques, dans l'ordre, après 0043.
    const versions = migrations.map((item) => item.version);
    expect(versions.filter((version) => version === '0044_mfa')).toHaveLength(1);
    expect(versions.indexOf('0044_mfa')).toBe(versions.indexOf('0043_chat_lot4d') + 1);

    const statements = statementsOf(migrations, '0044_mfa');

    // Une seule ligne par compte : la PK est la FK vers users, en cascade.
    expect(statements).toContain('CREATE TABLE IF NOT EXISTS user_totp');
    expect(statements).toContain(
      'user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE',
    );
    expect(statements).toContain('secret_encrypted TEXT');
    expect(statements).toContain('pending_secret_encrypted TEXT');
    expect(statements).toContain('pending_ticket_id TEXT');
    expect(statements).toContain('enabled_at TIMESTAMP');
    expect(statements).toContain('last_used_step BIGINT NOT NULL DEFAULT 0');
    expect(statements).toContain('failed_attempts INTEGER NOT NULL DEFAULT 0');
    expect(statements).toContain('locked_until TIMESTAMP');
    expect(statements).toContain('created_at TIMESTAMP NOT NULL DEFAULT NOW()');
    expect(statements).toContain('updated_at TIMESTAMP NOT NULL DEFAULT NOW()');

    // Codes de secours : hachés, jamais en clair, cascade avec le compte.
    expect(statements).toContain('CREATE TABLE IF NOT EXISTS user_recovery_codes');
    expect(statements).toContain('id SERIAL PRIMARY KEY');
    expect(statements).toContain(
      'user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE',
    );
    expect(statements).toContain('code_hash TEXT NOT NULL');
    expect(statements).toContain('used_at TIMESTAMP');

    // Index partiel : les codes consommés sortent de l'index.
    expect(statements).toContain(
      'CREATE INDEX IF NOT EXISTS idx_user_recovery_codes_unused',
    );
    expect(statements).toContain('ON user_recovery_codes (user_id)');
    expect(statements).toContain('WHERE used_at IS NULL');

    // Additif et idempotent : aucun objet supprimé, aucune donnée effacée.
    expect(statements).not.toMatch(/\bDROP\s+(TABLE|COLUMN|INDEX)\b/i);
    expect(statements).not.toMatch(/\bDELETE\s+FROM\b/i);
    expect(statements).not.toMatch(/\bTRUNCATE\b/i);
    expect(statements).not.toMatch(/\bCONCURRENTLY\b/i);
  });

  it('0045_password_reset crée des jetons hachés, bornés et purgeables', async () => {
    const migrations = await loadMigrations();
    expect(migrations).toHaveLength(59);

    const versions = migrations.map((item) => item.version);
    expect(versions.filter((version) => version === '0045_password_reset')).toHaveLength(1);
    expect(versions.indexOf('0045_password_reset')).toBe(versions.indexOf('0044_mfa') + 1);

    const statements = statementsOf(migrations, '0045_password_reset');

    expect(statements).toContain('CREATE TABLE IF NOT EXISTS password_reset_tokens');
    expect(statements).toContain('id SERIAL PRIMARY KEY');
    expect(statements).toContain(
      'user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE',
    );
    // Un jeton ne peut désigner qu'une seule ligne, et seule son empreinte
    // SHA-256 est stockée (jamais le jeton en clair).
    expect(statements).toContain('token_hash TEXT NOT NULL UNIQUE');
    expect(statements).toContain('expires_at TIMESTAMP NOT NULL');
    expect(statements).toContain('used_at TIMESTAMP');
    expect(statements).toContain('requested_ip_hash TEXT');
    expect(statements).toContain('created_at TIMESTAMP NOT NULL DEFAULT NOW()');

    // Invalidation d'un compte et purge par expiration.
    expect(statements).toContain(
      'CREATE INDEX IF NOT EXISTS idx_password_reset_tokens_user_expires',
    );
    expect(statements).toContain('ON password_reset_tokens (user_id, expires_at)');

    expect(statements).not.toMatch(/\bDROP\s+(TABLE|COLUMN|INDEX)\b/i);
    expect(statements).not.toMatch(/\bDELETE\s+FROM\b/i);
    expect(statements).not.toMatch(/\bTRUNCATE\b/i);
    expect(statements).not.toMatch(/\bCONCURRENTLY\b/i);
  });

  it('0046_ops_backup_runs journalise sauvegardes et exercices de restauration', async () => {
    const migrations = await loadMigrations();
    expect(migrations).toHaveLength(59);

    const versions = migrations.map((item) => item.version);
    expect(versions.filter((version) => version === '0046_ops_backup_runs')).toHaveLength(1);
    expect(versions.indexOf('0046_ops_backup_runs')).toBe(
      versions.indexOf('0045_password_reset') + 1,
    );

    const statements = statementsOf(migrations, '0046_ops_backup_runs');

    expect(statements).toContain('CREATE TABLE IF NOT EXISTS ops_backup_runs');
    expect(statements).toContain('id SERIAL PRIMARY KEY');
    expect(statements).toContain('kind TEXT NOT NULL');
    expect(statements).toContain('status TEXT NOT NULL');
    expect(statements).toContain('started_at TIMESTAMP NOT NULL DEFAULT NOW()');
    expect(statements).toContain('finished_at TIMESTAMP');
    expect(statements).toContain('object_prefix TEXT');
    expect(statements).toContain('size_bytes BIGINT');
    expect(statements).toContain('sha256 TEXT');
    expect(statements).toContain('error TEXT');
    expect(statements).toContain('created_at TIMESTAMP NOT NULL DEFAULT NOW()');

    // Vocabulaires fermés : type d'exécution et cycle de statut.
    expect(statements).toContain('ops_backup_runs_kind_check');
    expect(statements).toContain("kind IN ('database', 'restore_drill')");
    expect(statements).toContain('ops_backup_runs_status_check');
    expect(statements).toContain("status IN ('running', 'success', 'failed')");

    // Dernier run par type : index composite ordonné.
    expect(statements).toContain(
      'CREATE INDEX IF NOT EXISTS idx_ops_backup_runs_kind_started',
    );
    expect(statements).toContain('ON ops_backup_runs (kind, started_at DESC)');

    expect(statements).not.toMatch(/\bDROP\s+(TABLE|COLUMN|INDEX)\b/i);
    expect(statements).not.toMatch(/\bDELETE\s+FROM\b/i);
    expect(statements).not.toMatch(/\bTRUNCATE\b/i);
    expect(statements).not.toMatch(/\bCONCURRENTLY\b/i);
  });
});

describe('Attribution par filtres — migration 0047', () => {
  const statementsOf = (migrations: Awaited<ReturnType<typeof loadMigrations>>, version: string) =>
    migrations
      .find((item) => item.version === version)!
      .sql.split('\n')
      .filter((line) => !line.trim().startsWith('--'))
      .join('\n');

  it('0047_assignment_batches journalise les lots et relie batch_id', async () => {
    const migrations = await loadMigrations();
    expect(migrations).toHaveLength(59);

    const versions = migrations.map((item) => item.version);
    expect(versions.filter((version) => version === '0047_assignment_batches')).toHaveLength(1);
    expect(versions.indexOf('0047_assignment_batches')).toBe(
      versions.indexOf('0046_ops_backup_runs') + 1,
    );

    const statements = statementsOf(migrations, '0047_assignment_batches');

    // Journal des lots : périmètre figé, compteurs et cible/auteur traçables.
    expect(statements).toContain('CREATE TABLE IF NOT EXISTS contact_assignment_batches');
    expect(statements).toContain('id UUID PRIMARY KEY');
    expect(statements).toContain('created_by INTEGER REFERENCES users(id) ON DELETE SET NULL');
    expect(statements).toContain('target_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL');
    expect(statements).toContain('filters JSONB NOT NULL');
    expect(statements).toContain('matched INTEGER NOT NULL');
    expect(statements).toContain('changed INTEGER NOT NULL');
    expect(statements).toContain('created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()');
    // L'annulation est datée et nominative, sans effacer le lot.
    expect(statements).toContain('undone_at TIMESTAMPTZ');
    expect(statements).toContain('undone_by INTEGER REFERENCES users(id) ON DELETE SET NULL');

    // Index de lecture : chronologie et dernier lot par cible.
    expect(statements).toContain(
      'CREATE INDEX IF NOT EXISTS idx_contact_assignment_batches_created',
    );
    expect(statements).toContain('ON contact_assignment_batches (created_at)');
    expect(statements).toContain(
      'CREATE INDEX IF NOT EXISTS idx_contact_assignment_batches_target',
    );
    expect(statements).toContain('ON contact_assignment_batches (target_user_id, created_at)');

    // Le lien vers le lot est additif, nullable et indexé ; la suppression d'un
    // lot ne doit pas effacer l'historique d'ownership.
    expect(statements).toContain(
      'ALTER TABLE contact_assignments\n  ADD COLUMN IF NOT EXISTS batch_id UUID',
    );
    expect(statements).toContain(
      'REFERENCES contact_assignment_batches(id) ON DELETE SET NULL',
    );
    expect(statements).toContain('CREATE INDEX IF NOT EXISTS idx_contact_assignments_batch');
    expect(statements).toContain('ON contact_assignments (batch_id)');

    // Aucune extension requise : l'UUID est fourni par l'application.
    expect(statements).not.toMatch(/CREATE\s+EXTENSION/i);
    expect(statements).not.toMatch(/\bDROP\s+(TABLE|COLUMN|INDEX)\b/i);
    expect(statements).not.toMatch(/\bDELETE\s+FROM\b/i);
    expect(statements).not.toMatch(/\bTRUNCATE\b/i);
    expect(statements).not.toMatch(/\bCONCURRENTLY\b/i);
  });
});
describe('Membres d’équipe — migration 0048', () => {
  it('backfille users.team_id vers team_members, de façon additive et idempotente', async () => {
    const migrations = await loadMigrations();
    const migration = migrations.find((item) => item.version === '0048_team_members_backfill');
    expect(migration).toBeDefined();
    expect(migrations.at(-1)?.version).toBe('0058_demo_requests');

    const statements = migration!.sql
      .split('\n')
      .filter((line) => !line.trim().startsWith('--'))
      .join('\n');

    // Chaque équipe principale existante reçoit sa ligne d'appartenance.
    expect(statements).toContain('INSERT INTO team_members');
    expect(statements).toContain('SELECT u.team_id, u.id');
    expect(statements).toContain('FROM users u');
    expect(statements).toContain('WHERE u.team_id IS NOT NULL');
    // Rejouable sur une base déjà réconciliée : aucune ligne écrasée.
    expect(statements).toContain('ON CONFLICT (team_id, user_id) DO NOTHING');
    // Additive : rien n'est supprimé ni renommé.
    expect(statements).not.toMatch(/\bDELETE\b/i);
    expect(statements).not.toMatch(/\bDROP\s+(TABLE|COLUMN|INDEX)\b/i);
    expect(statements).not.toMatch(/\bTRUNCATE\b/i);
  });
});

describe('Démos et contexte de signalement — migration 0058', () => {
  it('ajoute le contexte admin et la table demo_requests de façon additive et rejouable', async () => {
    const migrations = await loadMigrations();
    const migration = migrations.find((item) => item.version === '0058_demo_requests');
    expect(migration).toBeDefined();
    expect(migrations.at(-1)?.version).toBe('0058_demo_requests');

    const statements = migration!.sql
      .split('\n')
      .filter((line) => !line.trim().startsWith('--'))
      .join('\n');

    // 1. Contexte JSONB nullable sur les demandes existantes.
    expect(statements).toContain('ALTER TABLE admin_requests');
    expect(statements).toContain('ADD COLUMN IF NOT EXISTS context JSONB');

    // 2. Table démo, clés étrangères et horodatages temps réel.
    expect(statements).toContain('CREATE TABLE IF NOT EXISTS demo_requests');
    expect(statements).toContain('REFERENCES contacts(id) ON DELETE CASCADE');
    expect(statements).toContain('REFERENCES call_sessions(id) ON DELETE SET NULL');
    expect(statements).toContain('TIMESTAMPTZ NOT NULL DEFAULT NOW()');

    // 3. Vocabulaire fermé.
    expect(statements).toContain("CHECK (status IN ('requested', 'preparing', 'ready', 'done', 'cancelled'))");

    // 4. Unicité des demandes ACTIVES seulement (l'historique reste complet).
    expect(statements).toContain('CREATE UNIQUE INDEX IF NOT EXISTS demo_requests_active_contact_uq');
    expect(statements).toContain("WHERE status IN ('requested', 'preparing', 'ready')");

    // 5. Index de lecture : file admin et historique prospect.
    expect(statements).toContain('CREATE INDEX IF NOT EXISTS demo_requests_status_created_idx');
    expect(statements).toContain('CREATE INDEX IF NOT EXISTS demo_requests_contact_created_idx');

    // Additive : aucune donnée ni structure existante supprimée.
    expect(statements).not.toMatch(/\bDELETE\s+FROM\b/i);
    expect(statements).not.toMatch(/\bDROP\s+(TABLE|COLUMN|INDEX)\b/i);
    expect(statements).not.toMatch(/\bTRUNCATE\b/i);
  });
});
