#!/usr/bin/env node
/**
 * CLI de migrations versionnées du CRM.
 *
 * Usage :
 *   npm run migrate                 # applique les migrations en attente
 *   npm run migrate:status          # état applied/pending
 *   npm run migrate:baseline        # marque 0000 comme appliquée SANS l'exécuter
 *   npm run migrate -- --dry-run    # liste les migrations sans rien écrire
 *   npm run migrate -- --baseline 0000_baseline
 *
 * RÔLES : `MIGRATION_DATABASE_URL` (rôle `crm_migrator`, propriétaire du
 * schéma) est prioritaire ; `DATABASE_URL` ne sert que de repli pour les
 * environnements de développement à URL unique. En production, `DATABASE_URL`
 * pointe vers `crm_app` (DML seulement) : un repli accidentel échoue donc avec
 * « permission denied », jamais en silence.
 *
 * SÉCURITÉ : le script refuse toute base distante (hôte ≠ localhost) sauf si
 * MIGRATE_ALLOW_REMOTE=1 ou --allow-remote est fourni. Cela évite qu'un poste
 * de dev contenant une URL de production ne migre la prod par accident. Aucun
 * .env n'est chargé automatiquement : exportez l'URL explicitement.
 *
 * Compatible avec le runner embarqué (server/db/migrations/runner.ts) grâce à
 * tsx, résolu via le script npm `migrate` (tsx scripts/migrate.mjs).
 */
import { pathToFileURL } from 'node:url';
import { Pool } from 'pg';
import {
  DEFAULT_MIGRATIONS_DIR,
  migrationStatus,
  runMigrations,
} from '../server/db/migrations/runner.js';

export const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '0.0.0.0', '']);

function usage() {
  console.log(`Migrations CRM

Usage:
  npm run migrate [-- --dry-run] [--dir <chemin>] [--allow-remote]
  npm run migrate:status
  npm run migrate:baseline [-- --baseline <version>]

Options:
  --status                Affiche l'état des migrations et quitte.
  --dry-run               Liste les migrations en attente sans rien appliquer.
  --baseline [version]    Marque la version (défaut : 0000) comme appliquée
                          sans exécuter son SQL — pour une base déjà conforme.
  --dir <chemin>          Répertoire des migrations (défaut : server/db/migrations).
  --allow-remote          Autorise une base non locale (déconseillé).
  --help                  Affiche cette aide.

Variables:
  MIGRATION_DATABASE_URL  Connexion du rôle DDL (crm_migrator). Prioritaire.
  DATABASE_URL            Repli (dev uniquement). Aucun .env n'est chargé.
  MIGRATE_ALLOW_REMOTE    =1 pour autoriser une base distante sans le flag.
`);
}

export function parseArgs(argv) {
  const options = {
    status: false,
    dryRun: false,
    baseline: false,
    baselineThrough: undefined,
    dir: DEFAULT_MIGRATIONS_DIR,
    allowRemote: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--status') options.status = true;
    else if (arg === '--dry-run') options.dryRun = true;
    else if (arg === '--baseline') {
      options.baseline = true;
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) {
        options.baselineThrough = next;
        i += 1;
      }
    } else if (arg === '--dir') {
      options.dir = argv[i + 1];
      i += 1;
    } else if (arg === '--allow-remote') options.allowRemote = true;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else {
      console.error(`Option inconnue : ${arg}`);
      usage();
      process.exit(2);
    }
  }
  return options;
}

export function redactUrl(raw) {
  try {
    const url = new URL(raw);
    if (url.password) url.password = '***';
    return url.toString();
  } catch {
    return '<url invalide>';
  }
}

/**
 * Choisit l'URL de migration, sans jamais exposer de secret.
 *
 * Priorité à `MIGRATION_DATABASE_URL` : une chaîne vide ou blanche est traitée
 * comme absente, pour qu'une variable de plateforme mal renseignée ne fasse
 * pas retomber silencieusement sur le rôle applicatif. Retourne `null` quand
 * aucune URL n'est disponible ; l'appelant décide du message et du code 2.
 */
export function resolveMigrationUrl(env = process.env) {
  const migration = env.MIGRATION_DATABASE_URL?.trim();
  if (migration) {
    return { connectionString: migration, source: 'MIGRATION_DATABASE_URL' };
  }
  const fallback = env.DATABASE_URL?.trim();
  if (fallback) {
    return { connectionString: fallback, source: 'DATABASE_URL' };
  }
  return null;
}

export function assertSafeTarget(raw, allowRemote, env = process.env) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('URL de migration invalide.');
  }
  if (!['postgres:', 'postgresql:'].includes(url.protocol)) {
    throw new Error(`Protocole non supporté : ${url.protocol} (attendu postgres:// ou postgresql://).`);
  }
  const host = url.hostname;
  const allowed = allowRemote || env.MIGRATE_ALLOW_REMOTE === '1';
  if (!LOCAL_HOSTS.has(host) && !allowed) {
    throw new Error(
      [
        '',
        `REFUS : la cible n'est pas locale (hôte « ${host} »).`,
        'Ce garde-fou empêche de migrer une base de production depuis un poste de dev.',
        'Pour une base distante volontaire : MIGRATE_ALLOW_REMOTE=1 npm run migrate',
        'ou npm run migrate -- --allow-remote.',
        '',
      ].join('\n'),
    );
  }
  return url;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    usage();
    return 0;
  }

  const resolved = resolveMigrationUrl();
  if (!resolved) {
    console.error(
      'MIGRATION_DATABASE_URL (ou, en dev, DATABASE_URL) absente. ' +
        'Exportez-la : aucun .env n\'est chargé automatiquement.',
    );
    return 2;
  }
  const { connectionString, source } = resolved;

  let url;
  try {
    url = assertSafeTarget(connectionString, options.allowRemote);
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    return 2;
  }
  console.log(`Cible : ${url.host}${url.pathname} (${redactUrl(connectionString)})`);
  console.log(`URL de migration : ${source}`);
  if (source === 'DATABASE_URL') {
    console.warn(
      'MIGRATION_DATABASE_URL absente : repli sur DATABASE_URL. ' +
        'En production, ce rôle doit être crm_app et le DDL échouera (comportement voulu).',
    );
  }

  const pool = new Pool({ connectionString, max: 1 });
  let client;
  try {
    client = await pool.connect();
    // Une seule session pour tout le run : BEGIN/DDL/COMMIT et le verrou
    // consultatif doivent rester sur la même connexion.
    const db = {
      query: (sql, params) => client.query(sql, params === undefined ? undefined : [...params]),
    };
    const identity = await client.query('SELECT current_user AS role');
    console.log(`Rôle de migration : ${identity.rows[0]?.role ?? 'inconnu'}`);

    if (options.status) {
      const rows = await migrationStatus(db, options.dir);
      const width = Math.max(...rows.map((row) => row.version.length), 7);
      for (const row of rows) {
        console.log(`${row.version.padEnd(width)}  ${row.state.padEnd(8)}  ${row.appliedAt ?? ''}`);
      }
      return 0;
    }

    const result = await runMigrations(db, {
      dir: options.dir,
      dryRun: options.dryRun,
      baseline: options.baseline ? (options.baselineThrough ?? true) : false,
      logger: (message) => console.log(`  ${message}`),
    });

    if (options.dryRun) {
      console.log(
        `Dry-run : ${result.pending.length} migration(s) en attente, ${result.alreadyApplied.length} déjà appliquée(s).`,
      );
    } else {
      console.log(
        `Terminé : ${result.applied.length} appliquée(s), ${result.baselineMarked.length} baselinée(s), ${result.alreadyApplied.length} déjà à jour.`,
      );
    }
    return 0;
  } finally {
    client?.release();
    await pool.end();
  }
}

// Exécution CLI uniquement : les tests importent `resolveMigrationUrl`,
// `parseArgs` et `assertSafeTarget` sans ouvrir de connexion PostgreSQL.
const isDirectRun =
  Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectRun) {
  main()
    .then((code) => {
      process.exitCode = code ?? 0;
    })
    .catch((error) => {
      console.error(error instanceof Error ? error.message : error);
      process.exitCode = 1;
    });
}
