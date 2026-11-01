import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { cleGlobale, createLimiter, type RateLimitScope } from '../../server/middleware/rateLimit.js';

/**
 * Quota global : clé par SESSION et portée du 429.
 *
 * Régression couverte : la console Formation V2 affichait huit cartes
 * « Trop de requêtes » parce que (a) le limiteur global comptait l'IP seule —
 * tout un bureau partageait 300 requêtes / 15 min — et (b) le client gelait
 * toutes ses requêtes dès le premier 429, même ceux d'un quota ciblé.
 */

function appWith(limit: number, scope?: RateLimitScope) {
  const app = express();
  app.set('trust proxy', 1);
  app.use(createLimiter({
    limit,
    windowMs: 60_000,
    message: 'Trop de requêtes',
    scope,
    keyGenerator: cleGlobale,
  }));
  app.get('/ping', (_req, res) => {
    res.json({ ok: true });
  });
  return app;
}

function fakeReq(ip: string, authorization?: string) {
  return {
    ip,
    headers: authorization ? { authorization } : {},
  } as any;
}

describe('quota global — clé par session', () => {
  it('sépare deux utilisateurs derrière la même IP', () => {
    const alice = cleGlobale(fakeReq('203.0.113.10', 'Bearer jeton-alice'));
    const bob = cleGlobale(fakeReq('203.0.113.10', 'Bearer jeton-bob'));

    expect(alice).not.toBe(bob);
    expect(alice.startsWith('203.0.113.10#')).toBe(true);
  });

  it('partage le seau des appelants anonymes d’une même IP', () => {
    expect(cleGlobale(fakeReq('203.0.113.10')))
      .toBe(cleGlobale(fakeReq('203.0.113.10')));
  });

  it('change de seau quand le jeton est renouvelé', () => {
    expect(cleGlobale(fakeReq('203.0.113.10', 'Bearer ancien')))
      .not.toBe(cleGlobale(fakeReq('203.0.113.10', 'Bearer nouveau')));
  });

  it('ne met jamais le jeton en clair dans la clé', () => {
    const key = cleGlobale(fakeReq('203.0.113.10', 'Bearer secret-en-clair'));
    expect(key).not.toContain('secret-en-clair');
    expect(key).not.toContain('Bearer');
  });

  it('utilise l’utilisateur authentifié, pas le jeton', () => {
    const asUser = (userId: number, authorization: string) => ({
      ip: '203.0.113.10',
      headers: { authorization },
      user: { userId },
    }) as any;

    // Deux jetons du même utilisateur (refresh) partagent le même seau.
    expect(cleGlobale(asUser(7, 'Bearer ancien'))).toBe('u7');
    expect(cleGlobale(asUser(7, 'Bearer nouveau'))).toBe('u7');

    // Deux utilisateurs restent séparés.
    expect(cleGlobale(asUser(7, 'Bearer jeton')))
      .not.toBe(cleGlobale(asUser(8, 'Bearer jeton')));
  });
});

describe('quota global — portée du 429', () => {
  it('un quota ciblé répond scope=route sans geler l’application', async () => {
    const app = appWith(1, 'route');

    expect((await request(app).get('/ping')).status).toBe(200);

    const limited = await request(app).get('/ping');
    expect(limited.status).toBe(429);
    expect(limited.body).toMatchObject({
      error: 'Trop de requêtes',
      code: 'rate_limited',
      scope: 'route',
    });
    expect(limited.headers['retry-after']).toBeTruthy();
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
  });

  it('le limiteur global déclare scope=global', async () => {
    const app = appWith(1, 'global');

    expect((await request(app).get('/ping')).status).toBe(200);

    const limited = await request(app).get('/ping');
    expect(limited.status).toBe(429);
    expect(limited.body).toMatchObject({ code: 'rate_limited', scope: 'global' });
  });

  it('scope vaut route par défaut', async () => {
    const app = appWith(1);

    expect((await request(app).get('/ping')).status).toBe(200);

    const limited = await request(app).get('/ping');
    expect(limited.body.scope).toBe('route');
  });
});
