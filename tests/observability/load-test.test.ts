import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_CONCURRENCY,
  DEFAULT_PATH,
  DEFAULT_REQUESTS,
  DEFAULT_URL,
  dryRunPlan,
  formatSummary,
  isLocalTarget,
  main,
  parseLoadTestArgs,
  percentile,
  remoteGuardMessage,
  runLoadTest,
  summarizeResults,
} from '../../scripts/load-test.mjs';
import {
  PG_CONNECTION_TIMEOUT_MS,
  PG_IDLE_TIMEOUT_MS,
  PG_POOL_MAX,
  PG_STATEMENT_TIMEOUT_MS,
  SSE_AGENTS_TARGET,
  SSE_BUS_MAX_LISTENERS,
  SSE_LISTENERS_PER_CONNECTION,
  SSE_TABS_PER_AGENT,
  pgPoolOptions,
} from '../../server/config/capacity.js';

/**
 * Les helpers du script de charge sont purs et testés ici : le CLI lui-même
 * n'est jamais lancé contre un réseau dans la suite. Les trois garde-fous
 * critiques sont figés :
 *   - pas de cible non locale par défaut ;
 *   - aucun jeton imprimé en dry-run ;
 *   - percentiles déterministes (même calcul que le runbook).
 */
describe('load-test — garde-fou local', () => {
  it('accepte les cibles locales usuelles', () => {
    for (const url of [
      'http://localhost:3000',
      'http://127.0.0.1:3000/api/health',
      'http://127.42.0.1:8080',
      'http://[::1]:3000',
      'http://app.localhost:3000',
      'https://localhost',
    ]) {
      expect(isLocalTarget(url), url).toBe(true);
    }
  });

  it('refuse tout hôte distant, y compris les suffixes trompeurs', () => {
    for (const url of [
      'https://crm.example.com',
      'http://localhost.evil.com',
      'http://192.168.1.20:3000',
      'http://10.0.0.5',
      'ftp://localhost',
      'pas-une-url',
    ]) {
      expect(isLocalTarget(url), url).toBe(false);
    }
  });

  it('explique le refus et nomme la variable d’autorisation', () => {
    const message = remoteGuardMessage('https://crm.example.com/api/health');
    expect(message).toContain('REFUS');
    expect(message).toContain('crm.example.com');
    expect(message).toContain('ALLOW_REMOTE_LOAD=1');
  });

  it('le CLI refuse une cible distante avec le code 2, sans requête', async () => {
    const fetchSpy = vi.fn();
    const originalFetch = globalThis.fetch;
    globalThis.fetch = fetchSpy as never;
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    try {
      const code = await main(['--url', 'https://crm.example.com', '--requests', '1'], {});
      expect(code).toBe(2);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(error).toHaveBeenCalled();
    } finally {
      globalThis.fetch = originalFetch;
      error.mockRestore();
    }
  });
});

describe('load-test — arguments et dry-run', () => {
  it('applique les valeurs par défaut locales', () => {
    const config = parseLoadTestArgs([], {});
    expect(config).toMatchObject({
      url: DEFAULT_URL,
      path: DEFAULT_PATH,
      requests: DEFAULT_REQUESTS,
      concurrency: DEFAULT_CONCURRENCY,
      token: '',
      dryRun: false,
    });
    expect(isLocalTarget(config.url)).toBe(true);
  });

  it('lit LOAD_TOKEN sans l’exposer et accepte les surcharges', () => {
    const config = parseLoadTestArgs(
      ['--url=http://localhost:4000', '--path', '/api/health/ready', '--requests', '7', '--concurrency', '3'],
      { LOAD_TOKEN: 'secret-token-value' },
    );
    expect(config.url).toBe('http://localhost:4000');
    expect(config.path).toBe('/api/health/ready');
    expect(config.requests).toBe(7);
    expect(config.concurrency).toBe(3);
    expect(config.token).toBe('secret-token-value');
  });

  it('rejette les nombres invalides et les chemins non absolus', () => {
    expect(() => parseLoadTestArgs(['--requests', '0'], {})).toThrow(/entier/);
    expect(() => parseLoadTestArgs(['--concurrency', 'abc'], {})).toThrow(/entier/);
    expect(() => parseLoadTestArgs(['--path', 'api/health'], {})).toThrow(/commencer par/);
    expect(() => parseLoadTestArgs(['--url', 'ftp://localhost'], {})).toThrow(/http/);
    expect(() => parseLoadTestArgs(['--inconnu'], {})).toThrow(/inconnue/);
  });

  it('le plan dry-run est complet et ne contient jamais le jeton', () => {
    const config = parseLoadTestArgs(
      ['--dry-run', '--path', '/api/admin/observability', '--requests', '12', '--concurrency', '4'],
      { LOAD_TOKEN: 'do-not-print-me' },
    );
    const plan = dryRunPlan(config);
    expect(plan).toMatchObject({
      dryRun: true,
      target: `${DEFAULT_URL}/api/admin/observability`,
      method: 'GET',
      requests: 12,
      concurrency: 4,
      authorization: 'Bearer [présent]',
    });
    expect(JSON.stringify(plan)).not.toContain('do-not-print-me');
  });
});

describe('load-test — statistiques', () => {
  it('calcule les percentiles par rang le plus proche', () => {
    const values = Array.from({ length: 100 }, (_value, index) => index + 1);
    expect(percentile(values, 50)).toBe(50);
    expect(percentile(values, 95)).toBe(95);
    expect(percentile(values, 99)).toBe(99);
    expect(percentile(values, 100)).toBe(100);
    expect(percentile([42], 95)).toBe(42);
    expect(percentile([], 95)).toBe(0);
    // L'entrée n'est pas mutée (le runner peut la réutiliser).
    const unsorted = [3, 1, 2];
    percentile(unsorted, 50);
    expect(unsorted).toEqual([3, 1, 2]);
  });

  it('agrège statuts, RPS et échecs sans masquer un non-2xx', () => {
    const summary = summarizeResults({
      durations: [10, 20, 30, 40],
      statusCounts: { 200: 3, 503: 1 },
      errorCount: 0,
      timeoutCount: 0,
      wallMs: 1_000,
      requests: 4,
    });
    expect(summary).toMatchObject({
      total: 4,
      ok: false,
      failures: 1,
      non2xx: 1,
      p50Ms: 20,
      p95Ms: 40,
      p99Ms: 40,
      rps: 4,
    });
  });

  it('compte les erreurs réseau et les timeouts comme échecs', () => {
    const summary = summarizeResults({
      durations: [1, 2],
      statusCounts: { 200: 1 },
      errorCount: 1,
      timeoutCount: 1,
      wallMs: 500,
      requests: 3,
    });
    expect(summary.ok).toBe(false);
    // 1 succès + 1 erreur réseau + 1 timeout : deux échecs, pas trois.
    expect(summary.failures).toBe(2);
  });

  it('le résumé lisible ne contient ni jeton ni secret', () => {
    const summary = summarizeResults({
      durations: [5],
      statusCounts: { 200: 1 },
      errorCount: 0,
      timeoutCount: 0,
      wallMs: 100,
      requests: 1,
    });
    const text = formatSummary(summary, 'http://localhost:3000/api/health');
    expect(text).toContain('p50 5 ms');
    expect(text).toContain('Résultat     : OK');
    expect(text).not.toMatch(/Bearer|token|secret/i);
  });

  it('exécute N requêtes avec une concurrence bornée (fetch injecté)', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const fetchImpl = vi.fn(async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 1));
      inFlight -= 1;
      return { status: 200, arrayBuffer: async () => new ArrayBuffer(0) };
    });

    const summary = await runLoadTest(
      { url: 'http://127.0.0.1:3000', path: '/api/health', requests: 12, concurrency: 3, timeoutMs: 1_000, token: '' },
      { fetchImpl },
    );

    expect(fetchImpl).toHaveBeenCalledTimes(12);
    expect(summary).toMatchObject({ requests: 12, ok: true, statusCounts: { 200: 12 } });
    expect(maxInFlight).toBeLessThanOrEqual(3);
  });
});

/**
 * Ces tests figent le dimensionnement de capacité sans ouvrir de connexion :
 * `server/config/capacity.ts` est volontairement pur (aucun import de `pg` ni
 * de `server/db`), donc la suite Vitest n'a pas besoin de DATABASE_URL.
 */
describe('capacité — pool PostgreSQL et bus SSE', () => {
  it('dimensionne le pool pour dix agents sans attente ni requête infinie', () => {
    // Au moins deux slots par agent (requête métier + polling/worker).
    expect(PG_POOL_MAX).toBeGreaterThanOrEqual(SSE_AGENTS_TARGET * 2);
    // Une saturation doit rendre la main, pas pendre la requête HTTP.
    expect(PG_CONNECTION_TIMEOUT_MS).toBe(5_000);
    expect(PG_CONNECTION_TIMEOUT_MS).toBeLessThan(PG_STATEMENT_TIMEOUT_MS);
    // Une requête folle est annulée avant de monopoliser un slot.
    expect(PG_STATEMENT_TIMEOUT_MS).toBe(15_000);
    expect(PG_STATEMENT_TIMEOUT_MS).toBeLessThan(PG_IDLE_TIMEOUT_MS);
    // Les connexions inactives sont rendues au serveur.
    expect(PG_IDLE_TIMEOUT_MS).toBe(30_000);
  });

  it('exporte les options réellement passées à new Pool()', () => {
    // Même fabrique que server/db/index.ts : le test couvre la config de prod.
    expect(pgPoolOptions('postgres://user:pass@db:5432/crm')).toEqual({
      connectionString: 'postgres://user:pass@db:5432/crm',
      max: 20,
      connectionTimeoutMillis: 5_000,
      idleTimeoutMillis: 30_000,
      statement_timeout: 15_000,
      application_name: 'crm-app',
    });
  });

  it('couvre le pire cas SSE de dix agents deux onglets', () => {
    // Modèle historique : 2 EventSource par onglet (cloche + activité/chat).
    const legacyListeners =
      SSE_AGENTS_TARGET * SSE_TABS_PER_AGENT * 2 * SSE_LISTENERS_PER_CONNECTION;
    expect(legacyListeners).toBe(120);
    expect(SSE_BUS_MAX_LISTENERS).toBeGreaterThanOrEqual(legacyListeners * 2);

    // Après mutualisation : 1 EventSource par onglet, 3 listeners par connexion.
    const consolidatedListeners =
      SSE_AGENTS_TARGET * SSE_TABS_PER_AGENT * SSE_LISTENERS_PER_CONNECTION;
    expect(consolidatedListeners).toBe(60);
    expect(SSE_BUS_MAX_LISTENERS).toBeGreaterThan(consolidatedListeners);
  });
});
