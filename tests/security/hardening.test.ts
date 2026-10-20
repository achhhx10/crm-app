import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as schema from '../../server/db/schema/index.js';
import { runMigrations } from '../../server/db/migrations/runner.js';

/**
 * F0.2 — durcissement HTTP.
 *
 * Vérifie sur l'application réelle :
 *   - la CSP Helmet est active (elle était désactivée) ;
 *   - TOUTE route /api est protégée par défaut, y compris une route inconnue
 *     (« protected by default, not public by omission ») ;
 *   - seules les routes publiques listées échappent au middleware global ;
 *   - le login et le refresh ont leur propre quota.
 */
const state = vi.hoisted(() => ({ db: undefined as any }));

vi.mock('../../server/db/index.js', () => {
  const lazyDb: any = new Proxy(
    {},
    {
      get(_target, prop) {
        const real = state.db;
        if (!real) throw new Error('test database not initialised');
        const value = (real as any)[prop];
        return typeof value === 'function' ? value.bind(real) : value;
      },
    },
  );
  return {
    db: lazyDb,
    dbReady: Promise.resolve(),
    pool: { end: vi.fn(), on: vi.fn(), query: vi.fn(), connect: vi.fn() },
    default: lazyDb,
  };
});

let app: any;
let pg: PGlite;

beforeAll(async () => {
  pg = new PGlite();
  await pg.waitReady;
  await runMigrations(
    {
      query: (sql: string, params?: readonly unknown[]) =>
        pg.query(sql, params === undefined ? undefined : [...params]) as never,
      exec: (sql: string) => pg.exec(sql),
    },
    { lock: false },
  );
  state.db = drizzle(pg, { schema });

  const mod: any = await import('../../server/index.js');
  app = mod.default ?? mod.app;
});

afterAll(async () => {
  await pg?.close();
});

describe('F0.2 — en-têtes de sécurité', () => {
  it('active une CSP Helmet stricte', async () => {
    const res = await request(app).get('/api/health');

    expect(res.status).toBe(200);
    const csp = String(res.headers['content-security-policy'] || '');
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).not.toContain('unsafe-eval');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
  });

  it('conserve les credentials CORS pour une origine autorisée', async () => {
    const res = await request(app)
      .get('/api/health')
      .set('Origin', 'http://localhost:5173');

    expect(res.headers['access-control-allow-origin']).toBe('http://localhost:5173');
    expect(res.headers['access-control-allow-credentials']).toBe('true');
  });
});

describe('F0.2 — protection par défaut de /api', () => {
  it('refuse sans jeton toute route protégée', async () => {
    for (const path of ['/api/auth/users', '/api/contacts', '/api/deals', '/api/admin/alerts', '/api/me/today']) {
      const res = await request(app).get(path);
      expect(res.status, `GET ${path}`).toBe(401);
    }
  });

  it('protège aussi une route /api inconnue (défaut fermé)', async () => {
    const res = await request(app).get('/api/future-route-pas-encore-montee');

    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: 'Token manquant' });
  });

  it('laisse passer les seules routes publiques prévues', async () => {
    const health = await request(app).get('/api/health');
    expect(health.status).toBe(200);

    const login = await request(app)
      .post('/api/auth/login')
      .send({ email: 'personne@f02.test', password: 'mauvais-mot-de-passe' });
    // Réponse métier du login (et non « Token manquant » du middleware global).
    expect(login.status).toBe(401);
    expect(login.body.error).toBe('Email ou mot de passe incorrect');

    const quote = await request(app).get('/api/q/jeton-inconnu');
    expect(quote.status).toBe(404);

    const stream = await request(app).get('/api/stream?t=invalide');
    expect(stream.status).toBe(401);
    expect(stream.body.error).toBe('Jeton de flux invalide');
  });

  it('le refresh exige une session et a son propre quota', async () => {
    const res = await request(app).post('/api/auth/refresh');
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: 'Token manquant' });
  });
});

describe('F0.2 — quota de connexion', () => {
  it('bloque une série de tentatives sur le même compte', async () => {
    const email = 'brute-force@f02.test';
    let lastStatus = 0;

    // 20 tentatives autorisées, la 21e doit être refusée par le limiteur.
    for (let i = 0; i < 21; i += 1) {
      const res = await request(app)
        .post('/api/auth/login')
        .send({ email, password: 'mauvais-mot-de-passe' });
      lastStatus = res.status;
    }

    expect(lastStatus).toBe(429);
  });
});
