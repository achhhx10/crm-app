import React from 'react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { MemoryRouter } from 'react-router-dom';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  MOBILE_AGENT_TABS,
  MobileTabBar,
} from '../../src/components/layout/MobileTabBar';
import { navigationForRole } from '../../src/lib/permissions';

/**
 * F2 — navigation mobile de l'agent.
 *
 * Les agents travaillent depuis leur téléphone personnel : les quatre écrans
 * du quotidien doivent être accessibles en UN tap, sans passer par le tiroir
 * de la sidebar. La barre ne doit jamais apparaître pour un admin/manager.
 */

const render = (initialEntry: string) =>
  renderToStaticMarkup(
    React.createElement(
      MemoryRouter,
      { initialEntries: [initialEntry] },
      React.createElement(MobileTabBar),
    ),
  );

describe('F2 — barre de navigation mobile agent', () => {
  it('expose les quatre destinations du quotidien', () => {
    const html = render('/today');

    expect(MOBILE_AGENT_TABS.map((tab) => tab.to)).toEqual([
      '/today',
      '/phoning',
      '/contacts',
      '/affaires',
    ]);
    expect(MOBILE_AGENT_TABS.map((tab) => tab.label)).toEqual([
      'Aujourd’hui',
      'Appeler',
      'Prospects',
      'Ventes',
    ]);

    expect(html).toContain('data-testid="mobile-tab-bar"');
    expect(html).toContain('aria-label="Navigation rapide agent"');
    for (const tab of MOBILE_AGENT_TABS) {
      expect(html).toContain(`href="${tab.to}"`);
      expect(html).toContain(tab.label);
    }
  });

  it('est mobile-only, respecte la zone sûre iPhone et reste tactile', () => {
    const html = render('/today');
    expect(html).toContain('md:hidden');
    expect(html).toContain('env(safe-area-inset-bottom)');
    expect(html).toContain('min-h-[52px]');
    expect(html).toContain('min-w-[44px]');
  });

  it('marque une seule entrée active, y compris sur une fiche prospect', () => {
    const markup = render('/contacts/42');
    expect(markup.match(/aria-current="page"/g)).toHaveLength(1);

    const anchor = (markup.match(/<a[^>]*>/g) ?? []).find((tag) =>
      tag.includes('aria-current="page"'),
    );
    expect(anchor, 'aucun lien actif rendu').toBeTruthy();
    expect(anchor).toContain('href="/contacts"');
  });

  it('chaque destination est une entrée réelle des matrices agent ET manager', () => {
    for (const role of ['agent', 'manager'] as const) {
      const paths = new Set(
        navigationForRole({ role }).map((entry) => entry.to.split('?')[0]),
      );
      for (const tab of MOBILE_AGENT_TABS) {
        expect(paths.has(tab.to), `${tab.to} absent de la matrice ${role}`).toBe(true);
      }
    }
  });

  it('le shell la monte pour un agent ET un manager, jamais pour un admin', () => {
    const layout = readFileSync(
      resolve(process.cwd(), 'src/components/layout/Layout.tsx'),
      'utf8',
    );
    expect(layout).toContain('const { canAccessAgent, canAccessManager } = useAuth();');
    expect(layout).toContain('(canAccessAgent || canAccessManager) && <MobileTabBar />');
    // L'admin est exclu par construction : canAccessAgent et canAccessManager
    // sont tous deux faux pour lui.
    expect(layout).not.toContain('canAccessAdmin && <MobileTabBar />');
    expect(layout).toContain('useAuth');
  });
});
