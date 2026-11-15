import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import {
  PRESENCE_META,
  PresenceIndicator,
  presenceLabel,
} from '../../src/components/presence/PresenceIndicator';

/**
 * PRÉSENCE — une seule table de couleurs pour « Aujourd'hui » et le poste
 * d'appel. L'indicateur d'appel (pastille pulsée) reste distinct : être
 * joignable n'est pas être en train de téléphoner.
 */

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const read = (relative: string) => readFileSync(`${ROOT}${relative}`, 'utf8');

const render = (status: 'online' | 'pause' | 'off') =>
  renderToStaticMarkup(React.createElement(PresenceIndicator, { status }));

describe('Présence — couleurs et libellés', () => {
  it('en ligne : pastille verte + Wifi vert', () => {
    const html = render('online');
    expect(html).toContain('data-presence="online"');
    expect(html).toContain('bg-success');
    expect(html).toContain('text-success');
    expect(html).toContain('Présence : En ligne');
  });

  it('en pause : pastille ambre + Coffee ambre', () => {
    const html = render('pause');
    expect(html).toContain('data-presence="pause"');
    expect(html).toContain('bg-warning');
    expect(html).toContain('text-warning');
    expect(html).toContain('Présence : En pause');
  });

  it('hors ligne : pastille grise + WifiOff rouge', () => {
    const html = render('off');
    expect(html).toContain('data-presence="off"');
    expect(html).toContain('bg-muted-foreground/50');
    expect(html).toContain('text-destructive');
    expect(html).toContain('Présence : Hors ligne');
  });

  it('expose une table unique et des libellés stables', () => {
    expect(Object.keys(PRESENCE_META)).toEqual(['online', 'pause', 'off']);
    expect(presenceLabel('online')).toBe('En ligne');
    expect(presenceLabel('pause')).toBe('En pause');
    expect(presenceLabel('off')).toBe('Hors ligne');
  });

  it('le libellé visible reste optionnel', () => {
    const html = renderToStaticMarkup(
      React.createElement(PresenceIndicator, { status: 'online', showLabel: true }),
    );
    expect(html).toContain('En ligne');
    expect(html).not.toContain('sr-only');
  });
});

describe('Présence — câblage global', () => {
  it('la sidebar porte le menu de présence dans le bloc compte', () => {
    const sidebar = read('src/components/layout/Sidebar.tsx');
    expect(sidebar).toContain("from '../presence/PresenceMenu'");
    expect(sidebar).toContain('<PresenceMenu collapsed={collapsed} />');
    expect(sidebar).toContain('Disponibilité');
  });

  it('« Aujourd’hui » n’a plus de sélecteur de présence local', () => {
    const source = read('src/pages/TodayPage.tsx');
    expect(source).not.toContain('PresenceIndicator');
    expect(source).not.toContain('onChangePresence');
    expect(source).not.toContain('Statut de présence');
  });

  it('le poste d’appel lit le store partagé et ne rend plus de sélecteur', () => {
    const source = read('src/pages/phoning/AgentWorkspacePage.tsx');
    expect(source).toContain("from '../../hooks/usePresence'");
    expect(source).toContain('usePresence()');
    expect(source).not.toContain('changePresence');
    expect(source).not.toContain('aria-label="Statut de présence"');
    // Un seul indicateur dans la ligne : le statut d'appel, pas la présence.
    expect(source).not.toContain('<PresenceIndicator');
    expect(source).toContain('Statut de l’appel');
    expect(source).toContain('Appel');
  });

  it('le menu expose les trois états et écrit via le hook partagé', () => {
    const source = read('src/components/presence/PresenceMenu.tsx');
    expect(source).toContain("const OPTIONS: PresenceStatus[] = ['online', 'pause', 'off']");
    expect(source).toContain('setStatus(next)');
    expect(source).toContain('aria-haspopup="menu"');
    expect(source).toContain('usePresence()');
  });
});
