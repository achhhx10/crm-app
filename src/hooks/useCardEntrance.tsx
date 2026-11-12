import React, { useLayoutEffect, useRef, type RefObject } from 'react';
import { gsap } from 'gsap';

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
 */
const MAX_ANIMATED_CARDS = 12;

export function useCardEntrance(
  rootRef: RefObject<HTMLElement | null>,
  deps: readonly unknown[] = [],
) {
  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) return;

    const media = gsap.matchMedia();
    media.add('(prefers-reduced-motion: no-preference)', () => {
      const cards = gsap.utils
        .toArray<HTMLElement>('[data-aigency-card]', root)
        // Une carte imbriquée ne doit pas animer deux fois : on ne garde que
        // les cartes qui ne sont contenues dans aucune autre carte animée.
        .filter((card) => !card.parentElement?.closest('[data-aigency-card]'))
        .slice(0, MAX_ANIMATED_CARDS);

      if (cards.length === 0) return;

      gsap.fromTo(
        cards,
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

    return () => media.revert();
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
