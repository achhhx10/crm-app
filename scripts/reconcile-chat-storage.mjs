#!/usr/bin/env node
/**
 * Réconciliation du stockage des pièces jointes chat (Lot 4d).
 *
 * Compare les clés S3 référencées par `chat_attachments.storage_key` avec les
 * objets réellement présents sous `CHAT_S3_PREFIX` dans le bucket privé, puis
 * signale :
 *   - les clés en base dont l'objet est ABSENT du bucket (métadonnée morte) ;
 *   - les objets du bucket sans ligne en base (orphelins, ex. purge interrompue
 *     ou upload écrit puis transaction annulée).
 *
 * DRY-RUN PAR DÉFAUT : aucun objet n'est supprimé sans `--delete`.
 * `--delete` ne supprime QUE les orphelins (objet sans ligne). Une clé absente
 * du bucket n'est jamais « réparée » automatiquement : la ligne reste en base
 * et la lecture renverra 404/503, à investiguer.
 *
 * Usage :
 *   node scripts/reconcile-chat-storage.mjs
 *   node scripts/reconcile-chat-storage.mjs --delete
 *   node scripts/reconcile-chat-storage.mjs --json
 *   node scripts/reconcile-chat-storage.mjs --limit 200
 *
 * Variables :
 *   DATABASE_URL / DATABASE_PUBLIC_URL   base PostgreSQL (obligatoire)
 *   CHAT_S3_ENDPOINT                     endpoint S3/R2 (obligatoire)
 *   CHAT_S3_BUCKET                       bucket privé (obligatoire)
 *   CHAT_S3_REGION                       `auto` par défaut
 *   CHAT_S3_ACCESS_KEY_ID                identifiant (obligatoire)
 *   CHAT_S3_SECRET_ACCESS_KEY            secret (obligatoire, jamais affiché)
 *   CHAT_S3_SESSION_TOKEN                optionnel (STS)
 *   CHAT_S3_FORCE_PATH_STYLE             true par défaut (R2/MinIO)
 *   CHAT_S3_PREFIX                       `chat` par défaut
 *
 * Codes de sortie :
 *   0  aucune anomalie (ou --delete a supprimé tous les orphelins)
 *   1  configuration, connexion, requête ou appel S3 en échec
 *   2  anomalies restantes (clés absentes, orphelins en dry-run ou non supprimés)
 *
 * Aucun secret n'est journalisé : ni DATABASE_URL, ni clés d'accès, ni contenu
 * d'objet. Les clés d'objet ne sont affichées que pour le diagnostic demandé.
 */
import pg from 'pg';
import { AwsClient } from 'aws4fetch';

const { Client } = pg;
const DEFAULT_LIMIT = 50;

function usage() {
  console.log(`Réconciliation stockage chat (dry-run par défaut)

Usage:
  node scripts/reconcile-chat-storage.mjs [options]

Options:
  --delete        Supprime les objets S3 orphelins (aucune ligne en base).
  --json          Sortie JSON (utile en CI/monitoring).
  --limit <n>     Nombre de clés affichées par catégorie (défaut ${DEFAULT_LIMIT}).
  --help, -h      Affiche cette aide.

Variables:
  DATABASE_URL / DATABASE_PUBLIC_URL, CHAT_S3_ENDPOINT, CHAT_S3_BUCKET,
  CHAT_S3_REGION, CHAT_S3_ACCESS_KEY_ID, CHAT_S3_SECRET_ACCESS_KEY,
  CHAT_S3_SESSION_TOKEN, CHAT_S3_FORCE_PATH_STYLE, CHAT_S3_PREFIX.

Sortie:
  0 cohérent, 1 erreur d'exécution, 2 anomalies restantes.
`);
}

function parseArgs(argv) {
  const options = { delete: false, json: false, limit: DEFAULT_LIMIT, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--delete') options.delete = true;
    else if (arg === '--json') options.json = true;
    else if (arg === '--limit') {
      const value = Number(argv[index + 1]);
      index += 1;
      if (!Number.isInteger(value) || value <= 0) {
        throw new Error('--limit attend un entier strictement positif');
      }
      options.limit = value;
    } else if (arg === '--help' || arg === '-h') options.help = true;
    else throw new Error(`option inconnue : ${arg}`);
  }
  return options;
}

function env(name) {
  const value = process.env[name];
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizePrefix(raw) {
  const prefix = (raw ?? 'chat').replace(/^\/+|\/+$/g, '');
  return prefix.length > 0 ? prefix : 'chat';
}

function readS3Config() {
  const endpoint = env('CHAT_S3_ENDPOINT');
  const bucket = env('CHAT_S3_BUCKET');
  const accessKeyId = env('CHAT_S3_ACCESS_KEY_ID');
  const secretAccessKey = env('CHAT_S3_SECRET_ACCESS_KEY');
  const missing = [];
  if (!endpoint) missing.push('CHAT_S3_ENDPOINT');
  if (!bucket) missing.push('CHAT_S3_BUCKET');
  if (!accessKeyId) missing.push('CHAT_S3_ACCESS_KEY_ID');
  if (!secretAccessKey) missing.push('CHAT_S3_SECRET_ACCESS_KEY');
  if (missing.length > 0) {
    throw new Error(`configuration S3 incomplète : ${missing.join(', ')}`);
  }
  const forcePathStyleRaw = env('CHAT_S3_FORCE_PATH_STYLE');
  return {
    endpoint,
    bucket,
    region: env('CHAT_S3_REGION') ?? 'auto',
    accessKeyId,
    secretAccessKey,
    sessionToken: env('CHAT_S3_SESSION_TOKEN'),
    forcePathStyle:
      forcePathStyleRaw === undefined
        ? true
        : !['false', '0', 'no', 'off'].includes(forcePathStyleRaw.toLowerCase()),
    prefix: normalizePrefix(env('CHAT_S3_PREFIX')),
  };
}

function encodeKeyPath(key) {
  return key
    .split('/')
    .filter((segment) => segment.length > 0)
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

function bucketBaseUrl(config) {
  const url = new URL(config.endpoint);
  const basePath = url.pathname.replace(/\/+$/g, '');
  if (config.forcePathStyle) {
    url.pathname = `${basePath}/${encodeURIComponent(config.bucket)}`;
  } else {
    url.hostname = `${config.bucket}.${url.hostname}`;
    url.pathname = basePath;
  }
  return url;
}

function objectUrl(config, key) {
  const url = bucketBaseUrl(config);
  const basePath = url.pathname.replace(/\/+$/g, '');
  url.pathname = `${basePath}/${encodeKeyPath(key)}`;
  return url;
}

function listUrl(config, continuationToken) {
  const url = bucketBaseUrl(config);
  url.searchParams.set('list-type', '2');
  url.searchParams.set('prefix', `${config.prefix}/`);
  url.searchParams.set('max-keys', '1000');
  if (continuationToken) url.searchParams.set('continuation-token', continuationToken);
  return url;
}

function decodeXml(value) {
  return value
    .replace(/&#x([0-9a-fA-F]+);/g, (_match, hex) =>
      String.fromCodePoint(Number.parseInt(hex, 16)),
    )
    .replace(/&#(\d+);/g, (_match, decimal) =>
      String.fromCodePoint(Number.parseInt(decimal, 10)),
    )
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function xmlElement(xml, name) {
  const match = xml.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`));
  return match ? decodeXml(match[1]) : null;
}

async function listS3Keys(aws, config) {
  const keys = new Set();
  let continuationToken;
  let pages = 0;
  do {
    const response = await aws.fetch(listUrl(config, continuationToken).toString(), {
      method: 'GET',
    });
    if (!response.ok) {
      const detail = (await response.text()).slice(0, 300);
      throw new Error(
        `S3 ListObjectsV2 ${config.prefix}/ a échoué (${response.status})${detail ? ` : ${detail}` : ''}`,
      );
    }
    const xml = await response.text();
    for (const match of xml.matchAll(/<Key>([\s\S]*?)<\/Key>/g)) {
      keys.add(decodeXml(match[1]));
    }
    pages += 1;
    if (pages > 10_000) throw new Error('S3 ListObjectsV2 : trop de pages, abandon');
    continuationToken =
      xmlElement(xml, 'IsTruncated') === 'true'
        ? xmlElement(xml, 'NextContinuationToken')
        : null;
    if (xmlElement(xml, 'IsTruncated') === 'true' && !continuationToken) {
      throw new Error('S3 ListObjectsV2 : pagination incomplète (token absent)');
    }
  } while (continuationToken);
  return keys;
}

async function loadDatabaseKeys(connectionString) {
  const client = new Client({ connectionString });
  await client.connect();
  try {
    const { rows } = await client.query(
      `SELECT id, storage_driver, storage_key
         FROM chat_attachments
        WHERE storage_key IS NOT NULL
        ORDER BY id ASC`,
    );
    return rows.map((row) => ({
      id: Number(row.id),
      driver: String(row.storage_driver),
      key: String(row.storage_key),
    }));
  } finally {
    await client.end();
  }
}

async function deleteOrphanObjects(aws, config, keys) {
  const deleted = [];
  const failed = [];
  for (const key of keys) {
    try {
      const response = await aws.fetch(objectUrl(config, key).toString(), {
        method: 'DELETE',
      });
      // S3 est idempotent : 404 signifie déjà absent.
      if (response.ok || response.status === 404) deleted.push(key);
      else failed.push({ key, status: response.status });
    } catch (error) {
      failed.push({ key, status: 0, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return { deleted, failed };
}

function printKeys(label, keys, limit) {
  console.log(`${label} : ${keys.length}`);
  for (const key of keys.slice(0, limit)) console.log(`  - ${key}`);
  if (keys.length > limit) console.log(`  … ${keys.length - limit} autre(s)`);
}

function printReport(report, options) {
  if (options.json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  console.log('=== Réconciliation stockage chat ===');
  console.log(`Mode          : ${options.delete ? 'SUPPRESSION des orphelins' : 'dry-run'}`);
  console.log(`Préfixe S3    : ${report.prefix}/`);
  console.log(`Lignes en base: ${report.dbRows} (${report.dbKeys} clé(s) S3)`);
  console.log(`Objets S3     : ${report.s3Objects}`);
  printKeys('Clés en base absentes du bucket', report.missing, options.limit);
  printKeys('Orphelins du bucket (aucune ligne)', report.orphans, options.limit);
  if (options.delete) {
    console.log(`Objets supprimés : ${report.deleted.length}`);
    if (report.deleteFailures.length > 0) {
      console.log(`Suppressions en échec : ${report.deleteFailures.length}`);
      for (const failure of report.deleteFailures.slice(0, options.limit)) {
        console.log(`  - ${failure.key} (statut ${failure.status})`);
      }
    }
    if (report.residualOrphans.length > 0) {
      printKeys('Orphelins restants', report.residualOrphans, options.limit);
    }
  } else if (report.orphans.length > 0) {
    console.log('Aucun objet supprimé. Relancer avec --delete pour purger les orphelins.');
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    usage();
    return 0;
  }

  const connectionString = env('DATABASE_URL') ?? env('DATABASE_PUBLIC_URL');
  if (!connectionString) {
    throw new Error('DATABASE_URL ou DATABASE_PUBLIC_URL est requis');
  }

  const config = readS3Config();
  const aws = new AwsClient({
    accessKeyId: config.accessKeyId,
    secretAccessKey: config.secretAccessKey,
    sessionToken: config.sessionToken,
    service: 's3',
    region: config.region,
  });

  const dbRows = await loadDatabaseKeys(connectionString);
  const s3Keys = await listS3Keys(aws, config);
  const dbKeySet = new Set(dbRows.map((row) => row.key));
  const missing = dbRows
    .filter((row) => !s3Keys.has(row.key))
    .map((row) => row.key)
    .sort();
  const orphans = [...s3Keys].filter((key) => !dbKeySet.has(key)).sort();

  let deleted = [];
  let deleteFailures = [];
  let residualOrphans = orphans;
  if (options.delete && orphans.length > 0) {
    const outcome = await deleteOrphanObjects(aws, config, orphans);
    deleted = outcome.deleted;
    deleteFailures = outcome.failed;
    const deletedSet = new Set(deleted);
    residualOrphans = orphans.filter((key) => !deletedSet.has(key));
  }

  const report = {
    prefix: config.prefix,
    dbRows: dbRows.length,
    dbKeys: dbKeySet.size,
    s3Objects: s3Keys.size,
    missing,
    orphans,
    deleted,
    deleteFailures,
    residualOrphans,
  };
  printReport(report, options);

  if (missing.length > 0) return 2;
  if (options.delete) {
    if (deleteFailures.length > 0 || residualOrphans.length > 0) return 2;
    return 0;
  }
  return orphans.length > 0 ? 2 : 0;
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error) => {
    console.error(
      `[reconcile-chat-storage] ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = 1;
  });
