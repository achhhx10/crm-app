import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  PAGE_TABS,
  TAB_PARAM,
  readTab,
  withTab,
  type PageTabKey,
} from '../../src/lib/tabParams';
import { CAMPAIGN_TABS } from '../../src/pages/admin/CampaignsPage';
import { PRODUCTION_TABS } from '../../src/pages/AdminProductionPage';
import { MANAGER_TABS } from '../../src/pages/ManagerPage';
import { COACHING_TABS } from '../../src/pages/CoachingPage';
import { CONTACTS_TABS } from '../../src/pages/ContactsPage';

/**
 * Deep-link des onglets — contrat d'URL.
 *
 * Cinq écrans portent des onglets ; l'onglet doit venir de `?tab=` (donc
 * survivre à F5, au partage et au Retour), et une valeur inconnue ne doit
 * jamais produire un écran vide : elle retombe sur le premier onglet.
 *
 * Le harnais n'a pas de navigateur : on teste la règle PURE (`readTab`) et on
 * vérifie que les cinq pages la consomment au lieu d'un `useState`.
 */

const screens = [
  ['campaigns', CAMPAIGN_TABS],
  ['production', PRODUCTION_TABS],
  ['manager', MANAGER_TABS],
  ['coaching', COACHING_TABS],
  ['contacts', CONTACTS_TABS],
] as const;

const projectRoot = fileURLToPath(new URL('../../', import.meta.url));
const tabbedPages = [
  'src/pages/admin/CampaignsPage.tsx',
  'src/pages/AdminProductionPage.tsx',
  'src/pages/ManagerPage.tsx',
  'src/pages/CoachingPage.tsx',
  'src/pages/ContactsPage.tsx',
];

describe('deep-link des onglets', () => {
  it('les cinq écrans déclarent exactement leurs onglets', () => {
    expect(CAMPAIGN_TABS).toEqual(['overview', 'queue', 'settings']);
    expect(PRODUCTION_TABS).toEqual(['production', 'payments', 'commissions']);
    expect(MANAGER_TABS).toEqual(['equipe', 'prospects', 'coaching']);
    expect(COACHING_TABS).toEqual(['calls', 'reviews']);
    expect(CONTACTS_TABS).toEqual(['prospects', 'equipe']);
  });

  it('un onglet valide est conservé (F5, partage, Retour)', () => {
    for (const [key, tabs] of screens) {
      for (const tab of tabs) {
        const params = new URLSearchParams([[TAB_PARAM, tab]]);
        expect(readTab(key as PageTabKey, params), `${key}:${tab}`).toBe(tab);
      }
    }
  });

  it('un onglet absent ou inconnu retombe sur le défaut, sans erreur', () => {
    for (const [key, tabs] of screens) {
      const screenKey = key as PageTabKey;
      expect(readTab(screenKey, new URLSearchParams())).toBe(tabs[0]);
      expect(readTab(screenKey, new URLSearchParams(`${TAB_PARAM}=`))).toBe(tabs[0]);
      expect(readTab(screenKey, new URLSearchParams(`${TAB_PARAM}=inconnu`))).toBe(tabs[0]);
    }
    // Un onglet d'un AUTRE écran n'est pas un onglet de celui-ci.
    expect(readTab('coaching', new URLSearchParams(`${TAB_PARAM}=payments`))).toBe('calls');
    expect(readTab('campaigns', new URLSearchParams(`${TAB_PARAM}=reviews`))).toBe('overview');
  });

  it('changer d’onglet conserve les autres paramètres de l’URL', () => {
    const current = new URLSearchParams('q=acme&tab=items');
    const next = withTab('campaigns', current, 'quotas');

    expect(next.get(TAB_PARAM)).toBe('quotas');
    expect(next.get('q')).toBe('acme');
    // L'objet d'origine n'est pas muté : deux rendus ne se marchent pas dessus.
    expect(current.get(TAB_PARAM)).toBe('items');
  });

  it('les cinq pages lisent l’onglet dans l’URL, pas dans un état local', () => {
    for (const relativePath of tabbedPages) {
      const source = readFileSync(join(projectRoot, relativePath), 'utf8');
      expect(source, relativePath).toContain('useSearchParams');
      expect(source, relativePath).toContain('readTab(');
      expect(source, relativePath).toContain('withTab(');
      expect(source, relativePath).not.toMatch(/const \[tab, setTab\] = useState/);
    }
  });

  it('le catalogue des onglets reste la référence des cinq écrans', () => {
    expect(PAGE_TABS.campaigns).toBe(CAMPAIGN_TABS);
    expect(PAGE_TABS.production).toBe(PRODUCTION_TABS);
    expect(PAGE_TABS.manager).toBe(MANAGER_TABS);
    expect(PAGE_TABS.coaching).toBe(COACHING_TABS);
    expect(PAGE_TABS.contacts).toBe(CONTACTS_TABS);
  });
});
