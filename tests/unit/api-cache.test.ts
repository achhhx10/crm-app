import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * CACHE DES RÉFÉRENTIELS (Vague 4) — 30 s, déduplication, invalidation.
 *
 * `api.ts` garde un état de module : chaque test réimporte donc le module après
 * `vi.resetModules()`. Aucun réseau réel : `fetch` est remplacé et `window` est
 * un double minimal (pas de jsdom dans ce projet).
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

function stubWindow(options: { local?: Record<string, string> } = {}): WindowStub {
  const stub: WindowStub = {
    localStorage: memoryStorage(options.local ?? {}),
    sessionStorage: memoryStorage(),
    location: { pathname: '/admin/users', search: '', hash: '', assign: vi.fn() },
    dispatchEvent: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  };
  vi.stubGlobal('window', stub);
  return stub;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

const originalFetch = globalThis.fetch;
const originalXhr = (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest;

beforeEach(() => {
  vi.resetModules();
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

const USER_ADMIN = { id: 1, name: 'Admin', role: 'admin' };
const USER_AGENT = { id: 2, name: 'Agent', role: 'agent' };

async function loadApi(local: Record<string, string> = {}) {
  stubWindow({ local });
  return import('../../src/lib/api');
}

/** Laisse `request()` atteindre `fetch` (deux `await` internes avant l'appel). */
async function flush() {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

/* ================================================================== *
 * 1. Hit / miss / TTL
 * ================================================================== */
describe('référentiels — hit, miss et TTL', () => {
  it('deux lectures consécutives ne font qu’UNE requête (hit)', async () => {
    const api = await loadApi({
      crm_token: 'jeton',
      crm_user: JSON.stringify(USER_ADMIN),
    });

    const fetchMock = vi.fn(async () => jsonResponse([]));
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const first = await api.api.auth.users();
    const second = await api.api.auth.users();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(second).toBe(first);
    expect(api.REFERENCE_CACHE_TTL.ms).toBe(30_000);
  });

  it('une lecture paginée n’est PAS servie par le cache du référentiel', async () => {
    const api = await loadApi({ crm_token: 'jeton', crm_user: JSON.stringify(USER_ADMIN) });

    const fetchMock = vi.fn(async (input: unknown) => {
      const url = String(input);
      if (url.includes('page=')) {
        return jsonResponse({ users: [], total: 0, activeTotal: 0, disabledTotal: 0, page: 1, limit: 25, totalPages: 0 });
      }
      return jsonResponse([]);
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    await api.api.auth.users();
    await api.api.auth.users({ q: 'marie' });

    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('le TTL de 30 s expire : la lecture suivante revient au réseau', async () => {
    const api = await loadApi({ crm_token: 'jeton', crm_user: JSON.stringify(USER_ADMIN) });
    api.REFERENCE_CACHE_TTL.ms = 20;

    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      return jsonResponse([{ id: calls, name: `Ville ${calls}`, role: 'agent' }]);
    }) as unknown as typeof fetch;

    await api.api.contacts.cities();
    await api.api.contacts.cities();
    expect(calls).toBe(1);

    await new Promise((resolve) => setTimeout(resolve, 35));

    await api.api.contacts.cities();
    expect(calls).toBe(2);
  });

  it('déduplique les requêtes en vol (deux écrans montés ensemble)', async () => {
    const api = await loadApi({ crm_token: 'jeton', crm_user: JSON.stringify(USER_ADMIN) });

    let release!: (value: Response) => void;
    const fetchMock = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          release = resolve;
        }),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const first = api.api.auth.teams();
    const second = api.api.auth.teams();
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    release(jsonResponse([{ id: 1, name: 'Nord' }]));
    const [a, b] = await Promise.all([first, second]);
    expect(a).toEqual([{ id: 1, name: 'Nord' }]);
    expect(b).toBe(a);
  });

  it('une erreur n’est pas cachée : le prochain appel réessaie', async () => {
    const api = await loadApi({ crm_token: 'jeton', crm_user: JSON.stringify(USER_ADMIN) });

    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      if (calls === 1) return jsonResponse({ error: 'boom' }, 500);
      return jsonResponse(['Lyon']);
    }) as unknown as typeof fetch;

    await expect(api.api.contacts.cities()).rejects.toMatchObject({ status: 500 });
    await expect(api.api.contacts.cities()).resolves.toEqual(['Lyon']);
    expect(calls).toBe(2);
  });
});

/* ================================================================== *
 * 2. Invalidation
 * ================================================================== */
describe('invalidation explicite', () => {
  it('api.invalidate(keys) ne vide que les clés demandées', async () => {
    const api = await loadApi({ crm_token: 'jeton', crm_user: JSON.stringify(USER_ADMIN) });

    const seen: string[] = [];
    globalThis.fetch = (async (input: unknown) => {
      const url = String(input);
      seen.push(url);
      if (url.includes('/contacts/cities')) return jsonResponse(['Lyon']);
      if (url.includes('/contacts/activities')) return jsonResponse(['BTP']);
      return jsonResponse([]);
    }) as unknown as typeof fetch;

    await api.api.contacts.cities();
    await api.api.contacts.activities();
    expect(seen).toHaveLength(2);

    api.api.invalidate('contacts.cities');

    await api.api.contacts.activities();
    expect(seen.filter((url) => url.includes('/contacts/activities'))).toHaveLength(1);

    await api.api.contacts.cities();
    expect(seen.filter((url) => url.includes('/contacts/cities'))).toHaveLength(2);
  });

  it('api.invalidate() sans argument vide tout', async () => {
    const api = await loadApi({ crm_token: 'jeton', crm_user: JSON.stringify(USER_ADMIN) });

    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      return jsonResponse([]);
    }) as unknown as typeof fetch;

    await api.api.auth.users();
    await api.api.auth.teams();
    expect(calls).toBe(2);

    api.api.invalidate();

    await api.api.auth.users();
    await api.api.auth.teams();
    expect(calls).toBe(4);
  });

  it('une offre créée invalide le cache du catalogue', async () => {
    const api = await loadApi({ crm_token: 'jeton', crm_user: JSON.stringify(USER_ADMIN) });

    let listCalls = 0;
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/offers') && (init?.method ?? 'GET') === 'POST') {
        return jsonResponse({ offer: { id: 2, name: 'Nouvelle', unitPrice: 10 } });
      }
      listCalls += 1;
      return jsonResponse({ offers: [{ id: listCalls, name: `Offre ${listCalls}`, unitPrice: 10 }] });
    }) as unknown as typeof fetch;

    const before = await api.api.offers.list();
    expect(before.offers[0].id).toBe(1);

    await api.api.offers.create({ name: 'Nouvelle', unitPrice: 10 });

    const after = await api.api.offers.list();
    expect(after.offers[0].id).toBe(2);
    expect(listCalls).toBe(2);
  });

  it('une création d’utilisateur invalide le roster', async () => {
    const api = await loadApi({ crm_token: 'jeton', crm_user: JSON.stringify(USER_ADMIN) });

    let rosterCalls = 0;
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/auth/register')) {
        return jsonResponse({ id: 42, name: 'Nouveau', role: 'agent' });
      }
      rosterCalls += 1;
      return jsonResponse([{ id: 1, name: `Roster ${rosterCalls}`, role: 'admin' }]);
    }) as unknown as typeof fetch;

    await api.api.auth.users();
    await api.api.auth.createUser({ name: 'Nouveau', email: 'n@y.ch', password: 'x', role: 'agent' });
    await api.api.auth.users();

    expect(rosterCalls).toBe(2);
  });

  it('une réponse en vol ne repeuple pas le cache après invalidation', async () => {
    const api = await loadApi({ crm_token: 'jeton', crm_user: JSON.stringify(USER_ADMIN) });

    let release!: (value: Response) => void;
    globalThis.fetch = (() =>
      new Promise<Response>((resolve) => {
        release = resolve;
      })) as unknown as typeof fetch;

    const inFlight = api.api.contacts.cities();
    api.api.invalidate('contacts.cities');
    await flush();

    // La réponse d'avant la mutation arrive APRÈS l'invalidation : elle ne doit
    // pas être servie au prochain appel.
    release(jsonResponse(['Ancienne ville']));
    await inFlight;

    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      return jsonResponse(['Nouvelle ville']);
    }) as unknown as typeof fetch;

    await expect(api.api.contacts.cities()).resolves.toEqual(['Nouvelle ville']);
    expect(calls).toBe(1);
  });
});

/* ================================================================== *
 * 3. Cloisonnement des sessions
 * ================================================================== */
describe('pas de fuite entre sessions', () => {
  it('la déconnexion purge le cache : le compte suivant ne lit pas l’ancien', async () => {
    const api = await loadApi({ crm_token: 'jeton-admin', crm_user: JSON.stringify(USER_ADMIN) });

    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      return jsonResponse([{ id: calls, name: calls === 1 ? 'Vue admin' : 'Vue agent', role: 'agent' }]);
    }) as unknown as typeof fetch;

    const adminView = await api.api.auth.users();
    expect(adminView[0].name).toBe('Vue admin');

    // Déconnexion (même chemin que le bouton « Se déconnecter »).
    api.purgeSession();
    api.saveSession('jeton-agent', USER_AGENT as never);

    const agentView = await api.api.auth.users();
    expect(agentView[0].name).toBe('Vue agent');
    expect(calls).toBe(2);
  });

  it('un changement d’identité sans déconnexion ne réutilise pas la clé précédente', async () => {
    const api = await loadApi({ crm_token: 'jeton', crm_user: JSON.stringify(USER_ADMIN) });

    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      return jsonResponse([{ id: 1, name: `Lecture ${calls}`, role: 'agent' }]);
    }) as unknown as typeof fetch;

    await api.api.contacts.activities();

    // Le rôle est vérifié côté serveur : la même clé de cache ne doit jamais
    // traverser une bascule admin → agent.
    api.updateSessionUser(USER_AGENT as never);

    await api.api.contacts.activities();
    expect(calls).toBe(2);
  });

  it('deux identités différentes ont deux entrées distinctes', async () => {
    const api = await loadApi({ crm_token: 'jeton', crm_user: JSON.stringify(USER_ADMIN) });

    const seenAuth: Array<string | null> = [];
    globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
      const auth = (init?.headers as Record<string, string> | undefined)?.Authorization ?? null;
      seenAuth.push(auth);
      return jsonResponse([{ id: seenAuth.length, name: 'Ligne', role: 'agent' }]);
    }) as unknown as typeof fetch;

    await api.api.auth.users();
    api.updateSessionUser(USER_AGENT as never);
    await api.api.auth.users();

    expect(seenAuth).toHaveLength(2);
    expect(seenAuth[0]).toBe('Bearer jeton');
  });
});
