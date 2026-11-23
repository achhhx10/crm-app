import { describe, expect, it } from 'vitest';
import { placeTourCard, type TourRect } from '../../src/lib/tourPlacement';

const rect = (top: number, left: number, width: number, height: number): TourRect => ({
  top,
  left,
  width,
  height,
  right: left + width,
  bottom: top + height,
});

/** Recouvrement strict : un simple contact de bord n'est pas un recouvrement. */
function intersects(
  placement: { left: number; top: number; width: number; maxHeight: number },
  target: TourRect,
): boolean {
  return !(
    placement.left + placement.width <= target.left ||
    placement.left >= target.right ||
    placement.top + placement.maxHeight <= target.top ||
    placement.top >= target.bottom
  );
}

function assertBounded(
  placement: { left: number; top: number; width: number; maxHeight: number },
  viewport: { width: number; height: number },
  margin = 16,
) {
  expect(placement.left).toBeGreaterThanOrEqual(margin - 0.001);
  expect(placement.top).toBeGreaterThanOrEqual(margin - 0.001);
  expect(placement.left + placement.width).toBeLessThanOrEqual(viewport.width - margin + 0.001);
  expect(placement.top + placement.maxHeight).toBeLessThanOrEqual(viewport.height - margin + 0.001);
}

describe('placeTourCard — la carte ne recouvre jamais la cible', () => {
  const viewports = [
    { width: 1440, height: 900 },
    { width: 1280, height: 800 },
    { width: 1024, height: 768 },
  ];

  it('place la carte à côté d’un bouton, sans recouvrement ni débordement', () => {
    for (const viewport of viewports) {
      const button = rect(420, 600, 180, 44);
      const placement = placeTourCard(button, viewport, 372, 340);
      expect(placement.overlaps, JSON.stringify(viewport)).toBe(false);
      expect(intersects(placement, button), JSON.stringify(placement)).toBe(false);
      assertBounded(placement, viewport);
    }
  });

  // Rapport de recette du 22/11 : étape 3/13, le bouton « Appeler » de la
  // carte Priorité du jour est en bas à droite, la carte d'instructions se
  // posait dessus (ancien repli `clamp(rect.top, …)`).
  it('ne recouvre pas le bouton Appeler en bas à droite d’une carte', () => {
    for (const viewport of viewports) {
      const call = rect(viewport.height - 220, viewport.width - 420, 168, 44);
      const placement = placeTourCard(call, viewport, 372, 412);
      expect(placement.overlaps, JSON.stringify({ viewport, placement })).toBe(false);
      expect(intersects(placement, call), JSON.stringify(placement)).toBe(false);
      assertBounded(placement, viewport);
    }
  });

  it('passe dessous une barre d’outils pleine largeur', () => {
    const toolbar = rect(120, 96, 1280 - 96 - 24, 56);
    const placement = placeTourCard(toolbar, { width: 1280, height: 800 }, 372, 380);
    expect(placement.side).toBe('below');
    expect(placement.overlaps).toBe(false);
    expect(intersects(placement, toolbar)).toBe(false);
    assertBounded(placement, { width: 1280, height: 800 });
  });

  it('passe à droite d’une barre latérale pleine hauteur', () => {
    const sidebar = rect(0, 0, 248, 900);
    const placement = placeTourCard(sidebar, { width: 1440, height: 900 }, 372, 520);
    expect(placement.side).toBe('right');
    expect(placement.overlaps).toBe(false);
    expect(intersects(placement, sidebar)).toBe(false);
    assertBounded(placement, { width: 1440, height: 900 });
  });

  it('rétrécit la hauteur au lieu de déborder quand la place manque', () => {
    const viewport = { width: 1440, height: 900 };
    const target = rect(300, 0, 1440, 420); // pleine largeur : 148 px dessous, 268 px dessus
    const placement = placeTourCard(target, viewport, 372, 520);
    expect(placement.overlaps).toBe(false);
    expect(intersects(placement, target)).toBe(false);
    expect(placement.maxHeight).toBeLessThan(520);
    assertBounded(placement, viewport);
  });

  it('rétrécit la largeur quand le côté libre est plus étroit que la carte', () => {
    const viewport = { width: 1024, height: 768 };
    const target = rect(100, 380, 260, 200);
    const placement = placeTourCard(target, viewport, 372, 340);
    expect(placement.overlaps).toBe(false);
    expect(placement.width).toBeLessThan(372);
    expect(intersects(placement, target)).toBe(false);
    assertBounded(placement, viewport);
  });

  it('signale l’impossibilité quand la cible occupe tout l’écran', () => {
    const target = rect(0, 0, 1440, 900);
    const placement = placeTourCard(target, { width: 1440, height: 900 }, 372, 340);
    expect(placement.overlaps).toBe(true);
    expect(placement.side).toBe('dock');
    assertBounded(placement, { width: 1440, height: 900 });
  });

  it('un petit bouton d’action reste plaçable quand le panneau parent ne l’est pas', () => {
    const viewport = { width: 1440, height: 900 };
    const panel = rect(0, 0, 1440, 900);
    const button = rect(420, 600, 180, 44);
    expect(placeTourCard(panel, viewport, 372, 340).overlaps).toBe(true);
    const placement = placeTourCard(button, viewport, 372, 340);
    expect(placement.overlaps).toBe(false);
    expect(intersects(placement, button)).toBe(false);
  });

  // Recette du 23/11, étape 8/13 : la carte se posait à gauche du chevron,
  // exactement là où s'ouvre le menu de ligne. Elle masquait l'entrée
  // « Ouvrir le panneau prospect » que l'étape demande de cliquer.
  it('ne recouvre pas un menu ouvert sous la cible', () => {
    const target = rect(320, 1337, 56, 56); // chevron en bout de ligne
    const menu = rect(376, 1100, 240, 200); // menu déroulant, ouvert vers le bas
    const placement = placeTourCard(target, { width: 1440, height: 900 }, 372, 350, 16, [menu]);
    expect(placement.overlaps).toBe(false);
    expect(intersects(placement, target)).toBe(false);
    expect(intersects(placement, menu), JSON.stringify(placement)).toBe(false);
    expect(placement.blockedArea).toBe(0);
  });

  it('garde la position alignée sur la cible quand aucun menu n’est ouvert', () => {
    const target = rect(320, 1337, 56, 56);
    const placement = placeTourCard(target, { width: 1440, height: 900 }, 372, 350);
    expect(placement.side).toBe('left');
    expect(placement.top).toBe(320);
    expect(placement.blockedArea).toBe(0);
  });

  it('choisit la position libre la plus grande quand le menu occupe toute la hauteur', () => {
    const target = rect(200, 1337, 56, 56);
    const menu = rect(256, 1100, 240, 600); // menu très haut : seule la bande haute est libre
    const placement = placeTourCard(target, { width: 1440, height: 900 }, 372, 350, 16, [menu]);
    expect(placement.overlaps).toBe(false);
    expect(intersects(placement, target)).toBe(false);
    expect(intersects(placement, menu)).toBe(false);
  });

  it('ne recouvre aucune cible plus petite que l’écran, sur toute la grille', () => {
    for (const viewport of viewports) {
      for (let top = 20; top < viewport.height - 60; top += 90) {
        for (let left = 20; left < viewport.width - 180; left += 120) {
          const target = rect(top, left, 160, 40);
          const placement = placeTourCard(target, viewport, 372, 340);
          expect(placement.overlaps, JSON.stringify({ viewport, target, placement })).toBe(false);
          expect(intersects(placement, target), JSON.stringify({ viewport, target, placement })).toBe(false);
          assertBounded(placement, viewport);
        }
      }
    }
  });
});
