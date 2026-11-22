/**
 * Placement de la carte de prise en main.
 *
 * Règle absolue : la carte ne doit JAMAIS recouvrir la cible du spotlight.
 *
 * L'ancien calcul estimait la hauteur de la carte (340 px) et retombait sur
 * `clamp(rect.top, …)` quand aucune place ne convenait : la carte se posait
 * alors sur le bouton que l'étape demandait de cliquer (étape 3/13, bouton
 * « Appeler »). Deux corrections :
 *
 *  - la hauteur réellement mesurée est passée en entrée ;
 *  - quand la place manque d'un côté, la carte rétrécit (hauteur, puis
 *    largeur) au lieu de glisser sur la cible ; son contenu défile.
 *
 * Le module est pur (aucun DOM) pour être testé sur toutes les tailles
 * d'écran. `overlaps` reste un garde-fou : l'appelant peut alors spotlighter
 * un bouton d'action plus petit, et n'affiche jamais une carte posée sur la
 * cible.
 */

export type TourRect = {
  top: number;
  left: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
};

export type TourViewport = { width: number; height: number };

export type TourCardSide = 'right' | 'left' | 'below' | 'above' | 'dock';

export type TourCardPlacement = {
  left: number;
  top: number;
  width: number;
  maxHeight: number;
  side: TourCardSide;
  /** true si aucune position sans recouvrement n'existe. */
  overlaps: boolean;
  /** Aire de recouvrement avec la cible (0 quand la carte est libre). */
  overlapArea: number;
};

/** Hauteur en dessous de laquelle la carte n'est plus lisible : on préfère un autre côté. */
export const TOUR_CARD_MIN_HEIGHT = 160;
/** Largeur plancher quand la carte doit rétrécir pour tenir sur un côté. */
export const TOUR_CARD_MIN_WIDTH = 280;

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function intersectionArea(
  a: { left: number; top: number; width: number; maxHeight: number },
  b: TourRect,
): number {
  const left = Math.max(a.left, b.left);
  const right = Math.min(a.left + a.width, b.right);
  const top = Math.max(a.top, b.top);
  const bottom = Math.min(a.top + a.maxHeight, b.bottom);
  if (right <= left || bottom <= top) return 0;
  return (right - left) * (bottom - top);
}

type Candidate = {
  side: TourCardSide;
  left: number;
  top: number;
  width: number;
  maxHeight: number;
};

/** Ordre de préférence quand plusieurs côtés offrent la même hauteur utile. */
const SIDE_PRIORITY: Record<TourCardSide, number> = {
  right: 0,
  left: 1,
  below: 2,
  above: 3,
  dock: 4,
};

/**
 * @param target cible mesurée, en coordonnées viewport
 * @param viewport largeur/hauteur de la fenêtre
 * @param cardWidth largeur souhaitée de la carte
 * @param measuredHeight hauteur réelle mesurée (ou estimation initiale)
 * @param margin espace minimum entre la cible, la carte et les bords
 */
export function placeTourCard(
  target: TourRect,
  viewport: TourViewport,
  cardWidth: number,
  measuredHeight: number,
  margin = 16,
): TourCardPlacement {
  const frameWidth = Math.max(1, viewport.width - margin * 2);
  const frameHeight = Math.max(1, viewport.height - margin * 2);
  const width = Math.min(cardWidth, frameWidth);
  const desired = Math.max(1, Math.min(Math.max(TOUR_CARD_MIN_HEIGHT, measuredHeight), frameHeight));

  const candidates: Candidate[] = [];

  // 1. À droite, 2. à gauche : la carte reste verticalement libre, elle peut
  // donc prendre toute la hauteur de la fenêtre. Si le côté est plus étroit
  // que la largeur souhaitée mais reste lisible, la carte rétrécit.
  const spaceRight = viewport.width - margin - (target.right + margin);
  if (spaceRight >= Math.min(width, TOUR_CARD_MIN_WIDTH)) {
    const candidateWidth = Math.min(width, spaceRight);
    candidates.push({
      side: 'right',
      left: target.right + margin,
      top: clamp(target.top, margin, Math.max(margin, viewport.height - margin - desired)),
      width: candidateWidth,
      maxHeight: desired,
    });
  }

  const spaceLeft = target.left - margin - margin;
  if (spaceLeft >= Math.min(width, TOUR_CARD_MIN_WIDTH)) {
    const candidateWidth = Math.min(width, spaceLeft);
    candidates.push({
      side: 'left',
      left: target.left - margin - candidateWidth,
      top: clamp(target.top, margin, Math.max(margin, viewport.height - margin - desired)),
      width: candidateWidth,
      maxHeight: desired,
    });
  }

  // 3. Dessous, 4. dessus : hauteur bornée à la bande libre. La carte défile
  // au lieu de recouvrir la cible ; c'est ce qui manquait au calcul d'origine.
  const belowTop = target.bottom + margin;
  const belowSpace = viewport.height - margin - belowTop;
  if (belowSpace >= Math.min(desired, TOUR_CARD_MIN_HEIGHT)) {
    candidates.push({
      side: 'below',
      left: clamp(target.left, margin, Math.max(margin, viewport.width - margin - width)),
      top: belowTop,
      width,
      maxHeight: Math.min(desired, belowSpace),
    });
  }

  const aboveSpace = target.top - margin - margin;
  if (aboveSpace >= Math.min(desired, TOUR_CARD_MIN_HEIGHT)) {
    const candidateHeight = Math.min(desired, aboveSpace);
    candidates.push({
      side: 'above',
      left: clamp(target.left, margin, Math.max(margin, viewport.width - margin - width)),
      top: target.top - margin - candidateHeight,
      width,
      maxHeight: candidateHeight,
    });
  }

  if (candidates.length > 0) {
    // La plus grande carte visible d'abord ; à hauteur égale, l'ordre des côtés.
    candidates.sort(
      (a, b) => b.maxHeight - a.maxHeight || SIDE_PRIORITY[a.side] - SIDE_PRIORITY[b.side],
    );
    const best = candidates[0]!;
    return { ...best, overlaps: false, overlapArea: 0 };
  }

  // Aucun côté ne tient : la cible occupe tout l'écran. On ancre la carte en
  // bas, loin du centre de la cible, et on signale le recouvrement pour que
  // l'appelant rétrécisse la cible (bouton d'action) ou passe en feuille.
  const dockHeight = Math.min(desired, Math.max(TOUR_CARD_MIN_HEIGHT, Math.round(frameHeight * 0.45)));
  const dockLeft = target.left + target.width / 2 > viewport.width / 2 ? margin : Math.max(margin, viewport.width - margin - width);
  const dock: Candidate = {
    side: 'dock',
    left: dockLeft,
    top: Math.max(margin, viewport.height - margin - dockHeight),
    width,
    maxHeight: dockHeight,
  };
  return { ...dock, overlaps: true, overlapArea: intersectionArea(dock, target) };
}
