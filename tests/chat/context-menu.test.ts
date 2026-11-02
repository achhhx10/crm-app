import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import {
  ContextMenu,
  MENU_VIEWPORT_PADDING,
  clampMenuPosition,
  nextEnabledIndex,
  type ContextMenuItem,
} from '../../src/components/ui/context-menu';

/**
 * C2 — menu contextuel accessible.
 *
 * Comme le reste de la suite (tests/chat/chat.ui.test.ts), aucun navigateur
 * n'est ouvert : la géométrie et la navigation clavier sont testées comme
 * fonctions pures, le balisage/ARIA par rendu statique, et les chemins de
 * fermeture (Échap, pointeur extérieur, Tab) par contrat de source.
 */

const COMPONENT_PATH = fileURLToPath(
  new URL('../../src/components/ui/context-menu.tsx', import.meta.url),
);
const source = readFileSync(COMPONENT_PATH, 'utf8');

const ITEMS: ContextMenuItem[] = [
  { id: 'pin', label: 'Épingler', checked: true },
  { id: 'mute', label: 'Mettre en sourdine', checked: false },
  { type: 'separator' },
  { id: 'copy', label: 'Copier', shortcut: 'Ctrl+C' },
  { id: 'archive', label: 'Archiver' },
  { id: 'delete', label: 'Supprimer', destructive: true },
  { id: 'locked', label: 'Action indisponible', disabled: true },
];

function renderMenu(props: {
  open?: boolean;
  kebab?: boolean;
  disabled?: boolean;
} = {}): string {
  return renderToStaticMarkup(
    React.createElement(
      ContextMenu,
      {
        label: 'Actions de la conversation',
        items: ITEMS,
        kebabLabel: 'Plus d’actions',
        open: props.open ?? true,
        onOpenChange: () => {},
        kebab: props.kebab,
        disabled: props.disabled,
      },
      React.createElement('button', { type: 'button' }, 'Message de Fatou'),
    ),
  );
}

describe('C2 — clampMenuPosition', () => {
  it('laisse le menu en place quand il tient dans le viewport', () => {
    const placement = clampMenuPosition({
      x: 120,
      y: 140,
      menuWidth: 200,
      menuHeight: 220,
      viewportWidth: 1280,
      viewportHeight: 800,
    });

    expect(placement).toEqual({ left: 120, top: 140, flippedX: false, flippedY: false });
  });

  it('retourne le menu à gauche et au-dessus près des bords droit/bas', () => {
    const placement = clampMenuPosition({
      x: 950,
      y: 760,
      menuWidth: 200,
      menuHeight: 200,
      viewportWidth: 1000,
      viewportHeight: 800,
    });

    // 950 + 200 + 8 > 1000 -> à gauche du point ; 760 + 200 + 8 > 800 -> au-dessus.
    expect(placement.left).toBe(750);
    expect(placement.top).toBe(560);
    expect(placement.flippedX).toBe(true);
    expect(placement.flippedY).toBe(true);
  });

  it('respecte la marge de 8 px même quand le point sort du viewport', () => {
    const placement = clampMenuPosition({
      x: 5000,
      y: 5000,
      menuWidth: 240,
      menuHeight: 300,
      viewportWidth: 1000,
      viewportHeight: 700,
    });

    expect(placement.left).toBe(1000 - 240 - MENU_VIEWPORT_PADDING);
    expect(placement.top).toBe(700 - 300 - MENU_VIEWPORT_PADDING);
  });

  it('épingle le menu à la marge quand le viewport est plus petit que lui', () => {
    const placement = clampMenuPosition({
      x: -40,
      y: -40,
      menuWidth: 300,
      menuHeight: 400,
      viewportWidth: 200,
      viewportHeight: 250,
    });

    expect(placement.left).toBe(MENU_VIEWPORT_PADDING);
    expect(placement.top).toBe(MENU_VIEWPORT_PADDING);
  });

  it('accepte une marge personnalisée', () => {
    const placement = clampMenuPosition({
      x: 0,
      y: 0,
      menuWidth: 100,
      menuHeight: 100,
      viewportWidth: 300,
      viewportHeight: 300,
      padding: 20,
    });

    expect(placement.left).toBe(20);
    expect(placement.top).toBe(20);
  });
});

describe('C2 — nextEnabledIndex', () => {
  it('part du premier élément activable', () => {
    expect(nextEnabledIndex(-1, 1, [true, true, true])).toBe(0);
    expect(nextEnabledIndex(-1, 1, [false, true, true])).toBe(1);
  });

  it('part du dernier élément activable en arrière', () => {
    expect(nextEnabledIndex(-1, -1, [true, true, false])).toBe(1);
  });

  it('boucle dans les deux sens', () => {
    expect(nextEnabledIndex(2, 1, [true, true, true])).toBe(0);
    expect(nextEnabledIndex(0, -1, [true, true, true])).toBe(2);
  });

  it('saute les éléments désactivés', () => {
    expect(nextEnabledIndex(0, 1, [true, false, false, true])).toBe(3);
    expect(nextEnabledIndex(3, 1, [true, false, false, true])).toBe(0);
  });

  it('renvoie -1 quand rien n’est activable', () => {
    expect(nextEnabledIndex(-1, 1, [])).toBe(-1);
    expect(nextEnabledIndex(0, 1, [false, false])).toBe(-1);
  });
});

describe('C2 — balisage et ARIA (rendu statique)', () => {
  it('nomme le menu et le rend en ligne, sans portail', () => {
    const markup = renderMenu();

    expect(markup).toContain('role="menu"');
    expect(markup).toContain('aria-label="Actions de la conversation"');
    // Rendu en ligne : le panneau et le déclencheur sont dans le même markup.
    expect(markup).toContain('Message de Fatou');
    expect(markup).not.toContain('createPortal');
    expect(source).toContain('EN LIGNE');
  });

  it('déclare menu/menuitem/menuitemcheckbox/separator', () => {
    const markup = renderMenu();

    expect(markup).toContain('role="menuitemcheckbox"');
    expect(markup).toContain('role="menuitem"');
    expect(markup).toContain('role="separator"');
    expect(markup).toContain('aria-orientation="horizontal"');
  });

  it('expose l’état coché (épinglé / muet) via aria-checked', () => {
    const markup = renderMenu();

    expect(markup).toContain('aria-checked="true"');
    expect(markup).toContain('aria-checked="false"');
    expect(markup).toContain('Épingler');
    expect(markup).toContain('Mettre en sourdine');
  });

  it('marque les actions destructives et désactivées', () => {
    const markup = renderMenu();

    expect(markup).toContain('data-destructive="true"');
    expect(markup).toContain('Supprimer');
    expect(markup).toContain('aria-disabled="true"');
    expect(markup).toContain('Action indisponible');
  });

  it('relie le déclencheur et le kebab au menu', () => {
    const markup = renderMenu();
    const menuId = /id="([^"]+)" role="menu"/.exec(markup)?.[1];
    expect(menuId).toBeTruthy();

    expect(markup).toContain('aria-haspopup="menu"');
    expect(markup).toContain('aria-expanded="true"');
    expect(markup).toContain(`aria-controls="${menuId}"`);
    expect(markup).toContain('aria-label="Plus d’actions"');
    // Déclencheur enfant + bouton kebab : deux éléments reliés au même menu.
    const controls = markup.match(new RegExp(`aria-controls="${menuId}"`, 'g')) ?? [];
    expect(controls).toHaveLength(2);
  });

  it('fermé : aria-expanded=false et aucun menu rendu', () => {
    const closed = renderMenu({ open: false });

    expect(closed).toContain('aria-expanded="false"');
    expect(closed).not.toContain('role="menu"');
    expect(closed).toContain('Message de Fatou');
  });

  it('permet de masquer le kebab de repli tactile', () => {
    const noKebab = renderMenu({ kebab: false });

    expect(noKebab).not.toContain('aria-label="Plus d’actions"');
    expect(noKebab).toContain('aria-haspopup="menu"');
  });

  it('désactive les deux déclencheurs quand disabled', () => {
    const disabled = renderMenu({ disabled: true });

    expect(disabled).toContain('aria-disabled="true"');
    expect(disabled).toContain('disabled=""');
  });
});

describe('C2 — contrat de source : ouverture, navigation, fermeture', () => {
  it('ouvre au clic droit, à ContextMenu et à Shift+F10', () => {
    expect(source).toContain('onContextMenu');
    expect(source).toContain('event.preventDefault();');
    expect(source).toContain("event.key === 'ContextMenu'");
    expect(source).toContain("event.shiftKey && event.key === 'F10'");
    expect(source).toContain('openAt(rect.left, rect.bottom + MENU_TRIGGER_GAP, trigger)');
    expect(source).toContain('openAt(event.clientX, event.clientY, trigger)');
  });

  it('expose un bouton kebab de repli tactile', () => {
    expect(source).toContain('openFromKebab');
    expect(source).toContain('aria-haspopup="menu"');
    expect(source).toContain('<MoreVertical');
  });

  it('gère contrôlé et non contrôlé via le même point de passage', () => {
    expect(source).toContain('const controlled = open !== undefined;');
    expect(source).toContain('useState(defaultOpen)');
    expect(source).toContain('if (!controlled) setUncontrolledOpen(next);');
    expect(source).toContain('onOpenChange?.(next);');
  });

  it('ferme sur Échap, rend le focus au déclencheur', () => {
    expect(source).toContain("if (event.key !== 'Escape' || event.defaultPrevented) return;");
    expect(source).toContain('close(true);');
    expect(source).toContain('triggerRef.current?.focus?.({ preventScroll: true });');
  });

  it('ferme sur pointerdown extérieur et au défilement extérieur', () => {
    expect(source).toContain("document.addEventListener('pointerdown', onPointerDown);");
    expect(source).toContain('wrapperRef.current?.contains(target)');
    expect(source).toContain('close(false);');
    expect(source).toContain("window.addEventListener('scroll', onScroll, true);");
  });

  it('ferme sur Tab sans piéger le focus', () => {
    expect(source).toContain("case 'Tab':");
    expect(source).toContain('// Tab quitte le menu : on ferme sans piéger le focus.');
  });

  it('focus le premier élément activable à l’ouverture', () => {
    expect(source).toContain('requestAnimationFrame');
    expect(source).toContain('ENABLED_ITEM_SELECTOR');
    expect(source).toContain('(first ?? panel).focus({ preventScroll: true });');
  });

  it('gère Flèches, Home/End, Entrée et Espace', () => {
    expect(source).toContain("case 'ArrowDown':");
    expect(source).toContain("case 'ArrowUp':");
    expect(source).toContain("case 'Home':");
    expect(source).toContain("case 'End':");
    expect(source).toContain("case 'Enter':");
    expect(source).toContain("case ' ':");
    expect(source).toContain('active.click();');
    expect(source).toContain('nextEnabledIndex(current, direction, enabled)');
  });

  it('clampe et retourne le panneau à partir de la taille mesurée', () => {
    expect(source).toContain('getBoundingClientRect()');
    expect(source).toContain('clampMenuPosition({');
    expect(source).toContain("position: 'fixed'");
    expect(source).toContain('viewportWidth: window.innerWidth');
    expect(source).toContain('viewportHeight: window.innerHeight');
  });

  it('documente le choix de rendu en ligne plutôt qu’un portail', () => {
    expect(source).toContain('Rendu : EN LIGNE (aucun portail)');
    expect(source).not.toContain('createPortal');
  });
});
