#!/usr/bin/env node
/**
 * Restauration depuis une sauvegarde chiffrée hors site.
 *
 * Télécharge `latest.json` (ou une archive précise), récupère le manifeste en
 * clair, puis pour chaque fichier :
 *   GET objet chiffré → vérification SHA-256 du chiffré → AES-256-GCM (AAD =
 *   clé d'objet) → gunzip → vérification SHA-256 et taille du clair → écriture.
 *
 * Le répertoire reconstruit est ensuite confié à `restore()` de
 * scripts/backup-postgres.mjs, avec `--create-schema` pour une base vierge.
 *
 * Sécurité : `--dry-run` télécharge et vérifie tout mais n'écrit AUCUNE ligne en
 * base. Sans `--yes`, aucune restauration réelle n'est lancée. `DRILL_DATABASE_URL`,
 * si présente, devient la cible (exercice de restauration) avant tout appel à
 * `restore()`.
 *
 * Usage :
 *   node scripts/restore-offsite.mjs --latest --dry-run
 *   node scripts/restore-offsite.mjs --latest --yes
 *   node scripts/restore-offsite.mjs --latest --yes --create-schema
 *   node scripts/restore-offsite.mjs --stamp 20261101T030000Z --dry-run
 *
 * Variables : les mêmes que scripts/backup-offsite.mjs pour S3/chiffrement,
 * plus DATABASE_URL/BACKUP_DATABASE_URL (ou DRILL_DATABASE_URL) pour la cible.
 *
 * Codes de sortie : 0 succès, 1 échec, 2 configuration/arguments/confirmation.
 */
import { gunzip as gunzipCallback } from 'node:zlib';
import { promisify } from 'node:util';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { restore as defaultRestore } from './backup-postgres.mjs';
import {
  LATEST_NAME,
  MANIFEST_NAME,
  assertArchiveManifest,
  createOffsiteAws,
  describeOffsiteConfig,
  getObject,
  parseLatestPointer,
  readOffsiteConfig,
  redactSecrets,
} from './backup-offsite.mjs';
import { decryptBuffer, sha256Hex } from './lib/backupCrypto.mjs';

const gunzip = promisify(gunzipCallback);

function configSecrets(config) {
  return [
    config.accessKeyId,
    config.secretAccessKey,
    config.sessionToken,
    config.keyId,
    config.key ? config.key.toString('base64') : null,
  ].filter(Boolean);
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) return '?';
  if (bytes < 1024) return `${bytes} o`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} Kio`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} Mio`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} Gio`;
}

export async function fetchLatestPointer(aws, config) {
  const raw = await getObject(aws, config, `${config.prefix}/${LATEST_NAME}`);
  return parseLatestPointer(raw.toString('utf8'));
}

/**
 * Télécharge, déchiffre et vérifie une archive dans `destDir`.
 *
 * Aucun accès base : c'est la partie testable du script et la brique réutilisée
 * par l'exercice de restauration.
 */
export async function downloadArchive(options) {
  const {
    aws,
    config,
    stamp = null,
    destDir,
    log = console.log,
  } = options;
  if (!destDir) throw new Error('downloadArchive : destDir est obligatoire.');

  let pointer = null;
  let manifestKey;
  if (stamp) {
    if (!/^\d{8}T\d{6}Z$/.test(stamp)) throw new Error('horodatage --stamp invalide.');
    manifestKey = `${config.prefix}/${stamp}/${MANIFEST_NAME}`;
  } else {
    pointer = await fetchLatestPointer(aws, config);
    if (!pointer.manifestKey.startsWith(`${config.prefix}/`)) {
      throw new Error('latest.json pointe un manifeste hors du préfixe de sauvegarde.');
    }
    manifestKey = pointer.manifestKey;
    log(`  latest    : archive ${pointer.stamp} (${new Date(pointer.createdAt).toISOString()})`);
  }

  const manifestBytes = await getObject(aws, config, manifestKey);
  if (pointer?.manifestSha256 && sha256Hex(manifestBytes) !== pointer.manifestSha256) {
    throw new Error('SHA-256 du manifeste différent de latest.json (manifeste altéré).');
  }
  const manifest = JSON.parse(manifestBytes.toString('utf8'));
  const archive = assertArchiveManifest(manifest, { keyId: config.keyId });
  if (stamp && archive.stamp !== stamp) {
    throw new Error(`manifeste de ${archive.stamp}, archive ${stamp} demandée.`);
  }
  const fileNames = new Set(archive.files.map((file) => file.name));
  const missingTables = Object.keys(manifest.tables ?? {})
    .filter((table) => !fileNames.has(`${table}.json`));
  if (missingTables.length > 0) {
    throw new Error(
      `manifeste incohérent : fichier(s) de données absent(s) pour ${missingTables.join(', ')}.`,
    );
  }

  await mkdir(destDir, { recursive: true });
  // Le manifeste est réécrit tel quel : restore() y lit tables/checksums/order.
  await writeFile(join(destDir, MANIFEST_NAME), manifestBytes);

  log(`  archive   : ${archive.objectPrefix} (${archive.files.length} fichier(s), clé ${archive.keyId})`);
  let plaintextBytes = 0;
  for (const file of archive.files) {
    const encrypted = await getObject(aws, config, file.objectKey);
    if (file.encryptedSha256 && sha256Hex(encrypted) !== file.encryptedSha256) {
      throw new Error(`objet ${file.objectKey} : SHA-256 du chiffré invalide (transfert corrompu).`);
    }
    const compressed = decryptBuffer(encrypted, {
      key: config.key,
      keyId: config.keyId,
      aad: file.objectKey,
    });
    const plain = await gunzip(compressed);
    if (plain.length !== file.size) {
      throw new Error(`${file.name} : ${plain.length} octets déchiffrés, ${file.size} annoncés.`);
    }
    const digest = sha256Hex(plain);
    if (digest !== file.sha256) {
      throw new Error(`${file.name} : SHA-256 du clair invalide (fichier corrompu).`);
    }
    await writeFile(join(destDir, file.name), plain);
    plaintextBytes += plain.length;
    log(`  vérifié   ${file.name.padEnd(28)} ${String(plain.length).padStart(10)} o  sha256 ${digest.slice(0, 12)}…`);
  }

  // Un fichier de données annoncé par le manifeste mais absent de l'archive est
  // déjà couvert ci-dessus ; l'inverse (fichier présent sans entrée) est refusé
  // par restore() via analyseCoverage/orphanFiles, pas ici.
  return {
    dir: destDir,
    manifest,
    archive,
    pointer,
    manifestSha256: sha256Hex(manifestBytes),
    plaintextBytes,
  };
}

export function parseRestoreArgs(argv = []) {
  const options = {
    latest: false,
    stamp: null,
    dir: null,
    dryRun: false,
    yes: false,
    createSchema: false,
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
    } else if (arg === '--dir') {
      options.dir = argv[index + 1] ?? null;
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
  return `Restauration depuis une sauvegarde chiffrée hors site

Usage:
  node scripts/restore-offsite.mjs [options]

Options:
  --latest             Utilise latest.json (défaut).
  --stamp <stamp>      Archive précise, ex. 20261101T030000Z.
  --dir <path>         Répertoire de travail (défaut : temporaire).
  --dry-run            Télécharge et vérifie tout, sans restaurer en base.
  --yes                Confirme la restauration réelle (DELETE puis réécriture).
  --create-schema      Rejoue schema.sql sur une base cible vierge.
  --keep               Conserve le répertoire téléchargé après succès.
  --json               Sortie JSON finale (sans secret).
  --help, -h           Affiche cette aide.

Variables :
  BACKUP_S3_ENDPOINT, BACKUP_S3_BUCKET, BACKUP_S3_REGION, BACKUP_S3_ACCESS_KEY_ID,
  BACKUP_S3_SECRET_ACCESS_KEY, BACKUP_S3_SESSION_TOKEN, BACKUP_S3_FORCE_PATH_STYLE,
  BACKUP_S3_PREFIX, BACKUP_ENCRYPTION_KEY, BACKUP_ENCRYPTION_KEY_ID,
  DATABASE_URL / BACKUP_DATABASE_URL (ou DRILL_DATABASE_URL pour un exercice).

Sortie : 0 succès, 1 échec, 2 configuration/arguments/confirmation.`;
}

export async function main(argv = process.argv.slice(2), options = {}) {
  const log = options.log ?? console.log;
  const env = options.env ?? process.env;
  let args;
  try {
    args = parseRestoreArgs(argv);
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

  const { config, missing, errors } = readOffsiteConfig(env);
  if (!config) {
    const parts = [];
    if (missing.length) parts.push(`variables absentes : ${missing.join(', ')}`);
    if (errors.length) parts.push(...errors);
    log(`ERREUR : configuration hors site incomplète (${parts.join(' ; ')}).`);
    process.exitCode = 2;
    return;
  }

  // Un exercice de restauration pointe une base jetable : si DRILL_DATABASE_URL
  // est fournie, elle gagne sur la cible de production pour TOUT le processus,
  // y compris les connexions ouvertes plus tard par restore().
  if (env.DRILL_DATABASE_URL) {
    process.env.BACKUP_DATABASE_URL = env.DRILL_DATABASE_URL;
    log('  cible     : DRILL_DATABASE_URL (exercice de restauration)');
  }

  const aws = options.aws ?? createOffsiteAws(config);
  let workDir = args.dir;
  let createdTemp = false;
  if (!workDir) {
    workDir = await mkdtemp(join(tmpdir(), 'crm-restore-offsite-'));
    createdTemp = true;
  }

  try {
    log(`Restauration hors site ${describeOffsiteConfig(config)}`);
    const result = await downloadArchive({
      aws,
      config,
      stamp: args.stamp,
      destDir: workDir,
      log,
    });
    const { archive } = result;
    log(`  total     : ${archive.totals.tables} tables, ${archive.totals.rows} lignes, ${formatBytes(result.plaintextBytes)} déchiffrés`);

    if (args.dryRun) {
      log('  dry-run   : archive téléchargée et vérifiée, aucune écriture en base.');
      if (args.json) {
        log(JSON.stringify({
          status: 'verified',
          stamp: archive.stamp,
          tables: archive.totals.tables,
          rows: archive.totals.rows,
          plaintextBytes: result.plaintextBytes,
          manifestSha256: result.manifestSha256,
        }, null, 2));
      }
      return;
    }

    if (!args.yes) {
      log('\n' + '='.repeat(72));
      log('  RESTAURATION RÉELLE : chaque table du dump sera DELETE puis réécrite.');
      log('  Relance avec --yes (et --dry-run pour vérifier sans écrire).');
      log('='.repeat(72));
      process.exitCode = 2;
      return;
    }

    const restoreImpl = options.restoreImpl ?? defaultRestore;
    await restoreImpl(workDir, {
      dryRun: false,
      confirmed: true,
      createSchema: args.createSchema,
    });
    log('  restauré  : terminé');
    if (args.json) {
      log(JSON.stringify({
        status: 'restored',
        stamp: archive.stamp,
        tables: archive.totals.tables,
        rows: archive.totals.rows,
        createSchema: args.createSchema,
      }, null, 2));
    }
  } catch (error) {
    log(`ERREUR : ${redactSecrets(error, configSecrets(config))}`);
    process.exitCode = 1;
  } finally {
    if (createdTemp && !args.keep) {
      await rm(workDir, { recursive: true, force: true }).catch(() => {});
    } else if (!createdTemp) {
      log(`  fichiers  : ${workDir}`);
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
