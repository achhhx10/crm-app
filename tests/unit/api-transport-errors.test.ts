import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * TRANSPORT UNIFIÉ (Vague 4) — les SIX transports lèvent une `ApiError`.
 *
 *   1. request()             (fetch JSON)
 *   2. downloadProtected()   (blob protégé : export CSV/JSON)
 *   3. import.excel          (multipart sans progression)
 *   4. importWithProgress    (XHR + progression)
 *   5. import.createJob      (XHR + progression)
 *   6. import.jobErrorsCsv   (blob protégé du rapport d'erreurs)
 *
 * Chaque erreur porte `status`, `code` et `retryAfter` : plus aucun écran n'a
 * besoin de recopier `if (status === 401)`.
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

function stubWindow(local: Record<string, string> = {}): WindowStub {
  const stub: WindowStub = {
    localStorage: memoryStorage(local),
    sessionStorage: memoryStorage(),
    location: { pathname: '/admin/pilotage', search: '?onglet=equipe', hash: '', assign: vi.fn() },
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

/* ------------------------------------------------------------------ *
 * Double XMLHttpRequest (Node n'en fournit pas)
 * ------------------------------------------------------------------ */

interface XhrReply {
  status: number;
  body?: unknown;
  rawText?: string;
  headers?: Record<string, string>;
  progress?: number;
  networkError?: boolean;
}

const xhrQueue: XhrReply[] = [];
const xhrCalls: Array<{ method: string; url: string; headers: Record<string, string> }> = [];

class FakeXhr {
  upload: { onprogress: ((event: { lengthComputable: boolean; loaded: number; total: number }) => void) | null } = {
    onprogress: null,
  };
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  ontimeout: (() => void) | null = null;
  status = 0;
  responseText = '';
  private headers: Record<string, string> = {};
  private method = '';
  private url = '';

  open(method: string, url: string) {
    this.method = method;
    this.url = url;
  }

  setRequestHeader(key: string, value: string) {
    this.headers[key.toLowerCase()] = value;
  }

  getResponseHeader(name: string) {
    return this.headers[name.toLowerCase()] ?? null;
  }

  send() {
    xhrCalls.push({ method: this.method, url: this.url, headers: { ...this.headers } });
    const reply = xhrQueue.shift() ?? { status: 200, body: {} };
    queueMicrotask(() => {
      if (reply.networkError) {
        this.onerror?.();
        return;
      }
      if (reply.progress !== undefined) {
        this.upload.onprogress?.({ lengthComputable: true, loaded: reply.progress, total: 100 });
      }
      this.status = reply.status;
      this.responseText =
        reply.rawText ?? (reply.body === undefined ? '' : JSON.stringify(reply.body));
      for (const [key, value] of Object.entries(reply.headers ?? {})) {
        this.headers[key.toLowerCase()] = value;
      }
      this.onload?.();
    });
  }
}

const originalFetch = globalThis.fetch;
const originalXhr = (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest;

beforeEach(() => {
  vi.resetModules();
  xhrQueue.length = 0;
  xhrCalls.length = 0;
  (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest = FakeXhr;
});

afterEach(() => {
  vi.unstubAllGlobals();
  globalThis.fetch = originalFetch;
  if (originalXhr === undefined) {
    delete (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest;
  } else {
    (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest = originalXhr;
  }
});

async function loadApi(local: Record<string, string> = {}) {
  stubWindow(local);
  return import('../../src/lib/api');
}

async function capture(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => null,
    (error: unknown) => error,
  );
}

function form(): FormData {
  const data = new FormData();
  data.append('file', new Blob(['a,b\n1,2']), 'prospects.csv');
  return data;
}

/* ================================================================== *
 * 1. request — fetch JSON
 * ================================================================== */
describe('request()', () => {
  it('convertit un 5xx en ApiError avec status, code et retryAfter', async () => {
    const api = await loadApi();
    globalThis.fetch = (async () =>
      jsonResponse({ error: 'Erreur serveur' }, 500)) as unknown as typeof fetch;

    const error = await capture(api.api.metrics.contacts());

    expect(error).toBeInstanceOf(api.ApiError);
    expect(error).toMatchObject({ status: 500, code: 'http_500', retryAfter: null });
  });

  it('lit Retry-After sur une erreur non-429', async () => {
    const api = await loadApi();
    globalThis.fetch = (async () =>
      jsonResponse({ error: 'Service indisponible' }, 503, { 'Retry-After': '12' })) as unknown as typeof fetch;

    const error = await capture(api.api.metrics.contacts());

    expect(error).toMatchObject({ status: 503, retryAfter: 12 });
  });

  it('un 429 scope=route ne gèle pas les autres écrans', async () => {
    const api = await loadApi();
    globalThis.fetch = (async () =>
      jsonResponse(
        { error: 'Trop de requêtes', code: 'rate_limited', scope: 'route' },
        429,
        { 'Retry-After': '7' },
      )) as unknown as typeof fetch;

    const error = await capture(api.api.metrics.contacts());

    expect(error).toBeInstanceOf(api.ApiError);
    expect(error).toMatchObject({ status: 429, code: 'rate_limited', retryAfter: 7 });
    expect(api.isRateLimited()).toBe(false);

    // La requête suivante doit repartir : le quota ciblé ne bloque que sa route.
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      return jsonResponse({ ok: true });
    }) as unknown as typeof fetch;
    await api.api.metrics.contacts();
    expect(calls).toBe(1);
  });

  it('un 429 scope=global ouvre la fenêtre globale', async () => {
    const api = await loadApi();
    globalThis.fetch = (async () =>
      jsonResponse(
        { error: 'Trop de requêtes', code: 'rate_limited', scope: 'global' },
        429,
        { 'Retry-After': '9' },
      )) as unknown as typeof fetch;

    const error = await capture(api.api.metrics.contacts());

    expect(error).toMatchObject({ status: 429, retryAfter: 9 });
    expect(api.isRateLimited()).toBe(true);
  });
});

/* ================================================================== *
 * 2. downloadProtected — blob protégé
 * ================================================================== */
describe('downloadProtected()', () => {
  it('un 403 devient une ApiError exploitable', async () => {
    const api = await loadApi();
    globalThis.fetch = (async () =>
      jsonResponse({ error: 'Accès refusé' }, 403)) as unknown as typeof fetch;

    const error = await capture(api.api.exportAuditCsv());

    expect(error).toBeInstanceOf(api.ApiError);
    expect(error).toMatchObject({ status: 403, code: 'http_403', retryAfter: null });
  });

  it('un 500 sans corps JSON ne perd pas le statut', async () => {
    const api = await loadApi();
    globalThis.fetch = (async () => new Response('boom', { status: 500 })) as unknown as typeof fetch;

    const error = await capture(api.api.exportOptoutsCsv());

    expect(error).toBeInstanceOf(api.ApiError);
    expect(error).toMatchObject({ status: 500 });
  });
});

/* ================================================================== *
 * 3. import.excel — multipart via fetch
 * ================================================================== */
describe('import.excel()', () => {
  it('un refus métier devient une ApiError avec le code du serveur', async () => {
    const api = await loadApi();
    globalThis.fetch = (async () =>
      jsonResponse({ error: 'import_failed', code: 'import_failed' }, 422)) as unknown as typeof fetch;

    const error = await capture(api.api.import.excel(form()));

    expect(error).toBeInstanceOf(api.ApiError);
    expect(error).toMatchObject({ status: 422, code: 'import_failed' });
  });

  it('un 401 purge la session sans que l’appelant teste le statut', async () => {
    const win = await (async () => {
      stubWindow({ crm_token: 'jeton', crm_user: JSON.stringify({ id: 7, role: 'agent' }) });
      return undefined;
    })();
    void win;
    const api = await import('../../src/lib/api');

    globalThis.fetch = (async () =>
      jsonResponse({ error: 'Session révoquée. Reconnectez-vous.' }, 401)) as unknown as typeof fetch;

    const error = await capture(api.api.import.excel(form()));

    expect(error).toBeInstanceOf(api.ApiError);
    expect(error).toMatchObject({ status: 401, code: 'session_revoked' });
    // Le helper unique a purgé : aucun écran n'a eu à le faire.
    expect(api.getSessionToken()).toBeNull();
    expect(globalThis.window.localStorage.getItem('crm_token')).toBeNull();
  });
});

/* ================================================================== *
 * 4. importWithProgress — XHR avec progression
 * ================================================================== */
describe('import.importWithProgress()', () => {
  it('conserve la progression ET convertit une erreur HTTP en ApiError', async () => {
    const api = await loadApi();
    xhrQueue.push({
      status: 413,
      body: { error: 'Fichier trop volumineux', code: 'too_large' },
      progress: 40,
    });

    const percents: number[] = [];
    const error = await capture(
      api.api.import.importWithProgress(form(), (percent) => percents.push(percent)),
    );

    expect(percents).toEqual([40]);
    expect(error).toBeInstanceOf(api.ApiError);
    expect(error).toMatchObject({ status: 413, code: 'too_large' });
  });

  it('un 429 ouvre la fenêtre globale et porte Retry-After', async () => {
    const api = await loadApi();
    xhrQueue.push({ status: 429, body: { error: 'Trop de requêtes' }, headers: { 'Retry-After': '9' } });

    const error = await capture(api.api.import.importWithProgress(form(), () => undefined));

    expect(error).toBeInstanceOf(api.ApiError);
    expect(error).toMatchObject({ status: 429, code: 'rate_limited', retryAfter: 9 });
    expect(api.isRateLimited()).toBe(true);
  });

  it('une panne réseau devient ApiNetworkError (et non une Error nue)', async () => {
    const api = await loadApi();
    xhrQueue.push({ status: 0, networkError: true });

    const error = await capture(api.api.import.importWithProgress(form(), () => undefined));

    expect(api.isNetworkError(error)).toBe(true);
  });
});

/* ================================================================== *
 * 5. import.createJob — XHR avec progression
 * ================================================================== */
describe('import.createJob()', () => {
  it('un 500 devient une ApiError avec le code du serveur', async () => {
    const api = await loadApi();
    xhrQueue.push({ status: 500, body: { error: 'internal_error' } });

    const error = await capture(api.api.import.createJob(form()));

    expect(error).toBeInstanceOf(api.ApiError);
    expect(error).toMatchObject({ status: 500, code: 'internal_error' });
  });

  it('un 401 purge la session via le helper unique', async () => {
    stubWindow({ crm_token: 'jeton', crm_user: JSON.stringify({ id: 7, role: 'agent' }) });
    const api = await import('../../src/lib/api');
    xhrQueue.push({ status: 401, body: { error: 'Compte désactivé. Contactez votre administrateur.' } });

    const error = await capture(api.api.import.createJob(form()));

    expect(error).toMatchObject({ status: 401, code: 'account_disabled' });
    expect(api.getSessionToken()).toBeNull();
    expect(api.peekSessionNotice()?.reason).toBe('account_disabled');
  });
});

/* ================================================================== *
 * 6. import.jobErrorsCsv — blob protégé
 * ================================================================== */
describe('import.jobErrorsCsv()', () => {
  it('un 429 porte Retry-After et ouvre la fenêtre globale', async () => {
    const api = await loadApi();
    globalThis.fetch = (async () =>
      jsonResponse({ error: 'Trop de requêtes' }, 429, { 'Retry-After': '5' })) as unknown as typeof fetch;

    const error = await capture(api.api.import.jobErrorsCsv(3));

    expect(error).toBeInstanceOf(api.ApiError);
    expect(error).toMatchObject({ status: 429, code: 'rate_limited', retryAfter: 5 });
    expect(api.isRateLimited()).toBe(true);
  });

  it('un 404 devient une ApiError, pas une Error nue', async () => {
    const api = await loadApi();
    globalThis.fetch = (async () =>
      jsonResponse({ error: 'Import introuvable' }, 404)) as unknown as typeof fetch;

    const error = await capture(api.api.import.jobErrorsCsv(99));

    expect(error).toBeInstanceOf(api.ApiError);
    expect(error).toMatchObject({ status: 404 });
  });
});

/* ================================================================== *
 * Cohérence des six transports
 * ================================================================== */
describe('les six transports partagent la même forme d’erreur', () => {
  it('request, downloadProtected, excel, progress, createJob, jobErrorsCsv', async () => {
    const api = await loadApi();
    stubWindow();

    globalThis.fetch = (async () =>
      jsonResponse({ error: 'boom' }, 500)) as unknown as typeof fetch;

    const fetchErrors = await Promise.all([
      capture(api.api.metrics.contacts()),
      capture(api.api.exportAuditCsv()),
      capture(api.api.import.excel(form())),
      capture(api.api.import.jobErrorsCsv(1)),
    ]);

    xhrQueue.push({ status: 500, body: { error: 'boom' } }, { status: 500, body: { error: 'boom' } });
    const xhrErrors = await Promise.all([
      capture(api.api.import.importWithProgress(form(), () => undefined)),
      capture(api.api.import.createJob(form())),
    ]);

    for (const error of [...fetchErrors, ...xhrErrors]) {
      expect(error).toBeInstanceOf(api.ApiError);
      expect(typeof (error as InstanceType<typeof api.ApiError>).status).toBe('number');
      expect(typeof (error as InstanceType<typeof api.ApiError>).code).toBe('string');
      expect((error as InstanceType<typeof api.ApiError>).retryAfter).toBeNull();
    }
  });
});
