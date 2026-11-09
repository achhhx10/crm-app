import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  OPS_HTTP_5XX_WINDOW_DEFAULT_MIN,
  OPS_HTTP_5XX_WINDOW_ENV,
  hashClientIp,
  readOpsHttp5xxWindowMinutes,
  readOpsHttpCheck,
  recordHttpRequest,
  resetHttpMetricsForTests,
  sanitizeRequestPath,
  structuredRequestLogger,
} from '../../server/middleware/requestLogger.js';

/**
 * Logs structurés + compteur 5xx.
 *
 * Le middleware est monté sur une application Express MINIMALE : on isole le
 * comportement du logger (X-Request-Id, ligne JSON, compteurs, confidentialité)
 * de `server/index.ts` et de la base de données.
 */

const UUID_V4 =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Laisse le temps à l'évènement `finish` d'être émis avant d'inspecter les logs. */
async function flushEvents(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

function buildApp(): express.Express {
  const app = express();
  app.set('trust proxy', 1);
  app.use(structuredRequestLogger);
  app.use(express.json({ limit: '1mb' }));

  app.get('/api/ok', (_req, res) => {
    res.json({ ok: true });
  });

  // Route publique dont le jeton EST le secret.
  app.get('/api/q/:token', (_req, res) => {
    res.json({ ok: true });
  });

  // Simule une session authentifiée : `user` est posé AVANT la réponse, donc
  // avant l'évènement `finish` qui lit l'utilisateur.
  app.get('/api/me', (req, res) => {
    (req as express.Request & { user?: { userId?: number } }).user = { userId: 42 };
    res.json({ ok: true });
  });

  app.post('/api/contacts', (_req, res) => {
    res.status(201).json({ ok: true });
  });

  // Un chemin contenant une e-mail encodée : le logger doit la masquer.
  app.get('/api/users/:email', (_req, res) => {
    res.json({ ok: true });
  });

  app.get('/api/boom', () => {
    // Le message contient une fausse PII : il ne doit jamais finir dans les
    // logs de requête (le logger ne journalise ni corps ni message d'erreur).
    throw new Error('boom for jean.dupont@example.test');
  });

  app.use(
    (
      _err: unknown,
      _req: express.Request,
      res: express.Response,
      _next: express.NextFunction,
    ) => {
      res.status(500).json({ error: 'Erreur serveur interne' });
    },
  );

  return app;
}

let app: express.Express;
let stdout: string[];
let stderr: string[];
let spies: Array<{ mockRestore: () => void }>;

beforeEach(() => {
  resetHttpMetricsForTests();
  stdout = [];
  stderr = [];
  spies = [
    vi.spyOn(console, 'log').mockImplementation((...args: any[]) => {
      stdout.push(args.map((arg) => String(arg)).join(' '));
    }),
    vi.spyOn(console, 'error').mockImplementation((...args: any[]) => {
      stderr.push(args.map((arg) => String(arg)).join(' '));
    }),
  ];
  app = buildApp();
});

afterEach(() => {
  for (const spy of spies) spy.mockRestore();
  resetHttpMetricsForTests();
});

function parsedLines(lines: string[]): Array<Record<string, any>> {
  return lines.map((line) => JSON.parse(line) as Record<string, any>);
}

describe('middleware de logs structurés', () => {
  it('pose un X-Request-Id unique et journalise une ligne JSON complète', async () => {
    const first = await request(app).get('/api/ok');
    await flushEvents();
    const second = await request(app).get('/api/ok');
    await flushEvents();

    const firstId = first.headers['x-request-id'];
    const secondId = second.headers['x-request-id'];
    expect(firstId).toMatch(UUID_V4);
    expect(secondId).toMatch(UUID_V4);
    expect(secondId).not.toBe(firstId);

    const lines = parsedLines(stdout);
    expect(lines).toHaveLength(2);

    const line = lines[0];
    expect(line).toMatchObject({
      event: 'http_request',
      level: 'info',
      requestId: firstId,
      method: 'GET',
      path: '/api/ok',
      status: 200,
    });
    expect(Number.isNaN(Date.parse(line.timestamp))).toBe(false);
    expect(typeof line.durationMs).toBe('number');
    expect(line.durationMs).toBeGreaterThanOrEqual(0);
    // L'IP est hachée, jamais en clair.
    expect(line.ipHash).toMatch(/^[a-f0-9]{16}$/);
    expect(stdout.join('\n')).not.toContain('127.0.0.1');
    expect(lines[1].requestId).toBe(secondId);
  });

  it('ajoute userId quand la requête est authentifiée, et l’omet sinon', async () => {
    await request(app).get('/api/ok');
    await request(app).get('/api/me');
    await flushEvents();

    const [anonymous, authenticated] = parsedLines(stdout);
    expect(anonymous).not.toHaveProperty('userId');
    expect(authenticated.userId).toBe(42);
  });

  it('compte chaque requête et incrémente le compteur sur un 500 simulé', async () => {
    await request(app).get('/api/ok');
    const boom = await request(app).get('/api/boom');
    await flushEvents();

    expect(boom.status).toBe(500);
    const check = readOpsHttpCheck();
    expect(check.totalRequests).toBe(2);
    expect(check.errors5xx).toBe(1);
    expect(check.ok).toBe(false);
    expect(check.last5xxPath).toBe('/api/boom');
    expect(check.last5xxAt).not.toBeNull();
    expect(Number.isNaN(Date.parse(check.last5xxAt!))).toBe(false);

    // Un 5xx part sur stderr, en JSON structuré.
    const errorLines = parsedLines(stderr);
    expect(errorLines).toHaveLength(1);
    expect(errorLines[0]).toMatchObject({
      event: 'http_request',
      level: 'error',
      status: 500,
      path: '/api/boom',
      requestId: boom.headers['x-request-id'],
    });
  });

  it('ne journalise ni query string, ni jeton d’URL, ni en-tête Authorization', async () => {
    await request(app)
      .get('/api/q/super-secret-quote-token?t=super-secret-sse-token&access_token=another-secret')
      .set('Authorization', 'Bearer super-secret-bearer');
    await request(app)
      .post('/api/contacts')
      .send({
        email: 'jean.dupont@example.test',
        phone: '+41791234567',
        password: 'super-secret-password',
        businessName: 'PII Corp',
      });
    await flushEvents();

    const raw = [...stdout, ...stderr].join('\n');
    for (const forbidden of [
      'super-secret-quote-token',
      'super-secret-sse-token',
      'another-secret',
      'super-secret-bearer',
      'jean.dupont@example.test',
      '+41791234567',
      'super-secret-password',
      'PII Corp',
      '127.0.0.1',
      '::ffff:127.0.0.1',
    ]) {
      expect(raw, forbidden).not.toContain(forbidden);
    }

    const quote = parsedLines(stdout).find((line) => line.path.startsWith('/api/q/'));
    expect(quote?.path).toBe('/api/q/[REDACTED]');
  });

  it('masque une e-mail encodée dans le chemin', async () => {
    await request(app).get('/api/users/jean.dupont%40example.test');
    await flushEvents();

    const [line] = parsedLines(stdout);
    expect(line.path).toBe('/api/users/[REDACTED_EMAIL]');
    expect(stdout.join('\n')).not.toContain('jean.dupont');
  });
});

describe('compteur 5xx en mémoire', () => {
  it('expose des compteurs cumulés et un chemin assaini', () => {
    const at = Date.parse('2026-11-09T12:00:00.000Z');
    recordHttpRequest({
      method: 'POST',
      path: '/api/q/secret-token?t=secret',
      status: 500,
      requestId: 'req-1',
      at,
    });
    recordHttpRequest({
      method: 'GET',
      path: '/api/ok',
      status: 204,
      requestId: 'req-2',
      at: at + 1_000,
    });

    const check = readOpsHttpCheck(at + 2_000, {});
    expect(check).toEqual({
      ok: false,
      totalRequests: 2,
      errors5xx: 1,
      last5xxAt: new Date(at).toISOString(),
      last5xxPath: '/api/q/[REDACTED]',
    });
  });

  it('repasse à ok=true quand le dernier 5xx sort de la fenêtre', () => {
    const at = Date.parse('2026-11-09T12:00:00.000Z');
    recordHttpRequest({
      method: 'GET',
      path: '/api/boom',
      status: 503,
      requestId: 'req-old',
      at,
    });

    // 14 min : encore dans la fenêtre de 15 min.
    expect(readOpsHttpCheck(at + 14 * 60_000, {}).ok).toBe(false);
    // 16 min : hors fenêtre, mais le total depuis le boot reste visible.
    const expired = readOpsHttpCheck(at + 16 * 60_000, {});
    expect(expired).toMatchObject({ ok: true, errors5xx: 1, totalRequests: 1 });
    expect(expired.last5xxAt).toBe(new Date(at).toISOString());
  });

  it('lit OPS_HTTP_5XX_WINDOW_MIN avec un repli sûr sur 15', () => {
    expect(readOpsHttp5xxWindowMinutes({})).toBe(OPS_HTTP_5XX_WINDOW_DEFAULT_MIN);
    expect(readOpsHttp5xxWindowMinutes({ [OPS_HTTP_5XX_WINDOW_ENV]: '5' })).toBe(5);
    expect(readOpsHttp5xxWindowMinutes({ [OPS_HTTP_5XX_WINDOW_ENV]: ' 30 ' })).toBe(30);
    expect(readOpsHttp5xxWindowMinutes({ [OPS_HTTP_5XX_WINDOW_ENV]: '0' })).toBe(15);
    expect(readOpsHttp5xxWindowMinutes({ [OPS_HTTP_5XX_WINDOW_ENV]: '-3' })).toBe(15);
    expect(readOpsHttp5xxWindowMinutes({ [OPS_HTTP_5XX_WINDOW_ENV]: 'abc' })).toBe(15);
  });

  it('respecte une fenêtre configurée plus courte', () => {
    const at = Date.parse('2026-11-09T12:00:00.000Z');
    recordHttpRequest({ method: 'GET', path: '/api/boom', status: 500, at });

    const env = { [OPS_HTTP_5XX_WINDOW_ENV]: '5' };
    expect(readOpsHttpCheck(at + 4 * 60_000, env).ok).toBe(false);
    expect(readOpsHttpCheck(at + 6 * 60_000, env).ok).toBe(true);
  });

  it('assainit les chemins sensibles de façon unitaire', () => {
    expect(sanitizeRequestPath('/api/q/abc123?t=secret')).toBe('/api/q/[REDACTED]');
    expect(sanitizeRequestPath('/api/public/recruitment/invitation/abc/confirm')).toBe(
      '/api/public/recruitment/invitation/[REDACTED]/confirm',
    );
    expect(sanitizeRequestPath('/api/public/recruitment/set-password/abc')).toBe(
      '/api/public/recruitment/set-password/[REDACTED]',
    );
    expect(sanitizeRequestPath('/api/contacts?email=jean%40example.test')).toBe('/api/contacts');
    expect(sanitizeRequestPath('/api/users/jean.doe@example.test')).toBe(
      '/api/users/[REDACTED_EMAIL]',
    );
    expect(sanitizeRequestPath('')).toBe('/');
  });

  it('hache l’IP de façon stable et tronquée', () => {
    expect(hashClientIp(undefined)).toBeNull();
    expect(hashClientIp('')).toBeNull();
    const hash = hashClientIp('203.0.113.7');
    expect(hash).toMatch(/^[a-f0-9]{16}$/);
    expect(hash).toBe(hashClientIp('203.0.113.7'));
    expect(hash).not.toBe(hashClientIp('203.0.113.8'));
    expect(hash).not.toContain('203.0.113.7');
  });
});
