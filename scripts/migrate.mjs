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
 * SÉCURITÉ : le script refuse toute base distante (hôte ≠ localhost) sauf si
 * MIGRATE_ALLOW_REMOTE=1 ou --allow-remote est fourni. Cela évite qu'un poste
 * de dev contenant une DATABASE_URL de production ne migre la prod par
 * accident. Aucun .env n'est chargé automatiquement : exportez DATABASE_URL.
 *
 * Compatible avec le runner embarqué (server/db/migrations/runner.ts) grâce à
 * tsx, résolu via le script npm `migrate` (tsx scripts/migrate.mjs).
 */
import { Pool } from 'pg';
import {
  DEFAULT_MIGRATIONS_DIR,
  migrationStatus,
  runMigrations,
} from '../server/db/migrations/runner.js';

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '0.0.0.0', '']);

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
  DATABASE_URL            Connexion PostgreSQL. Obligatoire, aucun .env chargé.
  MIGRATE_ALLOW_REMOTE    =1 pour autoriser une base distante sans le flag.
`);
}

function parseArgs(argv) {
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

function redactUrl(raw) {
  try {
    const url = new URL(raw);
    if (url.password) url.password = '***';
    return url.toString();
  } catch {
    return '<url invalide>';
  }
}

function assertSafeTarget(raw, allowRemote) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    console.error('DATABASE_URL invalide.');
    process.exit(2);
  }
  if (!['postgres:', 'postgresql:'].includes(url.protocol)) {
    console.error(`Protocole non supporté : ${url.protocol} (attendu postgres:// ou postgresql://).`);
    process.exit(2);
  }
  const host = url.hostname;
  const allowed = allowRemote || process.env.MIGRATE_ALLOW_REMOTE === '1';
  if (!LOCAL_HOSTS.has(host) && !allowed) {
    console.error(
      [
        '',
        `REFUS : la cible n'est pas locale (hôte « ${host} »).`,
        "Ce garde-fou empêche de migrer une base de production depuis un poste de dev.",
        "Pour une base distante volontaire : MIGRATE_ALLOW_REMOTE=1 npm run migrate",
        'ou npm run migrate -- --allow-remote.',
        '',
      ].join('\n'),
    );
    process.exit(2);
  }
  return url;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    usage();
    return 0;
  }

  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    console.error('DATABASE_URL absente. Exportez-la (aucun .env n\'est chargé automatiquement).');
    return 2;
  }
  const url = assertSafeTarget(connectionString, options.allowRemote);
  console.log(`Cible : ${url.host}${url.pathname} (${redactUrl(connectionString)})`);

  const pool = new Pool({ connectionString, max: 1 });
  const client = await pool.connect();
  // Une seule session pour tout le run : BEGIN/DDL/COMMIT et le verrou
  // consultatif doivent rester sur la même connexion.
  const db = {
    query: (sql, params) => client.query(sql, params === undefined ? undefined : [...params]),
  };

  try {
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
    client.release();
    await pool.end();
  }
}

main()
  .then((code) => {
    process.exitCode = code ?? 0;
  })
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
