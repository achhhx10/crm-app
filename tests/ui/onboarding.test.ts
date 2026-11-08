import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it } from 'vitest';

import { AppearanceSection } from '../../src/components/settings/appearance-section';
import { OnboardingSectionView } from '../../src/components/settings/onboarding-section';
import {
  GUIDED_TOUR_STEPS,
  GuidedTourOverlay,
  resolveTourTarget,
  tourHighlightFor,
  type TourViewport,
} from '../../src/components/onboarding/GuidedTour';
import { OnboardingChecklistView } from '../../src/components/onboarding/OnboardingChecklist';
import {
  ONBOARDING_EVENT,
  ONBOARDING_STEPS,
  ONBOARDING_STORAGE_KEY,
  completeGuidedTourInState,
  completeOnboardingStepInState,
  createEmptyOnboardingState,
  isOnboardingComplete,
  markTourSeenInState,
  normalizeOnboardingState,
  onboardingProgress,
  readOnboardingState,
  resetOnboarding,
  saveOnboardingState,
  setOnboardingStepCompleted,
  setOnboardingStepInState,
  shouldAutoStartTour,
  toggleOnboardingStep,
  type OnboardingState,
  type StorageLike,
} from '../../src/components/onboarding/onboardingStore';

/**
 * PRISE EN MAIN (DS-5) — checklist + visite guidée.
 *
 * Le dépôt n'embarque pas jsdom : la logique d'état est testée en pur, les
 * composants présentationnels sont rendus avec `renderToStaticMarkup` (les
 * effets ne s'exécutent pas), et le câblage de SettingsPage est vérifié dans
 * la source. La visite elle-même est un dialogue : son contenu, ses libellés
 * et ses cibles tactiles sont observables en SSR.
 */

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const read = (relative: string) => readFileSync(`${ROOT}${relative}`, 'utf8');

const plain = (html: string) =>
  html
    .replace(/<!--.*?-->/g, '')
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&');

const render = (element: React.ReactElement) => plain(renderToStaticMarkup(element));

const noop = () => {};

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

function stateWithSteps(...ids: Array<(typeof ONBOARDING_STEPS)[number]['id']>): OnboardingState {
  return ids.reduce(
    (state, id) => completeOnboardingStepInState(state, id, 1_000),
    createEmptyOnboardingState(),
  );
}

describe('Prise en main — les quatre étapes', () => {
  it('expose exactement tour, prospects, premier appel et compte rendu', () => {
    expect(ONBOARDING_STEPS.map((step) => step.id)).toEqual([
      'tour',
      'prospects',
      'first-call',
      'first-report',
    ]);
    expect(ONBOARDING_STEPS.map((step) => step.label)).toEqual([
      'Faire la visite guidée',
      'Ouvrir mes prospects',
      'Lancer un premier appel',
      'Rédiger un premier compte rendu',
    ]);
    expect(ONBOARDING_STEPS.every((step) => step.description.length > 0)).toBe(true);
    expect(ONBOARDING_STEPS.find((step) => step.id === 'prospects')?.href).toBe('/contacts');
  });

  it('nomme le contrat de stockage et l’événement attendu', () => {
    expect(ONBOARDING_STORAGE_KEY).toBe('crm_onboarding_v1');
    expect(ONBOARDING_EVENT).toBe('crm:onboarding');
  });
});

describe('Prise en main — progression et état pur', () => {
  it('part de 0/4 et atteint 100 % seulement quand tout est coché', () => {
    const empty = createEmptyOnboardingState();
    expect(onboardingProgress(empty)).toEqual({ completed: 0, total: 4, percent: 0 });
    expect(isOnboardingComplete(empty)).toBe(false);

    const half = stateWithSteps('tour', 'prospects');
    expect(onboardingProgress(half)).toEqual({ completed: 2, total: 4, percent: 50 });
    expect(isOnboardingComplete(half)).toBe(false);

    const full = stateWithSteps('tour', 'prospects', 'first-call', 'first-report');
    expect(onboardingProgress(full)).toEqual({ completed: 4, total: 4, percent: 100 });
    expect(isOnboardingComplete(full)).toBe(true);
  });

  it('ne modifie jamais l’état d’entrée', () => {
    const before = createEmptyOnboardingState();
    const after = completeOnboardingStepInState(before, 'prospects');

    expect(before.completed.prospects).toBe(false);
    expect(after.completed.prospects).toBe(true);
    expect(after).not.toBe(before);
  });

  it('ignore un identifiant inconnu et une coche inchangée', () => {
    const before = createEmptyOnboardingState();
    expect(
      setOnboardingStepInState(before, 'inconnu' as never, true),
    ).toBe(before);
    expect(setOnboardingStepInState(before, 'tour', false)).toBe(before);

    const done = completeOnboardingStepInState(before, 'tour', 42);
    expect(done.updatedAt).toBe(42);
  });

  it('normalise un stockage partiel, hérité ou corrompu', () => {
    expect(normalizeOnboardingState(null)).toEqual(createEmptyOnboardingState());
    expect(normalizeOnboardingState('pas du json')).toEqual(createEmptyOnboardingState());
    expect(normalizeOnboardingState([1, 2, 3])).toEqual(createEmptyOnboardingState());

    const legacy = normalizeOnboardingState({ completed: ['tour', 'bogus'] });
    expect(legacy.completed.tour).toBe(true);
    expect(legacy.completed.prospects).toBe(false);
    // Une visite cochée a forcément été vue.
    expect(legacy.tourSeen).toBe(true);

    const partial = normalizeOnboardingState({
      completed: { prospects: true, 'first-call': 'oui' },
      tourSeen: true,
      updatedAt: 123,
    });
    expect(partial.completed.prospects).toBe(true);
    expect(partial.completed['first-call']).toBe(false);
    expect(partial.tourSeen).toBe(true);
    expect(partial.updatedAt).toBe(123);
  });
});

describe('Prise en main — persistance locale', () => {
  it('écrit et relit l’état sous crm_onboarding_v1', () => {
    const storage = fakeStorage();
    const saved = setOnboardingStepCompleted('prospects', true, storage);

    expect(storage.values[ONBOARDING_STORAGE_KEY]).toBeTruthy();
    expect(saved.completed.prospects).toBe(true);
    expect(saved.updatedAt).toBeTypeOf('number');

    const reread = readOnboardingState(storage);
    expect(reread.completed.prospects).toBe(true);
    expect(reread.version).toBe(1);
  });

  it('bascule une coche à chaque appel de toggle', () => {
    const storage = fakeStorage();

    expect(toggleOnboardingStep('first-call', storage).completed['first-call']).toBe(true);
    expect(toggleOnboardingStep('first-call', storage).completed['first-call']).toBe(false);
  });

  it('réinitialise la progression enregistrée', () => {
    const storage = fakeStorage();
    saveOnboardingState(stateWithSteps('tour', 'first-report'), storage);

    const reset = resetOnboarding(storage);

    expect(reset).toEqual(createEmptyOnboardingState());
    expect(readOnboardingState(storage)).toEqual(createEmptyOnboardingState());
  });

  it('ne lit que des booléens vrais et retombe sur un état vide', () => {
    const storage = fakeStorage({
      [ONBOARDING_STORAGE_KEY]: JSON.stringify({ completed: { tour: 'true' } }),
    });
    expect(readOnboardingState(storage).completed.tour).toBe(false);
  });
});

describe('Prise en main — visite guidée', () => {
  it('propose quatre étapes avec des cibles stables', () => {
    expect(GUIDED_TOUR_STEPS.map((step) => step.id)).toEqual([
      'navigation',
      'priority',
      'call',
      'prospect',
    ]);
    expect(GUIDED_TOUR_STEPS.every((step) => step.selectors.length > 0)).toBe(true);
  });

  it('ne s’auto-ouvre qu’une fois, sauf relance', () => {
    const initial = createEmptyOnboardingState();
    expect(shouldAutoStartTour(initial)).toBe(true);

    const seen = markTourSeenInState(initial, 10);
    expect(seen.tourSeen).toBe(true);
    expect(seen.updatedAt).toBe(10);
    expect(shouldAutoStartTour(seen)).toBe(false);
  });

  it('coche l’étape visite en terminant, pas en passant', () => {
    const seen = markTourSeenInState(createEmptyOnboardingState());
    expect(seen.completed.tour).toBe(false);

    const finished = completeGuidedTourInState(seen, 20);
    expect(finished.completed.tour).toBe(true);
    expect(finished.tourSeen).toBe(true);
    expect(finished.updatedAt).toBe(20);
  });

  it('calcule un spotlight borné à la fenêtre', () => {
    const target = {
      getBoundingClientRect: () => ({
        top: 100,
        left: 50,
        right: 250,
        bottom: 200,
        width: 200,
        height: 100,
      }),
    } as unknown as Element;

    expect(tourHighlightFor(target, { width: 1_000, height: 800 })).toEqual({
      top: 92,
      left: 42,
      width: 216,
      height: 116,
    });

    const offscreen = {
      getBoundingClientRect: () => ({
        top: -20,
        left: -30,
        right: 1_200,
        bottom: 50,
        width: 1_230,
        height: 70,
      }),
    } as unknown as Element;

    expect(tourHighlightFor(offscreen, { width: 390, height: 844 })).toEqual({
      top: 8,
      left: 8,
      width: 374,
      height: 50,
    });

    expect(tourHighlightFor(null, { width: 390, height: 844 })).toBeNull();
    expect(
      tourHighlightFor(
        {
          getBoundingClientRect: () => ({
            top: 10,
            left: 10,
            right: 10,
            bottom: 10,
            width: 0,
            height: 0,
          }),
        } as unknown as Element,
        { width: 390, height: 844 },
      ),
    ).toBeNull();
  });

  it('choisit la première cible visible et ignore une cible hors écran', () => {
    const viewport: TourViewport = { width: 1_000, height: 800 };
    const visible = {
      getBoundingClientRect: () => ({
        top: 10,
        left: 10,
        right: 100,
        bottom: 60,
        width: 90,
        height: 50,
      }),
    };
    const hidden = {
      getBoundingClientRect: () => ({
        top: 10,
        left: 10,
        right: 10,
        bottom: 10,
        width: 0,
        height: 0,
      }),
    };

    const doc = {
      querySelectorAll(selector: string) {
        if (selector === '#hidden') return [hidden];
        if (selector === '#visible') return [visible];
        return [];
      },
    } as unknown as Document;

    expect(resolveTourTarget(['#missing', '#hidden', '#visible'], doc, viewport)).toBe(visible);
    expect(resolveTourTarget(['#hidden'], doc, viewport)).toBeNull();
    expect(resolveTourTarget(['#visible'], null, viewport)).toBeNull();

    // Deux liens de même href : la sidebar hors écran est ignorée au profit de
    // la barre mobile visible (même sélecteur, plusieurs occurrences).
    const offscreenLink = {
      getBoundingClientRect: () => ({
        top: 10,
        left: -220,
        right: 0,
        bottom: 60,
        width: 220,
        height: 50,
      }),
    };
    const mobileLink = {
      getBoundingClientRect: () => ({
        top: 760,
        left: 300,
        right: 380,
        bottom: 810,
        width: 80,
        height: 50,
      }),
    };
    const duplicateDoc = {
      querySelectorAll: () => [offscreenLink, mobileLink],
    } as unknown as Document;
    expect(resolveTourTarget(['a[href="/contacts"]'], duplicateDoc, viewport)).toBe(mobileLink);
  });
});

describe('Checklist — rendu SSR', () => {
  const renderChecklist = (state: OnboardingState) =>
    render(
      React.createElement(
        MemoryRouter,
        null,
        React.createElement(OnboardingChecklistView, {
          state,
          onToggleStep: noop,
          onStartTour: noop,
        }),
      ),
    );

  it('affiche les quatre étapes, la progression et des cibles de 44 px', () => {
    const markup = renderChecklist(createEmptyOnboardingState());

    expect(markup).toContain('data-testid="onboarding-checklist"');
    expect(markup).toContain('Vos premiers pas');
    expect(markup).toContain('aria-valuenow="0"');
    expect(markup).toContain('0 / 4');
    expect(markup.match(/type="checkbox"/g) ?? []).toHaveLength(4);

    for (const step of ONBOARDING_STEPS) {
      expect(markup).toContain(step.label);
      expect(markup).toContain(`onboarding-step-${step.id}`);
    }
    expect(markup).toContain('href="/contacts"');
    expect(markup).toContain('href="/phoning"');
    expect(markup).toContain('Rejouer la visite guidée');
    expect(markup).toContain('min-h-11');
    // Une carte, pas une modale : elle ne bloque pas l'écran.
    expect(markup).not.toContain('role="dialog"');
  });

  it('disparaît quand les quatre étapes sont faites', () => {
    const complete = stateWithSteps('tour', 'prospects', 'first-call', 'first-report');
    expect(renderChecklist(complete)).toBe('');
  });
});

describe('Section Réglages — rendu SSR', () => {
  const renderSection = (state: OnboardingState, onReset?: () => void) =>
    render(
      React.createElement(
        MemoryRouter,
        null,
        React.createElement(OnboardingSectionView, {
          state,
          onReplayTour: noop,
          onReset,
        }),
      ),
    );

  it('montre l’avancement, la relance et le lien vers les prospects', () => {
    const markup = renderSection(stateWithSteps('prospects'));

    expect(markup).toContain('id="settings-onboarding"');
    expect(markup).toContain('Prise en main');
    expect(markup).toContain('Votre progression');
    expect(markup).toContain('En cours');
    expect(markup).toContain('1 étape sur 4');
    expect(markup).toContain('aria-valuenow="1"');
    expect(markup).toContain('Rejouer la visite');
    expect(markup).toContain('Voir mes prospects');
    expect(markup).toContain('href="/contacts"');
  });

  it('annonce la fin et propose une réinitialisation quand le parent la fournit', () => {
    const complete = stateWithSteps('tour', 'prospects', 'first-call', 'first-report');
    const markup = renderSection(complete, noop);

    expect(markup).toContain('Terminée');
    expect(markup).toContain('4 étapes sur 4');
    expect(markup).toContain('Réinitialiser');
  });
});

describe('Visite — rendu SSR du dialogue', () => {
  const renderTour = (index: number) =>
    render(
      React.createElement(GuidedTourOverlay, {
        step: GUIDED_TOUR_STEPS[index],
        index,
        total: GUIDED_TOUR_STEPS.length,
        onNext: noop,
        onPrevious: noop,
        onSkip: noop,
      }),
    );

  it('est un vrai dialogue nommé, avec progression et commandes', () => {
    const markup = renderTour(0);

    expect(markup).toContain('role="dialog"');
    expect(markup).toContain('aria-modal="true"');
    expect(markup).toContain('aria-labelledby="guided-tour-title"');
    expect(markup).toContain('aria-describedby="guided-tour-body"');
    expect(markup).toContain('Visite guidée');
    expect(markup).toContain('Étape 1 sur 4');
    expect(markup).toContain(GUIDED_TOUR_STEPS[0].title);
    expect(markup).toContain(GUIDED_TOUR_STEPS[0].body);
    expect(markup).toContain('aria-live="polite"');
    expect(markup).toContain('Passer');
    expect(markup).toContain('Précédent');
    expect(markup).toContain('Suivant');
    expect(markup).toContain('min-h-11');
  });

  it('désactive Précédent à la première étape et termine à la dernière', () => {
    const first = renderTour(0);
    expect(first).toMatch(/Précédent/);
    expect(first).toContain('disabled');

    const last = renderTour(GUIDED_TOUR_STEPS.length - 1);
    expect(last).toContain('Étape 4 sur 4');
    expect(last).toContain('Terminer');
  });
});

describe('Réglages — câblage Apparence puis Prise en main', () => {
  const settingsSource = read('src/pages/SettingsPage.tsx');

  it('monte AppearanceSection puis AgentOnboardingSection, dans cet ordre', () => {
    expect(settingsSource).toContain(
      "import { AppearanceSection } from '../components/settings/appearance-section';",
    );
    expect(settingsSource).toContain(
      "import { AgentOnboardingSection } from '../components/settings/onboarding-section';",
    );

    const appearance = settingsSource.indexOf('<AppearanceSection />');
    const onboarding = settingsSource.indexOf('<AgentOnboardingSection />');
    const notifications = settingsSource.indexOf('settings-notifications-heading');

    expect(appearance).toBeGreaterThan(-1);
    expect(onboarding).toBeGreaterThan(appearance);
    // Les sections existantes restent en place avant les nouvelles.
    expect(appearance).toBeGreaterThan(notifications);
  });

  it('affiche bien les options Apparence que Settings monte (SSR)', () => {
    const markup = plain(renderToStaticMarkup(React.createElement(AppearanceSection)));

    expect(markup).toContain('id="settings-appearance"');
    expect(markup).toContain('aria-label="Thème"');
    expect(markup).toContain('aria-label="Densité"');
    for (const label of ['Système', 'Clair', 'Sombre']) {
      expect(markup).toContain(label);
    }
    for (const label of ['Automatique', 'Compacte', 'Confortable']) {
      expect(markup).toContain(label);
    }
  });
});
