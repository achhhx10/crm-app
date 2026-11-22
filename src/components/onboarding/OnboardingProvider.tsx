import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { api, type OnboardingStateView } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { canAccessAgent } from '../../lib/permissions';
import { OnboardingContext, type OnboardingContextValue } from './context';
import { OnboardingOrchestrator } from './OnboardingOrchestrator';
import {
  ONBOARDING_STORAGE_KEY,
  normalizeOnboardingState,
} from './onboardingStore';

/**
 * Fournisseur global de la prise en main.
 *
 * Monté une seule fois dans `Layout`, il est le seul à parler à l'API et à
 * garder l'état courant. Les pages n'ont pas de copie locale : la navigation
 * ne peut donc pas perdre l'étape, le spotlight ni la progression.
 */
/**
 * Migration de l'ancienne progression locale (`crm_onboarding_v1`).
 *
 * L'ancienne visite vivait dans quatre cases sur l'appareil. On ne peut pas
 * la laisser disparaître sans explication : au premier chargement d'un compte
 * encore à 0/13, on rejoue les cases cochées sur les étapes serveur
 * correspondantes, puis on supprime la clé. Une seule tentative par session,
 * et uniquement si le serveur n'a encore rien enregistré.
 */
const LEGACY_KEY_MAP: Record<string, string[]> = {
  tour: ['workspace', 'today'],
  prospects: ['contacts'],
  'first-call': ['phoning'],
  'first-report': ['phoning-report'],
};

let legacyMigrationAttempted = false;

async function migrateLegacyOnboarding(
  current: OnboardingStateView,
): Promise<OnboardingStateView | null> {
  if (legacyMigrationAttempted) return null;
  if (current.progress.completed > 0 || current.status === 'completed') return null;
  legacyMigrationAttempted = true;
  try {
    const raw = window.localStorage.getItem(ONBOARDING_STORAGE_KEY);
    if (!raw) return null;
    const legacy = normalizeOnboardingState(raw);
    const keys = Array.from(
      new Set(
        Object.entries(legacy.completed)
          .filter(([, done]) => done)
          .flatMap(([id]) => LEGACY_KEY_MAP[id] ?? []),
      ),
    );
    if (keys.length === 0) {
      window.localStorage.removeItem(ONBOARDING_STORAGE_KEY);
      return null;
    }
    let next = current;
    for (const key of keys) {
      next = await api.onboarding.complete(key);
    }
    window.localStorage.removeItem(ONBOARDING_STORAGE_KEY);
    return next;
  } catch {
    return null;
  }
}

export function OnboardingProvider({ children }: { children: React.ReactNode }) {
  const { user } = useAuth();
  const isAgent = canAccessAgent(user);
  const [state, setState] = useState<OnboardingStateView | null>(null);
  const [loading, setLoading] = useState(isAgent);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    if (!isAgent) return;
    try {
      const fetched = await api.onboarding.me();
      const migrated = await migrateLegacyOnboarding(fetched);
      setState(migrated ?? fetched);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Prise en main indisponible');
    } finally {
      setLoading(false);
    }
  }, [isAgent]);

  useEffect(() => {
    if (!isAgent) {
      setState(null);
      setLoading(false);
      return;
    }
    setLoading(true);
    void refresh();
  }, [isAgent, refresh, user?.id]);

  const complete = useCallback(
    async (key: string) => {
      if (!isAgent) return null;
      const next = await api.onboarding.complete(key);
      setState(next);
      return next;
    },
    [isAgent],
  );

  const finish = useCallback(async () => {
    if (!isAgent) return;
    try { setState(await api.onboarding.finish()); } catch { /* ignore */ }
  }, [isAgent]);

  const pause = useCallback(async () => {
    if (!isAgent) return;
    try {
      setState(await api.onboarding.pause());
    } catch {
      /* la visite reste ouverte : on ne bloque pas l'agent pour un échec réseau */
    }
  }, [isAgent]);

  const resume = useCallback(async () => {
    if (!isAgent) return;
    try {
      setState(await api.onboarding.resume());
    } catch {
      /* idem */
    }
  }, [isAgent]);

  const reset = useCallback(async () => {
    if (!isAgent || !state) return;
    try {
      setState(await api.onboarding.reset(state.userId));
    } catch {
      /* réservé à l'admin côté serveur */
    }
  }, [isAgent, state]);

  /**
   * Rejouer sa propre visite : efface la progression et ramène à l'étape 1.
   * Contrairement à `reset` (admin, sur autrui), l'appel vise toujours
   * l'utilisateur connecté — impossible de réinitialiser un collègue.
   */
  const restart = useCallback(async () => {
    if (!isAgent) return;
    setState(await api.onboarding.restart());
  }, [isAgent]);

  const value = useMemo<OnboardingContextValue>(
    () => ({ state, loading, error, refresh, complete, finish, pause, resume, reset, restart }),
    [state, loading, error, refresh, complete, finish, pause, resume, reset, restart],
  );

  return (
    <OnboardingContext.Provider value={value}>
      {children}
      {isAgent && <OnboardingOrchestrator />}
    </OnboardingContext.Provider>
  );
}
