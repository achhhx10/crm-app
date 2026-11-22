import { createContext, useContext } from 'react';
import type { OnboardingStateView } from '../../lib/api';

/**
 * Contexte de la prise en main.
 *
 * Le fournisseur vit dans `Layout`, donc au-dessus des routes : la visite
 * survit aux navigations. Les pages qui veulent lire l'état (carte
 * d'Aujourd'hui, porte du poste, quiz) passent par ce hook.
 *
 * Hors fournisseur — tests de rendu statique, pages publiques — le hook
 * renvoie un état vide et des actions sans effet. Aucun composant n'a besoin
 * d'un garde supplémentaire.
 */
export interface OnboardingContextValue {
  state: OnboardingStateView | null;
  loading: boolean;
  error: string | null;
  refresh: () => Promise<void>;
  complete: (key: string) => Promise<OnboardingStateView | null>;
  finish: () => Promise<void>;
  pause: () => Promise<void>;
  resume: () => Promise<void>;
  reset: () => Promise<void>;
  /** Rejouer sa propre visite depuis la première étape (Réglages). */
  restart: () => Promise<void>;
}

const noop = async () => {};

export const EMPTY_ONBOARDING_CONTEXT: OnboardingContextValue = {
  state: null,
  loading: false,
  error: null,
  refresh: noop,
  complete: async () => null,
  finish: noop,
  pause: noop,
  resume: noop,
  reset: noop,
  restart: noop,
};

export const OnboardingContext = createContext<OnboardingContextValue>(EMPTY_ONBOARDING_CONTEXT);

export function useOnboarding(): OnboardingContextValue {
  return useContext(OnboardingContext);
}
