#!/usr/bin/env node
/**
 * Sauvegarde chiffrée hors site (S3 / Cloudflare R2).
 *
 * Enchaînement :
 *   1. `backup()` de scripts/backup-postgres.mjs écrit un dump complet local ;
 *   2. chaque fichier du dump (sauf manifest.json) est gzippé puis chiffré en
 *      AES-256-GCM avec la clé active et l'AAD = clé d'objet S3 ;
 *   3. les objets chiffrés sont téléversés via aws4fetch (SigV4) ;
 *   4. le manifeste local, enrichi des empreintes de chaque fichier, est
 *      téléversé EN CLAIR (il ne contient aucune ligne de données) ;
 *   5. `latest.json` pointe vers ce manifeste ;
 *   6. les archives au-delà de la rétention sont purgées côté distant ;
 *   7. une ligne `ops_backup_runs` trace `running` → `success` | `failed` et un
 *      heartbeat Better Stack est envoyé si `BACKUP_HEARTBEAT_URL` est défini.
 *
 * Pourquoi le manifeste reste en clair : il ne contient que des compteurs, des
 * empreintes SHA-256 et des clés d'objet. Il permet à un exercice de
 * restauration de savoir quoi télécharger avant de posséder la clé. Les
 * fichiers de données, eux, ne quittent jamais la machine en clair.
 *
 * Usage :
 *   node scripts/backup-offsite.mjs --dry-run
 *   node scripts/backup-offsite.mjs
 *   node scripts/backup-offsite.mjs --no-prune
 *   node scripts/backup-offsite.mjs --json
 *
 * Variables (aucune n'est jamais affichée) :
 *   BACKUP_S3_ENDPOINT, BACKUP_S3_BUCKET, BACKUP_S3_REGION (auto),
 *   BACKUP_S3_ACCESS_KEY_ID, BACKUP_S3_SECRET_ACCESS_KEY,
 *   BACKUP_S3_SESSION_TOKEN (optionnel), BACKUP_S3_FORCE_PATH_STYLE (true),
 *   BACKUP_S3_PREFIX (crm-backups), BACKUP_ENCRYPTION_KEY (32 octets base64),
 *   BACKUP_ENCRYPTION_KEY_ID (v1), BACKUP_RETENTION_DAYS (30),
 *   BACKUP_KEEP (14), BACKUP_HEARTBEAT_URL (optionnel).
 *
 * Codes de sortie : 0 succès, 1 échec d'exécution, 2 configuration/arguments.
 */
import { AwsClient } from 'aws4fetch';
import { Client } from 'pg';
import { gzip as gzipCallback } from 'node:zlib';
import { promisify } from 'node:util';
import { readFile, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { backup as defaultBackup, connection } from './backup-postgres.mjs';
import {
  encryptBuffer,
  parseEncryptionKey,
  sha256Hex,
} from './lib/backupCrypto.mjs';

const gzip = promisify(gzipCallback);

export const DEFAULT_PREFIX = 'crm-backups';
export const DEFAULT_RETENTION_DAYS = 30;
export const DEFAULT_KEEP = 14;
export const MANIFEST_NAME = 'manifest.json';
export const LATEST_NAME = 'latest.json';
const STAMP_PATTERN = /^\d{8}T\d{6}Z$/;
const DAY_MS = 24 * 60 * 60 * 1000;

function readEnv(env, name) {
  const value = env[name];
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readBoolean(env, name, fallback) {
  const raw = readEnv(env, name);
  if (raw === undefined) return fallback;
  return !['false', '0', 'no', 'off'].includes(raw.toLowerCase());
}

function readInteger(env, name, fallback, { min = 0 } = {}) {
  const raw = readEnv(env, name);
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min) {
    throw new Error(`${name} doit être un entier supérieur ou égal à ${min}.`);
  }
  return value;
}

/** Préfixe S3 normalisé : pas de slash initial/final, défaut crm-backups. */
export function normalizePrefix(raw) {
  const prefix = (raw ?? DEFAULT_PREFIX).replace(/^\/+|\/+$/g, '');
  return prefix.length > 0 ? prefix : DEFAULT_PREFIX;
}

/** Horodatage compact trié lexicographiquement : 20261103T230000Z. */
export function createStamp(date = new Date()) {
  return date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}

/**
 * Résout la configuration sans jamais lever pour un secret manquant : l'appelant
 * choisit d'afficher les NOMS des variables absentes, jamais leurs valeurs.
 */
export function readOffsiteConfig(env = process.env) {
  const missing = [];
  const errors = [];

  const endpoint = readEnv(env, 'BACKUP_S3_ENDPOINT');
  const bucket = readEnv(env, 'BACKUP_S3_BUCKET');
  const accessKeyId = readEnv(env, 'BACKUP_S3_ACCESS_KEY_ID');
  const secretAccessKey = readEnv(env, 'BACKUP_S3_SECRET_ACCESS_KEY');
  if (!endpoint) missing.push('BACKUP_S3_ENDPOINT');
  if (!bucket) missing.push('BACKUP_S3_BUCKET');
  if (!accessKeyId) missing.push('BACKUP_S3_ACCESS_KEY_ID');
  if (!secretAccessKey) missing.push('BACKUP_S3_SECRET_ACCESS_KEY');
  if (endpoint) {
    try {
      new URL(endpoint);
    } catch {
      errors.push('BACKUP_S3_ENDPOINT doit être une URL http(s) valide.');
    }
  }

  const rawKey = readEnv(env, 'BACKUP_ENCRYPTION_KEY');
  if (!rawKey) missing.push('BACKUP_ENCRYPTION_KEY');

  let key = null;
  let keyId = 'v1';
  try {
    keyId = (readEnv(env, 'BACKUP_ENCRYPTION_KEY_ID') ?? 'v1').trim();
    if (!/^[A-Za-z0-9._-]{1,64}$/.test(keyId)) {
      errors.push('BACKUP_ENCRYPTION_KEY_ID invalide (1 à 64 caractères [A-Za-z0-9._-]).');
    }
    if (rawKey) key = parseEncryptionKey(rawKey);
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error));
    key = null;
  }

  let retentionDays = DEFAULT_RETENTION_DAYS;
  let keep = DEFAULT_KEEP;
  try {
    retentionDays = readInteger(env, 'BACKUP_RETENTION_DAYS', DEFAULT_RETENTION_DAYS, { min: 0 });
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error));
  }
  try {
    keep = readInteger(env, 'BACKUP_KEEP', DEFAULT_KEEP, { min: 1 });
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error));
  }

  const heartbeatUrl = readEnv(env, 'BACKUP_HEARTBEAT_URL');
  if (heartbeatUrl && !/^https?:\/\//i.test(heartbeatUrl)) {
    errors.push('BACKUP_HEARTBEAT_URL doit être une URL http(s).');
  }

  if (missing.length > 0 || errors.length > 0) {
    return { config: null, missing, errors };
  }

  return {
    config: {
      endpoint,
      bucket,
      region: readEnv(env, 'BACKUP_S3_REGION') ?? 'auto',
      accessKeyId,
      secretAccessKey,
      sessionToken: readEnv(env, 'BACKUP_S3_SESSION_TOKEN'),
      forcePathStyle: readBoolean(env, 'BACKUP_S3_FORCE_PATH_STYLE', true),
      prefix: normalizePrefix(readEnv(env, 'BACKUP_S3_PREFIX')),
      key,
      keyId,
      retentionDays,
      keep,
      heartbeatUrl,
    },
    missing: [],
    errors: [],
  };
}

/**
 * Résumé destiné aux logs : bucket/préfixe/identifiant de clé uniquement.
 * Les identifiants S3 et la clé de chiffrement n'y figurent jamais.
 */
export function describeOffsiteConfig(config) {
  return [
    `bucket=${config.bucket}`,
    `région=${config.region}`,
    `préfixe=${config.prefix}`,
    `clé=${config.keyId}`,
    `rétention=${config.retentionDays}j`,
    `minimum=${config.keep} archive(s)`,
    `path-style=${config.forcePathStyle ? 'oui' : 'non'}`,
  ].join(', ');
}

/** Plan affiché en dry-run : aucun secret, aucune connexion. */
export function formatOffsitePlan(config, { stamp = createStamp() } = {}) {
  return [
    'Sauvegarde hors site — SIMULATION (aucune écriture, aucun appel réseau)',
    `  ${describeOffsiteConfig(config)}`,
    `  archive   : ${config.prefix}/${stamp}/`,
    `  chiffrement: AES-256-GCM, AAD = clé d'objet, clé ${config.keyId}`,
    '  étapes    : backup() → gzip → chiffrement → PUT → manifeste clair → latest.json → prune',
  ];
}

/** Masque les secrets qui auraient pu atterrir dans un message d'erreur. */
export function redactSecrets(value, secrets = []) {
  let text = value instanceof Error ? value.message : String(value ?? '');
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length >= 8) {
      text = text.split(secret).join('[redacted]');
    }
  }
  text = text.replace(/(postgres(?:ql)?:\/\/)[^@\s]+@/gi, '$1[redacted]@');
  text = text.replace(
    /\b(BACKUP_ENCRYPTION_KEY|BACKUP_S3_ACCESS_KEY_ID|BACKUP_S3_SECRET_ACCESS_KEY|password|secret)\s*[=:]\s*\S+/gi,
    '$1=[redacted]',
  );
  return text;
}

function configSecrets(config) {
  return [
    config.accessKeyId,
    config.secretAccessKey,
    config.sessionToken,
    config.keyId,
    config.key ? config.key.toString('base64') : null,
  ].filter(Boolean);
}

function encodeKeyPath(key) {
  return key
    .split('/')
    .filter((segment) => segment.length > 0)
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

export function bucketBaseUrl(config) {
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

export function objectUrl(config, key) {
  const url = bucketBaseUrl(config);
  const basePath = url.pathname.replace(/\/+$/g, '');
  url.pathname = `${basePath}/${encodeKeyPath(key)}`;
  return url;
}

export function listUrl(config, prefix = config.prefix, continuationToken) {
  const url = bucketBaseUrl(config);
  url.searchParams.set('list-type', '2');
  url.searchParams.set('prefix', `${prefix.replace(/\/+$/g, '')}/`);
  url.searchParams.set('max-keys', '1000');
  if (continuationToken) url.searchParams.set('continuation-token', continuationToken);
  return url;
}

export function createOffsiteAws(config) {
  return new AwsClient({
    accessKeyId: config.accessKeyId,
    secretAccessKey: config.secretAccessKey,
    sessionToken: config.sessionToken,
    service: 's3',
    region: config.region,
  });
}

export function decodeXml(value) {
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

/** Entrées `<Contents>` d'une réponse ListObjectsV2. */
export function parseListObjectsXml(xml) {
  const entries = [];
  for (const match of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
    const block = match[1];
    const key = xmlElement(block, 'Key');
    if (!key) continue;
    entries.push({
      key,
      lastModified: xmlElement(block, 'LastModified'),
      size: Number(xmlElement(block, 'Size') ?? 0),
    });
  }
  return entries;
}

export async function listObjects(aws, config, prefix = config.prefix) {
  const entries = [];
  let continuationToken;
  for (let page = 0; page < 10_000; page += 1) {
    const response = await aws.fetch(listUrl(config, prefix, continuationToken).toString(), {
      method: 'GET',
    });
    if (!response.ok) {
      throw new Error(`S3 ListObjectsV2 ${prefix}/ a échoué (${response.status}).`);
    }
    const xml = await response.text();
    entries.push(...parseListObjectsXml(xml));
    const truncated = xmlElement(xml, 'IsTruncated') === 'true';
    continuationToken = truncated ? xmlElement(xml, 'NextContinuationToken') : null;
    if (truncated && !continuationToken) {
      throw new Error('S3 ListObjectsV2 : pagination incomplète (token absent).');
    }
    if (!continuationToken) return entries;
  }
  throw new Error('S3 ListObjectsV2 : trop de pages, abandon.');
}

export async function putObject(aws, config, key, body, contentType) {
  const response = await aws.fetch(objectUrl(config, key).toString(), {
    method: 'PUT',
    body: new Uint8Array(body),
    headers: { 'content-type': contentType },
  });
  if (!response.ok) {
    const detail = (await response.text().catch(() => '')).slice(0, 300);
    throw new Error(`S3 PUT ${key} a échoué (${response.status})${detail ? ` : ${detail}` : ''}`);
  }
}

export async function getObject(aws, config, key) {
  const response = await aws.fetch(objectUrl(config, key).toString(), { method: 'GET' });
  if (response.status === 404) {
    throw new Error(`objet S3 introuvable : ${key}`);
  }
  if (!response.ok) {
    throw new Error(`S3 GET ${key} a échoué (${response.status}).`);
  }
  return Buffer.from(await response.arrayBuffer());
}

export async function deleteObject(aws, config, key) {
  const response = await aws.fetch(objectUrl(config, key).toString(), { method: 'DELETE' });
  // S3 est idempotent : une clé déjà absente n'est pas une erreur.
  if (response.ok || response.status === 404) return;
  throw new Error(`S3 DELETE ${key} a échoué (${response.status}).`);
}

/**
 * Enrichit le manifeste local (format backup-postgres v2) sans le dénaturer :
 * `restore()` continue de lire `tables`, `checksums`, `order`, tandis que
 * `restore-offsite` lit `archive.files`.
 */
export function buildArchiveManifest(localManifest, options) {
  const {
    stamp,
    keyId,
    prefix,
    files,
    source = null,
    createdAt = new Date().toISOString(),
  } = options;
  if (!localManifest || typeof localManifest !== 'object') {
    throw new Error('manifeste local illisible.');
  }
  if (!STAMP_PATTERN.test(String(stamp ?? ''))) {
    throw new Error('horodatage d’archive invalide.');
  }
  if (!Array.isArray(files) || files.length === 0) {
    throw new Error('aucun fichier à archiver.');
  }
  const tables = localManifest.tables && typeof localManifest.tables === 'object'
    ? localManifest.tables
    : {};
  const rows = Object.values(tables).reduce((sum, value) => sum + Number(value ?? 0), 0);
  const plaintextBytes = files.reduce((sum, file) => sum + Number(file.size ?? 0), 0);
  const encryptedBytes = files.reduce((sum, file) => sum + Number(file.encryptedSize ?? 0), 0);

  return {
    ...localManifest,
    archive: {
      version: 1,
      stamp,
      createdAt,
      keyId,
      prefix,
      objectPrefix: `${prefix}/${stamp}`,
      manifestKey: `${prefix}/${stamp}/${MANIFEST_NAME}`,
      latestKey: `${prefix}/${LATEST_NAME}`,
      source: source ?? localManifest.source ?? null,
      files: files.map((file) => ({
        name: file.name,
        objectKey: file.objectKey,
        size: file.size,
        gzipSize: file.gzipSize,
        encryptedSize: file.encryptedSize,
        sha256: file.sha256,
        encryptedSha256: file.encryptedSha256,
      })),
      totals: {
        tables: Object.keys(tables).length,
        rows,
        files: files.length,
        plaintextBytes,
        encryptedBytes,
      },
    },
  };
}

/** Valide le manifeste d'archive avant de télécharger quoi que ce soit. */
export function assertArchiveManifest(manifest, { keyId } = {}) {
  if (!manifest || typeof manifest !== 'object') {
    throw new Error('manifeste d’archive absent ou illisible.');
  }
  const archive = manifest.archive;
  if (!archive || archive.version !== 1) {
    throw new Error('manifeste hors format : archive.version=1 attendu.');
  }
  if (!STAMP_PATTERN.test(String(archive.stamp ?? ''))) {
    throw new Error('manifeste invalide : horodatage absent.');
  }
  if (!archive.manifestKey || !archive.objectPrefix) {
    throw new Error('manifeste invalide : chemins d’objet absents.');
  }
  if (archive.objectPrefix !== `${archive.prefix}/${archive.stamp}`) {
    throw new Error('manifeste invalide : préfixe d’archive incohérent.');
  }
  if (keyId && archive.keyId !== keyId) {
    throw new Error(
      `archive chiffrée avec la clé « ${archive.keyId} », clé active « ${keyId} ».`,
    );
  }
  if (!Array.isArray(archive.files) || archive.files.length === 0) {
    throw new Error('manifeste invalide : aucun fichier listé.');
  }
  for (const file of archive.files) {
    if (!file?.name || !file.objectKey) {
      throw new Error('manifeste invalide : entrée de fichier sans nom ou clé d’objet.');
    }
    if (!file.objectKey.startsWith(`${archive.objectPrefix}/`)) {
      throw new Error(`manifeste invalide : ${file.name} pointe hors de l’archive.`);
    }
    if (typeof file.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(file.sha256)) {
      throw new Error(`manifeste invalide : SHA-256 absent pour ${file.name}.`);
    }
    if (!Number.isInteger(file.size) || file.size < 0) {
      throw new Error(`manifeste invalide : taille absente pour ${file.name}.`);
    }
  }
  if (!archive.files.some((file) => file.name === MANIFEST_NAME) &&
      !manifest.tables) {
    throw new Error('manifeste invalide : ni tables ni manifeste embarqué.');
  }
  return archive;
}

export function buildLatestPointer(manifest, { manifestKey, manifestSha256 }) {
  const archive = manifest.archive;
  return {
    version: 1,
    stamp: archive.stamp,
    createdAt: archive.createdAt,
    manifestKey: manifestKey ?? archive.manifestKey,
    manifestSha256,
    keyId: archive.keyId,
    tables: archive.totals.tables,
    rows: archive.totals.rows,
    encryptedBytes: archive.totals.encryptedBytes,
  };
}

export function parseLatestPointer(raw) {
  const pointer = typeof raw === 'string' ? JSON.parse(raw) : raw;
  if (!pointer || pointer.version !== 1) {
    throw new Error('latest.json hors format.');
  }
  if (!STAMP_PATTERN.test(String(pointer.stamp ?? '')) || !pointer.manifestKey) {
    throw new Error('latest.json incomplet.');
  }
  return pointer;
}

/** Regroupe des objets S3 par répertoire d'archive `<prefix>/<stamp>/`. */
export function listArchiveStamps(objects, prefix) {
  const base = `${prefix.replace(/\/+$/g, '')}/`;
  const byStamp = new Map();
  for (const object of objects) {
    if (!object.key.startsWith(base)) continue;
    const rest = object.key.slice(base.length);
    const slash = rest.indexOf('/');
    if (slash <= 0) continue;
    const stamp = rest.slice(0, slash);
    if (!STAMP_PATTERN.test(stamp)) continue;
    const createdAt = object.lastModified ?? '';
    const previous = byStamp.get(stamp);
    if (!previous || createdAt > previous.createdAt) {
      byStamp.set(stamp, { stamp, createdAt });
    }
  }
  return [...byStamp.values()].sort((a, b) => a.stamp.localeCompare(b.stamp));
}

/**
 * Sélectionne les archives purgeables.
 *
 * Deux garde-fous indépendants : on ne supprime jamais une archive plus récente
 * que `retentionDays`, et on conserve toujours les `keep` plus récentes, même
 * si elles sont plus vieilles que la rétention (un cron arrêté ne doit pas
 * laisser zéro sauvegarde).
 */
export function selectPrunableStamps(entries, options = {}) {
  const { now = new Date(), retentionDays = DEFAULT_RETENTION_DAYS, keep = DEFAULT_KEEP } = options;
  if (!Number.isInteger(keep) || keep < 1) throw new Error('keep doit être >= 1.');
  const sorted = [...entries].sort((a, b) => a.stamp.localeCompare(b.stamp));
  const protectedStamps = new Set(sorted.slice(-keep).map((entry) => entry.stamp));
  const cutoff = now.getTime() - retentionDays * DAY_MS;
  return sorted
    .filter((entry) => {
      if (protectedStamps.has(entry.stamp)) return false;
      const created = Date.parse(entry.createdAt);
      return !Number.isFinite(created) || created < cutoff;
    })
    .map((entry) => entry.stamp);
}

export async function pruneRemote(aws, config, { now = new Date(), log = console.log } = {}) {
  const objects = await listObjects(aws, config);
  const stamps = listArchiveStamps(objects, config.prefix);
  const selected = selectPrunableStamps(stamps, {
    now,
    retentionDays: config.retentionDays,
    keep: config.keep,
  });
  // Même si `keep` protège normalement l'archive la plus récente, un
  // latest.json qui pointerait une archive plus ancienne (écriture précédente
  // interrompue) ne doit jamais être purgé sous les pieds d'une restauration.
  let latestStamp = null;
  try {
    const raw = await getObject(aws, config, `${config.prefix}/${LATEST_NAME}`);
    latestStamp = parseLatestPointer(raw.toString('utf8')).stamp;
  } catch {
    // latest.json absent ou illisible : la rétention seule décide.
  }
  const prunable = selected.filter((stamp) => stamp !== latestStamp);
  let deleted = 0;
  for (const stamp of prunable) {
    const prefix = `${config.prefix}/${stamp}/`;
    const keys = objects
      .filter((object) => object.key.startsWith(prefix))
      .map((object) => object.key);
    for (const key of keys) {
      await deleteObject(aws, config, key);
      deleted += 1;
    }
    log(`  purge    ${stamp} (${keys.length} objet(s))`);
  }
  if (prunable.length === 0) {
    log(`  prune    ${stamps.length} archive(s), rien à purger (rétention ${config.retentionDays}j, minimum ${config.keep}).`);
  }
  return { archives: prunable.length, objects: deleted };
}

/** URL Better Stack : la même URL, chemin suffixé `/fail` pour un échec. */
export function heartbeatUrl(url, ok = true) {
  if (!url) return null;
  if (ok) return url;
  const parsed = new URL(url);
  if (/\/fail\/?$/.test(parsed.pathname)) return parsed.toString();
  parsed.pathname = `${parsed.pathname.replace(/\/+$/g, '')}/fail`;
  return parsed.toString();
}

/**
 * Envoie un heartbeat sans jamais journaliser l'URL (elle contient un jeton).
 * Un échec de heartbeat n'invalide pas une sauvegarde réussie.
 */
export async function sendHeartbeat(url, options = {}) {
  const { ok = true, fetchImpl = globalThis.fetch, timeoutMs = 5000 } = options;
  const target = heartbeatUrl(url, ok);
  if (!target) return { sent: false };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(target, { method: 'GET', signal: controller.signal });
    return { sent: true, ok: response.ok, status: response.status };
  } catch {
    return { sent: true, ok: false, status: 0 };
  } finally {
    clearTimeout(timer);
  }
}

function truncateError(value, secrets) {
  const text = redactSecrets(value, secrets);
  return text.length > 500 ? `${text.slice(0, 497)}...` : text;
}

async function withDatabase(operation) {
  const client = new Client(connection());
  await client.connect();
  try {
    return await operation(client);
  } finally {
    await client.end().catch(() => {});
  }
}

/**
 * Journalise le début d'un run. Best-effort : une table absente (migration 0046
 * non jouée) ou une base momentanément fermée ne doit pas empêcher la
 * sauvegarde elle-même — mais l'avertissement reste visible.
 */
export async function startBackupRun({ kind = 'database', log = console.log } = {}) {
  try {
    return await withDatabase(async (client) => {
      const { rows } = await client.query(
        `INSERT INTO ops_backup_runs (kind, status) VALUES ($1, 'running') RETURNING id`,
        [kind],
      );
      return { id: Number(rows[0].id) };
    });
  } catch (error) {
    const message = redactSecrets(error);
    if (/ops_backup_runs/.test(message) || /relation .* does not exist/.test(message)) {
      log('  ! ops_backup_runs absente : migration 0046 non appliquée ?');
    } else {
      log(`  ! journalisation ops_backup_runs indisponible : ${message}`);
    }
    return { id: null };
  }
}

export async function finishBackupRun(id, patch = {}, { log = console.log } = {}) {
  if (!id) return false;
  try {
    await withDatabase(async (client) => {
      await client.query(
        `UPDATE ops_backup_runs
            SET status = $2,
                finished_at = NOW(),
                object_prefix = $3,
                size_bytes = $4,
                sha256 = $5,
                error = $6
          WHERE id = $1`,
        [
          id,
          patch.status,
          patch.objectPrefix ?? null,
          patch.sizeBytes ?? null,
          patch.sha256 ?? null,
          patch.error ?? null,
        ],
      );
    });
    return true;
  } catch (error) {
    log(`  ! mise à jour ops_backup_runs impossible : ${redactSecrets(error)}`);
    return false;
  }
}

export function parseOffsiteArgs(argv = []) {
  const options = {
    dryRun: false,
    prune: true,
    json: false,
    help: false,
    retentionDays: null,
    keep: null,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--dry-run') options.dryRun = true;
    else if (arg === '--no-prune') options.prune = false;
    else if (arg === '--json') options.json = true;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else if (arg === '--retention-days' || arg === '--keep') {
      const value = Number(argv[index + 1]);
      index += 1;
      if (!Number.isInteger(value) || value < (arg === '--keep' ? 1 : 0)) {
        throw new Error(`${arg} attend un entier valide.`);
      }
      if (arg === '--retention-days') options.retentionDays = value;
      else options.keep = value;
    } else {
      throw new Error(`option inconnue : ${arg}`);
    }
  }
  return options;
}

export function usage() {
  return `Sauvegarde PostgreSQL chiffrée hors site

Usage:
  node scripts/backup-offsite.mjs [options]

Options:
  --dry-run              Valide la configuration et affiche le plan, sans dump ni réseau.
  --no-prune             Ne purge pas les archives distantes après succès.
  --retention-days <n>   Surcharge BACKUP_RETENTION_DAYS.
  --keep <n>             Surcharge BACKUP_KEEP (minimum d'archives conservées).
  --json                 Sortie JSON finale (sans secret).
  --help, -h             Affiche cette aide.

Le dump local provient de scripts/backup-postgres.mjs (BACKUP_ROOT).`;
}

/**
 * Exécute la sauvegarde hors site.
 *
 * Les dépendances externes (dump, S3, heartbeat, journal) sont injectables :
 * le dry-run et les tests n'ouvrent alors aucune connexion.
 */
export async function runOffsiteBackup(options = {}) {
  const env = options.env ?? process.env;
  const log = options.log ?? console.log;
  const now = options.now ?? new Date();
  const dryRun = Boolean(options.dryRun);
  const { config: resolved, missing, errors } = readOffsiteConfig(env);

  if (!resolved) {
    const parts = [];
    if (missing.length) parts.push(`variables absentes : ${missing.join(', ')}`);
    if (errors.length) parts.push(...errors);
    throw new Error(`configuration hors site incomplète (${parts.join(' ; ')}).`);
  }

  const config = {
    ...resolved,
    retentionDays: options.retentionDays ?? resolved.retentionDays,
    keep: options.keep ?? resolved.keep,
  };
  const secrets = configSecrets(config);
  const stamp = createStamp(now);

  if (dryRun) {
    const plan = formatOffsitePlan(config, { stamp });
    for (const line of plan) log(line);
    return { status: 'dry-run', stamp, config: describeOffsiteConfig(config) };
  }

  const backupImpl = options.backupImpl ?? defaultBackup;
  const aws = options.aws ?? createOffsiteAws(config);
  const heartbeatFetch = options.fetchImpl ?? globalThis.fetch;
  const startRun = options.startRun ?? startBackupRun;
  const finishRun = options.finishRun ?? finishBackupRun;
  const prune = options.pruneRemote ?? pruneRemote;
  const nowProvider = options.nowProvider ?? (() => options.now ?? new Date());

  log(`Sauvegarde hors site ${describeOffsiteConfig(config)}`);
  log(`  archive   : ${config.prefix}/${stamp}/`);

  let run = { id: null };
  let snapshotDir = null;
  const startedAt = Date.now();

  try {
    run = await startRun({ kind: 'database', log });
    if (run.id) log(`  run       : ops_backup_runs#${run.id} (running)`);

    log('  dump      : backup() en cours…');
    snapshotDir = await backupImpl();

    const localManifest = JSON.parse(await readFile(join(snapshotDir, MANIFEST_NAME), 'utf8'));
    const entries = (await readdir(snapshotDir, { withFileTypes: true }))
      .filter((entry) => entry.isFile())
      .map((entry) => entry.name)
      .sort();
    const dataFiles = entries.filter((name) => name !== MANIFEST_NAME);
    if (dataFiles.length === 0) {
      throw new Error('le dump ne contient aucun fichier de données.');
    }

    const files = [];
    let encryptedTotal = 0;
    for (const name of dataFiles) {
      const plain = await readFile(join(snapshotDir, name));
      const compressed = await gzip(plain, { level: 9 });
      const objectKey = `${config.prefix}/${stamp}/${name}.gz.enc`;
      const encrypted = encryptBuffer(compressed, {
        key: config.key,
        keyId: config.keyId,
        aad: objectKey,
      });
      await putObject(aws, config, objectKey, encrypted, 'application/octet-stream');
      encryptedTotal += encrypted.length;
      files.push({
        name,
        objectKey,
        size: plain.length,
        gzipSize: compressed.length,
        encryptedSize: encrypted.length,
        sha256: sha256Hex(plain),
        encryptedSha256: sha256Hex(encrypted),
      });
      log(`  chiffré   ${name.padEnd(28)} ${String(plain.length).padStart(10)} o → ${String(encrypted.length).padStart(10)} o`);
    }

    const manifest = buildArchiveManifest(localManifest, {
      stamp,
      keyId: config.keyId,
      prefix: config.prefix,
      files,
      source: options.source ?? null,
      createdAt: now.toISOString(),
    });
    const manifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    const manifestKey = `${config.prefix}/${stamp}/${MANIFEST_NAME}`;
    const manifestSha256 = sha256Hex(manifestBytes);
    await putObject(aws, config, manifestKey, manifestBytes, 'application/json');

    const latest = buildLatestPointer(manifest, { manifestKey, manifestSha256 });
    await putObject(
      aws,
      config,
      `${config.prefix}/${LATEST_NAME}`,
      Buffer.from(`${JSON.stringify(latest, null, 2)}\n`, 'utf8'),
      'application/json',
    );

    const sizeBytes = encryptedTotal + manifestBytes.length;
    await finishRun(
      run.id,
      { status: 'success', objectPrefix: `${config.prefix}/${stamp}`, sizeBytes, sha256: manifestSha256 },
      { log },
    );

    log(`  manifeste : ${manifestKey} (${manifest.archive.totals.tables} tables, ${manifest.archive.totals.rows} lignes)`);
    log(`  latest    : ${config.prefix}/${LATEST_NAME}`);
    log(`  terminé   : ${files.length} fichiers, ${sizeBytes} octets téléversés en ${((Date.now() - startedAt) / 1000).toFixed(1)}s`);

    let pruned = null;
    if (options.prune !== false) {
      try {
        pruned = await prune(aws, config, { now: nowProvider(), log });
      } catch (error) {
        log(`  ! purge distante ignorée : ${truncateError(error, secrets)}`);
      }
    }

    const beat = await sendHeartbeat(config.heartbeatUrl, {
      ok: true,
      fetchImpl: heartbeatFetch,
    });
    if (beat.sent) log(beat.ok ? '  heartbeat : OK' : `  ! heartbeat : statut ${beat.status}`);

    return {
      status: 'success',
      stamp,
      prefix: config.prefix,
      objectPrefix: `${config.prefix}/${stamp}`,
      manifestKey,
      latestKey: `${config.prefix}/${LATEST_NAME}`,
      files: files.length,
      tables: manifest.archive.totals.tables,
      rows: manifest.archive.totals.rows,
      sizeBytes,
      sha256: manifestSha256,
      pruned,
    };
  } catch (error) {
    const message = truncateError(error, secrets);
    if (run.id) {
      await finishRun(
        run.id,
        { status: 'failed', objectPrefix: `${config.prefix}/${stamp}`, error: message },
        { log },
      );
    }
    const beat = await sendHeartbeat(config.heartbeatUrl, {
      ok: false,
      fetchImpl: heartbeatFetch,
    });
    if (beat.sent) log(beat.ok ? '  heartbeat : échec signalé' : '  ! heartbeat : échec du signal');
    throw new Error(message);
  } finally {
    if (snapshotDir && options.keepSnapshot !== true) {
      await rm(snapshotDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

export async function main(argv = process.argv.slice(2), options = {}) {
  const log = options.log ?? console.log;
  let args;
  try {
    args = parseOffsiteArgs(argv);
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

  try {
    const result = await runOffsiteBackup({ ...options, ...args, log });
    if (args.json) log(JSON.stringify(result, null, 2));
  } catch (error) {
    const { config } = readOffsiteConfig(options.env ?? process.env);
    const message = redactSecrets(error, config ? configSecrets(config) : []);
    log(`ERREUR : ${message}`);
    process.exitCode = /configuration hors site incomplète/.test(message) ? 2 : 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
