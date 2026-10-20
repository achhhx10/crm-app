import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  canAccessAdmin,
  canAccessAgent,
  isAdmin,
  normalizeRole,
  roleLabel,
  roleOf,
} from '../../src/lib/permissions';

/**
 * F0.4 — décisions de rôle canoniques.
 *
 * `demarcheur` n'est plus qu'un alias d'entrée : une session écrite avant
 * F0.2 ne doit jamais rouvrir un écran « agent » avec un rôle inconnu, ni
 * accorder l'administration par accident.
 */
describe('rôles canoniques', () => {
  it('admin reste admin', () => {
    expect(normalizeRole('admin')).toBe('admin');
    expect(roleOf({ role: 'admin' })).toBe('admin');
    expect(isAdmin({ role: 'admin' })).toBe(true);
    expect(canAccessAdmin({ role: 'admin' })).toBe(true);
  });

  it('agent et l’alias demarcheur sont lus agent', () => {
    expect(normalizeRole('agent')).toBe('agent');
    expect(normalizeRole('demarcheur')).toBe('agent');
    expect(isAdmin({ role: 'agent' })).toBe(false);
    expect(isAdmin({ role: 'demarcheur' })).toBe(false);
    expect(canAccessAdmin({ role: 'demarcheur' })).toBe(false);
  });

  it('une valeur inconnue ne donne jamais l’administration', () => {
    expect(normalizeRole('superadmin')).toBe('agent');
    expect(normalizeRole(null)).toBe('agent');
    expect(normalizeRole(undefined)).toBe('agent');
    expect(isAdmin({})).toBe(false);
    expect(isAdmin(null)).toBe(false);
    expect(isAdmin(undefined)).toBe(false);
  });

  it('l’espace agent exige un utilisateur, pas un rôle particulier', () => {
    // L'admin n'est pas exclu de l'espace de travail : il voit simplement plus.
    expect(canAccessAgent({ role: 'admin' })).toBe(true);
    expect(canAccessAgent({ role: 'agent' })).toBe(true);
    expect(canAccessAgent({ role: 'demarcheur' })).toBe(true);
    expect(canAccessAgent(null)).toBe(false);
    expect(canAccessAgent(undefined)).toBe(false);
    expect(roleOf(null)).toBeNull();
  });

  it('les libellés sont Admin / Agent', () => {
    expect(roleLabel('admin')).toBe('Admin');
    expect(roleLabel('agent')).toBe('Agent');
    expect(roleLabel('demarcheur')).toBe('Agent');
  });
});

describe('session stockée', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  function stubStorage(entries: Record<string, string>) {
    const store = new Map(Object.entries(entries));
    const localStorage = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => { store.set(key, value); },
      removeItem: (key: string) => { store.delete(key); },
    };
    vi.stubGlobal('window', {
      localStorage,
      dispatchEvent: vi.fn(),
      location: { pathname: '/settings', assign: vi.fn() },
    });
    return store;
  }

  it('une session héritée « demarcheur » est normalisée en agent', async () => {
    stubStorage({
      crm_token: 'token',
      crm_user: JSON.stringify({ id: 7, name: 'Ancien rep', role: 'demarcheur' }),
    });

    const api = await import('../../src/lib/api');
    const user = api.currentUser();
    expect(user).toMatchObject({ id: 7, role: 'agent', teamId: null });
    expect(api.isAdminUser()).toBe(false);
  });

  it('teamId est conservé et une valeur absente devient null', async () => {
    stubStorage({
      crm_token: 'token',
      crm_user: JSON.stringify({ id: 8, role: 'admin', teamId: 3 }),
    });
    let api = await import('../../src/lib/api');
    expect(api.currentUser()).toMatchObject({ role: 'admin', teamId: 3 });

    vi.resetModules();
    stubStorage({
      crm_token: 'token',
      crm_user: JSON.stringify({ id: 9, role: 'agent' }),
    });
    api = await import('../../src/lib/api');
    expect(api.currentUser()).toMatchObject({ role: 'agent', teamId: null });
  });

  it('une entrée corrompue se lit comme « pas connecté », sans lever', async () => {
    stubStorage({ crm_token: 'token', crm_user: '{ pas du json' });
    const api = await import('../../src/lib/api');
    expect(api.currentUser()).toBeNull();
    expect(api.isAdminUser()).toBe(false);
  });
});
