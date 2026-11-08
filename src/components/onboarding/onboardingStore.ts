import { useEffect, useState } from 'react';

/**
 * PRISE EN MAIN DE L'AGENT — état local et règles pures.
 *
 * L'onboarding est une commodité PROPRE À L'AGENT : il ne doit jamais être
 * imposé à un administrateur ou à un manager. Les composants le montent donc
 * derrière `canAccessAgent` ; ce module, lui, ne connaît aucun rôle.
 *
 * Tout est stocké sur l'appareil (`crm_onboarding_v1`) : aucune requête
 * serveur, aucun nouvel écran à administrer. La forme est volontairement
 * tolérante (tableau hérité, objet partiel, JSON corrompu) afin qu'une version
 * antérieure du stockage ne puisse pas bloquer la checklist.
 *
 * Contrat localStorage :
 *   crm_onboarding_v1 : OnboardingState sérialisé en JSON
 *
 * Événement : `crm:onboarding` (état mis à jour, réinitialisation, ou demande
 * de relance de la visite). Il est émis après chaque écriture pour que la
 * checklist d'Aujourd'hui, la section Réglages et la visite restent alignées
 * dans le même onglet.
 */

export const ONBOARDING_STORAGE_KEY = 'crm_onboarding_v1';
export const ONBOARDING_EVENT = 'crm:onboarding';

export type OnboardingStepId = 'tour' | 'prospects' | 'first-call' | 'first-report';

export interface OnboardingStepDefinition {
  id: OnboardingStepId;
  /** Libellé court, affiché tel quel dans la checklist. */
  label: string;
  /** Une phrase qui dit ce que l'étape apporte concrètement. */
  description: string;
  /** Destination de l'étape (la visite est une action, pas un lien). */
  href: string;
}

/**
 * Les QUATRE étapes, dans l'ordre de la journée d'un agent.
 *
 * L'ordre est un contrat : la progression, la checklist et les tests lisent ce
 * tableau. Ajouter une étape oblige à mettre à jour le total (jamais codé en
 * dur ailleurs) et les textes d'aide.
 */
export const ONBOARDING_STEPS: readonly OnboardingStepDefinition[] = [
  {
    id: 'tour',
    label: 'Faire la visite guidée',
    description: 'Repérer la navigation, la priorité du jour, le poste d’appel et la fiche prospect.',
    href: '/today',
  },
  {
    id: 'prospects',
    label: 'Ouvrir mes prospects',
    description: 'Retrouver les fiches qui vous sont attribuées et leur prochaine action.',
    href: '/contacts',
  },
  {
    id: 'first-call',
    label: 'Lancer un premier appel',
    description: 'Appeler depuis le poste, avec le script et la fiche sous les yeux.',
    href: '/phoning',
  },
  {
    id: 'first-report',
    label: 'Rédiger un premier compte rendu',
    description: 'Enregistrer le résultat de l’appel pour garder la fiche à jour.',
    href: '/phoning',
  },
];

export interface OnboardingState {
  version: 1;
  completed: Record<OnboardingStepId, boolean>;
  /**
   * La visite a déjà été proposée une première fois. Séparé de `completed.tour`
   * pour qu'un agent qui passe la visite ne la voie pas revenir à chaque
   * connexion : seule une relance explicite la rouvre.
   */
  tourSeen: boolean;
  updatedAt: number | null;
}

export type OnboardingEventDetail =
  | { type: 'state'; state: OnboardingState }
  | { type: 'reset'; state: OnboardingState }
  | { type: 'tour:replay' };

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export function isOnboardingStepId(value: unknown): value is OnboardingStepId {
  return (
    value === 'tour' ||
    value === 'prospects' ||
    value === 'first-call' ||
    value === 'first-report'
  );
}

/** État vide déterministe, sûr en SSR : aucune lecture de `window`. */
export function createEmptyOnboardingState(): OnboardingState {
  return {
    version: 1,
    completed: {
      tour: false,
      prospects: false,
      'first-call': false,
      'first-report': false,
    },
    tourSeen: false,
    updatedAt: null,
  };
}

/**
 * Normalise tout ce qui a pu être stocké.
 *
 * Accepte un objet comme une chaîne JSON, et les deux formes historiques de la
 * partie « étapes » : tableau d'identifiants ou objet booléen. Une valeur
 * illisible retombe sur l'état vide plutôt que de jeter.
 */
export function normalizeOnboardingState(input: unknown): OnboardingState {
  let raw: unknown = input;

  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(raw);
    } catch {
      return createEmptyOnboardingState();
    }
  }

  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return createEmptyOnboardingState();
  }

  const record = raw as Record<string, unknown>;
  const completed = createEmptyOnboardingState().completed;
  const completedSource = record.completed ?? record.steps;

  if (Array.isArray(completedSource)) {
    for (const id of completedSource) {
      if (isOnboardingStepId(id)) completed[id] = true;
    }
  } else if (completedSource && typeof completedSource === 'object') {
    const flags = completedSource as Record<string, unknown>;
    for (const step of ONBOARDING_STEPS) {
      if (flags[step.id] === true) completed[step.id] = true;
    }
  }

  const updatedAt =
    typeof record.updatedAt === 'number' && Number.isFinite(record.updatedAt)
      ? record.updatedAt
      : null;

  return {
    version: 1,
    completed,
    // Une visite cochée a forcément été vue : les deux champs ne divergent pas.
    tourSeen: record.tourSeen === true || completed.tour,
    updatedAt,
  };
}

/** Nombre d'étapes faites, total et pourcentage borné — jamais codés ailleurs. */
export function onboardingProgress(state: OnboardingState): {
  completed: number;
  total: number;
  percent: number;
} {
  const total = ONBOARDING_STEPS.length;
  const completed = ONBOARDING_STEPS.filter((step) => state.completed[step.id]).length;
  const percent = total === 0 ? 0 : Math.round((completed / total) * 100);
  return { completed, total, percent: Math.min(100, Math.max(0, percent)) };
}

export function isOnboardingComplete(state: OnboardingState): boolean {
  return ONBOARDING_STEPS.every((step) => state.completed[step.id]);
}

/** La visite ne s'ouvre toute seule qu'une fois, puis uniquement sur relance. */
export function shouldAutoStartTour(state: OnboardingState): boolean {
  return !state.tourSeen;
}

/** Copie immuable : l'état d'entrée n'est jamais modifié. */
export function setOnboardingStepInState(
  state: OnboardingState,
  id: OnboardingStepId,
  done: boolean,
  now: number = Date.now(),
): OnboardingState {
  if (!isOnboardingStepId(id)) return state;
  if (state.completed[id] === done) return state;
  return {
    ...state,
    completed: { ...state.completed, [id]: done },
    updatedAt: now,
  };
}

export function completeOnboardingStepInState(
  state: OnboardingState,
  id: OnboardingStepId,
  now: number = Date.now(),
): OnboardingState {
  return setOnboardingStepInState(state, id, true, now);
}

export function markTourSeenInState(
  state: OnboardingState,
  now: number = Date.now(),
): OnboardingState {
  if (state.tourSeen) return state;
  return { ...state, tourSeen: true, updatedAt: now };
}

/** Fin de visite : l'étape « visite » est cochée ET la visite ne revient plus. */
export function completeGuidedTourInState(
  state: OnboardingState,
  now: number = Date.now(),
): OnboardingState {
  const seen = markTourSeenInState(state, now);
  return setOnboardingStepInState(seen, 'tour', true, now);
}

/* ------------------------------------------------------------------ *
 * Persistance — repli mémoire si localStorage est indisponible
 * ------------------------------------------------------------------ */

let memoryState: OnboardingState = createEmptyOnboardingState();

function defaultStorage(): StorageLike | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage ?? null;
  } catch {
    return null;
  }
}

export function readOnboardingState(
  storage: StorageLike | null = defaultStorage(),
): OnboardingState {
  if (!storage) return memoryState;
  try {
    const stored = storage.getItem(ONBOARDING_STORAGE_KEY);
    return stored === null ? createEmptyOnboardingState() : normalizeOnboardingState(stored);
  } catch {
    return memoryState;
  }
}

/** Écrit l'état normalisé et retourne la valeur réellement conservée. */
export function saveOnboardingState(
  state: OnboardingState,
  storage: StorageLike | null = defaultStorage(),
): OnboardingState {
  const normalized = normalizeOnboardingState(state);
  memoryState = normalized;
  if (storage) {
    try {
      storage.setItem(ONBOARDING_STORAGE_KEY, JSON.stringify(normalized));
    } catch {
      /* stockage plein ou navigation privée : le repli mémoire prend le relais */
    }
  }
  return normalized;
}

function emitOnboardingEvent(detail: OnboardingEventDetail): void {
  if (typeof window === 'undefined') return;
  try {
    window.dispatchEvent(new CustomEvent<OnboardingEventDetail>(ONBOARDING_EVENT, { detail }));
  } catch {
    /* environnement sans CustomEvent : l'appelant a déjà sa valeur de retour */
  }
}

function updateOnboardingState(
  updater: (state: OnboardingState) => OnboardingState,
  storage: StorageLike | null = defaultStorage(),
): OnboardingState {
  const next = saveOnboardingState(updater(readOnboardingState(storage)), storage);
  emitOnboardingEvent({ type: 'state', state: next });
  return next;
}

export function toggleOnboardingStep(
  id: OnboardingStepId,
  storage: StorageLike | null = defaultStorage(),
): OnboardingState {
  return updateOnboardingState((state) => {
    if (!isOnboardingStepId(id)) return state;
    return setOnboardingStepInState(state, id, !state.completed[id]);
  }, storage);
}

export function setOnboardingStepCompleted(
  id: OnboardingStepId,
  done: boolean,
  storage: StorageLike | null = defaultStorage(),
): OnboardingState {
  return updateOnboardingState((state) => setOnboardingStepInState(state, id, done), storage);
}

export function markTourSeen(storage: StorageLike | null = defaultStorage()): OnboardingState {
  return updateOnboardingState((state) => markTourSeenInState(state), storage);
}

export function completeGuidedTour(
  storage: StorageLike | null = defaultStorage(),
): OnboardingState {
  return updateOnboardingState((state) => completeGuidedTourInState(state), storage);
}

/** Efface la progression ET autorise de nouveau la visite à la prochaine visite. */
export function resetOnboarding(storage: StorageLike | null = defaultStorage()): OnboardingState {
  const empty = saveOnboardingState(createEmptyOnboardingState(), storage);
  emitOnboardingEvent({ type: 'reset', state: empty });
  return empty;
}

/**
 * Demande d'ouverture de la visite (bouton « Rejouer la visite »).
 *
 * La visite écoute cet événement : la section Réglages n'a donc pas besoin de
 * connaître son état interne ni de partager une référence de composant.
 */
export function requestTourReplay(): void {
  emitOnboardingEvent({ type: 'tour:replay' });
}

/**
 * État réactif pour les composants.
 *
 * Le premier rendu est TOUJOURS vide (SSR et hydratation identiques) ; la
 * lecture du stockage et l'abonnement arrivent dans l'effet. Un `storage` event
 * synchronise les autres onglets, `crm:onboarding` le même onglet.
 */
export function useOnboardingState(): OnboardingState {
  const [state, setState] = useState<OnboardingState>(createEmptyOnboardingState);

  useEffect(() => {
    const sync = () => setState(readOnboardingState());
    sync();

    window.addEventListener(ONBOARDING_EVENT, sync);
    window.addEventListener('storage', sync);
    return () => {
      window.removeEventListener(ONBOARDING_EVENT, sync);
      window.removeEventListener('storage', sync);
    };
  }, []);

  return state;
}
