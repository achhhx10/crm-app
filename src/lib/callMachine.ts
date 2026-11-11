/**
 * CONTRAT UI DE LA MACHINE DES SESSIONS D'APPEL.
 *
 * Le manifeste est la source unique des états/événements serveur. Le poste
 * garde un état LOCAL `wrap_up` (panneau de saisie) qui n'est JAMAIS envoyé au
 * serveur ; `callPhaseToServerState` le ramène explicitement à `in_call`.
 */
export {
  CALL_MACHINE_MANIFEST,
  CALL_SESSION_EFFECTS,
  CALL_SESSION_EVENTS,
  CALL_SESSION_EVENT_LABELS,
  CALL_SESSION_GUARDS,
  CALL_SESSION_STATES,
  CALL_SESSION_STATE_LABELS,
  CALL_SESSION_TRANSITIONS,
  TERMINAL_CALL_SESSION_STATES,
  allowedCallSessionEvents,
  callSessionEventLabel,
  callSessionStateLabel,
  findCallSessionTransition,
  isCallSessionEvent,
  isCallSessionState,
  isTerminalCallSessionState,
  type CallMachineManifest,
  type CallSessionEffect,
  type CallSessionEvent,
  type CallSessionEventManifest,
  type CallSessionGuard,
  type CallSessionState,
  type CallSessionStateManifest,
  type CallSessionTransitionDefinition,
  type CallSessionTransitionManifest,
  type TerminalCallSessionState,
} from '../../server/domain/call.machine';

import {
  allowedCallSessionEvents,
  type CallSessionState,
} from '../../server/domain/call.machine';

interface MachineErrorShape {
  status?: number;
  code?: string;
  message?: string;
  error?: string;
  payload?: Record<string, unknown> | null;
}

function errorCode(error: MachineErrorShape | null | undefined): string | null {
  if (!error) return null;
  if (typeof error.code === 'string' && error.code) return error.code;
  const payloadCode = error.payload?.code;
  return typeof payloadCode === 'string' && payloadCode ? payloadCode : null;
}

/** Message FR d'un refus de session, actionnable sans jargon serveur. */
export function callSessionErrorMessage(error: unknown): string {
  const candidate = error as MachineErrorShape | null;
  const code = errorCode(candidate);
  const serverMessage =
    candidate?.message
    || candidate?.error
    || (typeof candidate?.payload?.error === 'string' ? candidate.payload.error : '');

  switch (code) {
    case 'session_expired':
      return 'La session d’appel a expiré : elle a été clôturée et la fiche rendue à la file. Reprenez la fiche pour rappeler.';
    case 'session_already_ended':
      return 'Cette session est déjà terminée. Rechargez la fiche pour repartir sur un appel propre.';
    case 'session_active':
      return 'Une session d’appel est déjà en cours. Terminez-la ou annulez-la avant d’en démarrer une autre.';
    case 'invalid_transition':
      return 'Cette action n’est pas possible dans l’état actuel de la session. Rechargez le poste.';
    case 'client_ref_conflict':
      return 'Cette référence d’appel appartient à un autre commercial. Rechargez la fiche.';
    case 'session_not_found':
      return 'Cette session n’existe plus ou ne vous appartient pas.';
    default:
      return serverMessage || 'L’action sur la session d’appel a été refusée.';
  }
}

/**
 * État serveur correspondant à une phase du poste. `starting`, `ending` et
 * `wrap_up` sont des phases locales ; `wrap_up` prolonge `in_call` côté serveur.
 */
export function callPhaseToServerState(
  phase: string,
  connected: boolean,
): CallSessionState | null {
  switch (phase) {
    case 'dialing':
      return 'dialing';
    case 'in_call':
    case 'wrap_up':
    case 'ending':
      return 'in_call';
    case 'ended':
      return 'ended';
    case 'idle':
    case 'starting':
      return null;
    default:
      return connected ? 'in_call' : null;
  }
}

/** Événements serveur autorisés pour la phase locale affichée. */
export function allowedEventsForPhase(phase: string, connected: boolean): string[] {
  const state = callPhaseToServerState(phase, connected);
  return state ? allowedCallSessionEvents(state) : [];
}
