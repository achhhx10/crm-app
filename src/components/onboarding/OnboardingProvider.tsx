import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { api, type OnboardingStateView } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { canAccessAgent } from '../../lib/permissions';
import { OnboardingContext, type OnboardingContextValue } from './context';
import { OnboardingOrchestrator } from './OnboardingOrchestrator';

/**
 * Fournisseur global de la prise en main.
 *
 * Monté une seule fois dans `Layout`, il est le seul à parler à l'API et à
 * garder l'état courant. Les pages n'ont pas de copie locale : la navigation
 * ne peut donc pas perdre l'étape, le spotlight ni la progression.
 */
export function OnboardingProvider({ children }: { children: React.ReactNode }) {
  const { user } = useAuth();
  const isAgent = canAccessAgent(user);
  const [state, setState] = useState<OnboardingStateView | null>(null);
  const [loading, setLoading] = useState(isAgent);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    if (!isAgent) return;
    try {
      const next = await api.onboarding.me();
      setState(next);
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

  const value = useMemo<OnboardingContextValue>(
    () => ({ state, loading, error, refresh, complete, finish, pause, resume, reset }),
    [state, loading, error, refresh, complete, finish, pause, resume, reset],
  );

  return (
    <OnboardingContext.Provider value={value}>
      {children}
      {isAgent && <OnboardingOrchestrator />}
    </OnboardingContext.Provider>
  );
}
