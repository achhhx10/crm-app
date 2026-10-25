import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * TRANSPORT RÉSEAU (V1-A) — délai, quota 429, session 401.
 *
 * `api.ts` garde un état de module (fenêtre de quota, promesse de refresh) :
 * chaque test réimporte donc le module après `vi.resetModules()`, comme
 * `tests/unit/permissions.test.ts`. Aucun réseau réel n'est ouvert : `fetch`
 * est remplacé et `window` est un double minimal (pas de jsdom dans ce projet).
 */

interface WindowStub {
  localStorage: Storage;
  sessionStorage: Storage;
  location: { pathname: string; search: string; hash: string; assign: ReturnType<typeof vi.fn> };
  dispatchEvent: ReturnType<typeof vi.fn>;
  addEventListener: ReturnType<typeof vi.fn>;
  removeEventListener: ReturnType<typeof vi.fn>;
}

function memoryStorage(entries: Record<string, string> = {}): Storage {
  const store = new Map(Object.entries(entries));
  return {
    get length() {
      return store.size;
    },
    clear: () => store.clear(),
    getItem: (key: string) => store.get(key) ?? null,
    key: (index: number) => [...store.keys()][index] ?? null,
    removeItem: (key: string) => {
      store.delete(key);
    },
    setItem: (key: string, value: string) => {
      store.set(key, value);
    },
  } as Storage;
}

function stubWindow(options: {
  pathname?: string;
  search?: string;
  hash?: string;
  local?: Record<string, string>;
  session?: Record<string, string>;
} = {}): WindowStub {
  const stub: WindowStub = {
    localStorage: memoryStorage(options.local ?? {}),
    sessionStorage: memoryStorage(options.session ?? {}),
    location: {
      pathname: options.pathname ?? '/contacts',
      search: options.search ?? '',
      hash: options.hash ?? '',
      assign: vi.fn(),
    },
    dispatchEvent: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  };
  vi.stubGlobal('window', stub);
  return stub;
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

const originalFetch = globalThis.fetch;

beforeEach(() => {
  vi.resetModules();
});

afterEach(() => {
  vi.unstubAllGlobals();
  globalThis.fetch = originalFetch;
});

/* ================================================================== *
 * 1. Délai d'attente
 * ================================================================== */
describe('délai réseau', () => {
  it('convertit un serveur muet en ApiTimeoutError typée (code « timeout »)', async () => {
    stubWindow();
    const api = await import('../../src/lib/api');
    api.REQUEST_TIMEOUT.ms = 25;

    globalThis.fetch = ((_input: unknown, init?: RequestInit) => {
      return new Promise((_resolve, reject) => {
        const signal = init?.signal;
        signal?.addEventListener('abort', () => {
          reject(new DOMException('This operation was aborted', 'AbortError'));
        });
      });
    }) as unknown as typeof fetch;

    const error = await api.api.metrics.contacts().then(
      () => null,
      (err: unknown) => err,
    );

    expect(error).toBeInstanceOf(api.ApiTimeoutError);
    expect(api.isTimeoutError(error)).toBe(true);
    expect((error as InstanceType<typeof api.ApiTimeoutError>).code).toBe('timeout');
    // Message français, jamais « Failed to fetch » ni « The operation was aborted ».
    expect(api.userFacingErrorMessage(error)).toContain('trop de temps');
    expect(api.userFacingErrorMessage(error)).not.toMatch(/failed to fetch|aborted/i);
  }, 5_000);

  it('ne confond pas une annulation avec un délai dépassé', async () => {
    stubWindow();
    const api = await import('../../src/lib/api');
    api.REQUEST_TIMEOUT.ms = 5_000;

    const cancellation = new DOMException('This operation was aborted', 'AbortError');
    globalThis.fetch = (() => Promise.reject(cancellation)) as unknown as typeof fetch;

    const error = await api.api.metrics.contacts().then(
      () => null,
      (err: unknown) => err,
    );

    // L'annulation remonte TELLE QUELLE : l'écran n'a rien à afficher.
    expect(error).toBe(cancellation);
    expect(api.isTimeoutError(error)).toBe(false);
    expect(api.isAbortError(error)).toBe(true);
  });

  it('traduit un serveur injoignable en message actionnable', async () => {
    stubWindow();
    const api = await import('../../src/lib/api');

    globalThis.fetch = (() => Promise.reject(new TypeError('Failed to fetch'))) as unknown as typeof fetch;

    const error = await api.api.metrics.contacts().then(
      () => null,
      (err: unknown) => err,
    );

    expect(api.isNetworkError(error)).toBe(true);
    // Reste un TypeError : les écrans qui testaient ce type continuent de marcher.
    expect(error).toBeInstanceOf(TypeError);
    expect((error as Error).message).toContain('Impossible de joindre le serveur');
    expect(api.userFacingErrorMessage(error)).not.toContain('Failed to fetch');
  });
});

/* ================================================================== *
 * 2. Quota global (429)
 * ================================================================== */
describe('429 — fenêtre globale', () => {
  it('ouvre une fenêtre à partir de Retry-After et émet crm:rate-limited', async () => {
    const win = stubWindow();
    const api = await import('../../src/lib/api');

    globalThis.fetch = vi.fn(async () => jsonResponse({ error: 'Trop de requêtes' }, 429, { 'Retry-After': '7' })) as unknown as typeof fetch;

    const error = await api.api.metrics.contacts().then(
      () => null,
      (err: unknown) => err,
    );

    expect(error).toBeInstanceOf(api.ApiError);
    expect((error as InstanceType<typeof api.ApiError>).status).toBe(429);
    expect((error as InstanceType<typeof api.ApiError>).retryAfter).toBe(7);
    expect((error as Error).message).toContain('Trop de requêtes');
    expect((error as Error).message).toContain('7 s');

    expect(api.isRateLimited()).toBe(true);
    expect(api.api.isRateLimited()).toBe(true);
    expect(api.rateLimitRemainingSeconds()).toBeLessThanOrEqual(7);
    expect(api.rateLimitRemainingSeconds()).toBeGreaterThan(0);

    const event = win.dispatchEvent.mock.calls
      .map(([evt]) => evt as CustomEvent)
      .find((evt) => evt.type === api.RATE_LIMITED_EVENT);
    expect(event).toBeDefined();
    expect(event!.detail.until).toBeGreaterThan(Date.now());
  });

  it('ne tire plus AUCUNE requête pendant la fenêtre (pas de boucle de retry)', async () => {
    stubWindow();
    const api = await import('../../src/lib/api');

    const fetchMock = vi.fn(async () => jsonResponse({ error: 'Trop de requêtes' }, 429, { 'Retry-After': '30' }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    await api.api.metrics.contacts().catch(() => null);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Deuxième appel : refusé localement, sans réseau.
    await expect(api.api.metrics.contacts()).rejects.toMatchObject({ status: 429 });
    // Troisième, par un polling (« ma journée », cloche, chat…).
    await expect(api.api.auth.me()).rejects.toMatchObject({ status: 429 });

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('sans Retry-After, applique une fenêtre par défaut bornée', async () => {
    stubWindow();
    const api = await import('../../src/lib/api');

    globalThis.fetch = (async () => jsonResponse({ error: 'Trop de requêtes' }, 429)) as unknown as typeof fetch;

    await api.api.metrics.contacts().catch(() => null);
    expect(api.isRateLimited()).toBe(true);
    expect(api.rateLimitRemainingSeconds()).toBeLessThanOrEqual(api.DEFAULT_RATE_LIMIT_SECONDS);
    expect(api.MAX_RATE_LIMIT_SECONDS).toBeLessThanOrEqual(600);
  });

  it('la fenêtre se referme et les requêtes repartent', async () => {
    stubWindow();
    const api = await import('../../src/lib/api');

    const fetchMock = vi.fn(async () => jsonResponse({ totals: { all: 0 } }, 200));
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    api.openRateLimitWindow(30);
    await expect(api.api.metrics.contacts()).rejects.toMatchObject({ status: 429 });
    expect(fetchMock).not.toHaveBeenCalled();

    api.clearRateLimitWindow();
    await api.api.metrics.contacts();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

/* ================================================================== *
 * 3. 401 — pas de perte de contexte, motif explicite
 * ================================================================== */
describe('401 — session et contexte', () => {
  it('mémorise la route et le motif, purge, et NE recharge PAS la page', async () => {
    const win = stubWindow({
      pathname: '/contacts',
      search: '?stage=rdv',
      local: {
        crm_token: 'jeton',
        crm_user: JSON.stringify({ id: 7, name: 'Agent', role: 'agent' }),
      },
    });
    const api = await import('../../src/lib/api');

    globalThis.fetch = (async () =>
      jsonResponse({ error: 'Compte désactivé. Contactez votre administrateur.' }, 401)) as unknown as typeof fetch;

    const error = await api.api.auth.me().then(
      () => null,
      (err: unknown) => err,
    );

    expect(error).toBeInstanceOf(api.ApiError);
    expect((error as InstanceType<typeof api.ApiError>).status).toBe(401);
    expect((error as Error).message).toContain('désactivé');

    // La route demandée survit à la purge, query comprise.
    expect(win.sessionStorage.getItem(api.RETURN_TO_KEY)).toBe('/contacts?stage=rdv');
    expect(api.peekReturnTo()).toBe('/contacts?stage=rdv');
    expect(api.consumeReturnTo()).toBe('/contacts?stage=rdv');
    expect(api.peekReturnTo()).toBeNull();

    // Le motif est explicite, pas « session expirée ».
    expect(api.peekSessionNotice()).toEqual({
      reason: 'account_disabled',
      message: 'Votre compte a été désactivé. Contactez votre administrateur.',
    });

    // Session purgée + contexte prévenu (le routeur redirige, pas un reload).
    expect(win.localStorage.getItem('crm_token')).toBeNull();
    expect(win.localStorage.getItem('crm_user')).toBeNull();
    expect(win.dispatchEvent.mock.calls.some(([evt]) => (evt as CustomEvent).type === api.SESSION_CLEARED_EVENT)).toBe(true);
    expect(win.location.assign).not.toHaveBeenCalled();
  });

  it('classe les trois refus distincts et laisse « expiré » pour le reste', async () => {
    stubWindow();
    const api = await import('../../src/lib/api');

    expect(api.classifySessionRefusal('Utilisateur non trouvé')).toBe('account_missing');
    expect(api.classifySessionRefusal('Compte désactivé. Contactez votre administrateur.')).toBe('account_disabled');
    expect(api.classifySessionRefusal('Session révoquée. Reconnectez-vous.')).toBe('session_revoked');
    expect(api.classifySessionRefusal('Token invalide')).toBe('expired');
    expect(api.classifySessionRefusal(undefined)).toBe('expired');
    expect(api.classifySessionRefusal({ code: 'account_disabled' })).toBe('account_disabled');

    // Chaque motif a son propre message, aucun n'est « Session expirée » générique.
    const messages = (['account_missing', 'account_disabled', 'session_revoked'] as const).map(
      (reason) => api.sessionEndMessage(reason),
    );
    expect(new Set(messages).size).toBe(3);
    for (const message of messages) {
      expect(message).not.toBe(api.sessionEndMessage('expired'));
      expect(message.length).toBeGreaterThan(20);
    }
  });

  it('un refus générique ultérieur n’écrase pas un motif précis', async () => {
    stubWindow({ local: { crm_token: 'jeton' } });
    const api = await import('../../src/lib/api');

    globalThis.fetch = (async () =>
      jsonResponse({ error: 'Compte désactivé. Contactez votre administrateur.' }, 401)) as unknown as typeof fetch;
    await api.api.auth.me().catch(() => null);
    expect(api.peekSessionNotice()?.reason).toBe('account_disabled');

    // Le 401 du refresh (générique) arrive après celui de la requête : il ne
    // doit pas remplacer « compte désactivé » par « session expirée ».
    globalThis.fetch = (async () => jsonResponse({ error: 'Token invalide' }, 401)) as unknown as typeof fetch;
    await api.api.auth.me().catch(() => null);
    expect(api.peekSessionNotice()?.reason).toBe('account_disabled');
  });

  it('POST /auth/login garde son 401 métier : aucune purge, aucun motif', async () => {
    const win = stubWindow({
      pathname: '/login',
      local: {
        crm_token: 'ancien-jeton',
        crm_user: JSON.stringify({ id: 7, role: 'agent' }),
      },
    });
    const api = await import('../../src/lib/api');

    globalThis.fetch = (async () =>
      jsonResponse({ error: 'Email ou mot de passe incorrect' }, 401)) as unknown as typeof fetch;

    const error = await api.api.auth.login('x@y.ch', 'mauvais').then(
      () => null,
      (err: unknown) => err,
    );

    expect((error as InstanceType<typeof api.ApiError>).status).toBe(401);
    // La session précédente n'est pas cassée par un simple mot de passe faux,
    // et surtout l'écran ne recharge pas : le message d'erreur reste visible.
    expect(win.localStorage.getItem('crm_token')).toBe('ancien-jeton');
    expect(win.sessionStorage.getItem(api.SESSION_NOTICE_KEY)).toBeNull();
    expect(win.sessionStorage.getItem(api.RETURN_TO_KEY)).toBeNull();
    expect(win.location.assign).not.toHaveBeenCalled();
  });

  it('une connexion réussie efface le motif et la destination mémorisés', async () => {
    const win = stubWindow({
      pathname: '/login',
      session: { crm_return_to: '/contacts', crm_session_notice: 'account_disabled' },
    });
    const api = await import('../../src/lib/api');

    api.saveSession('nouveau-jeton', { id: 9, name: 'Rep', role: 'agent' });

    expect(win.sessionStorage.getItem(api.RETURN_TO_KEY)).toBeNull();
    expect(win.sessionStorage.getItem(api.SESSION_NOTICE_KEY)).toBeNull();
    expect(win.localStorage.getItem('crm_token')).toBe('nouveau-jeton');
  });
});
