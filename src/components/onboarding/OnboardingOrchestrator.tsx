import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useLocation, useNavigate } from 'react-router-dom';
import {
  Compass,
  HelpCircle,
  MousePointerClick,
  Pause,
  Play,
  RefreshCw,
} from 'lucide-react';
import { useOnboarding } from './context';
import { onboardingStep, onboardingStepNumber, ONBOARDING_TOTAL } from '../../lib/onboardingSteps';
import { placeTourCard } from '../../lib/tourPlacement';

const CARD_WIDTH = 372;
const MARGIN = 16;
const Z_INDEX = 60;

type Rect = { top: number; left: number; right: number; bottom: number; width: number; height: number };
type Viewport = { width: number; height: number };

function clamp(value: number, min: number, max: number) {
  return Math.max(min, Math.min(max, value));
}

function toRect(box: DOMRect): Rect {
  return { top: box.top, left: box.left, right: box.right, bottom: box.bottom, width: box.width, height: box.height };
}

/**
 * ORCHESTRATEUR GLOBAL DE LA PRISE EN MAIN.
 *
 * Monté par `OnboardingProvider` dans le shell, jamais dans une page. Il est
 * donc le seul composant de la visite qui survit à un changement de route :
 * c'est ce qui permet au spotlight de réapparaître sur `/phoning` après le
 * clic sur « Appeler ».
 *
 * Le rendu passe par un portail vers `document.body` : l'overlay n'est pas
 * piégé dans un ancêtre transformé par l'animation de page.
 *
 * RÈGLE DE GÉOMÉTRIE : la carte d'instructions vit en dehors du trou du
 * spotlight. Elle ne doit jamais masquer la cible ni intercepter le clic que
 * l'étape demande. `placeTourCard` garantit l'absence de recouvrement ; quand
 * la cible est trop grande (panneau entier), le spotlight se réduit au bouton
 * d'action déclaré par l'étape.
 */
export function OnboardingOrchestrator() {
  const { state, complete, finish, pause, resume } = useOnboarding();
  const location = useLocation();
  const navigate = useNavigate();

  const [rect, setRect] = useState<Rect | null>(null);
  const [obstacles, setObstacles] = useState<Rect[]>([]);
  const obstacleSignature = useRef('');
  const [missing, setMissing] = useState(false);
  const [retry, setRetry] = useState(0);
  const [hint, setHint] = useState(false);
  const [viewport, setViewport] = useState<Viewport>({ width: 0, height: 0 });
  const [transitioning, setTransitioning] = useState(false);
  const [cardHeight, setCardHeight] = useState(340);
  const advancing = useRef(false);
  const targetRef = useRef<Element | null>(null);
  const cardRef = useRef<HTMLDivElement | null>(null);
  const cardHeightRef = useRef(340);
  const transitionTimer = useRef<number | null>(null);

  const step = state ? onboardingStep(state.currentStep) : null;
  const routeMatches = Boolean(step && location.pathname === step.route);
  const stepNumber = step ? onboardingStepNumber(step.key) : 0;

  useEffect(() => {
    const update = () => setViewport({ width: window.innerWidth, height: window.innerHeight });
    update();
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
  }, []);

  // La hauteur réelle de la carte dépend du texte de l'étape et de l'indice
  // ouvert. On la mesure avant peinture : la première image est déjà placée
  // correctement, sans saut visible. `scrollHeight` donne la hauteur du
  // contenu même quand `maxHeight` la tronque ; sinon la mesure se figerait
  // sur une carte écrasée et le placement resterait faux.
  useLayoutEffect(() => {
    const node = cardRef.current;
    if (!node) return;
    const measured = Math.ceil(Math.max(node.scrollHeight, node.getBoundingClientRect().height));
    if (measured > 0 && Math.abs(measured - cardHeightRef.current) > 2) {
      cardHeightRef.current = measured;
      setCardHeight(measured);
    }
  }, [rect, step?.key, hint, viewport.width, viewport.height, state?.status]);

  const advance = useCallback(async () => {
    if (!step || advancing.current) return;
    advancing.current = true;
    setTransitioning(true);
    try {
      const next = await complete(step.key);
      if (next) {
        const definition = onboardingStep(next.currentStep);
        if (definition && definition.route !== window.location.pathname) {
          navigate(definition.href);
        }
      }
    } finally {
      advancing.current = false;
      if (transitionTimer.current) window.clearTimeout(transitionTimer.current);
      transitionTimer.current = window.setTimeout(() => setTransitioning(false), 1200);
    }
  }, [complete, navigate, step]);

  // Résolution de l'ancre : la page peut être en transition, le chunk pas
  // encore chargé, le tiroir pas encore ouvert. On réessaie jusqu'à 8 s.
  useEffect(() => {
    if (!state || state.status !== 'active' || !step || !routeMatches || step.validation === 'welcome') {
      setRect(null);
      setObstacles([]);
      obstacleSignature.current = '';
      return;
    }

    let cancelled = false;
    let found = false;
    let interval: number | null = null;
    const timers: number[] = [];
    const deadline = Date.now() + 15000;
    const missingTimer = window.setTimeout(() => { if (!cancelled && !found) setMissing(true); }, 3000);
    timers.push(missingTimer);
    setRect(null);
    setMissing(false);

    const firstVisible = (selectors: string[] | undefined, skip?: Element | null): Element | null => {
      for (const selector of selectors ?? []) {
        // La page rend une copie mobile et une copie desktop du même contrôle.
        // `querySelector` renverrait la copie cachée (0×0) et l'étape resterait
        // bloquée : on parcourt TOUS les matches et on garde le visible.
        const elements = Array.from(document.querySelectorAll(selector));
        for (const element of elements) {
          if (element === skip) continue;
          const box = element.getBoundingClientRect();
          // Une copie mobile/desktop peut avoir une taille mais être hors
          // écran (barre latérale rétractée) : elle ne doit pas être choisie.
          const onScreenX = box.right > 0 && box.left < window.innerWidth;
          if (box.width > 0 && box.height > 0 && onScreenX) return element;
        }
      }
      return null;
    };

    /**
     * Choisit l'élément réellement spotlighté. L'ancre peut être un panneau
     * entier (barre, tableau, carte) : la carte n'aurait alors aucune place
     * libre. On préfère le bouton d'action, plus petit, qui est le geste
     * demandé — et qui laisse toujours la carte se poser à côté.
     */
    const resolveTarget = (anchor: Element): Element => {
      const viewportSize = { width: window.innerWidth, height: window.innerHeight };
      if (!placeTourCard(toRect(anchor.getBoundingClientRect()), viewportSize, CARD_WIDTH, cardHeightRef.current, MARGIN).overlaps) {
        return anchor;
      }
      const action = firstVisible(step.actionSelectors, anchor);
      if (action && !placeTourCard(toRect(action.getBoundingClientRect()), viewportSize, CARD_WIDTH, cardHeightRef.current, MARGIN).overlaps) {
        return action;
      }
      return anchor;
    };

    let settleTimer: number | null = null;

    /**
     * La cible peut déborder horizontalement : un tableau large déborde de sa
     * carte et le bouton d'actions se retrouve coupé au bord de l'écran (vu à
     * 1280 px sur Ventes). `scrollIntoView` fait défiler le conteneur
     * scrollable le plus proche, pas seulement la page.
     */
    const reveal = (element: Element): boolean => {
      const box = element.getBoundingClientRect();
      const hiddenX = box.left < 8 || box.right > window.innerWidth - 8;
      const hiddenY = box.top < 8 || box.bottom > window.innerHeight - 8;
      if (!hiddenX && !hiddenY) return false;
      // Une cible haute (panneau de compte rendu, quiz) est alignée en haut :
      // la carte garde alors toute la hauteur restante sous elle.
      const tall = box.height > window.innerHeight * 0.45;
      element.scrollIntoView({ block: tall ? 'start' : 'center', inline: 'center', behavior: 'auto' });
      if (tall) window.scrollBy(0, -12);
      return true;
    };

    const measure = (element: Element) => {
      let attempts = 0;
      const settle = () => {
        if (cancelled) return;
        // On retrouve l'élément à chaque passe : la page peut l'avoir remplacé
        // ou l'avoir poussé vers le bas après le chargement des données.
        const current = firstVisible(step.anchors) ?? element;
        let box = current.getBoundingClientRect();
        if (attempts < 6 && reveal(current)) {
          attempts += 1;
          settleTimer = window.setTimeout(settle, 160);
          return;
        }
        if (box.width <= 0 || box.height <= 0) return;
        const chosen = resolveTarget(current);
        if (chosen !== current) box = chosen.getBoundingClientRect();
        targetRef.current = chosen;
        setRect(toRect(box));
        setMissing(false);
      };
      reveal(element);
      settleTimer = window.setTimeout(settle, 140);
      timers.push(settleTimer);
    };

    const attempt = () => {
      const element = firstVisible(step.anchors);
      if (!element) return false;
      found = true;
      measure(element);
      return true;
    };

    if (!attempt()) {
      interval = window.setInterval(() => {
        if (cancelled) return;
        if (attempt() || Date.now() > deadline) {
          if (interval) window.clearInterval(interval);
          if (!firstVisible(step.anchors)) setMissing(true);
        }
      }, 250);
    }

    const remeasure = () => {
      const anchor = firstVisible(step.anchors) ?? targetRef.current;
      if (!anchor) return;
      const chosen = resolveTarget(anchor);
      const box = chosen.getBoundingClientRect();
      if (box.width > 0 && box.height > 0) {
        targetRef.current = chosen;
        setRect(toRect(box));
      }
    };
    window.addEventListener('scroll', remeasure, true);
    window.addEventListener('resize', remeasure);

    // Les données arrivent après le premier rendu (liste, file, tiroir).
    // Sans observateur, un tableau qui apparaît à la 9e seconde laissait
    // l'étape bloquée sur « élément introuvable ».
    const observer = new MutationObserver(() => {
      if (cancelled || found) return;
      attempt();
    });
    observer.observe(document.body, { childList: true, subtree: true });

    // La page peut grandir après le premier rendu (file d'appel, données).
    // On surveille la cible pendant toute la durée de l'étape : si elle sort
    // du viewport, on la ramène ; si son rectangle bouge, on le met à jour.
    const watch = window.setInterval(() => {
      if (cancelled) return;
      const anchor = firstVisible(step.anchors);
      if (!anchor) return;
      const current = resolveTarget(anchor);
      reveal(current);
      const box = current.getBoundingClientRect();
      if (box.width <= 0 || box.height <= 0) return;
      targetRef.current = current;
      setRect(toRect(box));

      // Un menu déroulant peut s'ouvrir PENDANT l'étape (étape 8 : le menu de
      // ligne). La carte ne doit pas se poser dessus, sinon elle masque
      // l'entrée que la consigne demande de cliquer.
      const menus = Array.from(document.querySelectorAll('[role="menu"]'))
        .filter((node) => !node.closest('[data-onboarding-card]'))
        .map((node) => node.getBoundingClientRect())
        .filter((menu) => menu.width > 0 && menu.height > 0)
        .map(toRect);
      const signature = menus
        .map((menu) => `${Math.round(menu.left)}:${Math.round(menu.top)}:${Math.round(menu.width)}:${Math.round(menu.height)}`)
        .join('|');
      if (signature !== obstacleSignature.current) {
        obstacleSignature.current = signature;
        setObstacles(menus);
      }
    }, 400);

    return () => {
      cancelled = true;
      window.clearInterval(watch);
      if (interval) window.clearInterval(interval);
      for (const timer of timers) window.clearTimeout(timer);
      observer.disconnect();
      window.removeEventListener('scroll', remeasure, true);
      window.removeEventListener('resize', remeasure);
    };
  }, [state?.status, step, routeMatches, location.pathname, retry]);

  // Validation par clic : on écoute en capture pour être prévenu même quand le
  // clic déclenche aussi une navigation React Router.
  useEffect(() => {
    if (!state || state.status !== 'active' || !step || !routeMatches || step.validation !== 'click') return;
    const selectors = step.actionSelectors ?? step.anchors ?? [];
    const onClick = (event: MouseEvent) => {
      const target = event.target as Element | null;
      if (!target || target.closest('[data-onboarding-card]')) return;
      if (selectors.some((selector) => target.closest(selector))) {
        void advance();
      }
    };
    document.addEventListener('click', onClick, true);
    return () => document.removeEventListener('click', onClick, true);
  }, [state?.status, step, routeMatches, advance]);

  // Validation par événement : quiz des règles, actions serveur.
  useEffect(() => {
    if (!state || state.status !== 'active' || !step || step.validation !== 'event') return;
    const onEvent = (event: Event) => {
      const detail = (event as CustomEvent<{ key?: string }>).detail;
      if (detail?.key && detail.key === step.eventKey) void advance();
    };
    window.addEventListener('onboarding:event', onEvent);
    return () => window.removeEventListener('onboarding:event', onEvent);
  }, [state?.status, step, advance]);

  useEffect(() => {
    setHint(false);
  }, [step?.key]);

  // Sur téléphone la carte occupe toute la largeur disponible, mais elle reste
  // placée DANS une zone libre : jamais en feuille par-dessus la cible. Le
  // placement rétrécit sa hauteur et son contenu défile.
  const isMobile = viewport.width < 768;
  const cardWidth = isMobile ? Math.max(240, viewport.width - 24) : CARD_WIDTH;
  const placement = rect
    ? placeTourCard(rect, viewport, cardWidth, cardHeight, isMobile ? 12 : MARGIN, obstacles)
    : null;
  const docked = placement?.side === 'dock';

  useEffect(() => {
    if (!docked || !rect) return;
    const sheetHeight = Math.min(cardHeight, viewport.height * 0.45);
    const sheetTop = viewport.height - sheetHeight - 12;
    const delta = rect.bottom - (sheetTop - 24);
    if (delta > 0) window.scrollBy({ top: delta, behavior: 'auto' });
  }, [docked, rect, cardHeight, viewport]);

  const resumeTour = useCallback(async () => {
    if (!step) return;
    if (state?.status === 'paused') await resume();
    if (step.route !== location.pathname) navigate(step.href);
  }, [state?.status, resume, navigate, step, location.pathname]);

  const pulseTarget = () => {
    const element = targetRef.current;
    if (!element || typeof element.animate !== 'function') return;
    element.animate(
      [
        { boxShadow: '0 0 0 0 rgba(249, 115, 22, 0)' },
        { boxShadow: '0 0 0 6px rgba(249, 115, 22, 0.55)' },
        { boxShadow: '0 0 0 0 rgba(249, 115, 22, 0)' },
      ],
      { duration: 900, iterations: 2, easing: 'ease-out' },
    );
  };

  if (!state || !step) return null;
  if (state.status === 'completed') return null;

  const showPill =
    state.status === 'paused' ||
    (state.status === 'active' && !routeMatches && !transitioning);

  if (showPill) {
    return createPortal(
      <div className="fixed bottom-24 right-4 z-[60] md:bottom-6 md:right-6" data-onboarding-card>
        <div className="flex items-center gap-3 rounded-full border border-border bg-card px-4 py-2.5 shadow-card-hover">
          <span className="flex h-7 w-7 items-center justify-center rounded-full bg-primary/15 text-primary">
            <Compass className="h-4 w-4" aria-hidden="true" />
          </span>
          <div className="min-w-0">
            <p className="text-xs font-semibold text-foreground">Prise en main</p>
            <p className="text-[11px] text-muted-foreground">
              {state.progress.completed} / {ONBOARDING_TOTAL} · étape {stepNumber}
            </p>
          </div>
          <button
            type="button"
            onClick={() => void resumeTour()}
            className="ml-1 rounded-full bg-primary px-3 py-1.5 text-xs font-semibold text-primary-foreground hover:bg-primary/90"
          >
            Reprendre
          </button>
        </div>
      </div>,
      document.body,
    );
  }

  if (state.status !== 'active') return null;

  // La page a changé mais l'état serveur n'a pas encore atterri : on affiche
  // un mini-état de transition, jamais le spotlight de l'ancienne page.
  if (!routeMatches) {
    return createPortal(
      <div className="fixed bottom-24 right-4 z-[60] md:bottom-6 md:right-6" data-onboarding-card>
        <div className="rounded-full border border-border bg-card px-4 py-2 text-xs text-muted-foreground shadow-card-hover">
          Passage à l’étape suivante…
        </div>
      </div>,
      document.body,
    );
  }

  const isWelcome = step.validation === 'welcome';
  const isClick = step.validation === 'click';

  const card = (
    <div
      data-onboarding-card
      role="dialog"
      aria-labelledby="onboarding-step-title"
      className="pointer-events-auto w-full rounded-xl border border-border bg-card p-4 shadow-2xl"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-[0.12em] text-primary">
          <Compass className="h-3.5 w-3.5" aria-hidden="true" />
          Étape {stepNumber} sur {ONBOARDING_TOTAL}
        </span>
        <button
          type="button"
          onClick={() => void pause()}
          className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] text-muted-foreground hover:bg-accent hover:text-foreground"
          aria-label="Mettre la prise en main en pause"
        >
          <Pause className="h-3.5 w-3.5" aria-hidden="true" />
          Pause
        </button>
      </div>

      <div className="mt-2 h-1 overflow-hidden rounded-full bg-muted">
        <div
          className="h-full rounded-full bg-primary transition-[width] duration-300"
          style={{ width: `${Math.max(4, Math.round((stepNumber / ONBOARDING_TOTAL) * 100))}%` }}
        />
      </div>

      <h2 id="onboarding-step-title" className="mt-3 font-display text-base font-semibold tracking-[-0.01em]">
        {step.title}
      </h2>
      <p className="mt-2 text-[11px] font-medium uppercase tracking-[0.1em] text-muted-foreground">Où</p>
      <p className="text-sm text-foreground">{step.where}</p>
      <p className="mt-2 text-[11px] font-medium uppercase tracking-[0.1em] text-muted-foreground">Quoi faire</p>
      <p className="inline-flex items-start gap-1.5 text-sm font-semibold text-foreground">
        {isClick && <MousePointerClick className="mt-0.5 h-4 w-4 shrink-0 text-primary" aria-hidden="true" />}
        {step.action}
      </p>
      <p className="mt-2 text-xs leading-5 text-muted-foreground">{step.why}</p>

      {hint && (
        <p className="mt-2 rounded-md border border-primary/25 bg-primary/5 px-2.5 py-2 text-xs text-foreground">
          {step.hint}
        </p>
      )}

      <div className="mt-3 flex flex-wrap items-center gap-2">
        {isWelcome ? (
          <button
            type="button"
            onClick={() => void advance()}
            className="inline-flex min-h-9 items-center gap-1.5 rounded-md bg-primary px-3 text-sm font-semibold text-primary-foreground hover:bg-primary/90"
          >
            <Play className="h-4 w-4" aria-hidden="true" />
            Commencer
          </button>
        ) : (
          <>
            <button
              type="button"
              onClick={pulseTarget}
              className="inline-flex min-h-8 items-center gap-1.5 rounded-md border border-border px-2.5 text-xs font-medium hover:bg-accent"
            >
              <HelpCircle className="h-3.5 w-3.5" aria-hidden="true" />
              Montrez-moi
            </button>
            <button
              type="button"
              onClick={() => setHint((value) => !value)}
              className="inline-flex min-h-8 items-center rounded-md px-2 text-xs text-muted-foreground hover:text-foreground"
            >
              {hint ? 'Masquer l’indice' : 'Je ne trouve pas'}
            </button>
            <span className="ml-auto inline-flex items-center gap-1 text-[11px] text-muted-foreground">
              {isClick ? 'En attente de votre clic…' : 'En attente de votre réponse…'}
            </span>
          </>
        )}
      </div>

      {state.coreComplete && !isWelcome && (
        <div className="mt-2 border-t border-border pt-2">
          <button
            type="button"
            onClick={() => void finish()}
            className="inline-flex min-h-8 w-full items-center justify-center rounded-md border border-border px-2.5 text-xs font-medium hover:bg-accent"
          >
            Terminer la visite
          </button>
        </div>
      )}
    </div>
  );

  // Ancre introuvable : petite carte NON modale. L'agent doit pouvoir ouvrir
  // un menu ou un tiroir pour faire apparaître la cible ; un voile plein écran
  // le bloquerait et l'étape ne pourrait jamais reprendre.
  if (missing) {
    return createPortal(
      <div className="fixed bottom-24 right-4 z-[60] w-[min(360px,calc(100vw-32px))] md:bottom-6 md:right-6" data-onboarding-card>
        <div className="rounded-xl border border-warning/40 bg-card p-4 shadow-2xl">
          <h2 className="font-display text-sm font-semibold">L’élément n’est pas encore affiché</h2>
          <p className="mt-1.5 text-xs leading-5 text-muted-foreground">
            {step.hint} La page peut aussi être en train de charger. Votre progression est conservée.
          </p>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => setRetry((value) => value + 1)}
              className="inline-flex min-h-8 items-center gap-1.5 rounded-md bg-primary px-2.5 text-xs font-semibold text-primary-foreground hover:bg-primary/90"
            >
              <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
              Réessayer
            </button>
            <button
              type="button"
              onClick={() => void pause()}
              className="inline-flex min-h-8 items-center rounded-md border border-border px-2.5 text-xs hover:bg-accent"
            >
              Mettre en pause
            </button>
            {state.coreComplete && (
              <button
                type="button"
                onClick={() => void finish()}
                className="inline-flex min-h-8 items-center rounded-md border border-border px-2.5 text-xs font-medium hover:bg-accent"
              >
                Terminer la visite
              </button>
            )}
          </div>
        </div>
      </div>,
      document.body,
    );
  }

  // Écran d'accueil : carte centrée. Hors accueil, un rectangle pas encore
  // mesuré affiche une simple pastille, sans bloquer la page.
  if (isWelcome || !rect || !placement) {
    return createPortal(
      isWelcome ? (
        <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/55 p-4">
          <div className="w-full max-w-md" data-onboarding-card>{card}</div>
        </div>
      ) : (
        <div className="fixed bottom-24 right-4 z-[60] rounded-full border border-border bg-card px-4 py-2 text-xs text-muted-foreground shadow-card-hover md:bottom-6 md:right-6" data-onboarding-card>
          Chargement de l’étape…
        </div>
      ),
      document.body,
    );
  }

  const cardStyle: React.CSSProperties = docked
    ? {
        left: 12,
        right: 12,
        bottom: 12,
        maxHeight: '45vh',
        overflowY: 'auto',
      }
    : {
        left: placement.left,
        top: placement.top,
        width: placement.width,
        maxHeight: placement.maxHeight,
        overflowY: 'auto',
      };

  const hole = {
    top: clamp(rect.top - 6, 0, viewport.height),
    left: clamp(rect.left - 6, 0, viewport.width),
    right: clamp(rect.right + 6, 0, viewport.width),
    bottom: clamp(rect.bottom + 6, 0, viewport.height),
  };
  const holeHeight = Math.max(0, hole.bottom - hole.top);
  const holeWidth = Math.max(0, hole.right - hole.left);
  const blockOutside = step.blocking ? 'auto' : 'none';

  return createPortal(
    <>
      <div aria-hidden="true" style={{ position: 'fixed', inset: 0, zIndex: Z_INDEX, pointerEvents: 'none' }}>
        <div
          data-tour-panel="top"
          style={{
            position: 'fixed',
            top: 0,
            left: 0,
            right: 0,
            height: hole.top,
            background: 'rgba(3, 7, 18, 0.62)',
            pointerEvents: blockOutside,
          }}
        />
        <div
          data-tour-panel="bottom"
          style={{
            position: 'fixed',
            top: hole.bottom,
            left: 0,
            right: 0,
            bottom: 0,
            background: 'rgba(3, 7, 18, 0.62)',
            pointerEvents: blockOutside,
          }}
        />
        <div
          data-tour-panel="left"
          style={{
            position: 'fixed',
            top: hole.top,
            left: 0,
            width: hole.left,
            height: holeHeight,
            background: 'rgba(3, 7, 18, 0.62)',
            pointerEvents: blockOutside,
          }}
        />
        <div
          data-tour-panel="right"
          style={{
            position: 'fixed',
            top: hole.top,
            left: hole.right,
            width: Math.max(0, viewport.width - hole.right),
            height: holeHeight,
            background: 'rgba(3, 7, 18, 0.62)',
            pointerEvents: blockOutside,
          }}
        />
      </div>
      <div
        ref={cardRef}
        data-onboarding-card
        data-tour-side={placement.side}
        style={{ position: 'fixed', zIndex: Z_INDEX + 1, pointerEvents: 'none', ...cardStyle }}
      >
        <div className="pointer-events-auto">{card}</div>
      </div>
    </>,
    document.body,
  );
}
