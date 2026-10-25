import http from 'node:http';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

/**
 * Test de fumée de l'API réelle.
 *
 * server/index.ts crée l'app Express au chargement puis appelle start(), qui
 * attend `dbReady` et ouvre un port. On mocke :
 *   - server/db/index.js : aucune connexion PostgreSQL (la production n'est
 *     jamais contactée, et la CI n'a pas de base) ;
 *   - express : on capture l'instance d'app créée par le vrai code, sans
 *     laisser start() ouvrir un socket. Supertest attache ensuite l'app à son
 *     propre serveur éphémère.
 *
 * Le routeur, les middlewares (helmet, CORS, rate-limit, JSON) et le handler
 * 404 sont donc ceux de production, pas une réplique de test.
 */
const captured = vi.hoisted(() => ({ app: undefined as unknown }));

vi.mock('express', async (importOriginal) => {
  const actual = await importOriginal<typeof import('express')>();
  const realExpress = ((actual as unknown as { default?: unknown }).default ?? actual) as any;

  const factory: any = (...args: unknown[]) => {
    const app = realExpress(...args);
    captured.app = app;
    // start() appelle app.listen(PORT) : on évite un vrai socket. Supertest
    // crée son propre http.Server à partir de l'app passée.
    app.listen = () => http.createServer(app);
    return app;
  };
  Object.assign(factory, realExpress);
  factory.default = factory;
  return { ...actual, default: factory };
});

vi.mock('../../server/db/index.js', () => ({
  // `/api/health` exécute un vrai `SELECT 1` (db.execute) depuis le durcissement
  // déploiement. Le mock doit donc exposer execute, sinon la sonde rendrait 503
  // dans un test où la base est censée être saine.
  db: { execute: vi.fn().mockResolvedValue({ rows: [{ '?column?': 1 }] }) },
  dbReady: Promise.resolve(),
  pool: { end: vi.fn(), on: vi.fn(), query: vi.fn(), connect: vi.fn() },
  default: {},
}));

describe('smoke HTTP', () => {
  beforeAll(async () => {
    await import('../../server/index.js');
    expect(captured.app).toBeDefined();
  });

  afterAll(() => {
    // server/index.ts enregistre SIGTERM/SIGINT pour arrêter le pool. En test,
    // le worker Vitest reçoit ces signaux : on retire les handlers pour éviter
    // un process.exit(0) au milieu du teardown.
    process.removeAllListeners('SIGTERM');
    process.removeAllListeners('SIGINT');
  });

  it('GET /api/health répond 200 avec le contrat public', async () => {
    const response = await request(captured.app as never).get('/api/health');

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      status: 'ok',
      version: '1.1.1',
    });
    expect(typeof response.body.uptime).toBe('number');
  });

  it('une route /api inconnue est protégée par défaut (401, pas le fallback SPA)', async () => {
    const response = await request(captured.app as never).get('/api/route-inexistante');

    // F0.2 : le middleware global d'authentification précède tous les routeurs.
    // Une route inconnue ne fuit plus son existence (404) aux anonymes ; une
    // session valide obtiendrait, elle, le JSON 404 plus bas dans la pile.
    expect(response.status).toBe(401);
    expect(response.body).toEqual({ error: 'Token manquant' });
  });
});
