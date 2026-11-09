import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it } from 'vitest';

import {
  CommandPaletteDialog,
  PaletteBody,
} from '../../src/components/search/CommandPalette';
import { SearchTrigger } from '../../src/components/search/SearchTrigger';
import {
  buildContactItems,
  buildPageItems,
  groupItems,
  optionId,
  type PaletteItem,
} from '../../src/components/search/search-model';

/**
 * VAGUE 3 — RECHERCHE GLOBALE ⌘K (rendu et intégration).
 *
 * Pas de jsdom dans ce dépôt : on rend les composants avec
 * `renderToStaticMarkup` (les effets ne s'exécutent pas) et on verrouille par
 * lecture de source ce qui relève d'un effet (raccourci global, debounce,
 * fermeture par Échap déléguée à la primitive Dialog).
 */
const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const read = (relative: string) => readFileSync(join(ROOT, relative), 'utf8');

const paletteSource = read('src/components/search/CommandPalette.tsx');
const headerSource = read('src/components/layout/Header.tsx');
const layoutSource = read('src/components/layout/Layout.tsx');
const dialogPrimitiveSource = read('src/components/ui/dialog.tsx');

const renderPalette = (role: 'admin' | 'agent' | 'manager', open = true) =>
  renderToStaticMarkup(
    React.createElement(
      MemoryRouter,
      null,
      React.createElement(CommandPaletteDialog, { open, role, onClose: () => {} }),
    ),
  );

const renderBody = (props: Partial<React.ComponentProps<typeof PaletteBody>> = {}) =>
  renderToStaticMarkup(
    React.createElement(PaletteBody, {
      query: '',
      groups: [],
      status: 'idle',
      errors: [],
      activeIndex: 0,
      onSelect: () => {},
      onHover: () => {},
      onRetry: () => {},
      ...props,
    }),
  );

const countOptions = (markup: string) => (markup.match(/role="option"/g) ?? []).length;

function item(overrides: Partial<PaletteItem> = {}): PaletteItem {
  return {
    id: 'contact:1',
    category: 'contact',
    title: 'Acme Conseil',
    detail: 'Genève · +41 22 123 45 67',
    to: '/contacts/1',
    keywords: 'acme',
    ...overrides,
  };
}

describe('⌘K — bouton visible dans l’en-tête', () => {
  it('affiche la loupe, « Rechercher » et le raccourci, avec un nom accessible', () => {
    const markup = renderToStaticMarkup(React.createElement(SearchTrigger, { onClick: () => {} }));

    expect(markup).toContain('Rechercher');
    expect(markup).toContain('⌘K');
    expect(markup).toContain('aria-keyshortcuts="Meta+K Control+K"');
    expect(markup).toContain('aria-label="Rechercher (raccourci Commande K)"');
    expect(markup).toContain('min-h-[44px]');
    expect(markup).toContain('<svg');
  });

  it('Header et Layout branchent le bouton et le raccourci sur la même palette', () => {
    expect(headerSource).toContain("import { SearchTrigger } from '../search/SearchTrigger'");
    expect(headerSource).toContain('onSearch?: () => void');
    expect(headerSource).toContain('<SearchTrigger onClick={onSearch} />');
    expect(headerSource).toContain('ml-auto flex shrink-0 items-center gap-2');

    expect(layoutSource).toContain('useCommandPaletteShortcut(openSearch)');
    expect(layoutSource).toContain('<CommandPalette open={searchOpen} onClose={closeSearch} />');
    expect(layoutSource).toContain('onSearch={openSearch}');
  });
});

describe('⌘K — palette accessible (combobox)', () => {
  it('expose le pattern combobox/listbox et un titre accessible', () => {
    const markup = renderPalette('agent');

    expect(markup).toContain('role="dialog"');
    expect(markup).toContain('aria-modal="true"');
    expect(markup).toContain('Recherche globale');
    expect(markup).toContain('role="combobox"');
    expect(markup).toContain('aria-autocomplete="list"');
    expect(markup).toContain('aria-controls="command-palette-listbox"');
    expect(markup).toContain('aria-expanded="true"');
    expect(markup).toContain('role="listbox"');
    expect(markup).toContain('aria-label="Résultats de la recherche"');
    expect(markup).toContain('role="group"');
    expect(markup).toContain('aria-activedescendant="command-palette-option-page-agent-today"');
    expect(markup).toContain('id="command-palette-option-page-agent-today"');
    expect(markup).toContain('role="option"');
    expect(markup).toContain('aria-selected="true"');
  });

  it('fermée, elle ne rend aucun dialogue', () => {
    const markup = renderPalette('agent', false);
    expect(markup).not.toContain('role="dialog"');
    expect(markup).not.toContain('command-palette-listbox');
  });

  it('le premier résultat est actif et un seul', () => {
    const markup = renderPalette('agent');
    expect((markup.match(/aria-selected="true"/g) ?? []).length).toBe(1);
    expect((markup.match(/aria-selected="false"/g) ?? []).length).toBeGreaterThan(0);
  });

  it('affiche au plus cinq résultats par catégorie', () => {
    const contacts = buildContactItems(
      Array.from({ length: 9 }, (_, index) => ({
        id: index + 1,
        businessName: `Prospect ${index + 1}`,
        city: 'Lyon',
        phone: '+33 1 23 45 67 89',
      })),
    );
    const groups = groupItems(contacts, 'prospect');
    const markup = renderBody({ query: 'prospect', groups, status: 'ready' });

    expect(countOptions(markup)).toBe(5);
    expect(groups[0].items).toHaveLength(5);
  });

  it('l’identifiant actif pointe vers une option réellement rendue', () => {
    const markup = renderPalette('admin');
    const active = /aria-activedescendant="([^"]+)"/.exec(markup)?.[1];
    expect(active).toBeTruthy();
    expect(markup).toContain(`id="${active}"`);
    expect(optionId({ id: 'page:admin-today' })).toBe(active);
  });
});

describe('⌘K — permissions visibles par rôle', () => {
  it('un agent voit ses pages, jamais le pilotage admin', () => {
    const markup = renderPalette('agent');

    expect(markup).toContain('Ma journée');
    expect(markup).toContain('Prospection');
    expect(markup).toContain('Mes prospects');
    expect(markup).toContain('Ventes');
    expect(markup).not.toContain('Pilotage');
    expect(markup).not.toContain('Conformité');
    expect(markup).not.toContain('Supervision');
    expect(markup).not.toContain('/admin/');
    expect(markup).not.toContain('/phoning?'); // pas de destination inventée
  });

  it('un admin voit le pilotage, jamais le poste agent', () => {
    const markup = renderPalette('admin');

    expect(markup).toContain('Pilotage');
    expect(markup).toContain('Supervision');
    expect(markup).toContain('Conformité');
    expect(markup).not.toContain('Prospection');
    expect(markup).not.toContain('Formation</span>'); // la console admin s'appelle Formation aussi : cf. matrice
    expect(markup).not.toContain('Mes prospects');
  });

  it('un manager reste dans son périmètre, avec son groupe Prospection', () => {
    const markup = renderPalette('manager');

    // MP-2 : six entrées manager, la palette en affiche au plus cinq.
    expect(markup).toContain('Aujourd’hui');
    expect(markup).toContain('Appeler');
    expect(markup).toContain('Prospects');
    expect(markup).toContain('Ventes');
    expect(markup).toContain('Mon équipe');
    expect(markup).not.toContain('Pilotage');
    expect(markup).not.toContain('Attribution');
    expect(countOptions(markup)).toBe(5);

    // « Messagerie » reste bien dans la matrice manager, même si la fenêtre de
    // cinq résultats de la palette ne la montre pas sans saisie.
    const managerPages = buildPageItems('manager').map((page) => page.title);
    expect(managerPages).toContain('Messagerie');
    expect(managerPages).not.toContain('Pilotage');
  });

  it('les pages viennent toutes de NAV_MATRIX (pas de liste en dur)', () => {
    expect(paletteSource).toContain('buildPageItems(role)');
    for (const role of ['agent', 'admin', 'manager'] as const) {
      const paths = buildPageItems(role).map((page) => page.to);
      expect(new Set(paths).size).toBe(paths.length);
    }
  });
});

describe('⌘K — états vide, chargement et erreur', () => {
  it('état vide explicite', () => {
    const markup = renderBody({ query: 'introuvable', status: 'ready', groups: [] });
    expect(markup).toContain('role="status"');
    expect(markup).toContain('Aucun résultat pour « introuvable »');
  });

  it('moins de deux caractères : aucune promesse de recherche, une consigne', () => {
    const markup = renderBody({
      query: 'a',
      groups: groupItems(buildPageItems('agent'), 'a'),
      status: 'idle',
    });
    expect(markup).toContain('Tapez au moins 2 caractères');
    expect(markup).not.toContain('Aucun résultat');
    expect(paletteSource).toContain('shouldSearch');
  });

  it('chargement annoncé', () => {
    const markup = renderBody({ query: 'acme', status: 'loading' });
    expect(markup).toContain('role="status"');
    expect(markup).toContain('Recherche…');
    expect(markup).toContain('animate-spin');
  });

  it('erreur visible avec reprise', () => {
    const markup = renderBody({
      query: 'acme',
      status: 'error',
      errors: ['Le serveur est indisponible. Réessayez.'],
      groups: groupItems(buildPageItems('agent'), 'acme'),
    });

    expect(markup).toContain('role="alert"');
    expect(markup).toContain('Le serveur est indisponible. Réessayez.');
    expect(markup).toContain('Réessayer');
  });

  it('une erreur partielle conserve les résultats déjà chargés', () => {
    const groups = groupItems([...buildPageItems('agent'), item()], '');
    const markup = renderBody({
      query: '',
      status: 'error',
      errors: ['Impossible de charger certains résultats.'],
      groups,
    });

    expect(markup).toContain('Acme Conseil');
    expect(markup).toContain('role="alert"');
  });
});

describe('⌘K — comportements pilotés par les effets', () => {
  it('le debounce et la requête ne partent qu’après ouverture et 2 caractères', () => {
    expect(paletteSource).toContain('createDebouncedTask<string>(SEARCH_DEBOUNCE_MS)');
    expect(paletteSource).toContain('if (!open) return;');
    expect(paletteSource).toContain('shouldSearch');
    expect(paletteSource).toContain('setData(IDLE_DATA)');
    // Aucune requête dans le corps du rendu : uniquement dans l'effet.
    const beforeEffects = paletteSource.slice(0, paletteSource.indexOf('useEffect'));
    expect(beforeEffects).not.toContain('api.contacts');
    expect(beforeEffects).not.toContain('api.deals');
    expect(beforeEffects).not.toContain('api.offers');
  });

  it('la réponse périmée est ignorée (annulation logique)', () => {
    expect(paletteSource).toContain('requestRef.current !== requestId');
    expect(paletteSource).toContain('requestRef.current += 1');
    expect(paletteSource).toContain('catalogsRef.current = {}');
  });

  it('↑/↓ et Entrée naviguent, Échap est délégué à Dialog', () => {
    expect(paletteSource).toContain("event.key === 'ArrowDown'");
    expect(paletteSource).toContain("event.key === 'ArrowUp'");
    expect(paletteSource).toContain("event.key === 'Enter' && activeItem");
    expect(paletteSource).toContain('navigate(item.to)');
    expect(paletteSource).toContain('<Dialog open={open} onClose={onClose}');
    expect(dialogPrimitiveSource).toContain("e.key === 'Escape'");
    expect(dialogPrimitiveSource).toContain('onClose();');
  });

  it('le raccourci global est monté une seule fois, hors champs de saisie pour « / »', () => {
    expect(paletteSource).toContain('isPaletteShortcut(event)');
    expect(paletteSource).toContain('shouldOpenPaletteOnSlash(event)');
    expect(paletteSource).toContain("window.addEventListener('keydown', handler)");
    expect(layoutSource).toContain('useCommandPaletteShortcut(openSearch)');
  });
});
