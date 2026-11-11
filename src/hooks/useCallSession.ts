import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ApiError,
  api,
  type CallSessionRow,
  type EndCallSessionInput,
  type EndCallSessionResult,
  type StartCallSessionInput,
} from '../lib/api';
import { elapsedSeconds, isAnomalousDuration, type TimerSession } from '../pages/phoning/timer';
import { callSessionErrorMessage } from '../lib/callMachine';

/**
 * CYCLE DE VIE D'UN APPEL — start → connect → wrap-up → end.
 *
 * Le hook ne décide d'AUCUNE transition métier : il reflète l'état renvoyé par
 * `services/calls.ts` et se contente d'un `wrap_up` local (le serveur accepte
 * `/end` depuis `dialing` comme depuis `in_call`). Toute la durée vient des
 * horodatages serveur ; le client n'envoie jamais de durée.
 *
 * `clientRef` est conservé entre deux tentatives de `start` : si le réseau a
 * coupé APRÈS que le serveur a créé la session, un retry rend la même session
 * au lieu d'en créer une seconde sur le même prospect (index unique).
 */

export type CallPhase =
  | 'idle'
  | 'starting'
  | 'dialing'
  | 'in_call'
  | 'wrap_up'
  | 'ending'
  | 'ended';

export interface CallActionResult<T> {
  ok: boolean;
  data?: T;
  error?: string;
  /** Code machine stable (`session_expired`, `session_active`…). */
  code?: string;
  status?: number;
  /**
   * Corps structuré de l'erreur (403 `training_required`…). Le poste d'appel
   * s'en sert pour distinguer un PARCOURS à reprendre d'une panne : sans lui,
   * un gate qui se referme en cours d'appel afficherait une erreur rouge.
   */
  payload?: Record<string, unknown> | null;
}

function newClientRef(): string {
  const cryptoApi = typeof globalThis !== 'undefined' ? globalThis.crypto : undefined;
  if (cryptoApi && typeof cryptoApi.randomUUID === 'function') {
    return cryptoApi.randomUUID();
  }
  return `cockpit-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function phaseFromSession(session: CallSessionRow): CallPhase {
  switch (session.state) {
    case 'dialing':
      return 'dialing';
    case 'in_call':
      return 'in_call';
    case 'ended':
      return 'ended';
    default:
      return 'idle';
  }
}

function codeOf(error: unknown): string | undefined {
  return error instanceof ApiError ? error.code : undefined;
}

function messageOf(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 403) return "Le poste d'appel est réservé aux commerciaux.";
    return callSessionErrorMessage(error);
  }
  if (error instanceof TypeError) {
    return 'Connexion au serveur impossible. Vérifiez le réseau puis réessayez.';
  }
  return error instanceof Error ? error.message : 'Erreur inattendue.';
}

function statusOf(error: unknown): number | undefined {
  return error instanceof ApiError ? error.status : undefined;
}

/** Corps structuré de l'erreur (403 `training_required`…), s'il y en a un. */
function payloadOf(error: unknown): Record<string, unknown> | null {
  return error instanceof ApiError ? error.payload : null;
}

export function useCallSession() {
  const [session, setSession] = useState<CallSessionRow | null>(null);
  const [phase, setPhase] = useState<CallPhase>('idle');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [errorStatus, setErrorStatus] = useState<number | null>(null);
  const [now, setNow] = useState(() => Date.now());

  const clientRef = useRef<string | null>(null);

  // Un seul intervalle, actif uniquement pendant l'appel. Il ne « stocke » pas
  // de secondes : il force un rendu, et le calcul repart des dates serveur.
  useEffect(() => {
    if (!session) return;
    if (phase !== 'dialing' && phase !== 'in_call' && phase !== 'wrap_up' && phase !== 'ending') {
      return;
    }
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [phase, session]);

  const timerSession: TimerSession | null = session
    ? {
        ...session,
        // En wrap-up, la session serveur est encore `in_call` : le chrono doit
        // continuer à afficher le temps de conversation, pas la sonnerie.
        state: phase === 'wrap_up' || phase === 'ending' ? 'in_call' : session.state,
      }
    : null;

  const seconds = elapsedSeconds(timerSession, now);
  const anomaly = isAnomalousDuration(seconds);

  const clearError = useCallback(() => {
    setError(null);
    setErrorStatus(null);
  }, []);

  const start = useCallback(
    async (input: StartCallSessionInput): Promise<CallActionResult<CallSessionRow>> => {
      if (busy) return { ok: false, error: 'Opération déjà en cours.' };
      setBusy(true);
      clearError();
      setPhase('starting');

      if (!clientRef.current) clientRef.current = newClientRef();

      try {
        const result = await api.callSessions.start({ ...input, clientRef: clientRef.current });
        setSession(result.session);
        setPhase(phaseFromSession(result.session));
        return { ok: true, data: result.session };
      } catch (err) {
        const message = messageOf(err);
        setError(message);
        setErrorStatus(statusOf(err) ?? null);
        setPhase('idle');
        return { ok: false, error: message, code: codeOf(err), status: statusOf(err), payload: payloadOf(err) };
      } finally {
        setBusy(false);
      }
    },
    [busy, clearError],
  );

  const connect = useCallback(async (): Promise<CallActionResult<CallSessionRow>> => {
    if (!session || busy) return { ok: false, error: 'Aucun appel en cours.' };
    setBusy(true);
    clearError();
    try {
      const result = await api.callSessions.connect(session.id);
      setSession(result.session);
      setPhase(phaseFromSession(result.session));
      return { ok: true, data: result.session };
    } catch (err) {
      const message = messageOf(err);
      setError(message);
      setErrorStatus(statusOf(err) ?? null);
      return { ok: false, error: message, code: codeOf(err), status: statusOf(err) };
    } finally {
      setBusy(false);
    }
  }, [session, busy, clearError]);

  /**
   * Passe en compte rendu SANS appel réseau : la session reste `in_call` côté
   * serveur, qui accepte `/end` depuis cet état. Un agent qui ferme l'onglet en
   * pleine saisie ne laisse donc pas une session `wrap_up` fantôme.
   */
  const beginWrapUp = useCallback(() => {
    if (phase === 'dialing' || phase === 'in_call') {
      setPhase('wrap_up');
      return true;
    }
    return false;
  }, [phase]);

  /** Referme le panneau sans toucher à la session serveur. */
  const closeWrapUp = useCallback(() => {
    if (phase !== 'wrap_up') return false;
    setPhase(session?.connectedAt ? 'in_call' : 'dialing');
    return true;
  }, [phase, session]);

  /** Reprend une session active après un rechargement de page. */
  const restore = useCallback((incoming: CallSessionRow) => {
    setSession(incoming);
    setPhase(phaseFromSession(incoming));
    setError(null);
    setErrorStatus(null);
  }, []);

  const end = useCallback(
    async (input: EndCallSessionInput): Promise<CallActionResult<EndCallSessionResult>> => {
      if (!session || busy) return { ok: false, error: 'Aucun appel en cours.' };
      const previous = phase;
      setBusy(true);
      clearError();
      setPhase('ending');
      try {
        const result = await api.callSessions.end(session.id, input);
        setSession(result.session);
        setPhase('ended');
        clientRef.current = null;
        return { ok: true, data: result };
      } catch (err) {
        const message = messageOf(err);
        setError(message);
        setErrorStatus(statusOf(err) ?? null);
        // Retour au panneau de compte rendu : la saisie n'est pas perdue et
        // l'agent peut corriger sans redémarrer un appel.
        setPhase(previous === 'ending' ? 'wrap_up' : previous);
        return { ok: false, error: message, code: codeOf(err), status: statusOf(err), payload: payloadOf(err) };
      } finally {
        setBusy(false);
      }
    },
    [session, busy, phase, clearError],
  );

  const cancel = useCallback(
    async (reason?: string | null): Promise<CallActionResult<null>> => {
      if (!session || busy) return { ok: false, error: 'Aucun appel en cours.' };
      setBusy(true);
      clearError();
      try {
        await api.callSessions.cancel(session.id, reason ?? null);
        setSession(null);
        setPhase('idle');
        clientRef.current = null;
        return { ok: true };
      } catch (err) {
        const message = messageOf(err);
        setError(message);
        setErrorStatus(statusOf(err) ?? null);
        return { ok: false, error: message, code: codeOf(err), status: statusOf(err) };
      } finally {
        setBusy(false);
      }
    },
    [session, busy, clearError],
  );

  const reset = useCallback(() => {
    setSession(null);
    setPhase('idle');
    setError(null);
    setErrorStatus(null);
    setBusy(false);
    clientRef.current = null;
  }, []);

  return {
    session,
    phase,
    busy,
    error,
    errorStatus,
    elapsedSeconds: seconds,
    anomaly,
    start,
    connect,
    beginWrapUp,
    closeWrapUp,
    end,
    cancel,
    reset,
    restore,
    clearError,
  };
}
