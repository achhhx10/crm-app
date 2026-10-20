import { afterEach, describe, expect, it, vi } from 'vitest';
import { api } from '../../src/lib/api';

/**
 * Contrat HTTP du client `api.scripts` (Scripts 2.0).
 *
 * Les écrans ne construisent jamais l'URL à la main : ce test fige ce qui
 * part réellement sur le réseau — notamment `includeInactive=1`, qui ne doit
 * être envoyé que lorsque l'écran admin le demande, et les verbes du CRUD.
 * `fetch` est mocké : aucun serveur, aucune base.
 */

function mockFetch(body: unknown = { scripts: [] }) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    calls.push({ url: String(input), init });
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  });
  vi.stubGlobal('fetch', fetchMock);
  return { calls };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('api.scripts — lecture', () => {
  it('reste appelable comme avant pour la page Terrain', async () => {
    const { calls } = mockFetch({ scripts: [] });
    const result = await api.scripts({ language: 'fr', kind: 'appel' });

    expect(result.scripts).toEqual([]);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('/api/scripts?language=fr&kind=appel');
    expect(calls[0].init.method ?? 'GET').toBe('GET');
  });

  it('sérialise les filtres de contexte et includeInactive', async () => {
    const { calls } = mockFetch();
    await api.scripts.list({
      includeInactive: true,
      language: 'fr',
      kind: 'objection',
      stage: 'contacte',
      objection: 'pas_de_temps',
    });

    const url = calls[0].url;
    expect(url.startsWith('/api/scripts?')).toBe(true);
    const params = new URL(url, 'http://localhost').searchParams;
    expect(params.get('includeInactive')).toBe('1');
    expect(params.get('language')).toBe('fr');
    expect(params.get('kind')).toBe('objection');
    expect(params.get('stage')).toBe('contacte');
    expect(params.get('objection')).toBe('pas_de_temps');
  });

  it('n’envoie pas includeInactive pour un agent (défaut absent)', async () => {
    const { calls } = mockFetch();
    await api.scripts.list({ language: 'fr' });
    expect(calls[0].url).not.toContain('includeInactive');
  });
});

describe('api.scripts — écritures', () => {
  it('POST crée avec le contexte complet', async () => {
    const { calls } = mockFetch({ id: 1 });
    await api.scripts.create({
      language: 'fr',
      kind: 'appel',
      title: 'Ouverture',
      body: 'Bonjour {entreprise}',
      stage: 'contacte',
      objection: null,
      position: 2,
      active: true,
    });

    expect(calls[0].url).toBe('/api/scripts');
    expect(calls[0].init.method).toBe('POST');
    expect(JSON.parse(String(calls[0].init.body))).toMatchObject({
      stage: 'contacte',
      objection: null,
      active: true,
      position: 2,
    });
  });

  it('PUT met à jour un sous-ensemble et DELETE supprime', async () => {
    const { calls } = mockFetch({ id: 7 });
    await api.scripts.update(7, { active: false, objection: 'trop_cher' });
    await api.scripts.remove(7);

    expect(calls[0].url).toBe('/api/scripts/7');
    expect(calls[0].init.method).toBe('PUT');
    expect(JSON.parse(String(calls[0].init.body))).toEqual({ active: false, objection: 'trop_cher' });

    expect(calls[1].url).toBe('/api/scripts/7');
    expect(calls[1].init.method).toBe('DELETE');
  });
});
