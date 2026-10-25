import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Runner de migrations versionnées — dépendance minimale, exécutable aussi
 * bien par le script CLI que par le démarrage du serveur.
 *
 * Pourquoi pas `drizzle-kit migrate` : la base de production existe déjà et
 * doit pouvoir être « baselinée » (marquée comme à jour) sans rejouer un DDL
 * destructeur. Ce runner stocke donc un checksum par migration, refuse qu'une
 * migration déjà appliquée soit modifiée, et expose un mode `baseline`.
 */

export interface MigrationDatabase {
  query<T = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<{ rows: T[] }>;
  /** PGlite expose `exec` pour les scripts multi-statements (tests). */
  exec?(sql: string): Promise<unknown>;
}

export interface MigrationFile {
  /** Identifiant stable = nom de fichier sans `.sql` (ex. `0000_baseline`). */
  version: string;
  filename: string;
  path: string;
  sql: string;
  checksum: string;
}

export interface AppliedMigration {
  version: string;
  checksum: string;
  applied_at: string;
  baseline: boolean;
}

export interface RunMigrationsOptions {
  dir?: string;
  /**
   * Marque comme appliquées toutes les migrations jusqu'à celle-ci incluse.
   * `true` = la première migration (la baseline historique).
   */
  baseline?: boolean | string;
  dryRun?: boolean;
  /** Autorise un checksum différent pour une migration déjà appliquée. */
  allowChecksumDrift?: boolean;
  /** Verrou consultatif PostgreSQL (désactivable pour PGlite). */
  lock?: boolean;
  logger?: (message: string) => void;
}

export interface RunMigrationsResult {
  applied: string[];
  alreadyApplied: string[];
  baselineMarked: string[];
  pending: string[];
}

export const MIGRATIONS_TABLE = 'schema_migrations';
export const DEFAULT_MIGRATIONS_DIR = fileURLToPath(new URL('.', import.meta.url));
const ADVISORY_LOCK_KEY = 0x43524d01; // "CRM" + 1

export class MigrationChecksumError extends Error {
  constructor(
    public readonly migration: MigrationFile,
    public readonly appliedChecksum: string,
  ) {
    super(
      `Checksum mismatch for ${migration.filename}: applied=${appliedChecksum} current=${migration.checksum}. ` +
        'Une migration déjà appliquée ne doit jamais être modifiée ; créez une nouvelle migration.',
    );
    this.name = 'MigrationChecksumError';
  }
}

export class MigrationExecutionError extends Error {
  constructor(
    public readonly migration: MigrationFile,
    public readonly cause: unknown,
  ) {
    const message = cause instanceof Error ? cause.message : String(cause);
    super(`Migration ${migration.filename} failed: ${message}`);
    this.name = 'MigrationExecutionError';
  }
}

/** Normalise les fins de ligne pour que le checksum soit identique mac/linux/windows. */
export function checksumSql(sql: string): string {
  return createHash('sha256').update(sql.replace(/\r\n/g, '\n')).digest('hex');
}

/** Charge les migrations `.sql` triées par nom (préfixes numériques zéro-paddés). */
export async function loadMigrations(dir = DEFAULT_MIGRATIONS_DIR): Promise<MigrationFile[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.sql'))
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b, 'en'));

  const migrations: MigrationFile[] = [];
  for (const filename of files) {
    const fullPath = path.join(dir, filename);
    const sql = await readFile(fullPath, 'utf8');
    migrations.push({
      version: filename.replace(/\.sql$/, ''),
      filename,
      path: fullPath,
      sql,
      checksum: checksumSql(sql),
    });
  }

  // Un doublon de préfixe rendrait l'ordre ambigu : on refuse avant d'écrire.
  const seen = new Set<string>();
  for (const migration of migrations) {
    if (seen.has(migration.version)) {
      throw new Error(`Duplicate migration version: ${migration.version}`);
    }
    seen.add(migration.version);
  }

  return migrations;
}

async function runSql(db: MigrationDatabase, sql: string, params?: readonly unknown[]): Promise<void> {
  if (params === undefined && db.exec) {
    await db.exec(sql);
    return;
  }
  await db.query(sql, params);
}

export async function ensureMigrationsTable(db: MigrationDatabase): Promise<void> {
  await db.query(`
    CREATE TABLE IF NOT EXISTS ${MIGRATIONS_TABLE} (
      version TEXT PRIMARY KEY,
      checksum TEXT NOT NULL,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      execution_ms INTEGER,
      baseline BOOLEAN NOT NULL DEFAULT FALSE
    )
  `);
}

export async function getAppliedMigrations(db: MigrationDatabase): Promise<AppliedMigration[]> {
  const { rows } = await db.query<AppliedMigration>(
    `SELECT version, checksum, applied_at::text AS applied_at, baseline
       FROM ${MIGRATIONS_TABLE}
      ORDER BY version`,
  );
  return rows;
}

function isUnsupportedAdvisoryLock(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const code = (error as { code?: string }).code;
  if (code === '42883' || code === '0A000') return true;
  const message = error instanceof Error ? error.message : String(error);
  return /advisory lock|not supported|does not exist/i.test(message);
}

async function acquireLock(db: MigrationDatabase, logger: (message: string) => void): Promise<boolean> {
  try {
    const { rows } = await db.query<{ locked: boolean }>(
      'SELECT pg_try_advisory_lock($1) AS locked',
      [ADVISORY_LOCK_KEY],
    );
    if (rows[0]?.locked === false) {
      throw new Error('Another migration process holds the advisory lock.');
    }
    return true;
  } catch (error) {
    if (isUnsupportedAdvisoryLock(error)) {
      logger('Advisory lock unavailable on this engine — continuing without cross-process lock.');
      return false;
    }
    throw error;
  }
}

async function releaseLock(db: MigrationDatabase): Promise<void> {
  try {
    await db.query('SELECT pg_advisory_unlock($1)', [ADVISORY_LOCK_KEY]);
  } catch {
    // Le déverrouillage est un confort : la connexion se ferme de toute façon.
  }
}

/**
 * Applique les migrations en attente, une transaction par fichier.
 *
 * Le DDL de la baseline est lui-même idempotent (`IF NOT EXISTS`), mais le
 * tracking garantit qu'il ne s'exécute qu'une fois par base.
 */
export async function runMigrations(
  db: MigrationDatabase,
  options: RunMigrationsOptions = {},
): Promise<RunMigrationsResult> {
  const logger = options.logger ?? (() => {});
  const migrations = await loadMigrations(options.dir);
  if (migrations.length === 0) {
    throw new Error(`No SQL migrations found in ${options.dir ?? DEFAULT_MIGRATIONS_DIR}`);
  }

  await ensureMigrationsTable(db);

  // Le verrou couvre la lecture de l'état, le baseline ET l'application : deux
  // instances ne doivent pas décider en même temps qu'une migration est
  // « pending », sinon la seconde rejoue un DDL déjà appliqué.
  const lock = !options.dryRun && options.lock !== false ? await acquireLock(db, logger) : false;
  try {
    let applied = await getAppliedMigrations(db);
    const byVersion = new Map(applied.map((row) => [row.version, row]));

    // Un fichier supprimé/renommé après application laisserait un historique
    // incohérent : on refuse plutôt que de laisser la base diverger en silence.
    const fileVersions = new Set(migrations.map((migration) => migration.version));
    for (const row of applied) {
      if (!fileVersions.has(row.version)) {
        throw new Error(
          `Applied migration "${row.version}" has no corresponding .sql file. ` +
            'Restaurez le fichier ou créez une migration de correction.',
        );
      }
    }

    // 1. Vérifier l'intégrité de l'historique avant toute écriture.
    for (const migration of migrations) {
      const row = byVersion.get(migration.version);
      if (row && row.checksum !== migration.checksum && !options.allowChecksumDrift) {
        throw new MigrationChecksumError(migration, row.checksum);
      }
    }

    // 2. Baseline : marquer sans exécuter (base existante déjà conforme).
    const baselineMarked: string[] = [];
    if (options.baseline) {
      const through = typeof options.baseline === 'string' ? options.baseline : migrations[0].version;
      const throughIndex = migrations.findIndex((migration) => migration.version === through);
      if (throughIndex === -1) {
        throw new Error(`Unknown baseline migration: ${through}`);
      }
      for (const migration of migrations.slice(0, throughIndex + 1)) {
        if (byVersion.has(migration.version)) continue;
        if (!options.dryRun) {
          await db.query(
            `INSERT INTO ${MIGRATIONS_TABLE} (version, checksum, baseline)
             VALUES ($1, $2, TRUE)`,
            [migration.version, migration.checksum],
          );
        }
        baselineMarked.push(migration.version);
        byVersion.set(migration.version, {
          version: migration.version,
          checksum: migration.checksum,
          applied_at: new Date().toISOString(),
          baseline: true,
        });
        logger(`baseline  ${migration.filename}`);
      }
      applied = await getAppliedMigrations(db);
    }

    const appliedVersions = new Set(applied.map((row) => row.version));
    const pending = migrations.filter((migration) => !appliedVersions.has(migration.version));

    if (options.dryRun) {
      for (const migration of pending) logger(`pending   ${migration.filename}`);
      return {
        applied: [],
        alreadyApplied: migrations.filter((migration) => appliedVersions.has(migration.version)).map((m) => m.version),
        baselineMarked,
        pending: pending.map((migration) => migration.version),
      };
    }

    const appliedNow: string[] = [];
    for (const migration of pending) {
      const startedAt = Date.now();
      try {
        await runSql(db, 'BEGIN');
        await runSql(db, migration.sql);
        const executionMs = Date.now() - startedAt;
        await db.query(
          `INSERT INTO ${MIGRATIONS_TABLE} (version, checksum, execution_ms)
           VALUES ($1, $2, $3)`,
          [migration.version, migration.checksum, executionMs],
        );
        await runSql(db, 'COMMIT');
        appliedNow.push(migration.version);
        logger(`applied   ${migration.filename} (${executionMs} ms)`);
      } catch (error) {
        try {
          await runSql(db, 'ROLLBACK');
        } catch {
          // La transaction peut déjà être avortée.
        }
        throw new MigrationExecutionError(migration, error);
      }
    }

    return {
      applied: appliedNow,
      alreadyApplied: migrations
        .filter((migration) => appliedVersions.has(migration.version))
        .map((migration) => migration.version),
      baselineMarked,
      pending: [],
    };
  } finally {
    if (lock) await releaseLock(db);
  }
}

/** Utilitaire CLI : état courant, sans rien écrire d'autre que la table de suivi. */
export async function migrationStatus(
  db: MigrationDatabase,
  dir = DEFAULT_MIGRATIONS_DIR,
): Promise<Array<{ version: string; state: 'applied' | 'pending'; checksum: string; appliedAt?: string }>> {
  const migrations = await loadMigrations(dir);
  await ensureMigrationsTable(db);
  const applied = new Map((await getAppliedMigrations(db)).map((row) => [row.version, row]));
  return migrations.map((migration) => {
    const row = applied.get(migration.version);
    return {
      version: migration.version,
      state: row ? 'applied' : 'pending',
      checksum: migration.checksum,
      appliedAt: row?.applied_at,
    };
  });
}
