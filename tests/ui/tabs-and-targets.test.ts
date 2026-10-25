import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { Button } from '../../src/components/ui/button';
import { Segmented } from '../../src/components/ui/segmented';
import {
  ScreenTabs,
  TabPanel,
  nextTabIndex,
  rovingTabIndex,
} from '../../src/components/ui/screen-tabs';

/**
 * VAGUE 4 — MOTIF ONGLETS ET CIBLES TACTILES.
 *
 * Le harnais n'ouvre pas de navigateur : les attributs ARIA sont mesurés sur
 * le markup SSR, et les zones cliquables sont CALCULÉES à partir des classes
 * Tailwind (hauteurs `h-*`/`min-h-*`, et extension `before:-inset-y-*`).
 */

const projectRoot = fileURLToPath(new URL('../../', import.meta.url));
const read = (path: string) => readFileSync(join(projectRoot, path), 'utf8');

const render = (element: React.ReactElement) => renderToStaticMarkup(element);

const HEIGHTS: Record<string, number> = {
  'h-7': 28,
  'h-8': 32,
  'h-9': 36,
  'h-10': 40,
  'h-11': 44,
  'h-12': 48,
  'min-h-9': 36,
  'min-h-10': 40,
  'min-h-11': 44,
  'min-h-[44px]': 44,
};

/** Hauteur de boîte réellement imposée par les classes (max de h et min-h). */
function boxHeight(classes: string): number {
  let height = 0;
  let minHeight = 0;
  for (const token of classes.replace(/['"`]/g, ' ').split(/\s+/)) {
    if (token.startsWith('min-h-')) {
      minHeight = Math.max(minHeight, HEIGHTS[token] ?? 0);
    } else if (/^h-/.test(token)) {
      height = Math.max(height, HEIGHTS[token] ?? 0);
    }
  }
  return Math.max(height, minHeight);
}

/** Zone cliquable : la boîte + l'extension transparente du pseudo-élément. */
function targetHeight(classes: string): number {
  const visual = boxHeight(classes);
  if (/before:-inset-y-1\b/.test(classes)) return visual + 8;
  if (/before:-inset-y-0\.5\b/.test(classes)) return visual + 4;
  return visual;
}

function classAttribute(markup: string): string {
  return /class="([^"]*)"/.exec(markup)?.[1] ?? '';
}

/** Classes d'une balise JSX source : littéral, template ou arguments de `cn`. */
function sourceClassText(tag: string): string {
  const literal = /className="([^"]*)"/.exec(tag)?.[1] ?? '';
  const template = /className=\{`([^`]*)`\}/.exec(tag)?.[1] ?? '';
  const cn = /className=\{cn\(([\s\S]*?)\)\}/.exec(tag)?.[1] ?? '';
  return [literal, template, cn].join(' ');
}

/** Extrait les balises d'ouverture `<name ...>` en ignorant les `>` des `{...}`. */
function openingTags(source: string, name: string): string[] {
  const tags: string[] = [];
  let index = 0;
  while ((index = source.indexOf(`<${name}`, index)) !== -1) {
    let depth = 0;
    let end = index;
    for (; end < source.length; end += 1) {
      const char = source[end];
      if (char === '{') depth += 1;
      else if (char === '}') depth -= 1;
      else if (char === '>' && depth === 0) break;
    }
    tags.push(source.slice(index, end + 1));
    index = end + 1;
  }
  return tags;
}

function collectTsx(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const fullPath = join(directory, entry.name);
    if (entry.isDirectory()) return collectTsx(fullPath);
    return entry.name.endsWith('.tsx') ? [fullPath] : [];
  });
}

describe('navigation clavier des onglets', () => {
  it('boucle avec les flèches et va aux extrémités avec Home/End', () => {
    expect(nextTabIndex('ArrowRight', 0, 3)).toBe(1);
    expect(nextTabIndex('ArrowRight', 2, 3)).toBe(0);
    expect(nextTabIndex('ArrowLeft', 0, 3)).toBe(2);
    expect(nextTabIndex('ArrowLeft', 1, 3)).toBe(0);
    expect(nextTabIndex('Home', 2, 3)).toBe(0);
    expect(nextTabIndex('End', 0, 3)).toBe(2);
    expect(nextTabIndex('Enter', 1, 3)).toBeNull();
    expect(nextTabIndex('ArrowRight', 0, 0)).toBeNull();
  });

  it('applique le roving tabindex : un seul onglet à 0', () => {
    expect(rovingTabIndex(true)).toBe(0);
    expect(rovingTabIndex(false)).toBe(-1);
  });
});

describe('ScreenTabs — motif ARIA complet', () => {
  const tabs = [
    { id: 'a', label: 'Alpha' },
    { id: 'b', label: 'Bêta' },
    { id: 'c', label: 'Gamma' },
  ] as const;

  it('rend un tablist nommé, des onglets reliés et un seul tabIndex=0', () => {
    const markup = render(
      React.createElement(ScreenTabs, {
        idPrefix: 'test',
        ariaLabel: 'Sections de test',
        tabs: tabs.map((tab) => ({ ...tab })),
        value: 'b',
        onChange: () => undefined,
      }),
    );

    expect(markup).toContain('role="tablist"');
    expect(markup).toContain('aria-label="Sections de test"');
    expect(markup).toContain('id="test-tab-a"');
    expect(markup).toContain('id="test-tab-b"');
    expect(markup).toContain('id="test-tab-c"');
    expect(markup).toContain('role="tab"');
    expect(markup).toContain('aria-controls="test-panel-a"');
    expect(markup).toContain('aria-selected="true"');
    expect(markup).toContain('aria-selected="false"');
    expect(markup).toMatch(/id="test-tab-b"[^>]*tabindex="0"/);
    expect(markup).toMatch(/id="test-tab-a"[^>]*tabindex="-1"/);
    expect(markup).toMatch(/id="test-tab-c"[^>]*tabindex="-1"/);
  });

  it('rend la variante underline avec la même sémantique et une cible de 44 px', () => {
    const markup = render(
      React.createElement(ScreenTabs, {
        idPrefix: 'drawer',
        ariaLabel: 'Sections du tiroir',
        tabs: tabs.map((tab) => ({ ...tab })),
        value: 'a',
        onChange: () => undefined,
        variant: 'underline',
      }),
    );
    const button = /<button[^>]*role="tab"[^>]*>/.exec(markup)?.[0] ?? '';
    expect(button).toContain('aria-controls="drawer-panel-a"');
    expect(button).toContain('tabindex="0"');
    expect(boxHeight(classAttribute(button))).toBeGreaterThanOrEqual(44);
  });

  it('nomme chaque panneau et masque les panneaux inactifs', () => {
    const active = render(
      React.createElement(
        TabPanel,
        { idPrefix: 'test', tab: 'b', active: true },
        React.createElement('p', null, 'Contenu B'),
      ),
    );
    expect(active).toContain('role="tabpanel"');
    expect(active).toContain('id="test-panel-b"');
    expect(active).toContain('aria-labelledby="test-tab-b"');
    expect(active).toContain('Contenu B');
    expect(active).not.toContain('hidden');

    const inactive = render(
      React.createElement(
        TabPanel,
        { idPrefix: 'test', tab: 'a', active: false },
        React.createElement('p', null, 'Contenu A'),
      ),
    );
    expect(inactive).toContain('hidden');
    expect(inactive).toContain('aria-labelledby="test-tab-a"');
    expect(inactive).not.toContain('Contenu A');
  });
});

describe('les six écrans déclarent le motif complet', () => {
  const screens: Array<{ file: string; prefix: string; tabs: string[] }> = [
    {
      file: 'src/pages/AdminPilotagePage.tsx',
      prefix: 'pilotage',
      tabs: ['synthese', 'qualite', 'objectifs', 'previsionnel', 'conversion'],
    },
    {
      file: 'src/pages/AdminProductionPage.tsx',
      prefix: 'production',
      tabs: ['production', 'payments', 'commissions'],
    },
    {
      file: 'src/pages/admin/CampaignsPage.tsx',
      prefix: 'campaign',
      tabs: ['monitor', 'items', 'enqueue', 'quotas'],
    },
    {
      file: 'src/pages/ManagerPage.tsx',
      prefix: 'manager',
      tabs: ['equipe', 'prospects', 'coaching'],
    },
    {
      file: 'src/pages/CoachingPage.tsx',
      prefix: 'coaching',
      tabs: ['calls', 'reviews'],
    },
    {
      file: 'src/components/contacts/ProspectDrawer.tsx',
      prefix: 'prospect',
      tabs: ['overview', 'activity', 'notes', 'coaching'],
    },
  ];

  for (const screen of screens) {
    it(`${screen.file} : tablist + N onglets + N panneaux labellisés`, () => {
      const source = read(screen.file);
      expect(source).toContain(`idPrefix="${screen.prefix}"`);
      expect(source).toContain('<ScreenTabs');
      expect(source).not.toContain('role="tablist"');
      expect(source).not.toContain('role="tab"');
      for (const tab of screen.tabs) {
        expect(source).toContain(`tab="${tab}"`);
      }
      expect((source.match(/<TabPanel/g) ?? []).length).toBe(screen.tabs.length);
    });
  }
});

describe('cibles tactiles calculées', () => {
  it('Button : toutes les tailles atteignent 44 px (lg = 48 px)', () => {
    for (const size of ['default', 'sm', 'icon'] as const) {
      const markup = render(React.createElement(Button, { size }, 'Action'));
      expect(boxHeight(classAttribute(markup)), `Button ${size}`).toBeGreaterThanOrEqual(44);
    }
    const large = render(React.createElement(Button, { size: 'lg' }, 'Action'));
    expect(boxHeight(classAttribute(large))).toBeGreaterThanOrEqual(48);
    const icon = render(React.createElement(Button, { size: 'icon', 'aria-label': 'Fermer' }));
    expect(classAttribute(icon)).toContain('w-11');
  });

  it('Segmented : 36 px visuels et 44 px de zone cliquable', () => {
    const markup = render(
      React.createElement(Segmented, {
        value: 'a',
        options: [
          { value: 'a', label: 'A' },
          { value: 'b', label: 'B' },
        ],
        onChange: () => undefined,
        ariaLabel: 'Filtre',
      }),
    );
    const buttons = markup.match(/<button[^>]*>/g) ?? [];
    expect(buttons.length).toBe(2);
    for (const button of buttons) {
      const classes = classAttribute(button);
      expect(boxHeight(classes)).toBeGreaterThanOrEqual(36);
      expect(targetHeight(classes)).toBeGreaterThanOrEqual(44);
    }
  });

  it('les boutons natifs des écrans atteignent 44 px', () => {
    const files = [
      'src/pages/AdminPilotagePage.tsx',
      'src/pages/AdminProductionPage.tsx',
      'src/pages/admin/CampaignsPage.tsx',
      'src/pages/ManagerPage.tsx',
      'src/pages/CoachingPage.tsx',
      'src/components/contacts/ProspectDrawer.tsx',
      'src/pages/ChatPage.tsx',
    ];
    const failures: string[] = [];
    for (const file of files) {
      for (const tag of openingTags(read(file), 'button')) {
        // Les commentaires citent parfois `<button>` ; un vrai bouton porte
        // toujours une classe (ne serait-ce que pour son focus).
        if (!tag.includes('className=')) continue;
        const classes = sourceClassText(tag);
        if (targetHeight(classes) < 44) {
          failures.push(`${file}: ${tag.replace(/\s+/g, ' ').slice(0, 120)}`);
        }
      }
    }
    expect(failures).toEqual([]);
  });

  it('les liens de navigation de la Sidebar atteignent 44 px', () => {
    const sidebar = read('src/components/layout/Sidebar.tsx');
    expect(sidebar).toMatch(/group relative flex min-h-11 items-center/);
    expect(sidebar).toMatch(/min-h-11 min-w-0 flex-1 items-center/);
    expect(sidebar).toMatch(/mb-1\.5 flex min-h-11 w-full items-center/);
  });

  it('aucune classe contradictoire min-h-[44px]/min-h-11 + h-7', () => {
    const failures: string[] = [];
    for (const file of collectTsx(join(projectRoot, 'src'))) {
      const lines = readFileSync(file, 'utf8').split('\n');
      lines.forEach((line, index) => {
        if (/(min-h-\[44px\]|min-h-11)/.test(line) && /\bh-7\b/.test(line)) {
          failures.push(`${file}:${index + 1}: ${line.trim()}`);
        }
      });
    }
    expect(failures).toEqual([]);
  });
});

describe('un seul focus visible', () => {
  it('boutons, onglets, segments, liens de nav et chat utilisent FOCUS_RING', () => {
    const files = [
      'src/components/ui/button.tsx',
      'src/components/ui/screen-tabs.tsx',
      'src/components/ui/segmented.tsx',
      'src/components/layout/Sidebar.tsx',
      'src/components/contacts/ProspectDrawer.tsx',
      'src/pages/ChatPage.tsx',
    ];
    for (const file of files) {
      const source = read(file);
      expect(source, file).toContain('FOCUS_RING');
    }
  });
});
