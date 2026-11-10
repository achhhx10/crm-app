import { PGlite } from '@electric-sql/pglite';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/pglite';
import express from 'express';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';
import healthRoutes, { isOpsBackupConfigured } from '../../server/routes/health.js';
import {
  recordHttpRequest,
  resetHttpMetricsForTests,
} from '../../server/middleware/requestLogger.js';

/**
 * `GET /api/health/ops` — diagnostic protégé par `OPS_HEALTH_TOKEN`.
 *
 * Le harnais reprend celui de `tests/observability/health.test.ts` : PGlite
 * exécute les vraies migrations, le module `db` est remplacé par un proxy qui
 * peut être « bloqué » pour prouver qu'une requête non autorisée ne touche
 * jamais la base. `workers/index.ts` est partiellement mocké pour piloter
 * `running` sans démarrer de timers (les tests montent l'app sans
 * `startServer`).
 */
const dbState = vi.hoisted(() => ({ db: undefined as any, blockDb: false }));
const workerState = vi.hoisted(() => ({
  running: false,
  lastError: null as string | null,
}));

vi.mock('../../server/db/index.js', () => {
  const lazyDb: any = new Proxy(
    {},
    {
      get(_target, prop) {
        if (dbState.blockDb) throw new Error('database must not be touched here');
        const real = dbState.db;
        if (!real) throw new Error('test database not initialised');
        const value = (real as any)[prop];
        return typeof value === 'function' ? value.bind(real) : value;
      },
    },
  );
  return {
    db: lazyDb,
    dbReady: Promise.resolve(),
    pool: {
      totalCount: 3,
      idleCount: 2,
      waitingCount: 1,
      end: vi.fn(),
      on: vi.fn(),
      query: vi.fn(),
      connect: vi.fn(),
    },
    default: lazyDb,
  };
});

vi.mock('../../server/workers/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../server/workers/index.js')>();
  const status = (intervalMs: number) => ({
    running: workerState.running,
    intervalMs,
    lastRunAt: workerState.running ? '2026-11-03T12:00:00.000Z' : null,
    lastResult: null,
    lastError: workerState.lastError,
  });
  return {
    ...actual,
    queueWorkerStatus: () => ({
      expiry: status(60_000),
      cadence: status(60_000),
      import: status(2_000),
    }),
    chatMaintenanceStatus: () => status(6 * 60 * 60 * 1000),
  };
});

const TOKEN = 'ops-health-test-token-0123456789abcdef';
const S3_ENV_NAMES = [
  'OPS_BACKUP_S3_ENDPOINT',
  'OPS_BACKUP_S3_BUCKET',
  'OPS_BACKUP_S3_ACCESS_KEY_ID',
  'OPS_BACKUP_S3_SECRET_ACCESS_KEY',
  'OPS_BACKUP_S3_SESSION_TOKEN',
  'OPS_BACKUP_S3_REGION',
  'OPS_BACKUP_S3_FORCE_PATH_STYLE',
  'OPS_BACKUP_S3_PROBE_KEY',
] as const;
const BACKUP_ENV_NAMES = [
  'BACKUP_S3_ENDPOINT',
  'BACKUP_S3_BUCKET',
  'BACKUP_S3_ACCESS_KEY_ID',
  'BACKUP_S3_SECRET_ACCESS_KEY',
  'BACKUP_ENCRYPTION_KEY',
] as const;

/** Active la porte de configuration : sauvegarde hors site réellement prévue. */
function configureBackup(): void {
  process.env.BACKUP_S3_ENDPOINT = 'https://backup-account.r2.cloudflarestorage.com';
  process.env.BACKUP_S3_BUCKET = 'private-backup-bucket';
  process.env.BACKUP_S3_ACCESS_KEY_ID = 'backup-access-key-id';
  process.env.BACKUP_S3_SECRET_ACCESS_KEY = 'super-secret-backup';
  process.env.BACKUP_ENCRYPTION_KEY = 'super-secret-encryption-key';
}

let app: any;
let pg: PGlite;
let db: any;

const savedEnv = new Map<string, string | undefined>();

async function ops(headers: Record<string, string> = {}, query = '') {
  return request(app).get(`/api/health/ops${query}`).set(headers);
}

/** Toutes les clés d'un JSON, à toute profondeur. */
function keysOf(value: unknown, acc: string[] = []): string[] {
  if (Array.isArray(value)) {
    for (const item of value) keysOf(item, acc);
  } else if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      acc.push(key);
      keysOf(child, acc);
    }
  }
  return acc;
}

beforeAll(async () => {
  for (const name of [
    'OPS_HEALTH_TOKEN',
    'SMTP_HOST',
    'BREVO_API_KEY',
    'DATABASE_URL',
    ...S3_ENV_NAMES,
    ...BACKUP_ENV_NAMES,
  ]) {
    savedEnv.set(name, process.env[name]);
  }

  pg = new PGlite();
  await pg.waitReady;
  await runMigrations(
    {
      query: (text: string, params?: readonly unknown[]) =>
        pg.query(text, params === undefined ? undefined : [...params]) as never,
      exec: (text: string) => pg.exec(text),
    },
    { lock: false },
  );

  db = drizzle(pg, { schema });
  dbState.db = db;

  // Monter le routeur de santé RÉEL, sans `server/index.ts` : ce fichier est
  // partagé par plusieurs chantiers (auth/MFA, etc.) et la route d'ops ne doit
  // pas dépendre de leur état transitoire. En production, ce routeur est monté
  // sur `/api` avant `globalApiAuth` (voir server/index.ts).
  app = express();
  app.use(express.json());
  app.use('/api', healthRoutes);
});

beforeEach(async () => {
  dbState.blockDb = false;
  workerState.running = false;
  workerState.lastError = null;

  process.env.OPS_HEALTH_TOKEN = TOKEN;
  delete process.env.SMTP_HOST;
  delete process.env.BREVO_API_KEY;
  delete process.env.DATABASE_URL;
  for (const name of [...S3_ENV_NAMES, ...BACKUP_ENV_NAMES]) delete process.env[name];

  await db.execute(sql`DELETE FROM email_outbox`);
  await db.execute(sql`DELETE FROM ops_backup_runs`);
  await db.execute(sql`
    INSERT INTO ops_backup_runs (kind, status, started_at, finished_at)
    VALUES (
      'database',
      'success',
      NOW() - INTERVAL '1 hour',
      NOW() - INTERVAL '1 hour'
    )
  `);
});

afterEach(() => {
  dbState.blockDb = false;
});

afterAll(async () => {
  for (const [name, value] of savedEnv) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  await pg?.close();
});

describe('authentification de /api/health/ops', () => {
  it('répond 404 quand OPS_HEALTH_TOKEN n’est pas configuré', async () => {
    delete process.env.OPS_HEALTH_TOKEN;
    const res = await ops({ Authorization: `Bearer ${TOKEN}` });

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'not_found' });
    expect(res.body.checks).toBeUndefined();
  });

  it('répond 401 sans jeton ou avec un jeton faux, sans toucher la base', async () => {
    dbState.blockDb = true;

    for (const headers of [
      {},
      { Authorization: 'Bearer faux' },
      { 'X-Ops-Token': 'faux' },
      { Authorization: 'Basic Zm9vOmJhcg==' },
    ]) {
      const res = await ops(headers);
      expect(res.status, JSON.stringify(headers)).toBe(401);
      expect(res.body).toEqual({ error: 'unauthorized' });
      expect(res.body.checks).toBeUndefined();
    }
  });

  it('accepte Authorization: Bearer et X-Ops-Token', async () => {
    workerState.running = true;
    configureBackup();

    for (const headers of [
      { Authorization: `Bearer ${TOKEN}` },
      { 'X-Ops-Token': TOKEN },
    ]) {
      const res = await ops(headers);
      expect(res.status, JSON.stringify(headers)).toBe(200);
      expect(res.body.status).toBe('ok');
    }
  });
});

describe('diagnostic /api/health/ops', () => {
  it('répond 200 ok quand base, migrations, workers, outbox et sauvegarde sont sains', async () => {
    workerState.running = true;
    configureBackup();
    const res = await ops({ Authorization: `Bearer ${TOKEN}` });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.status).toBe('ok');
    expect(typeof res.body.uptime).toBe('number');
    expect(Number.isNaN(Date.parse(res.body.timestamp))).toBe(false);

    expect(res.body.checks.db).toMatchObject({ ok: true });
    expect(typeof res.body.checks.db.latencyMs).toBe('number');

    expect(res.body.checks.migrations).toMatchObject({
      ok: true,
      pending: 0,
      unknown: 0,
    });
    expect(res.body.checks.migrations.expected).toBeGreaterThan(0);
    expect(res.body.checks.migrations.applied).toBe(res.body.checks.migrations.expected);

    expect(res.body.checks.workers).toMatchObject({
      ok: true,
      expiry: { running: true },
      cadence: { running: true },
      import: { running: true },
      chatMaintenance: { running: true },
    });

    expect(res.body.checks.outbox).toEqual({
      ok: true,
      pending: 0,
      failed: 0,
      oldestPendingSeconds: 0,
      smtpConfigured: false,
      emailTransport: null,
    });

    expect(res.body.checks.backup).toMatchObject({
      configured: true,
      ok: true,
      reason: null,
      staleAfterHours: 26,
    });
    expect(res.body.checks.backup.lastSuccessAt).not.toBeNull();
    expect(res.body.checks.backup.ageHours).toBeLessThanOrEqual(26);

    expect(res.body.checks.s3).toEqual({
      configured: false,
      ok: null,
      status: null,
      latencyMs: null,
    });
  });

  it('répond 200 degraded quand les workers sont arrêtés et l’outbox bloquée', async () => {
    configureBackup();
    await db.execute(sql`
      INSERT INTO email_outbox (to_email, subject, body_html, status, created_at)
      VALUES ('ops@test.ch', 'Test', '<p>secret body</p>', 'pending', NOW() - INTERVAL '20 minutes')
    `);

    const res = await ops({ Authorization: `Bearer ${TOKEN}` });

    expect(res.status).toBe(200);
    expect(res.body.status).toBe('degraded');
    expect(res.body.checks.db.ok).toBe(true);
    expect(res.body.checks.migrations.ok).toBe(true);
    expect(res.body.checks.backup.ok).toBe(true);
    expect(res.body.checks.workers.ok).toBe(false);
    expect(res.body.checks.workers.expiry.running).toBe(false);
    expect(res.body.checks.workers.chatMaintenance.running).toBe(false);
    expect(res.body.checks.outbox).toMatchObject({
      ok: false,
      pending: 1,
      failed: 0,
      smtpConfigured: false,
      emailTransport: null,
    });
    expect(res.body.checks.outbox.oldestPendingSeconds).toBeGreaterThanOrEqual(15 * 60);
  });

  it('répond 200 degraded quand la sonde S3 optionnelle est mal configurée', async () => {
    workerState.running = true;
    process.env.OPS_BACKUP_S3_BUCKET = 'private-backup-bucket';

    const res = await ops({ 'X-Ops-Token': TOKEN });

    expect(res.status).toBe(200);
    expect(res.body.status).toBe('degraded');
    expect(res.body.checks.s3).toEqual({
      configured: true,
      ok: false,
      status: null,
      latencyMs: null,
    });
    expect(JSON.stringify(res.body)).not.toContain('private-backup-bucket');
  });

  it('répond 200 degraded quand la sauvegarde hors site n’est pas configurée', async () => {
    workerState.running = true;
    // Aucune ligne de succès : sans configuration, ce n'est pas une panne.
    await db.execute(sql`DELETE FROM ops_backup_runs`);

    const res = await ops({ Authorization: `Bearer ${TOKEN}` });

    expect(res.status).toBe(200);
    expect(res.body.status).toBe('degraded');
    expect(res.body.checks.db.ok).toBe(true);
    expect(res.body.checks.migrations.ok).toBe(true);
    expect(res.body.checks.backup).toEqual({
      configured: false,
      ok: false,
      reason: 'backup_not_configured',
      lastSuccessAt: null,
      ageHours: null,
      staleAfterHours: 26,
    });
  });

  it('répond 503 critical quand la dernière sauvegarde configurée a plus de 26 h', async () => {
    workerState.running = true;
    configureBackup();
    await db.execute(sql`
      UPDATE ops_backup_runs
         SET started_at = NOW() - INTERVAL '30 hours',
             finished_at = NOW() - INTERVAL '30 hours'
    `);

    const res = await ops({ Authorization: `Bearer ${TOKEN}` });

    expect(res.status).toBe(503);
    expect(res.body.status).toBe('critical');
    expect(res.body.checks.db.ok).toBe(true);
    expect(res.body.checks.migrations.ok).toBe(true);
    expect(res.body.checks.backup).toMatchObject({
      configured: true,
      ok: false,
      reason: 'backup_stale',
    });
    expect(res.body.checks.backup.ageHours).toBeGreaterThanOrEqual(26);
  });

  it('répond 503 critical quand la sauvegarde est configurée mais sans succès', async () => {
    workerState.running = true;
    configureBackup();
    await db.execute(sql`DELETE FROM ops_backup_runs`);

    const res = await ops({ Authorization: `Bearer ${TOKEN}` });

    expect(res.status).toBe(503);
    expect(res.body.status).toBe('critical');
    expect(res.body.checks.backup).toEqual({
      configured: true,
      ok: false,
      reason: 'backup_missing',
      lastSuccessAt: null,
      ageHours: null,
      staleAfterHours: 26,
    });
  });

  it('reconnaît les alias OPS_BACKUP_S3_* et exige la clé de chiffrement', () => {
    expect(
      isOpsBackupConfigured({
        OPS_BACKUP_S3_ENDPOINT: 'https://backup-account.r2.cloudflarestorage.com',
        OPS_BACKUP_S3_BUCKET: 'private-backup-bucket',
        BACKUP_ENCRYPTION_KEY: 'super-secret-encryption-key',
      }),
    ).toBe(true);

    expect(
      isOpsBackupConfigured({
        BACKUP_S3_ENDPOINT: 'https://backup-account.r2.cloudflarestorage.com',
        BACKUP_S3_BUCKET: 'private-backup-bucket',
        BACKUP_ENCRYPTION_KEY: 'super-secret-encryption-key',
      }),
    ).toBe(true);

    // Endpoint + bucket seuls ne suffisent pas : sans clé, pas d'archive lisible.
    expect(
      isOpsBackupConfigured({
        BACKUP_S3_ENDPOINT: 'https://backup-account.r2.cloudflarestorage.com',
        BACKUP_S3_BUCKET: 'private-backup-bucket',
      }),
    ).toBe(false);
    expect(isOpsBackupConfigured({})).toBe(false);
  });

  it('répond 503 critical quand la base est injoignable', async () => {
    workerState.running = true;
    dbState.blockDb = true;

    const res = await ops({ Authorization: `Bearer ${TOKEN}` });

    expect(res.status).toBe(503);
    expect(res.body.status).toBe('critical');
    expect(res.body.checks.db).toEqual({ ok: false, latencyMs: null });
    expect(res.body.checks.migrations).toBeNull();
    expect(res.body.checks.outbox).toBeNull();
    expect(res.body.checks.backup).toBeNull();
  });

  it('répond 503 critical quand une migration est en attente', async () => {
    workerState.running = true;
    configureBackup();
    const snapshot = await db.execute(sql`
      SELECT version, checksum
        FROM schema_migrations
       WHERE version = '0046_ops_backup_runs'
    `);
    const row = (snapshot as unknown as { rows?: Array<{ version: string; checksum: string }> })
      .rows?.[0];
    expect(row).toBeTruthy();

    await db.execute(sql`DELETE FROM schema_migrations WHERE version = '0046_ops_backup_runs'`);
    try {
      const res = await ops({ Authorization: `Bearer ${TOKEN}` });

      expect(res.status).toBe(503);
      expect(res.body.status).toBe('critical');
      expect(res.body.checks.migrations).toMatchObject({ ok: false, pending: 1 });
      expect(res.body.checks.migrations.applied).toBe(
        res.body.checks.migrations.expected - 1,
      );
      // La table existe encore : seule la version appliquée manque.
      expect(res.body.checks.backup.ok).toBe(true);
    } finally {
      await db.execute(sql`
        INSERT INTO schema_migrations (version, checksum)
        VALUES (${row!.version}, ${row!.checksum})
        ON CONFLICT (version) DO NOTHING
      `);
    }
  });
});

describe('mode strict de /api/health/ops', () => {
  it('répond 200 avec ?strict=1 quand le statut est ok', async () => {
    workerState.running = true;
    configureBackup();

    for (const query of ['?strict=1', '?strict=true']) {
      const res = await ops({ Authorization: `Bearer ${TOKEN}` }, query);
      expect(res.status, query).toBe(200);
      expect(res.body.status).toBe('ok');
      expect(typeof res.body.version).toBe('string');
      expect(res.body.checks.db.ok).toBe(true);
    }
  });

  it('répond 503 avec ?strict=1 quand le statut est degraded, sans changer le corps', async () => {
    // Workers arrêtés (app montée sans startServer) : dégradation non critique.
    configureBackup();

    const strict = await ops({ Authorization: `Bearer ${TOKEN}` }, '?strict=1');
    expect(strict.status).toBe(503);
    expect(strict.body.status).toBe('degraded');
    expect(typeof strict.body.version).toBe('string');
    expect(strict.body.checks).toBeDefined();

    // Sans strict, le contrat historique reste 200 degraded.
    const normal = await ops({ Authorization: `Bearer ${TOKEN}` });
    expect(normal.status).toBe(200);
    expect(normal.body.status).toBe('degraded');

    // Mêmes champs à la racine et dans checks : seul le code HTTP change.
    expect(Object.keys(strict.body).sort()).toEqual(Object.keys(normal.body).sort());
    expect(strict.body.checks.workers.ok).toBe(false);
    expect(normal.body.checks.workers.ok).toBe(false);
    expect(strict.body.checks.backup.ok).toBe(true);
  });

  it('répond 503 dans les deux cas quand le statut est critical', async () => {
    workerState.running = true;
    dbState.blockDb = true;

    const strict = await ops({ Authorization: `Bearer ${TOKEN}` }, '?strict=1');
    expect(strict.status).toBe(503);
    expect(strict.body.status).toBe('critical');
    expect(strict.body.checks.db).toEqual({ ok: false, latencyMs: null });

    const normal = await ops({ Authorization: `Bearer ${TOKEN}` });
    expect(normal.status).toBe(503);
    expect(normal.body.status).toBe('critical');
  });

  it('ignore les valeurs autres que 1/true (contrat historique conservé)', async () => {
    configureBackup();

    for (const query of ['?strict=0', '?strict=false', '?strict=', '?strict=yes']) {
      const res = await ops({ Authorization: `Bearer ${TOKEN}` }, query);
      expect(res.status, query).toBe(200);
      expect(res.body.status).toBe('degraded');
    }
  });

  it('exige toujours le jeton d’ops en mode strict', async () => {
    dbState.blockDb = true;

    for (const headers of [
      {},
      { Authorization: 'Bearer faux' },
      { 'X-Ops-Token': 'faux' },
    ]) {
      const res = await ops(headers, '?strict=1');
      expect(res.status, JSON.stringify(headers)).toBe(401);
      expect(res.body).toEqual({ error: 'unauthorized' });
      expect(res.body.checks).toBeUndefined();
    }

    delete process.env.OPS_HEALTH_TOKEN;
    const missing = await ops({ Authorization: `Bearer ${TOKEN}` }, '?strict=1');
    expect(missing.status).toBe(404);
    expect(missing.body).toEqual({ error: 'not_found' });
  });
});

describe('détection du transport e-mail de /api/health/ops', () => {
  beforeEach(() => {
    workerState.running = true;
    configureBackup();
  });

  it('sans transport : smtpConfigured=false et emailTransport=null', async () => {
    const res = await ops({ Authorization: `Bearer ${TOKEN}` });

    expect(res.status).toBe(200);
    expect(res.body.checks.outbox).toMatchObject({
      ok: true,
      smtpConfigured: false,
      emailTransport: null,
    });
  });

  it('détecte SMTP quand seul SMTP_HOST est configuré', async () => {
    process.env.SMTP_HOST = 'smtp-relay.example.test';

    const res = await ops({ Authorization: `Bearer ${TOKEN}` });

    expect(res.status).toBe(200);
    expect(res.body.checks.outbox).toMatchObject({
      smtpConfigured: true,
      emailTransport: 'smtp',
    });
    expect(JSON.stringify(res.body)).not.toContain('smtp-relay.example.test');
  });

  it('détecte Brevo quand seul BREVO_API_KEY est configuré', async () => {
    process.env.BREVO_API_KEY = 'xkeysib-ops-health-secret';

    // Une ligne récente est envoyable par l'API HTTP : l'outbox ne doit plus
    // être signalée en dégradation faute de SMTP_HOST.
    await db.execute(sql`
      INSERT INTO email_outbox (to_email, subject, body_html, status, created_at)
      VALUES ('ops@test.ch', 'Test', '<p>body</p>', 'pending', NOW() - INTERVAL '1 minute')
    `);

    const res = await ops({ Authorization: `Bearer ${TOKEN}` });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.status).toBe('ok');
    expect(res.body.checks.outbox).toMatchObject({
      ok: true,
      pending: 1,
      smtpConfigured: true,
      emailTransport: 'brevo',
    });
    expect(JSON.stringify(res.body)).not.toContain('xkeysib-ops-health-secret');
  });

  it('privilégie Brevo quand SMTP et Brevo sont configurés', async () => {
    process.env.SMTP_HOST = 'smtp-relay.example.test';
    process.env.BREVO_API_KEY = 'xkeysib-ops-health-secret';

    const res = await ops({ Authorization: `Bearer ${TOKEN}` });

    expect(res.status).toBe(200);
    expect(res.body.checks.outbox).toMatchObject({
      smtpConfigured: true,
      emailTransport: 'brevo',
    });
  });
});

describe('confidentialité de /api/health/ops', () => {
  it('ne fuit ni DSN, ni jeton, ni secret SMTP/S3, ni corps d’e-mail, ni chemin', async () => {
    workerState.running = true;
    workerState.lastError =
      'postgresql://secret-user:super-secret-password@db.internal:5432/crm_prod';

    process.env.DATABASE_URL =
      'postgresql://secret-user:super-secret-password@db.internal:5432/crm_prod';
    process.env.SMTP_PASSWORD = 'super-secret-smtp';
    process.env.BREVO_API_KEY = 'xkeysib-super-secret-brevo';
    process.env.OPS_BACKUP_S3_BUCKET = 'private-backup-bucket';
    process.env.OPS_BACKUP_S3_SECRET_ACCESS_KEY = 'super-secret-s3';
    configureBackup();

    await db.execute(sql`
      INSERT INTO email_outbox (to_email, subject, body_html, status, created_at)
      VALUES (
        'ops@test.ch',
        'Test',
        '<p>super-secret-email-body</p>',
        'pending',
        NOW() - INTERVAL '20 minutes'
      )
    `);

    const res = await ops({ Authorization: `Bearer ${TOKEN}` });
    const raw = JSON.stringify(res.body);

    expect(raw).not.toContain('super-secret');
    expect(raw).not.toContain('secret-user');
    expect(raw).not.toContain('postgresql://');
    expect(raw).not.toContain('postgres://');
    expect(raw).not.toContain(TOKEN);
    expect(raw).not.toContain('private-backup-bucket');
    expect(raw).not.toContain('backup-account.r2.cloudflarestorage.com');
    expect(raw).not.toContain('backup-access-key-id');
    expect(raw).not.toContain('xkeysib-super-secret-brevo');
    expect(raw).not.toContain('super-secret-encryption-key');
    expect(raw).not.toContain('/Users/');
    expect(raw).not.toContain('/tmp/');
    expect(raw).not.toMatch(/"stack"| at .*\.ts:\d+/);

    // Aucune clé interdite, à toute profondeur.
    const forbiddenKey =
      /^(?:database_?url|dsn|password|token|access_?token|secret|file_?path|stack|stack_?trace|body|body_?html|email)$/i;
    expect(keysOf(res.body).filter((key) => forbiddenKey.test(key))).toEqual([]);
  });
});

describe('compteur HTTP de /api/health/ops', () => {
  beforeEach(() => {
    resetHttpMetricsForTests();
    workerState.running = true;
    configureBackup();
  });

  afterEach(() => {
    resetHttpMetricsForTests();
  });

  it('expose checks.http avec total, 5xx et dernier incident', async () => {
    recordHttpRequest({
      method: 'POST',
      path: '/api/contacts/42?token=super-secret-query',
      status: 500,
      requestId: 'req-ops-1',
      at: Date.now(),
    });
    recordHttpRequest({
      method: 'GET',
      path: '/api/ok',
      status: 200,
      requestId: 'req-ops-2',
      at: Date.now(),
    });

    const res = await ops({ Authorization: `Bearer ${TOKEN}` });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    // `checks.http` est purement additif : il ne dégrade pas le statut global.
    expect(res.body.status).toBe('ok');
    expect(res.body.checks.http).toEqual({
      ok: false,
      totalRequests: 2,
      errors5xx: 1,
      last5xxAt: expect.any(String),
      last5xxPath: '/api/contacts/42',
    });
    expect(Number.isNaN(Date.parse(res.body.checks.http.last5xxAt))).toBe(false);
    // La query string (jeton éventuel) n'est jamais recopiée dans le diagnostic.
    expect(JSON.stringify(res.body)).not.toContain('super-secret-query');
  });

  it('repasse checks.http.ok à true quand le dernier 5xx est hors fenêtre', async () => {
    recordHttpRequest({
      method: 'GET',
      path: '/api/boom',
      status: 503,
      requestId: 'req-ops-old',
      at: Date.now() - 16 * 60_000,
    });

    const res = await ops({ Authorization: `Bearer ${TOKEN}` });

    expect(res.status).toBe(200);
    expect(res.body.checks.http).toMatchObject({
      ok: true,
      errors5xx: 1,
      last5xxPath: '/api/boom',
    });
  });

  it('respecte OPS_HTTP_5XX_WINDOW_MIN', async () => {
    const previous = process.env.OPS_HTTP_5XX_WINDOW_MIN;
    process.env.OPS_HTTP_5XX_WINDOW_MIN = '1';
    try {
      recordHttpRequest({
        method: 'GET',
        path: '/api/boom',
        status: 500,
        requestId: 'req-ops-window',
        at: Date.now() - 2 * 60_000,
      });

      const res = await ops({ Authorization: `Bearer ${TOKEN}` });

      expect(res.status).toBe(200);
      expect(res.body.checks.http).toMatchObject({ ok: true, errors5xx: 1 });
    } finally {
      if (previous === undefined) delete process.env.OPS_HTTP_5XX_WINDOW_MIN;
      else process.env.OPS_HTTP_5XX_WINDOW_MIN = previous;
    }
  });
});
