import { useCallback, useEffect, useState } from 'react';
import { api } from '../lib/api';
import type { PresenceStatus } from '../components/presence/PresenceIndicator';

/**
 * PRÉSENCE GLOBALE — un seul état pour toute l'application.
 *
 * La présence n'appartient pas à une page : c'est un état du compte. La sidebar
 * la pilote, le poste d'appel la lit pour son gate, et un changement doit être
 * visible immédiatement partout sans rechargement.
 *
 * Le store est volontairement minuscule : les composants s'abonnent, le premier
 * montage charge `/me/presence`, et `setStatus` fait une mise à jour optimiste
 * commune avec rollback si le serveur refuse.
 */

let currentStatus: PresenceStatus = 'off';
let loading = false;
let initialized = false;
let error: string | null = null;
let inFlight: Promise<void> | null = null;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

function normalize(value: unknown): PresenceStatus {
  return value === 'online' || value === 'pause' || value === 'off' ? value : 'off';
}

async function loadPresence(): Promise<void> {
  if (initialized) return;
  if (inFlight) return inFlight;
  loading = true;
  emit();
  inFlight = api
    .presence()
    .then((result) => {
      currentStatus = normalize((result as { status?: string }).status);
      initialized = true;
      error = null;
    })
    .catch((cause: unknown) => {
      error = cause instanceof Error ? cause.message : 'Présence indisponible';
    })
    .finally(() => {
      loading = false;
      inFlight = null;
      emit();
    });
  return inFlight;
}

export interface UsePresenceResult {
  status: PresenceStatus;
  loading: boolean;
  error: string | null;
  setStatus: (next: PresenceStatus) => Promise<boolean>;
  refresh: () => Promise<void>;
}

export function usePresence(): UsePresenceResult {
  const [, force] = useState(0);

  useEffect(() => {
    const listener = () => force((value) => value + 1);
    listeners.add(listener);
    void loadPresence();
    return () => {
      listeners.delete(listener);
    };
  }, []);

  const setStatus = useCallback(async (next: PresenceStatus): Promise<boolean> => {
    if (next === currentStatus) return true;
    const previous = currentStatus;
    currentStatus = next;
    error = null;
    emit();
    try {
      await api.setPresence(next);
      initialized = true;
      return true;
    } catch (cause) {
      currentStatus = previous;
      error = cause instanceof Error ? cause.message : 'Présence non mise à jour';
      emit();
      return false;
    }
  }, []);

  const refresh = useCallback(async () => {
    initialized = false;
    await loadPresence();
  }, []);

  return { status: currentStatus, loading, error, setStatus, refresh };
}
