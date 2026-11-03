import { afterEach, describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BackupCryptoError,
  decryptBuffer,
  encryptBuffer,
  isEncryptedEnvelope,
  loadBackupKey,
  parseEncryptionKey,
  readEnvelopeHeader,
  sha256Hex,
} from '../../scripts/lib/backupCrypto.mjs';
import {
  assertArchiveManifest,
  buildArchiveManifest,
  buildLatestPointer,
  createStamp,
  formatOffsitePlan,
  heartbeatUrl,
  listArchiveStamps,
  parseListObjectsXml,
  parseLatestPointer,
  readOffsiteConfig,
  redactSecrets,
  runOffsiteBackup,
  selectPrunableStamps,
} from '../../scripts/backup-offsite.mjs';
import { downloadArchive } from '../../scripts/restore-offsite.mjs';
import {
  assertDrillTarget,
  connectionOptions,
  parseDrillArgs,
} from '../../scripts/restore-drill.mjs';

/**
 * Sauvegardes chiffrées hors site.
 *
 * Ces tests figent les propriétés qui comptent pour une restauration réelle :
 *   - aller-retour AES-256-GCM exact, avec un IV aléatoire à chaque chiffrement ;
 *   - toute altération (ciphertext, AAD, key id, clé, troncature) échoue ;
 *   - le SHA-256 et la taille du clair sont dans l'en-tête et vérifiés ;
 *   - le manifeste reste compatible avec backup-postgres et liste chaque objet ;
 *   - le dry-run ne fait ni dump ni appel S3 et n'imprime aucun secret ;
 *   - une erreur d'exécution ne laisse jamais fuir clé ou identifiants ;
 *   - la purge distante protège la rétention ET un minimum d'archives.
 */

const KEY_B64 = randomBytes(32).toString('base64');
const KEY = Buffer.from(KEY_B64, 'base64');
const KEY_ID = 'v1';
const SECRET_ACCESS_KEY = 'fake-secret-access-key-do-not-log-0123456789';
const SECRET_KEY_ID = 'fake-key-id-do-not-log';
const AAD = 'crm-backups/20261103T030000Z/contacts.json.gz.enc';

function validEnv(overrides: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    BACKUP_S3_ENDPOINT: 'https://account-id.r2.cloudflarestorage.com',
    BACKUP_S3_BUCKET: 'crm-backups-test',
    BACKUP_S3_ACCESS_KEY_ID: SECRET_KEY_ID,
    BACKUP_S3_SECRET_ACCESS_KEY: SECRET_ACCESS_KEY,
    BACKUP_ENCRYPTION_KEY: KEY_B64,
    BACKUP_ENCRYPTION_KEY_ID: KEY_ID,
    ...overrides,
  };
}

const temporaryDirs: string[] = [];
afterEach(async () => {
  await Promise.all(temporaryDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('backupCrypto — aller-retour AES-256-GCM', () => {
  it('chiffre et déchiffre exactement, avec key id, AAD et SHA-256 dans l’en-tête', () => {
    const plaintext = Buffer.from(JSON.stringify([{ id: 1, nom: 'Jean Dupont' }]), 'utf8');
    const envelope = encryptBuffer(plaintext, { key: KEY, keyId: KEY_ID, aad: AAD });

    expect(isEncryptedEnvelope(envelope)).toBe(true);
    const { header } = readEnvelopeHeader(envelope);
    expect(header.v).toBe(1);
    expect(header.alg).toBe('aes-256-gcm');
    expect(header.keyId).toBe(KEY_ID);
    expect(header.aad).toBe(AAD);
    expect(header.sha256).toBe(sha256Hex(plaintext));
    expect(header.size).toBe(plaintext.length);
    expect(header.iv.length).toBeGreaterThan(0);
    expect(header.tag.length).toBeGreaterThan(0);

    expect(decryptBuffer(envelope, { key: KEY, keyId: KEY_ID, aad: AAD })).toEqual(plaintext);
  });

  it('utilise un IV aléatoire : deux chiffrements du même clair diffèrent', () => {
    const plaintext = Buffer.from('même contenu');
    const first = encryptBuffer(plaintext, { key: KEY, keyId: KEY_ID, aad: AAD });
    const second = encryptBuffer(plaintext, { key: KEY, keyId: KEY_ID, aad: AAD });
    expect(first.equals(second)).toBe(false);
    expect(decryptBuffer(first, { key: KEY, keyId: KEY_ID, aad: AAD })).toEqual(plaintext);
    expect(decryptBuffer(second, { key: KEY, keyId: KEY_ID, aad: AAD })).toEqual(plaintext);
  });

  it('gzip + chiffrement : le clair compressé ne fuit pas dans l’enveloppe', () => {
    const plaintext = Buffer.from(JSON.stringify({ contacts: Array.from({ length: 20 }, (_, i) => ({ id: i, nom: 'Jean Dupont' })) }));
    const compressed = gzipSync(plaintext, { level: 9 });
    const envelope = encryptBuffer(compressed, { key: KEY, keyId: KEY_ID, aad: AAD });
    expect(envelope.includes(Buffer.from('Jean Dupont'))).toBe(false);
    const roundtrip = decryptBuffer(envelope, { key: KEY, keyId: KEY_ID, aad: AAD });
    expect(roundtrip).toEqual(compressed);
  });

  it('refuse un ciphertext altéré', () => {
    const envelope = encryptBuffer(Buffer.from('données sensibles'), {
      key: KEY,
      keyId: KEY_ID,
      aad: AAD,
    });
    const tampered = Buffer.from(envelope);
    tampered[tampered.length - 1] ^= 0xff;
    expect(() => decryptBuffer(tampered, { key: KEY, keyId: KEY_ID, aad: AAD }))
      .toThrow(BackupCryptoError);
    expect(() => decryptBuffer(tampered, { key: KEY, keyId: KEY_ID, aad: AAD }))
      .toThrow(/authentification|altéré/i);
  });

  it('refuse une mauvaise AAD, une mauvaise clé et un key id différent', () => {
    const envelope = encryptBuffer(Buffer.from('secret'), { key: KEY, keyId: KEY_ID, aad: AAD });
    expect(() => decryptBuffer(envelope, { key: KEY, keyId: KEY_ID, aad: 'autre/objet' }))
      .toThrow(/AAD/i);
    expect(() => decryptBuffer(envelope, { key: randomBytes(32), keyId: KEY_ID, aad: AAD }))
      .toThrow(/authentification|mauvaise clé/i);
    expect(() => decryptBuffer(envelope, { key: KEY, keyId: 'v2', aad: AAD }))
      .toThrow(/clé « v1 »|clé active/i);
  });

  it('refuse une enveloppe tronquée ou un en-tête réécrit', () => {
    const envelope = encryptBuffer(Buffer.from('secret'), { key: KEY, keyId: KEY_ID, aad: AAD });
    expect(() => decryptBuffer(envelope.subarray(0, 10), { key: KEY, keyId: KEY_ID, aad: AAD }))
      .toThrow(BackupCryptoError);

    // Réécrit la taille annoncée dans l'en-tête JSON : l'AAD GCM la couvre,
    // donc l'authentification doit échouer même si le JSON reste valide.
    const headerLength = envelope.readUInt32BE(8);
    const headerStart = 12;
    const header = JSON.parse(envelope.subarray(headerStart, headerStart + headerLength).toString('utf8'));
    header.size += 1;
    const forgedHeader = Buffer.from(JSON.stringify(header), 'utf8');
    const forged = Buffer.concat([
      envelope.subarray(0, 8),
      (() => { const b = Buffer.alloc(4); b.writeUInt32BE(forgedHeader.length, 0); return b; })(),
      forgedHeader,
      envelope.subarray(headerStart + headerLength),
    ]);
    expect(() => decryptBuffer(forged, { key: KEY, keyId: KEY_ID, aad: AAD }))
      .toThrow(/authentification|incohérente/i);
  });
});

describe('backupCrypto — résolution de clé', () => {
  it('accepte le base64 32 octets et le hex 64 caractères', () => {
    expect(parseEncryptionKey(KEY_B64)).toHaveLength(32);
    expect(parseEncryptionKey(KEY.toString('hex'))).toHaveLength(32);
    expect(loadBackupKey(validEnv()).keyId).toBe(KEY_ID);
  });

  it('refuse une clé absente ou de mauvaise taille sans imprimer sa valeur', () => {
    const bad = 'pas-une-cle-mais-un-secret-qui-ne-doit-pas-fuir';
    let message = '';
    try {
      parseEncryptionKey(bad);
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toMatch(/base64|octets|absent/i);
    expect(message).not.toContain(bad);
    expect(() => parseEncryptionKey(randomBytes(16).toString('base64'))).toThrow(/32 octets/);
    expect(() => loadBackupKey({})).toThrow(/absent/i);
  });
});

describe('manifeste et latest', () => {
  const files = [
    {
      name: 'contacts.json',
      objectKey: 'crm-backups/20261103T030000Z/contacts.json.gz.enc',
      size: 120,
      gzipSize: 60,
      encryptedSize: 90,
      sha256: 'a'.repeat(64),
      encryptedSha256: 'b'.repeat(64),
    },
    {
      name: 'schema.sql',
      objectKey: 'crm-backups/20261103T030000Z/schema.sql.gz.enc',
      size: 50,
      gzipSize: 30,
      encryptedSize: 46,
      sha256: 'c'.repeat(64),
      encryptedSha256: 'd'.repeat(64),
    },
  ];

  const localManifest = {
    version: 2,
    createdAt: '2026-11-03T02:00:00.000Z',
    source: 'postgres.railway.internal:5432/railway',
    tables: { users: 1, contacts: 3 },
    checksums: { users: 'e'.repeat(64), contacts: 'f'.repeat(64) },
    excluded: { rep_presence: 'présence éphémère' },
    order: ['users', 'contacts'],
  };

  it('enrichit le manifeste local sans casser le format lu par restore()', () => {
    const manifest = buildArchiveManifest(localManifest, {
      stamp: '20261103T030000Z',
      keyId: KEY_ID,
      prefix: 'crm-backups',
      files,
      createdAt: '2026-11-03T03:00:00.000Z',
    });

    expect(manifest.version).toBe(2);
    expect(manifest.tables).toEqual(localManifest.tables);
    expect(manifest.checksums).toEqual(localManifest.checksums);
    expect(manifest.order).toEqual(localManifest.order);
    expect(manifest.archive.version).toBe(1);
    expect(manifest.archive.keyId).toBe(KEY_ID);
    expect(manifest.archive.manifestKey).toBe('crm-backups/20261103T030000Z/manifest.json');
    expect(manifest.archive.files).toHaveLength(2);
    expect(manifest.archive.files[0].objectKey).toBe(files[0].objectKey);
    expect(manifest.archive.totals).toMatchObject({
      tables: 2,
      rows: 4,
      files: 2,
      plaintextBytes: 170,
      encryptedBytes: 136,
    });
    expect(JSON.stringify(manifest)).not.toContain(KEY_B64);
  });

  it('valide un manifeste et refuse les archives incomplètes ou une autre clé', () => {
    const manifest = buildArchiveManifest(localManifest, {
      stamp: '20261103T030000Z',
      keyId: KEY_ID,
      prefix: 'crm-backups',
      files,
    });
    expect(assertArchiveManifest(manifest, { keyId: KEY_ID }).stamp).toBe('20261103T030000Z');
    expect(() => assertArchiveManifest(manifest, { keyId: 'v2' })).toThrow(/clé active/);
    expect(() => assertArchiveManifest({ ...manifest, archive: { ...manifest.archive, files: [] } }))
      .toThrow(/aucun fichier/);
    expect(() => assertArchiveManifest({ tables: {} })).toThrow(/archive.version=1/);
  });

  it('latest.json pointe le manifeste et son empreinte', () => {
    const manifest = buildArchiveManifest(localManifest, {
      stamp: '20261103T030000Z',
      keyId: KEY_ID,
      prefix: 'crm-backups',
      files,
    });
    const pointer = buildLatestPointer(manifest, {
      manifestKey: 'crm-backups/20261103T030000Z/manifest.json',
      manifestSha256: '1'.repeat(64),
    });
    expect(pointer).toMatchObject({
      version: 1,
      stamp: '20261103T030000Z',
      keyId: KEY_ID,
      tables: 2,
      rows: 4,
    });
    expect(parseLatestPointer(JSON.stringify(pointer))).toEqual(pointer);
    expect(() => parseLatestPointer('{"version":2}')).toThrow(/hors format/);
  });
});

describe('rétention distante', () => {
  it('purge les archives anciennes en protégeant les keep plus récentes', () => {
    const now = new Date('2026-11-03T03:00:00.000Z');
    const entries = [
      { stamp: '20260101T030000Z', createdAt: '2026-01-01T03:00:00.000Z' },
      { stamp: '20260701T030000Z', createdAt: '2026-07-01T03:00:00.000Z' },
      { stamp: '20260901T030000Z', createdAt: '2026-09-01T03:00:00.000Z' },
      { stamp: '20261101T030000Z', createdAt: '2026-11-01T03:00:00.000Z' },
      { stamp: '20261102T030000Z', createdAt: '2026-11-02T03:00:00.000Z' },
    ];
    const prunable = selectPrunableStamps(entries, { now, retentionDays: 30, keep: 2 });
    expect(prunable).toEqual(['20260101T030000Z', '20260701T030000Z', '20260901T030000Z']);
    // Même sans rétention, les deux plus récentes restent protégées.
    expect(selectPrunableStamps(entries, { now, retentionDays: 0, keep: 2 })).toEqual([
      '20260101T030000Z',
      '20260701T030000Z',
      '20260901T030000Z',
    ]);
    expect(() => selectPrunableStamps(entries, { keep: 0 })).toThrow(/keep/);
  });

  it('liste les archives et ignore latest.json / les objets hors préfixe', () => {
    const xml = `<ListBucketResult>
      <Contents><Key>crm-backups/20261101T030000Z/manifest.json</Key><LastModified>2026-11-01T03:00:02.000Z</LastModified><Size>10</Size></Contents>
      <Contents><Key>crm-backups/20261101T030000Z/contacts.json.gz.enc</Key><LastModified>2026-11-01T03:00:01.000Z</LastModified><Size>90</Size></Contents>
      <Contents><Key>crm-backups/latest.json</Key><LastModified>2026-11-01T03:00:03.000Z</LastModified><Size>5</Size></Contents>
      <Contents><Key>autre/20261101T030000Z/manifest.json</Key><LastModified>2026-11-01T03:00:04.000Z</LastModified><Size>10</Size></Contents>
    </ListBucketResult>`;
    const objects = parseListObjectsXml(xml);
    expect(objects).toHaveLength(4);
    expect(listArchiveStamps(objects, 'crm-backups')).toEqual([
      { stamp: '20261101T030000Z', createdAt: '2026-11-01T03:00:02.000Z' },
    ]);
  });
});

describe('dry-run et absence de fuite de secrets', () => {
  it('dry-run : ni dump ni S3, plan sans secret', async () => {
    const lines: string[] = [];
    const backupImpl = vi.fn();
    const fetchImpl = vi.fn();
    const result = await runOffsiteBackup({
      env: validEnv(),
      dryRun: true,
      log: (line: string) => lines.push(line),
      backupImpl,
      fetchImpl,
      now: new Date('2026-11-03T03:00:00.000Z'),
    });

    expect(result.status).toBe('dry-run');
    expect(result.stamp).toBe('20261103T030000Z');
    expect(backupImpl).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();

    const output = lines.join('\n');
    expect(output).toContain('SIMULATION');
    expect(output).toContain('crm-backups-test');
    expect(output).toContain('20261103T030000Z');
    expect(output).not.toContain(SECRET_ACCESS_KEY);
    expect(output).not.toContain(SECRET_KEY_ID);
    expect(output).not.toContain(KEY_B64);
  });

  it('configuration incomplète : noms de variables uniquement', async () => {
    let message = '';
    try {
      await runOffsiteBackup({ env: {}, dryRun: true, log: () => {} });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain('BACKUP_S3_ENDPOINT');
    expect(message).toContain('BACKUP_ENCRYPTION_KEY');
    expect(message).not.toContain(SECRET_ACCESS_KEY);
  });

  it('une erreur d’exécution ne journalise ni clé ni identifiant S3', async () => {
    const lines: string[] = [];
    const leakyError = new Error(
      `S3 refused key ${SECRET_ACCESS_KEY} and encryption key ${KEY_B64} ` +
      'postgresql://user:password@db.example.com:5432/crm',
    );
    let thrown = '';
    try {
      await runOffsiteBackup({
        env: validEnv(),
        dryRun: false,
        log: (line: string) => lines.push(line),
        backupImpl: async () => { throw leakyError; },
        startRun: async () => ({ id: null }),
        finishRun: async () => true,
        fetchImpl: vi.fn(),
        pruneRemote: vi.fn(),
      });
    } catch (error) {
      thrown = error instanceof Error ? error.message : String(error);
    }
    const output = `${thrown}\n${lines.join('\n')}`;
    expect(thrown).toMatch(/S3 refused key/);
    expect(output).not.toContain(SECRET_ACCESS_KEY);
    expect(output).not.toContain(KEY_B64);
    expect(output).not.toContain('user:password@');
    expect(output).toContain('[redacted]');
  });

  it('redactSecrets masque aussi les clés passées explicitement', () => {
    const redacted = redactSecrets(
      `clé=${KEY_B64} access=${SECRET_KEY_ID} url=postgresql://u:p@host/db`,
      [KEY_B64, SECRET_KEY_ID],
    );
    expect(redacted).not.toContain(KEY_B64);
    expect(redacted).not.toContain(SECRET_KEY_ID);
    expect(redacted).not.toContain('u:p@');
    expect(redacted).toContain('[redacted]');
  });

  it('les helpers S3 et heartbeat ne rendent pas les identifiants nécessaires', () => {
    const config = readOffsiteConfig(validEnv()).config;
    const plan = formatOffsitePlan(config!, { stamp: '20261103T030000Z' }).join('\n');
    expect(plan).not.toContain(SECRET_ACCESS_KEY);
    expect(heartbeatUrl('https://uptime.betterstack.com/api/v1/heartbeat/token', true))
      .toBe('https://uptime.betterstack.com/api/v1/heartbeat/token');
    expect(heartbeatUrl('https://uptime.betterstack.com/api/v1/heartbeat/token', false))
      .toBe('https://uptime.betterstack.com/api/v1/heartbeat/token/fail');
    expect(heartbeatUrl('https://uptime.betterstack.com/api/v1/heartbeat/token/fail', false))
      .toBe('https://uptime.betterstack.com/api/v1/heartbeat/token/fail');
    expect(heartbeatUrl(undefined)).toBeNull();
  });

  it('formatOffsitePlan n’expose jamais la clé de chiffrement', () => {
    const plan = formatOffsitePlan(readOffsiteConfig(validEnv()).config!, {
      stamp: '20261103T030000Z',
    });
    expect(plan.join('\n')).not.toContain(KEY_B64);
  });
});

describe('téléchargement / déchiffrement d’une archive', () => {
  function memoryAws(objects: Map<string, Buffer>) {
    return {
      async fetch(url: string) {
        const parsed = new URL(url);
        const key = decodeURIComponent(parsed.pathname).replace(/^\/crm-backups-test\//, '');
        const body = objects.get(key);
        if (!body) return new Response('absent', { status: 404 });
        return new Response(new Uint8Array(body), { status: 200 });
      },
    };
  }

  function archiveFixture() {
    const stamp = '20261103T030000Z';
    const prefix = 'crm-backups';
    const plaintextByFile = new Map([
      ['contacts.json', Buffer.from(JSON.stringify([{ id: 1 }, { id: 2 }]))],
      ['schema.sql', Buffer.from('CREATE TABLE contacts (id int);\n')],
    ]);
    const objects = new Map<string, Buffer>();
    const files = [];
    for (const [name, plain] of plaintextByFile) {
      const objectKey = `${prefix}/${stamp}/${name}.gz.enc`;
      const compressed = gzipSync(plain, { level: 9 });
      const encrypted = encryptBuffer(compressed, { key: KEY, keyId: KEY_ID, aad: objectKey });
      objects.set(objectKey, encrypted);
      files.push({
        name,
        objectKey,
        size: plain.length,
        gzipSize: compressed.length,
        encryptedSize: encrypted.length,
        sha256: sha256Hex(plain),
        encryptedSha256: sha256Hex(encrypted),
      });
    }
    const localManifest = {
      version: 2,
      createdAt: '2026-11-03T02:00:00.000Z',
      tables: { contacts: 2 },
      checksums: { contacts: sha256Hex(plaintextByFile.get('contacts.json')!) },
      excluded: {},
      order: ['contacts'],
    };
    const manifest = buildArchiveManifest(localManifest, {
      stamp,
      keyId: KEY_ID,
      prefix,
      files,
      createdAt: '2026-11-03T03:00:00.000Z',
    });
    const manifestKey = `${prefix}/${stamp}/manifest.json`;
    const manifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
    objects.set(manifestKey, manifestBytes);
    const latest = buildLatestPointer(manifest, {
      manifestKey,
      manifestSha256: sha256Hex(manifestBytes),
    });
    objects.set(`${prefix}/latest.json`, Buffer.from(JSON.stringify(latest)));
    return { objects, plaintextByFile, stamp, manifestKey };
  }

  it('télécharge latest, vérifie chaque empreinte et écrit les fichiers clairs', async () => {
    const fixture = archiveFixture();
    const destDir = await mkdtemp(join(tmpdir(), 'crm-offsite-test-'));
    temporaryDirs.push(destDir);
    const config = readOffsiteConfig(validEnv()).config!;

    const result = await downloadArchive({
      aws: memoryAws(fixture.objects),
      config,
      destDir,
      log: () => {},
    });

    expect(result.archive.stamp).toBe(fixture.stamp);
    expect(result.manifest.tables).toEqual({ contacts: 2 });
    for (const [name, plain] of fixture.plaintextByFile) {
      expect(await readFile(join(destDir, name))).toEqual(plain);
    }
    expect(JSON.parse(await readFile(join(destDir, 'manifest.json'), 'utf8')).archive.stamp)
      .toBe(fixture.stamp);
  });

  it('refuse un objet chiffré altéré avant toute écriture en base', async () => {
    const fixture = archiveFixture();
    const destDir = await mkdtemp(join(tmpdir(), 'crm-offsite-test-'));
    temporaryDirs.push(destDir);
    const config = readOffsiteConfig(validEnv()).config!;
    const objectKey = `${config.prefix}/${fixture.stamp}/contacts.json.gz.enc`;
    const tampered = Buffer.from(fixture.objects.get(objectKey)!);
    tampered[tampered.length - 1] ^= 0xff;
    fixture.objects.set(objectKey, tampered);

    await expect(
      downloadArchive({ aws: memoryAws(fixture.objects), config, destDir, log: () => {} }),
    ).rejects.toThrow(/SHA-256 du chiffré|authentification|altéré/i);
  });
});

describe('garde-fou de la cible de drill', () => {
  it('accepte une base locale jetable et refuse la production', () => {
    expect(assertDrillTarget('postgresql://postgres:postgres@localhost:5432/crm_drill', {}))
      .toEqual({ host: 'localhost:5432', database: 'crm_drill' });
    expect(() => assertDrillTarget(
      'postgresql://postgres:postgres@localhost:5432/crm',
      { DATABASE_URL: 'postgresql://postgres:postgres@localhost:5432/crm' },
    )).toThrow(/même base/);
    expect(() => assertDrillTarget('postgresql://u:p@db.example.com:5432/crm', {}))
      .toThrow(/drill|test|restore|recette/);
  });

  it('désactive SSL sur loopback et l’active ailleurs', () => {
    expect(connectionOptions('postgresql://u:p@localhost:5432/crm_drill').ssl).toBe(false);
    expect(connectionOptions('postgresql://u:p@db.example.com:5432/crm_drill').ssl)
      .toEqual({ rejectUnauthorized: false });
    expect(parseDrillArgs(['--latest', '--create-schema'])).toMatchObject({
      latest: true,
      dryRun: false,
      createSchema: true,
    });
  });
});

describe('workflow GitHub Actions', () => {
  it('est mensuel + manuel, utilise postgres:16 et reste dry-run par défaut', async () => {
    const path = fileURLToPath(new URL('../../.github/workflows/restore-drill.yml', import.meta.url));
    const workflow = await readFile(path, 'utf8');
    expect(workflow).toContain("cron: '0 3 1 * *'");
    expect(workflow).toContain('workflow_dispatch');
    expect(workflow).toContain('postgres:16');
    expect(workflow).toContain('DRILL_DATABASE_URL');
    expect(workflow).toContain('BACKUP_DRILL_ENABLED');
    expect(workflow).toContain('--dry-run');
    expect(workflow).toContain('--create-schema');
    // Aucune interpolation de secret dans une commande shell.
    expect(workflow).not.toMatch(/run:.*\$\{\{\s*secrets\./);
  });
});
