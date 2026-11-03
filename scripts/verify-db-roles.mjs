#!/usr/bin/env node
/**
 * Vérifie, depuis la connexion APPLICATIVE, que le durcissement PostgreSQL est
 * réellement en place — et pas seulement que les GRANT ont été exécutés.
 *
 *   DATABASE_URL=postgresql://crm_app:…@…/crm \
 *   MIGRATION_DATABASE_URL=postgresql://crm_migrator:…@…/crm \
 *   node scripts/verify-db-roles.mjs
 *
 * Contrôles (aucun n'écrit de donnée durable) :
 *   - le rôle courant est bien crm_app, non superuser, sans CREATEDB,
 *     CREATEROLE ni BYPASSRLS ;
 *   - CREATE sur le schéma public est refusé ;
 *   - SELECT/INSERT/UPDATE/DELETE sont accordés sur toutes les tables
 *     applicatives, USAGE/SELECT sur toutes les séquences ; TRUNCATE est
 *     refusé ;
 *   - schema_migrations est en lecture seule pour crm_app ;
 *   - les objets de public appartiennent à crm_migrator ;
 *   - crm_app n'est pas membre de crm_migrator (sinon il hériterait du DDL) ;
 *   - aucune migration n'est en attente (fichier .sql sans ligne appliquée) ;
 *   - deux sondes négatives, toujours annulées par ROLLBACK :
 *       CREATE TABLE et TRUNCATE doivent échouer avec SQLSTATE 42501.
 *
 * `MIGRATION_DATABASE_URL` est optionnel : quand il est fourni, le script
 * vérifie aussi que le rôle de migration n'est pas superuser et possède CREATE
 * sur public. Il est recommandé de le fournir lors du cutover.
 *
 * Aucun DSN, mot de passe ou contenu de ligne n'est affiché. Le code de sortie
 * est 1 dès qu'un contrôle échoue.
 */
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import pg from 'pg';
import {
  APP_ROLE,
  MIGRATOR_ROLE,
  redactSecrets,
  redactUrl,
} from './db-roles.mjs';

const { Client } = pg;

const DEFAULT_MIGRATIONS_DIR = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  'server',
  'db',
  'migrations',
);

function check(name, ok, detail) {
  return { name, ok: Boolean(ok), detail };
}

/** Noms de migrations présentes sur disque, triés comme le runner. */
export async function loadMigrationVersions(dir = DEFAULT_MIGRATIONS_DIR) {
  const entries = await readdir(dir, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.sql'))
    .map((entry) => entry.name.replace(/\.sql$/, ''))
    .sort((a, b) => a.localeCompare(b, 'en'));
}

/**
 * Compare les fichiers aux lignes de schema_migrations.
 * `extra` signale un historique qui référence un fichier disparu : le runner
 * refuserait de démarrer, ce n'est pas un simple « pending ».
 */
export function computePending(fileVersions, appliedVersions) {
  const files = new Set(fileVersions);
  const applied = new Set(appliedVersions);
  return {
    pending: fileVersions.filter((version) => !applied.has(version)),
    extra: appliedVersions.filter((version) => !files.has(version)),
  };
}

/** Contrôles du rôle applicatif, à partir d'un instantané SQL. */
export function evaluateApplicationRole({
  expectedRole = APP_ROLE,
  actualRole,
  rolsuper,
  rolcreatedb,
  rolcreaterole,
  rolbypassrls,
  canConnect,
  canCreateSchema,
  isMigratorMember,
}) {
  return [
    check(`current_user = ${expectedRole}`, actualRole === expectedRole, `current_user=${actualRole}`),
    check('rolsuper = false', rolsuper === false, `rolsuper=${rolsuper}`),
    check('rolcreatedb = false', rolcreatedb === false, `rolcreatedb=${rolcreatedb}`),
    check('rolcreaterole = false', rolcreaterole === false, `rolcreaterole=${rolcreaterole}`),
    check('rolbypassrls = false', rolbypassrls === false, `rolbypassrls=${rolbypassrls}`),
    check('CONNECT sur la base', canConnect === true, `CONNECT=${canConnect}`),
    check('CREATE sur public refusé', canCreateSchema === false, `CREATE=${canCreateSchema}`),
    check(`non membre de ${MIGRATOR_ROLE}`, isMigratorMember === false, `MEMBER=${isMigratorMember}`),
  ];
}

/**
 * DML table par table.
 *
 * Toutes les tables applicatives doivent être lisibles et modifiables ;
 * schema_migrations fait exception (SELECT seulement). TRUNCATE reste interdit
 * partout, y compris sur le journal de migrations.
 */
export function evaluateCatalogPrivileges({
  tables,
  sequences,
  migrationsTable = 'schema_migrations',
}) {
  const checks = [];
  const missingDml = [];
  const truncatable = [];
  const badMigrationsTable = [];

  for (const table of tables) {
    const isMigrations = table.relname === migrationsTable;
    if (isMigrations) {
      if (!table.can_select || table.can_insert || table.can_update || table.can_delete) {
        badMigrationsTable.push(table.relname);
      }
    } else if (
      !table.can_select ||
      !table.can_insert ||
      !table.can_update ||
      !table.can_delete
    ) {
      missingDml.push(table.relname);
    }
    if (table.can_truncate) truncatable.push(table.relname);
  }

  const missingSequences = sequences
    .filter((sequence) => !sequence.can_usage || !sequence.can_select)
    .map((sequence) => sequence.relname);

  checks.push(
    check('catalogue applicatif non vide', tables.length > 0, `${tables.length} table(s)`),
    check(
      'SELECT/INSERT/UPDATE/DELETE sur toutes les tables applicatives',
      missingDml.length === 0,
      missingDml.length === 0 ? `${tables.length} table(s)` : `manquant : ${missingDml.slice(0, 10).join(', ')}`,
    ),
    check(
      'TRUNCATE refusé sur toutes les tables',
      truncatable.length === 0,
      truncatable.length === 0 ? `${tables.length} table(s)` : `accordé sur : ${truncatable.slice(0, 10).join(', ')}`,
    ),
    check(
      'schema_migrations en lecture seule',
      badMigrationsTable.length === 0,
      badMigrationsTable.length === 0 ? 'SELECT seulement' : 'DML accordé',
    ),
    check(
      'USAGE/SELECT sur toutes les séquences',
      missingSequences.length === 0,
      missingSequences.length === 0
        ? `${sequences.length} séquence(s)`
        : `manquant : ${missingSequences.slice(0, 10).join(', ')}`,
    ),
  );
  return checks;
}

/** Tous les objets de public doivent appartenir au rôle de migration. */
export function evaluateOwnership({ objects, migratorRole = MIGRATOR_ROLE }) {
  const offenders = objects.filter((object) => object.owner !== migratorRole);
  return [
    check(
      `objets de public appartenant à ${migratorRole}`,
      offenders.length === 0,
      offenders.length === 0
        ? `${objects.length} objet(s)`
        : `mauvais propriétaire : ${offenders
            .slice(0, 10)
            .map((object) => `${object.relname} (${object.owner})`)
            .join(', ')}`,
    ),
  ];
}

/** Sondes négatives : un échec avec 42501 est le résultat ATTENDU. */
export function evaluateNegativeProbe({ name, succeeded, code }) {
  if (succeeded) {
    return check(`${name} refusé`, false, 'a réussi (annulé par ROLLBACK)');
  }
  return check(
    `${name} refusé`,
    code === '42501',
    code === '42501' ? 'SQLSTATE 42501' : `SQLSTATE ${code ?? 'inconnu'} — pas un refus de privilège`,
  );
}

/** Contrôles du rôle de migration (optionnels). */
export function evaluateMigratorRole({
  expectedRole = MIGRATOR_ROLE,
  actualRole,
  rolsuper,
  canCreateSchema,
  canConnect,
}) {
  return [
    check(`current_user = ${expectedRole}`, actualRole === expectedRole, `current_user=${actualRole}`),
    check('rolsuper = false', rolsuper === false, `rolsuper=${rolsuper}`),
    check('CREATE sur public accordé', canCreateSchema === true, `CREATE=${canCreateSchema}`),
    check('CONNECT sur la base', canConnect === true, `CONNECT=${canConnect}`),
  ];
}

function printChecks(title, checks) {
  console.log(`\n${title}`);
  for (const result of checks) {
    console.log(`  ${result.ok ? 'OK ' : 'KO '}  ${result.name}${result.detail ? ` — ${result.detail}` : ''}`);
  }
}

function usage() {
  console.log(`Vérification des rôles PostgreSQL du CRM

Usage:
  DATABASE_URL=postgresql://crm_app:…@…/crm \\
  [MIGRATION_DATABASE_URL=postgresql://crm_migrator:…@…/crm] \\
    node scripts/verify-db-roles.mjs

Contrôles : rôle applicatif, absence de superuser/CREATE, DML complet,
lecture seule de schema_migrations, propriété des objets, migrations en
attente et deux sondes DDL/TRUNCATE annulées par ROLLBACK.
`);
}

async function connect(url) {
  const client = new Client({ connectionString: url });
  await client.connect();
  return client;
}

async function probeCreateTable(client) {
  const table = `crm_app_ddl_probe_${Date.now()}`;
  await client.query('BEGIN');
  try {
    await client.query(`CREATE TABLE public.${table} (id INTEGER)`);
    return { name: 'CREATE TABLE', succeeded: true };
  } catch (error) {
    return { name: 'CREATE TABLE', succeeded: false, code: error?.code };
  } finally {
    // Annule la table dans TOUS les cas : un refus laisse la transaction
    // avortée, un succès inattendu ne doit pas laisser d'objet derrière lui.
    await client.query('ROLLBACK').catch(() => {});
  }
}

async function probeTruncate(client) {
  await client.query('BEGIN');
  try {
    await client.query('TRUNCATE TABLE public.schema_migrations');
    return { name: 'TRUNCATE', succeeded: true };
  } catch (error) {
    return { name: 'TRUNCATE', succeeded: false, code: error?.code };
  } finally {
    await client.query('ROLLBACK').catch(() => {});
  }
}

export async function runVerification(env = process.env) {
  const url = env.DATABASE_URL?.trim();
  if (!url) {
    console.error('DATABASE_URL absente : la vérification se fait avec le rôle applicatif.');
    return 2;
  }

  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    console.error('DATABASE_URL invalide.');
    return 2;
  }
  if (!['postgres:', 'postgresql:'].includes(parsed.protocol)) {
    console.error(`Protocole non supporté : ${parsed.protocol} (attendu postgres://).`);
    return 2;
  }

  const secrets = [env.CRM_APP_PASSWORD, env.CRM_MIGRATOR_PASSWORD].filter(Boolean);
  let app;
  try {
    app = await connect(url);
    const identity = await app.query(
      `SELECT current_user AS role,
              r.rolsuper,
              r.rolcreatedb,
              r.rolcreaterole,
              r.rolbypassrls,
              current_database() AS database,
              has_database_privilege(current_user, current_database(), 'CONNECT') AS can_connect,
              has_schema_privilege(current_user, 'public', 'CREATE') AS can_create_schema,
              pg_has_role(current_user, $1::name, 'MEMBER') AS is_migrator_member
         FROM pg_roles r
        WHERE r.rolname = current_user`,
      [MIGRATOR_ROLE],
    );
    const row = identity.rows[0];
    if (!row) throw new Error('Rôle courant introuvable dans pg_roles.');

    const tables = await app.query(
      `SELECT c.relname,
              has_table_privilege(current_user, c.oid, 'SELECT') AS can_select,
              has_table_privilege(current_user, c.oid, 'INSERT') AS can_insert,
              has_table_privilege(current_user, c.oid, 'UPDATE') AS can_update,
              has_table_privilege(current_user, c.oid, 'DELETE') AS can_delete,
              has_table_privilege(current_user, c.oid, 'TRUNCATE') AS can_truncate
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public'
          AND c.relkind IN ('r', 'p')
        ORDER BY c.relname`,
    );

    const sequences = await app.query(
      `SELECT c.relname,
              has_sequence_privilege(current_user, c.oid, 'USAGE') AS can_usage,
              has_sequence_privilege(current_user, c.oid, 'SELECT') AS can_select
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public'
          AND c.relkind = 'S'
        ORDER BY c.relname`,
    );

    const objects = await app.query(
      `SELECT c.relname, c.relkind, pg_get_userbyid(c.relowner) AS owner
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public'
          AND c.relkind IN ('r', 'p', 'S', 'v', 'm', 'f')
        ORDER BY c.relname`,
    );

    const schemaOwner = await app.query(
      `SELECT pg_get_userbyid(n.nspowner) AS owner
         FROM pg_namespace n
        WHERE n.nspname = 'public'`,
    );

    let fileVersions = [];
    const migrationChecks = [];
    try {
      fileVersions = await loadMigrationVersions();
      const applied = await app.query('SELECT version FROM schema_migrations ORDER BY version');
      const { pending, extra } = computePending(
        fileVersions,
        applied.rows.map((item) => item.version),
      );
      migrationChecks.push(
        check(
          'aucune migration en attente',
          pending.length === 0,
          pending.length === 0 ? `${fileVersions.length} appliquée(s)` : `en attente : ${pending.slice(0, 10).join(', ')}`,
        ),
        check(
          'aucune migration appliquée sans fichier',
          extra.length === 0,
          extra.length === 0 ? 'historique cohérent' : `orphelines : ${extra.slice(0, 10).join(', ')}`,
        ),
      );
    } catch (error) {
      migrationChecks.push(
        check(
          'état des migrations lisible',
          false,
          redactSecrets(error, secrets),
        ),
      );
    }

    const createProbe = await probeCreateTable(app);
    const truncateProbe = await probeTruncate(app);

    const appChecks = [
      ...evaluateApplicationRole({
        actualRole: row.role,
        rolsuper: row.rolsuper,
        rolcreatedb: row.rolcreatedb,
        rolcreaterole: row.rolcreaterole,
        rolbypassrls: row.rolbypassrls,
        canConnect: row.can_connect,
        canCreateSchema: row.can_create_schema,
        isMigratorMember: row.is_migrator_member,
      }),
      ...evaluateCatalogPrivileges({
        tables: tables.rows,
        sequences: sequences.rows,
      }),
      ...evaluateOwnership({ objects: objects.rows }),
      ...migrationChecks,
      evaluateNegativeProbe(createProbe),
      evaluateNegativeProbe(truncateProbe),
    ];

    const schemaOwnerName = schemaOwner.rows[0]?.owner;
    console.log('Vérification des rôles PostgreSQL');
    console.log(`Cible : ${parsed.host}${parsed.pathname} (${redactUrl(url)})`);
    console.log(`Base : ${row.database}`);
    printChecks(`Rôle applicatif (${row.role})`, appChecks);
    if (schemaOwnerName !== MIGRATOR_ROLE) {
      console.log(
        `\nATTENTION  propriétaire de public : ${schemaOwnerName} (CREATE explicite accordé à ${MIGRATOR_ROLE})`,
      );
    }

    let migratorChecks = [];
    const migrationUrl = env.MIGRATION_DATABASE_URL?.trim();
    if (migrationUrl) {
      let migrator;
      try {
        migrator = await connect(migrationUrl);
        const identityMigrator = await migrator.query(
          `SELECT current_user AS role,
                  r.rolsuper,
                  has_database_privilege(current_user, current_database(), 'CONNECT') AS can_connect,
                  has_schema_privilege(current_user, 'public', 'CREATE') AS can_create_schema
             FROM pg_roles r
            WHERE r.rolname = current_user`,
        );
        const migratorRow = identityMigrator.rows[0];
        migratorChecks = evaluateMigratorRole({
          actualRole: migratorRow?.role,
          rolsuper: migratorRow?.rolsuper,
          canConnect: migratorRow?.can_connect,
          canCreateSchema: migratorRow?.can_create_schema,
        });
        printChecks(`Rôle de migration (${migratorRow?.role ?? 'inconnu'})`, migratorChecks);
      } catch (error) {
        migratorChecks = [
          check('connexion avec MIGRATION_DATABASE_URL', false, redactSecrets(error, secrets)),
        ];
        printChecks('Rôle de migration', migratorChecks);
      } finally {
        if (migrator) await migrator.end();
      }
    } else {
      console.log('\nSKIP  MIGRATION_DATABASE_URL absente : contrôle du rôle de migration non exécuté.');
    }

    const allChecks = [...appChecks, ...migratorChecks];
    const failures = allChecks.filter((result) => !result.ok);
    console.log(
      `\nRésultat : ${allChecks.length - failures.length} OK, ${failures.length} KO` +
        `${migrationUrl ? '' : ', rôle de migration non vérifié'}`,
    );
    return failures.length === 0 ? 0 : 1;
  } catch (error) {
    console.error(`FATAL: ${redactSecrets(error, secrets)}`);
    return 1;
  } finally {
    if (app) await app.end();
  }
}

const isDirectRun =
  Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isDirectRun) {
  if (process.argv.slice(2).includes('--help') || process.argv.slice(2).includes('-h')) {
    usage();
    process.exitCode = 0;
  } else {
    runVerification()
      .then((code) => {
        process.exitCode = code ?? 0;
      })
      .catch((error) => {
        console.error(`FATAL: ${redactSecrets(error)}`);
        process.exitCode = 1;
      });
  }
}
