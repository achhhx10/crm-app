import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowLeft, ArrowRight, Compass, X } from 'lucide-react';
import { cn } from '../../lib/utils';
import { FOCUS_RING } from '../ui/focus';
import { Button } from '../ui/button';
import {
  ONBOARDING_EVENT,
  completeGuidedTour,
  markTourSeen,
  readOnboardingState,
  shouldAutoStartTour,
  type OnboardingEventDetail,
} from './onboardingStore';

/**
 * VISITE GUIDÉE DE L'AGENT — quatre étapes, une seule fois.
 *
 * Elle ne dépend d'aucun écran : chaque étape cherche sa cible dans le DOM
 * courant (barre de navigation, carte de priorité, lien du poste d'appel,
 * entrée Prospects). Si la cible n'est pas présente — par exemple lors d'une
 * relance depuis Réglages — la carte s'affiche au centre, sans spotlight.
 *
 * Accessibilité : dialogue modal, focus déplacé puis rendu à son origine,
 * Échap et « Passer » ferment, Tab reste dans la carte, flèches gauche/droite
 * naviguent, chaque étape est annoncée. Sur mobile la carte se place dans la
 * moitié opposée à la cible et respecte les zones sûres (encoche, barre
 * gestuelle).
 */

export type GuidedTourStepId = 'navigation' | 'priority' | 'call' | 'prospect';

export interface GuidedTourStep {
  id: GuidedTourStepId;
  title: string;
  body: string;
  /** Sélecteurs testés dans l'ordre ; le premier visible gagne. */
  selectors: readonly string[];
}

export const GUIDED_TOUR_STEPS: readonly GuidedTourStep[] = [
  {
    id: 'navigation',
    title: 'Votre barre de navigation',
    body: 'Ma journée, la prospection, vos prospects et vos ventes sont à un clic. Sur téléphone, les quatre raccourcis restent sous le pouce.',
    selectors: ['#agent-mobile-tab-bar', 'aside[aria-label="Navigation principale"]'],
  },
  {
    id: 'priority',
    title: 'Votre priorité du jour',
    body: 'Un chiffre, un bouton : les rappels à traiter aujourd’hui. Commencez par cette carte, le reste de l’écran attend.',
    selectors: ['[data-testid="today-session"]', '#today-priority-title'],
  },
  {
    id: 'call',
    title: 'Le poste d’appel',
    body: 'Lancez l’appel, gardez le script sous les yeux et enregistrez le compte rendu sans quitter la fiche.',
    selectors: ['[data-testid="today-priority-call"]', 'a[href="/phoning"]'],
  },
  {
    id: 'prospect',
    title: 'La fiche prospect',
    body: 'Historique, coordonnées, étape et prochaine action : tout ce qu’il faut avant de décrocher. Vos prospects sont dans le menu.',
    selectors: ['a[href="/contacts"]', 'a[href^="/contacts/"]'],
  },
];

export interface TourHighlight {
  top: number;
  left: number;
  width: number;
  height: number;
}

export interface TourViewport {
  width: number;
  height: number;
}

/**
 * Rectangle du spotlight, avec une marge de 8 px et un bornage à l'écran.
 *
 * Fonction pure : elle reçoit la cible et les dimensions de la fenêtre, ce qui
 * permet de la tester sans DOM réel. Un rectangle vide/renversé est ignoré.
 */
export function tourHighlightFor(
  target: Element | null,
  viewport: TourViewport,
): TourHighlight | null {
  if (!target) return null;
  const rect = target.getBoundingClientRect();
  if (!rect || rect.width <= 0 || rect.height <= 0) return null;

  const pad = 8;
  const left = Math.max(8, rect.left - pad);
  const top = Math.max(8, rect.top - pad);
  const right = Math.min(viewport.width - 8, rect.right + pad);
  const bottom = Math.min(viewport.height - 8, rect.bottom + pad);
  if (right <= left || bottom <= top) return null;

  return { top, left, width: right - left, height: bottom - top };
}

/**
 * Cherche la première cible VISIBLE parmi les sélecteurs d'une étape.
 *
 * La sidebar hors écran et la barre mobile masquée ont un rectangle vide ou
 * hors viewport : elles sont ignorées, ce qui fait basculer automatiquement
 * l'étape « navigation » entre desktop et mobile.
 */
export function resolveTourTarget(
  selectors: readonly string[],
  doc: Document | null = typeof document === 'undefined' ? null : document,
  viewport: TourViewport = {
    width: typeof window === 'undefined' ? 0 : window.innerWidth,
    height: typeof window === 'undefined' ? 0 : window.innerHeight,
  },
): Element | null {
  if (!doc) return null;

  for (const selector of selectors) {
    let candidates: Element[] = [];
    try {
      candidates =
        typeof doc.querySelectorAll === 'function'
          ? Array.from(doc.querySelectorAll(selector))
          : [doc.querySelector(selector)].filter((element): element is Element => element !== null);
    } catch {
      candidates = [];
    }

    for (const element of candidates) {
      const rect = element.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;
      if (rect.bottom <= 0 || rect.right <= 0) continue;
      if (rect.top >= viewport.height || rect.left >= viewport.width) continue;
      return element;
    }
  }

  return null;
}

/* ------------------------------------------------------------------ *
 * Vue présentationnelle — testable en SSR
 * ------------------------------------------------------------------ */

export interface GuidedTourOverlayProps {
  step: GuidedTourStep;
  index: number;
  total: number;
  highlight?: TourHighlight | null;
  dialogRef?: React.Ref<HTMLDivElement>;
  onNext: () => void;
  onPrevious: () => void;
  onSkip: () => void;
}

export function GuidedTourOverlay({
  step,
  index,
  total,
  highlight = null,
  dialogRef,
  onNext,
  onPrevious,
  onSkip,
}: GuidedTourOverlayProps) {
  const isFirst = index <= 0;
  const isLast = index >= total - 1;
  // Cible dans la moitié basse (barre mobile) → carte en haut, et inversement.
  const panelAtTop = Boolean(highlight && highlight.top + highlight.height / 2 > 320);

  return (
    <div className="fixed inset-0 z-[80]" data-testid="guided-tour-overlay">
      {/* Bloque les clics sur la page ; transparent quand le spotlight dim déjà. */}
      <div
        aria-hidden="true"
        className={cn('fixed inset-0', !highlight && 'bg-slate-950/60')}
      />

      {highlight && (
        <div
          aria-hidden="true"
          className="pointer-events-none fixed z-[81] rounded-lg ring-2 ring-primary"
          style={{
            top: highlight.top,
            left: highlight.left,
            width: highlight.width,
            height: highlight.height,
            boxShadow: '0 0 0 9999px rgba(2, 6, 23, 0.62)',
          }}
        />
      )}

      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="guided-tour-title"
        aria-describedby="guided-tour-body"
        data-testid="guided-tour"
        tabIndex={-1}
        className={cn(
          'fixed inset-x-0 z-[90] px-4 outline-none',
          panelAtTop
            ? 'top-0 pt-[max(1rem,env(safe-area-inset-top))]'
            : 'bottom-0 pb-[max(1rem,env(safe-area-inset-bottom))]',
        )}
      >
        <div className="mx-auto w-full max-w-md rounded-lg border border-border bg-card p-card text-card-foreground shadow-card-hover">
          <div className="flex items-start justify-between gap-3">
            <p className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-[0.14em] text-primary">
              <Compass className="h-3.5 w-3.5" aria-hidden="true" />
              Visite guidée · Étape {index + 1} sur {total}
            </p>
            <button
              type="button"
              onClick={onSkip}
              aria-label="Fermer la visite guidée"
              title="Fermer la visite guidée"
              className={cn(
                'inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground',
                FOCUS_RING,
              )}
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>

          <p className="sr-only" aria-live="polite">
            Étape {index + 1} sur {total} : {step.title}
          </p>

          <h2
            id="guided-tour-title"
            className="mt-2 font-display text-lg font-semibold tracking-[-0.02em]"
          >
            {step.title}
          </h2>
          <p id="guided-tour-body" className="mt-1.5 text-sm leading-5 text-muted-foreground">
            {step.body}
          </p>

          <div className="mt-4 flex items-center gap-1.5" aria-hidden="true">
            {Array.from({ length: total }, (_, dot) => (
              <span
                key={dot}
                className={cn(
                  'h-1.5 rounded-full transition-all duration-150',
                  dot === index ? 'w-6 bg-primary' : 'w-1.5 bg-muted',
                )}
              />
            ))}
          </div>

          <div className="mt-4 flex flex-wrap items-center gap-2">
            <Button type="button" variant="ghost" size="sm" onClick={onSkip}>
              Passer
            </Button>
            <div className="ml-auto flex items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={onPrevious}
                disabled={isFirst}
              >
                <ArrowLeft className="h-4 w-4" aria-hidden="true" />
                Précédent
              </Button>
              <Button type="button" size="sm" onClick={onNext}>
                {isLast ? 'Terminer' : 'Suivant'}
                {!isLast && <ArrowRight className="h-4 w-4" aria-hidden="true" />}
              </Button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ *
 * Conteneur — auto-ouverture à la première connexion + écoute de la relance
 * ------------------------------------------------------------------ */

export interface GuidedTourProps {
  /**
   * `true` (défaut) : ouvre la visite à la première connexion de l'agent.
   * `false` : ne l'ouvre que sur l'événement « Rejouer la visite » (Réglages).
   */
  autoStart?: boolean;
}

/**
 * Un seul propriétaire à la fois.
 *
 * La visite peut être montée par le shell agent ET par la section Réglages ;
 * sans ce garde, deux overlays s'ouvriraient au même moment. Le premier monté
 * possède l'événement et les deux instances restent cohérentes à l'écran.
 */
let activeTour: symbol | null = null;

export function GuidedTour({ autoStart = true }: GuidedTourProps) {
  const [open, setOpen] = useState(false);
  const [index, setIndex] = useState(0);
  const [highlight, setHighlight] = useState<TourHighlight | null>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const instanceId = useRef<symbol | null>(null);
  const ownsTour = useRef(false);

  if (instanceId.current === null) instanceId.current = Symbol('guided-tour');

  // Propriété de l'événement : déclarée AVANT l'auto-ouverture pour que le
  // second montage (section Réglages) ne puisse pas voler l'ouverture.
  useEffect(() => {
    if (activeTour !== null && activeTour !== instanceId.current) return;
    activeTour = instanceId.current;
    ownsTour.current = true;
    return () => {
      if (activeTour === instanceId.current) activeTour = null;
      ownsTour.current = false;
    };
  }, []);

  const close = useCallback(() => {
    setOpen(false);
    setHighlight(null);
  }, []);

  const goNext = useCallback(() => {
    if (index >= GUIDED_TOUR_STEPS.length - 1) {
      completeGuidedTour();
      setOpen(false);
      setHighlight(null);
      return;
    }
    setIndex(index + 1);
  }, [index]);

  const goPrevious = useCallback(() => {
    setIndex((current) => Math.max(0, current - 1));
  }, []);

  // Première connexion : on marque la visite comme « vue » dès l'ouverture.
  // Passer ne la fait donc pas revenir à chaque session ; seule la relance
  // explicite depuis Réglages la rouvre.
  useEffect(() => {
    if (!autoStart || !ownsTour.current) return;
    if (!shouldAutoStartTour(readOnboardingState())) return;
    markTourSeen();
    setIndex(0);
    setOpen(true);
  }, [autoStart]);

  // Relance demandée par la checklist ou la section Réglages.
  useEffect(() => {
    const onOnboardingEvent = (event: Event) => {
      const detail = (event as CustomEvent<OnboardingEventDetail>).detail;
      if (detail?.type !== 'tour:replay') return;
      if (!ownsTour.current) return;
      setIndex(0);
      setOpen(true);
    };

    window.addEventListener(ONBOARDING_EVENT, onOnboardingEvent);
    return () => window.removeEventListener(ONBOARDING_EVENT, onOnboardingEvent);
  }, []);

  // Mesure de la cible à chaque étape et à chaque redimensionnement.
  useEffect(() => {
    if (!open) {
      setHighlight(null);
      return;
    }

    const step = GUIDED_TOUR_STEPS[index];
    const measure = () => {
      if (typeof window === 'undefined') return;
      const viewport = { width: window.innerWidth, height: window.innerHeight };
      const target = resolveTourTarget(step.selectors, document, viewport);
      setHighlight(tourHighlightFor(target, viewport));
    };

    measure();
    const raf =
      typeof requestAnimationFrame === 'function' ? requestAnimationFrame(measure) : 0;
    window.addEventListener('resize', measure);
    window.addEventListener('scroll', measure, true);
    return () => {
      if (raf) cancelAnimationFrame(raf);
      window.removeEventListener('resize', measure);
      window.removeEventListener('scroll', measure, true);
    };
  }, [open, index]);

  // Focus : entrée dans le dialogue, retour à l'élément d'origine à la sortie.
  useEffect(() => {
    if (!open) return;
    const previous =
      typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    dialogRef.current?.focus();
    return () => {
      previous?.focus?.();
    };
  }, [open]);

  // Clavier : Échap ferme, flèches changent d'étape, Tab reste dans la carte.
  useEffect(() => {
    if (!open) return;

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        close();
        return;
      }
      if (event.key === 'ArrowRight') {
        event.preventDefault();
        goNext();
        return;
      }
      if (event.key === 'ArrowLeft') {
        event.preventDefault();
        goPrevious();
        return;
      }
      if (event.key !== 'Tab') return;

      const node = dialogRef.current;
      if (!node) return;
      const focusables = Array.from(
        node.querySelectorAll<HTMLElement>(
          'button:not([disabled]), [href], input, select, textarea, [tabindex]:not([tabindex="-1"])',
        ),
      ).filter((element) => element.offsetParent !== null || element === document.activeElement);
      if (focusables.length === 0) return;

      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };

    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [open, close, goNext, goPrevious]);

  if (!open) return null;

  const step = GUIDED_TOUR_STEPS[index] ?? GUIDED_TOUR_STEPS[0];

  return (
    <GuidedTourOverlay
      step={step}
      index={index}
      total={GUIDED_TOUR_STEPS.length}
      highlight={highlight}
      dialogRef={dialogRef}
      onNext={goNext}
      onPrevious={goPrevious}
      onSkip={close}
    />
  );
}
