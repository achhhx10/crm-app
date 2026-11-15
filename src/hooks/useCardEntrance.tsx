import React, { useLayoutEffect, useRef, type RefObject } from 'react';

/**
 * Entrée progressive des cartes de premier niveau.
 *
 * Reprend le motion du kit Aigency : opacité 0→1, y 26→0, scale .985→1,
 * stagger 60 ms, durée 750 ms, ease expo.out. Le hook est volontairement
 * scopé à la page : il ne rejoue pas à chaque filtre, ignore les cartes
 * imbriquées et plafonne le nombre de cartes pour que la dernière n'attende
 * pas une seconde et demie.
 *
 * `prefers-reduced-motion` est respecté via `gsap.matchMedia` : si la
 * préférence système est active, aucun style n'est posé et le contenu reste
 * immédiatement visible.
 *
 * POURQUOI GSAP EST CHARGÉ À LA DEMANDE
 * -------------------------------------
 * `gsap` (+ son CSSPlugin) pèse ~72 kB minifié et était importé au niveau du
 * module : il atterrissait donc dans le chunk d'entrée, pour TOUTES les pages,
 * y compris celles qui n'affichent aucune carte. Il n'est utile qu'après le
 * premier rendu, une fois les cartes réellement présentes. On l'importe donc
 * dynamiquement au premier besoin.
 *
 * Le piège d'un import différé est le flash de contenu invisible : les cartes
 * seraient peintes visibles, puis masquées à l'arrivée du module. On applique
 * donc l'état de départ (`opacity: 0`, `visibility: hidden`) de façon
 * SYNCHRONE dans le `useLayoutEffect` — avant le premier paint — puis GSAP
 * reprend la main avec exactement le même `fromTo` qu'avant. On ne pré-masque
 * ni `transform` ni la position : la carte est invisible de toute façon, et
 * cela évite d'interférer avec la transition CSS `transform` du composant.
 *
 * Aucun pré-masquage (et aucun téléchargement de GSAP) si :
 *   • la préférence système est « réduire les animations » ;
 *   • la page ne contient aucune carte à animer ;
 *   • le chunk GSAP n'arrive pas à temps (réseau coupé, ancien déploiement) —
 *     on renonce alors à l'animation plutôt que de laisser des cartes
 *     invisibles.
 */
const MAX_ANIMATED_CARDS = 12;

/** Requête exacte utilisée par `gsap.matchMedia()` : le mouvement est opt-in. */
const MOTION_QUERY = '(prefers-reduced-motion: no-preference)';

/**
 * Délai au-delà duquel on renonce à l'animation si le chunk GSAP n'est pas
 * encore là. Les cartes redeviennent visibles (sans animation) et GSAP, s'il
 * arrive plus tard, ne les remasque jamais.
 */
const REVEAL_TIMEOUT_MS = 1_500;

type GsapApi = typeof import('gsap')['gsap'];
type GsapMatchMedia = ReturnType<GsapApi['matchMedia']>;

/**
 * Import partagé par tous les montages de page : le module n'est demandé
 * qu'une fois, et une erreur ne condamne pas les montages suivants (le cache
 * est vidé pour retenter au prochain écran).
 */
let gsapPromise: Promise<GsapApi> | null = null;

function loadGsap(): Promise<GsapApi> {
  gsapPromise ??= import('gsap').then(
    (module) => module.gsap,
    (error: unknown) => {
      gsapPromise = null;
      throw error;
    },
  );
  return gsapPromise;
}

/**
 * Mêmes cartes que `gsap.utils.toArray('[data-aigency-card]', root)` mais sans
 * dépendre de GSAP (il n'est pas encore chargé) : une carte imbriquée ne doit
 * pas animer deux fois, on ne garde donc que les cartes qui ne sont contenues
 * dans aucune autre carte animée.
 */
function collectCards(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>('[data-aigency-card]'))
    .filter((card) => !card.parentElement?.closest('[data-aigency-card]'))
    .slice(0, MAX_ANIMATED_CARDS);
}

type SavedVisibility = { element: HTMLElement; opacity: string; visibility: string };

/**
 * Masque les cartes avant le premier paint. On ne touche qu'à `opacity` et
 * `visibility` : c'est exactement l'état visuel d'`autoAlpha: 0` (le décalage
 * et l'échelle n'ont aucun effet sur une carte invisible) et cela laisse la
 * main libre à la transition CSS `transform` du composant.
 */
function hideCards(cards: HTMLElement[]): SavedVisibility[] {
  return cards.map((element) => {
    const saved = { element, opacity: element.style.opacity, visibility: element.style.visibility };
    element.style.opacity = '0';
    element.style.visibility = 'hidden';
    return saved;
  });
}

/** Rend au DOM son état exact d'avant le pré-masquage (styles inline compris). */
function restoreCards(saved: SavedVisibility[]) {
  for (const { element, opacity, visibility } of saved) {
    element.style.opacity = opacity;
    element.style.visibility = visibility;
  }
}

export function useCardEntrance(
  rootRef: RefObject<HTMLElement | null>,
  deps: readonly unknown[] = [],
) {
  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    // SSR / environnement sans `matchMedia` : rien à animer, rien à charger.
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    // Mouvement refusé : contenu visible immédiatement, GSAP jamais téléchargé.
    if (!window.matchMedia(MOTION_QUERY).matches) return;

    const cards = collectCards(root);
    if (cards.length === 0) return;

    let cancelled = false;
    let revealed = false;
    let media: GsapMatchMedia | null = null;

    const saved = hideCards(cards);
    const reveal = () => {
      if (revealed) return;
      revealed = true;
      restoreCards(saved);
    };

    const timer = window.setTimeout(() => {
      // Trop tard : on renonce définitivement à cette animation.
      cancelled = true;
      reveal();
    }, REVEAL_TIMEOUT_MS);

    void loadGsap()
      .then((gsap) => {
        window.clearTimeout(timer);
        if (cancelled) {
          reveal();
          return;
        }

        // On rend d'abord au DOM son état d'origine : `media.revert()` — au
        // démontage — restaurera alors l'état d'avant animation, et non notre
        // pré-masquage. Tout est synchrone, donc aucun pixel n'est peint entre
        // les deux instructions.
        reveal();

        media = gsap.matchMedia();
        media.add(MOTION_QUERY, () => {
          const animated = cards.filter((card) => card.isConnected);
          if (animated.length === 0) return;

          gsap.fromTo(
            animated,
            { autoAlpha: 0, y: 26, scale: 0.985 },
            {
              autoAlpha: 1,
              y: 0,
              scale: 1,
              duration: 0.75,
              stagger: 0.06,
              ease: 'expo.out',
              clearProps: 'transform,opacity,visibility',
              overwrite: 'auto',
            },
          );
        });
      })
      .catch(() => {
        window.clearTimeout(timer);
        cancelled = true;
        reveal();
      });

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      media?.revert();
      reveal();
    };
  }, deps);
}

/**
 * Wrapper monté avec chaque page : l'effet s'exécute donc APRÈS l'arrivée du
 * nouveau contenu, même avec `AnimatePresence mode="wait"`.
 */
export function PageCardEntrance({ children }: { children: React.ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useCardEntrance(ref);
  // `contents` garde la mise en page existante : le wrapper ne crée aucune
  // boîte et les sections restent les enfants directs du conteneur de page.
  return (
    <div ref={ref} className="contents">
      {children}
    </div>
  );
}
