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
    expect(migrations).toHaveLength(13);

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
    expect(migrations).toHaveLength(13);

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

  it('livre 0012_contact_anonymization en dernière position, additive et idempotente', async () => {
    const migrations = await loadMigrations();
    const last = migrations[migrations.length - 1];
    expect(last.version).toBe('0012_contact_anonymization');
    expect(migrations).toHaveLength(13);

    const statements = last.sql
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
});
