import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { API_BASE, ApiError, api } from '../../src/lib/api';

/**
 * V2 E2.4 — L'APERÇU EN LECTURE SEULE PASSE PAR LE CLIENT D'API.
 *
 * L'aperçu de la file (`GET /api/queue/preview`) était appelé par un `fetch`
 * brut, hors du contrat partagé : le poste d'appel pouvait diverger du client
 * d'API (jeton, 401, erreurs). Il est désormais `api.queue.preview()`.
 *
 * On fige ici deux choses :
 *   1. le client d'API interroge bien `/queue/preview` ;
 *   2. le poste d'appel ne fait PLUS AUCUN appel réseau direct — il n'a plus
 *      de `fetch(` en dehors du client d'API.
 */
const here = dirname(fileURLToPath(import.meta.url));
const srcDir = resolve(here, '../../src');

const EMPTY_PREVIEW = {
  readOnly: true,
  certified: false,
  level: 'N1',
  missing: { modules: ['m1'], quizzes: [], roleplays: 1 },
  resumeUrl: '/training',
  blockReason: 'Module « M1 » non terminé',
  details: [{ code: 'module_not_completed', label: 'Module « M1 » non terminé' }],
  counts: { queue: 1, portfolio: 2 },
  queue: [],
  portfolio: [],
};

describe('V2 E2.4 — aperçu de la file en lecture seule', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('api.queue.preview() interroge GET /queue/preview', async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify(EMPTY_PREVIEW), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const preview = await api.queue.preview();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`${API_BASE}/queue/preview`);
    expect(init.method ?? 'GET').toBe('GET');
    expect(preview.readOnly).toBe(true);
    expect(preview.counts).toEqual({ queue: 1, portfolio: 2 });
  });

  it('l’échec de l’aperçu est remonté au caller (le poste l’absorbe)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ error: 'boom' }), { status: 500 })),
    );
    await expect(api.queue.preview()).rejects.toBeInstanceOf(ApiError);
  });

  it('le poste d’appel ne parle plus au serveur en dehors du client d’API', () => {
    const trainingGate = readFileSync(resolve(srcDir, 'pages/phoning/trainingGate.ts'), 'utf8');
    expect(trainingGate).not.toMatch(/\bfetch\s*\(/);
    // L'aperçu n'est plus exporté par le module du gate : il est dans l'API.
    expect(trainingGate).not.toContain('fetchQueuePreview');

    const workspace = readFileSync(resolve(srcDir, 'pages/phoning/AgentWorkspacePage.tsx'), 'utf8');
    expect(workspace).not.toMatch(/\bfetch\s*\(/);
    expect(workspace).toContain('api.queue.preview()');
  });
});
