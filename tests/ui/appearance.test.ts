import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it } from 'vitest';

import { AppearanceSection } from '../../src/components/settings/appearance-section';
import { AppearanceMenu } from '../../src/components/ui/dark-mode-toggle';
import {
  APPEARANCE_EVENT,
  applyDensityToDocument,
  applyThemeToDocument,
  normalizeDensityPreference,
  normalizeThemePreference,
  readDensityPreference,
  readThemePreference,
  resolveThemePreference,
  saveDensityPreference,
  saveThemePreference,
  type StorageLike,
} from '../../src/lib/appearance';

/**
 * APPARENCE (DS-2) — contrôles de thème et de densité.
 *
 * Le dépôt n'embarque pas jsdom : les composants sont rendus en SSR avec
 * `renderToStaticMarkup` (les effets ne s'exécutent pas, donc les valeurs par
 * défaut sont observables), et les fonctions de résolution/application sont
 * testées avec des doubles de `Storage` et de `Document`.
 */

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const read = (relative: string) => readFileSync(`${ROOT}${relative}`, 'utf8');

const plain = (html: string) =>
  html
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&');

const render = (element: React.ReactElement) => renderToStaticMarkup(element);

function fakeStorage(initial: Record<string, string> = {}): StorageLike & {
  values: Record<string, string>;
} {
  const values = { ...initial };
  return {
    values,
    getItem(key: string) {
      return Object.prototype.hasOwnProperty.call(values, key) ? values[key] : null;
    },
    setItem(key: string, value: string) {
      values[key] = String(value);
    },
  };
}

function fakeDocument() {
  const classes = new Set<string>();
  const attributes: Record<string, string> = {};
  const style: Record<string, string> = {};
  const meta = {
    content: '',
    setAttribute(name: string, value: string) {
      if (name === 'content') this.content = value;
    },
  };

  const doc = {
    documentElement: {
      classList: {
        toggle(name: string, force?: boolean) {
          if (force) classes.add(name);
          else classes.delete(name);
        },
      },
      setAttribute(name: string, value: string) {
        attributes[name] = value;
      },
      style,
    },
    querySelector(selector: string) {
      return selector === 'meta[name="theme-color"]' ? meta : null;
    },
  } as unknown as Document;

  return { doc, classes, attributes, style, meta };
}

describe('Apparence — résolution du thème', () => {
  it('résout « système » en sombre ou clair selon l’appareil', () => {
    expect(resolveThemePreference('system', true)).toBe('dark');
    expect(resolveThemePreference('system', false)).toBe('light');
  });

  it('respecte un choix manuel même si l’appareil préfère l’inverse', () => {
    expect(resolveThemePreference('dark', false)).toBe('dark');
    expect(resolveThemePreference('light', true)).toBe('light');
  });

  it('retombe sur system/auto pour une valeur inconnue', () => {
    expect(normalizeThemePreference('neon')).toBe('system');
    expect(normalizeThemePreference(null)).toBe('system');
    expect(normalizeDensityPreference('huge')).toBe('auto');
    expect(normalizeDensityPreference(undefined)).toBe('auto');
  });
});

describe('Apparence — lecture et persistance', () => {
  it('retombe sur system/auto quand le stockage est vide', () => {
    expect(readThemePreference(fakeStorage())).toBe('system');
    expect(readDensityPreference(fakeStorage())).toBe('auto');
  });

  it('lit les clés crm_theme / crm_density', () => {
    expect(readThemePreference(fakeStorage({ crm_theme: 'light' }))).toBe('light');
    expect(readThemePreference(fakeStorage({ crm_theme: 'dark' }))).toBe('dark');
    expect(readDensityPreference(fakeStorage({ crm_density: 'compact' }))).toBe('compact');
    expect(readDensityPreference(fakeStorage({ crm_density: 'comfortable' }))).toBe(
      'comfortable',
    );
  });

  it('écrit une valeur normalisée et bornée', () => {
    const storage = fakeStorage();

    expect(saveThemePreference(storage, 'dark')).toBe('dark');
    expect(storage.values.crm_theme).toBe('dark');
    expect(saveDensityPreference(storage, 'comfortable')).toBe('comfortable');
    expect(storage.values.crm_density).toBe('comfortable');

    expect(saveThemePreference(storage, 'neon')).toBe('system');
    expect(storage.values.crm_theme).toBe('system');
    expect(saveDensityPreference(storage, 'huge')).toBe('auto');
    expect(storage.values.crm_density).toBe('auto');
  });

  it('nomme l’événement attendu par Header et Réglages', () => {
    expect(APPEARANCE_EVENT).toBe('crm:appearance');
  });
});

describe('Apparence — application au document', () => {
  it('pose la classe, color-scheme et theme-color du thème clair', () => {
    const { doc, classes, style, meta } = fakeDocument();

    applyThemeToDocument('light', doc);

    expect(classes.has('light')).toBe(true);
    expect(classes.has('dark')).toBe(false);
    expect(style.colorScheme).toBe('light');
    expect(meta.content).toBe('#F4F5FA');
  });

  it('bascule vers le sombre sans laisser la classe claire', () => {
    const { doc, classes, style, meta } = fakeDocument();

    applyThemeToDocument('light', doc);
    applyThemeToDocument('dark', doc);

    expect(classes.has('dark')).toBe(true);
    expect(classes.has('light')).toBe(false);
    expect(style.colorScheme).toBe('dark');
    expect(meta.content).toBe('#0C0C0E');
  });

  it('applique la densité sur <html data-density>', () => {
    const { doc, attributes } = fakeDocument();

    applyDensityToDocument('compact', doc);
    expect(attributes['data-density']).toBe('compact');

    applyDensityToDocument('comfortable', doc);
    expect(attributes['data-density']).toBe('comfortable');
  });
});

describe('Apparence — section Réglages (SSR)', () => {
  const markup = plain(render(React.createElement(AppearanceSection)));

  it('rend les deux groupes avec les trois choix demandés', () => {
    expect(markup).toContain('id="settings-appearance"');
    expect(markup).toContain('Apparence');
    expect(markup).toContain('aria-label="Thème"');
    expect(markup).toContain('aria-label="Densité"');

    for (const label of ['Système', 'Clair', 'Sombre']) {
      expect(markup).toContain(label);
    }
    for (const label of ['Automatique', 'Compacte', 'Confortable']) {
      expect(markup).toContain(label);
    }
  });

  it('démarre en système/automatique et le montre via aria-pressed', () => {
    // Un seul choix actif par groupe ; les quatre autres sont inactifs.
    expect(markup.match(/aria-pressed="true"/g) ?? []).toHaveLength(2);
    expect(markup.match(/aria-pressed="false"/g) ?? []).toHaveLength(4);
  });

  it('affiche une aide courte et l’état réellement appliqué', () => {
    expect(markup).toContain('suit le réglage clair/sombre de votre appareil');
    expect(markup).toContain('compacte sur mobile et confortable sur ordinateur');
    expect(markup).toContain('Le thème suit votre appareil');
  });
});

describe('Apparence — menu du Header (SSR)', () => {
  const markup = plain(
    render(
      React.createElement(
        MemoryRouter,
        null,
        React.createElement(AppearanceMenu),
      ),
    ),
  );

  it('expose un bouton nommé, 44 px, fermé par défaut', () => {
    expect(markup).toContain('aria-label="Réglages d’apparence"');
    expect(markup).toContain('aria-expanded="false"');
    expect(markup).toContain('h-11 w-11');
    expect(markup).not.toContain('data-testid="appearance-menu"');
  });
});

describe('Apparence — câblage Header / Sidebar / Layout', () => {
  const headerSource = read('src/components/layout/Header.tsx');
  const sidebarSource = read('src/components/layout/Sidebar.tsx');
  const layoutSource = read('src/components/layout/Layout.tsx');
  const hookSource = read('src/hooks/useAppearance.ts');

  it('le Header monte le menu d’apparence', () => {
    expect(headerSource).toContain("import { AppearanceMenu } from '../ui/dark-mode-toggle'");
    expect(headerSource).toContain('<AppearanceMenu />');
  });

  it('la Sidebar n’héberge plus le toggle de thème', () => {
    expect(sidebarSource).not.toContain('DarkModeToggle');
    expect(sidebarSource).not.toContain('dark-mode-toggle');
  });

  it('le Layout consomme la gouttière de densité DS-1, pas un padding figé', () => {
    expect(layoutSource).toContain("'p-gutter'");
    expect(layoutSource).toContain('md:pb-gutter');
    expect(layoutSource).not.toContain("'p-4 md:p-6 xl:p-8'");
  });

  it('synchronise l’onglet et les autres onglets', () => {
    expect(hookSource).toContain("addEventListener(APPEARANCE_EVENT");
    expect(hookSource).toContain("addEventListener('storage'");
    expect(hookSource).toContain('applyStoredAppearance()');
  });
});
