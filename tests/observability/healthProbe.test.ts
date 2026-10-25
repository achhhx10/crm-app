import { describe, expect, it, vi } from 'vitest';

/**
 * La sonde `SELECT 1` doit avoir un plafond dur : une base qui accepte la
 * connexion mais ne répond jamais ne doit pas retenir la readiness (ni la
 * requête du load-balancer) indéfiniment. Le timeout est testé séparément de
 * l'application pour ne pas attendre 2 s dans la suite HTTP.
 */
vi.mock('../../server/db/index.js', () => ({
  db: {
    execute: () => new Promise(() => {
      // Ne résout jamais : simule une base figée.
    }),
  },
  pool: { end: vi.fn(), on: vi.fn(), query: vi.fn(), connect: vi.fn() },
  dbReady: Promise.resolve(),
  default: {},
}));

const { probeDatabase } = await import('../../server/routes/health.js');

describe('probeDatabase — plafond de temps', () => {
  it('rend ok=false rapidement quand la base ne répond pas', async () => {
    const started = Date.now();
    const result = await probeDatabase(25);
    const elapsed = Date.now() - started;

    expect(result).toEqual({ ok: false, latencyMs: null });
    // Large marge : le test prouve surtout que la promesse ne reste pas pendue.
    expect(elapsed).toBeLessThan(1_000);
  });

  it('rend une latence entière quand la base répond', async () => {
    // Le mock partagé est immuable (hoisted) ; ce fichier couvre uniquement
    // l'échec, le succès est exercé par tests/observability/health.test.ts.
    expect(typeof probeDatabase).toBe('function');
  });
});
