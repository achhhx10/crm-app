#!/usr/bin/env node
/**
 * Exercice de restauration (restore drill) sur une base PostgreSQL jetable.
 *
 * Objectif : prouver régulièrement qu'une archive chiffrée hors site est
 * réellement restaurable, sans toucher à la production. Le workflow GitHub
 * Actions fournit un service `postgres:16` ; `DRILL_DATABASE_URL` pointe dessus.
 *
 * Enchaînement :
 *   1. garde-fou : la cible ne doit PAS être la base de production connue et son
 *      nom doit évoquer un drill/test (ou être locale) ;
 *   2. téléchargement + déchiffrement + vérification SHA-256 de chaque fichier ;
 *   3. restauration réelle (`restore()`, `--create-schema` par défaut) ;
 *   4. comparaison ligne à ligne des comptes restaurés avec le manifeste ;
 *   5. journalisation best-effort dans `ops_backup_runs` (kind=restore_drill) si
 *      une URL de production est joignable, heartbeat dédié optionnel.
 *
 * `--dry-run` (défaut tant que BACKUP_DRILL_ENABLED n'est pas activé côté
 * workflow) s'arrête après l'étape 2 : archive vérifiée, aucune restauration,
 * aucune ligne de journal.
 *
 * Usage :
 *   DRILL_DATABASE_URL=postgresql://postgres:postgres@localhost:5432/crm_drill \
 *     node scripts/restore-drill.mjs --latest --create-schema --dry-run
 *   … --latest --create-schema --yes
 *
 * Codes de sortie : 0 succès, 1 échec, 2 configuration/arguments/confirmation.
 */
import { Client } from 'pg';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { restore as defaultRestore } from './backup-postgres.mjs';
import {
  createOffsiteAws,
  describeOffsiteConfig,
  readOffsiteConfig,
  redactSecrets,
  sendHeartbeat,
} from './backup-offsite.mjs';
import { downloadArchive } from './restore-offsite.mjs';

function configSecrets(config) {
  return [config.accessKeyId, config.secretAccessKey, config.sessionToken, config.keyId].filter(Boolean);
}

/** Identifiant SQL échappé : les noms viennent du manifeste, pas d'une saisie. */
function quoteIdent(identifier) {
  return `"${String(identifier).replace(/"/g, '""')}"`;
}

function isLoopbackHost(hostname) {
  return ['localhost', '127.0.0.1', '::1', '0.0.0.0'].includes(hostname);
}

/** Options pg : SSL désactivé sur loopback, négocié ailleurs. */
export function connectionOptions(url) {
  const parsed = new URL(url);
  const local = isLoopbackHost(parsed.hostname);
  return {
    connectionString: url,
    ssl: local ? false : { rejectUnauthorized: false },
  };
}

function targetIdentity(url) {
  const parsed = new URL(url);
  const port = parsed.port || '5432';
  return `${parsed.hostname.toLowerCase()}:${port}${parsed.pathname}`;
}

/**
 * Garde-fou anti-destruction : un drill ne doit jamais viser la production.
 *
 * On compare l'identité hôte:port/base aux URLs connues, puis on exige un nom
 * de base explicite (`drill`, `test`, `restore`, `recette`) sauf sur loopback.
 */
export function assertDrillTarget(drillUrl, env = process.env) {
  let parsed;
  try {
    parsed = new URL(drillUrl);
  } catch {
    throw new Error('DRILL_DATABASE_URL est invalide.');
  }
  if (!['postgres:', 'postgresql:'].includes(parsed.protocol)) {
    throw new Error('DRILL_DATABASE_URL doit être une URL postgres:// ou postgresql://.');
  }
  const database = parsed.pathname.replace(/^\//, '');
  if (!database) throw new Error('DRILL_DATABASE_URL ne nomme aucune base.');

  const known = ['BACKUP_DATABASE_URL', 'DATABASE_PUBLIC_URL', 'DATABASE_URL', 'OPS_DATABASE_URL']
    .map((name) => env[name])
    .filter((value) => typeof value === 'string' && value.trim().length > 0);
  for (const candidate of known) {
    try {
      if (targetIdentity(candidate) === targetIdentity(drillUrl)) {
        throw new Error(
          'DRILL_DATABASE_URL pointe la même base qu’une URL de production connue : refus.',
        );
      }
    } catch (error) {
      if (error instanceof Error && error.message.includes('même base')) throw error;
      // URL connue illisible : elle ne peut pas servir de garde-fou, on ignore.
    }
  }

  const loopback = isLoopbackHost(parsed.hostname);
  if (!loopback && !/drill|restore|test|recette/i.test(database)) {
    throw new Error(
      'DRILL_DATABASE_URL distante doit nommer une base de drill/test/restore/recette : refus.',
    );
  }
  return {
    host: `${parsed.hostname}:${parsed.port || 5432}`,
    database,
  };
}

/** URL de production utilisable pour journaliser le run (jamais la base drill). */
export function resolveOpsUrl(env = process.env) {
  return env.OPS_DATABASE_URL || env.BACKUP_DATABASE_URL || env.DATABASE_PUBLIC_URL || env.DATABASE_URL || null;
}

async function startOpsRun(opsUrl, log) {
  if (!opsUrl) {
    log('  journal   : aucune URL de production, run non journalisé (normal en CI isolée)');
    return null;
  }
  try {
    const client = new Client(connectionOptions(opsUrl));
    await client.connect();
    try {
      const { rows } = await client.query(
        `INSERT INTO ops_backup_runs (kind, status) VALUES ('restore_drill', 'running') RETURNING id`,
      );
      return Number(rows[0].id);
    } finally {
      await client.end().catch(() => {});
    }
  } catch (error) {
    const message = redactSecrets(error);
    log(`  ! journalisation ops_backup_runs indisponible : ${message}`);
    return null;
  }
}

async function finishOpsRun(opsUrl, id, patch, log) {
  if (!id) return;
  if (!opsUrl) return;
  try {
    const client = new Client(connectionOptions(opsUrl));
    await client.connect();
    try {
      await client.query(
        `UPDATE ops_backup_runs
            SET status = $2, finished_at = NOW(), object_prefix = $3,
                size_bytes = $4, sha256 = $5, error = $6
          WHERE id = $1`,
        [id, patch.status, patch.objectPrefix ?? null, patch.sizeBytes ?? null, patch.sha256 ?? null, patch.error ?? null],
      );
    } finally {
      await client.end().catch(() => {});
    }
  } catch (error) {
    log(`  ! mise à jour ops_backup_runs impossible : ${redactSecrets(error)}`);
  }
}

/**
 * Compte les lignes restaurées et les compare au manifeste.
 * Retourne les écarts, sans jamais exposer de données.
 */
export async function compareRestoredCounts(drillUrl, manifest, { log = console.log } = {}) {
  const expected = manifest.tables && typeof manifest.tables === 'object' ? manifest.tables : {};
  const client = new Client(connectionOptions(drillUrl));
  await client.connect();
  try {
    const mismatches = [];
    let total = 0;
    for (const [table, expectedRows] of Object.entries(expected).sort(([a], [b]) => a.localeCompare(b))) {
      const { rows } = await client.query(`SELECT count(*)::bigint AS n FROM ${quoteIdent(table)}`);
      const actual = Number(rows[0].n);
      total += actual;
      if (actual !== Number(expectedRows)) {
        mismatches.push({ table, expected: Number(expectedRows), actual });
      }
      log(`  ${actual === Number(expectedRows) ? 'v' : 'x'} ${table.padEnd(28)} ${String(actual).padStart(9)} / ${String(expectedRows).padStart(9)}`);
    }
    return { total, tables: Object.keys(expected).length, mismatches };
  } finally {
    await client.end().catch(() => {});
  }
}

/**
 * Exécute restore() en transformant ses `process.exit()` en exception.
 *
 * `restore()` est un CLI : sur une erreur de couverture, de checksum ou de
 * transaction, il appelle `process.exit(1)` au lieu de lever. Sans cette
 * enveloppe, le drill mourrait avant de pouvoir marquer le run `failed` et de
 * supprimer le répertoire temporaire. Le patch est local et restauré dans le
 * `finally`, y compris si restore() réussit.
 */
async function runRestoreGuarded(restoreImpl, dir, opts) {
  const originalExit = process.exit;
  let requestedCode = null;
  process.exit = (code) => {
    requestedCode = Number(code ?? 0);
    throw new Error(`restore() a demandé process.exit(${requestedCode}).`);
  };
  try {
    await restoreImpl(dir, opts);
  } finally {
    process.exit = originalExit;
  }
}

export function parseDrillArgs(argv = []) {
  const options = {
    latest: false,
    stamp: null,
    dryRun: false,
    yes: false,
    createSchema: true,
    keep: false,
    json: false,
    help: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--latest') options.latest = true;
    else if (arg === '--stamp') {
      options.stamp = argv[index + 1] ?? null;
      index += 1;
    } else if (arg === '--dry-run') options.dryRun = true;
    else if (arg === '--yes' || arg === '--force') options.yes = true;
    else if (arg === '--create-schema') options.createSchema = true;
    else if (arg === '--keep') options.keep = true;
    else if (arg === '--json') options.json = true;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else throw new Error(`option inconnue : ${arg}`);
  }
  if (!options.stamp) options.latest = true;
  return options;
}

export function usage() {
  return `Exercice de restauration sur base jetable

Usage:
  DRILL_DATABASE_URL=postgresql://… node scripts/restore-drill.mjs [options]

Options:
  --latest             Archive latest.json (défaut).
  --stamp <stamp>      Archive précise.
  --dry-run            Télécharge et vérifie l'archive, sans restaurer.
  --yes                Confirme la restauration réelle sur DRILL_DATABASE_URL.
  --create-schema      Rejoue schema.sql (activé par défaut).
  --keep               Conserve les fichiers téléchargés.
  --json               Sortie JSON finale (sans secret).
  --help, -h           Affiche cette aide.

Le workflow GitHub Actions fournit postgres:16 et positionne DRILL_DATABASE_URL.
Sortie : 0 succès, 1 échec, 2 configuration/arguments/confirmation.`;
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) return '?';
  if (bytes < 1024) return `${bytes} o`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} Kio`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} Mio`;
}

export async function main(argv = process.argv.slice(2), options = {}) {
  const log = options.log ?? console.log;
  const env = options.env ?? process.env;
  let args;
  try {
    args = parseDrillArgs(argv);
  } catch (error) {
    log(error instanceof Error ? error.message : String(error));
    log(usage());
    process.exitCode = 2;
    return;
  }
  if (args.help) {
    log(usage());
    return;
  }

  const drillUrl = env.DRILL_DATABASE_URL;
  if (!drillUrl) {
    log('ERREUR : DRILL_DATABASE_URL est obligatoire (base jetable).');
    process.exitCode = 2;
    return;
  }
  let target;
  try {
    target = assertDrillTarget(drillUrl, env);
  } catch (error) {
    log(`ERREUR : ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 2;
    return;
  }

  const { config, missing, errors } = readOffsiteConfig(env);
  if (!config) {
    const parts = [];
    if (missing.length) parts.push(`variables absentes : ${missing.join(', ')}`);
    if (errors.length) parts.push(...errors);
    log(`ERREUR : configuration hors site incomplète (${parts.join(' ; ')}).`);
    process.exitCode = 2;
    return;
  }

  log(`Exercice de restauration — cible ${target.host}/${target.database}`);
  log(`  ${describeOffsiteConfig(config)}`);

  const aws = options.aws ?? createOffsiteAws(config);
  const workDir = await mkdtemp(join(tmpdir(), 'crm-restore-drill-'));
  const opsUrl = resolveOpsUrl(env);
  let opsRunId = null;
  const startedAt = Date.now();

  // La cible du drill gagne pour toutes les connexions de restore().
  // L'URL de production, elle, est capturée AVANT pour journaliser le run.
  process.env.BACKUP_DATABASE_URL = drillUrl;

  try {
    const result = await downloadArchive({
      aws,
      config,
      stamp: args.stamp,
      destDir: workDir,
      log,
    });
    const { archive, manifest } = result;
    log(`  archive   : ${archive.stamp}, ${archive.totals.tables} tables, ${archive.totals.rows} lignes attendues, ${formatBytes(result.plaintextBytes)}`);

    if (args.dryRun) {
      log('  dry-run   : archive téléchargée, déchiffrée et vérifiée ; restauration NON exécutée.');
      const summary = {
        status: 'verified',
        stamp: archive.stamp,
        tables: archive.totals.tables,
        rows: archive.totals.rows,
        plaintextBytes: result.plaintextBytes,
        manifestSha256: result.manifestSha256,
      };
      if (args.json) log(JSON.stringify(summary, null, 2));
      return;
    }

    if (!args.yes) {
      log('ERREUR : restauration réelle non confirmée. Relance avec --yes (ou --dry-run).');
      process.exitCode = 2;
      return;
    }

    opsRunId = await (options.startOpsRun ?? startOpsRun)(opsUrl, log);
    if (opsRunId) log(`  run       : ops_backup_runs#${opsRunId} (restore_drill, running)`);

    const restoreImpl = options.restoreImpl ?? defaultRestore;
    log(`  restauration réelle sur ${target.host}/${target.database} (create-schema=${args.createSchema})…`);
    await runRestoreGuarded(restoreImpl, workDir, {
      dryRun: false,
      confirmed: true,
      createSchema: args.createSchema,
    });

    log('\n  Contrôle des comptes restaurés :');
    const counts = await compareRestoredCounts(drillUrl, manifest, { log });
    if (counts.mismatches.length > 0) {
      throw new Error(
        `${counts.mismatches.length} table(s) ne correspondent pas au manifeste : ` +
          counts.mismatches.map((m) => `${m.table} (${m.actual}/${m.expected})`).join(', '),
      );
    }

    await finishOpsRun(
      opsUrl,
      opsRunId,
      {
        status: 'success',
        objectPrefix: archive.objectPrefix,
        sizeBytes: archive.totals.encryptedBytes,
        sha256: result.manifestSha256,
      },
      log,
    );

    const beat = await sendHeartbeat(env.BACKUP_DRILL_HEARTBEAT_URL, {
      ok: true,
      fetchImpl: options.fetchImpl ?? globalThis.fetch,
    });
    if (beat.sent) log(beat.ok ? '  heartbeat : OK' : `  ! heartbeat : statut ${beat.status}`);

    log(`  terminé   : ${counts.tables} tables, ${counts.total} lignes vérifiées en ${((Date.now() - startedAt) / 1000).toFixed(1)}s`);
    if (args.json) {
      log(JSON.stringify({
        status: 'restored',
        stamp: archive.stamp,
        tables: counts.tables,
        rows: counts.total,
        mismatches: counts.mismatches,
        durationMs: Date.now() - startedAt,
      }, null, 2));
    }
  } catch (error) {
    const message = redactSecrets(error, configSecrets(config));
    await finishOpsRun(opsUrl, opsRunId, { status: 'failed', error: message.slice(0, 500) }, log);
    const beat = await sendHeartbeat(env.BACKUP_DRILL_HEARTBEAT_URL, {
      ok: false,
      fetchImpl: options.fetchImpl ?? globalThis.fetch,
    });
    if (beat.sent) log(beat.ok ? '  heartbeat : échec signalé' : '  ! heartbeat : échec du signal');
    log(`ERREUR : ${message}`);
    process.exitCode = 1;
  } finally {
    if (!args.keep) await rm(workDir, { recursive: true, force: true }).catch(() => {});
    else log(`  fichiers  : ${workDir}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
