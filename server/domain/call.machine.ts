/**
 * MACHINE À ÉTATS EXPLICITE — SESSION D'APPEL (`call_sessions.state`)
 *
 * Le serveur n'écrit QUE trois états :
 *
 *   dialing --connect--> in_call --end------> ended   (compte rendu)
 *      |                    |
 *      +-------- end ------+
 *      +-------- cancel ---+----------------> ended   (aucun compte rendu)
 *      +-------- expire ---+----------------> ended   (balayage, système)
 *
 * DÉCISIONS PRODUIT
 *   • `idle` et `wrap_up` disparaissent du vocabulaire SERVEUR : ils n'étaient
 *     jamais écrits en base. Le `wrap_up` du poste d'appel est un panneau
 *     LOCAL (l'agent saisit son compte rendu) ; côté serveur la session reste
 *     `in_call` et accepte `/end` sans transition intermédiaire. Un onglet
 *     fermé pendant la saisie ne laisse donc aucune session fantôme.
 *   • `ended` est TERMINAL. Un rejeu de `/end` renvoie le compte rendu existant
 *     (200 idempotent) ; une transition depuis `ended` n'existe pas.
 *   • `end` et `cancel` partagent la cible mais pas les effets : `end` écrit un
 *     compte rendu `calls`, `cancel` n'en écrit aucun. `expire` est système.
 *   • `expires_at` borne la session : une session active au-delà de l'échéance
 *     est expirée par le balayage. Terminer APRÈS échéance répond 409
 *     `session_expired` ; le serveur clôt la session et rend la fiche, pour ne
 *     jamais laisser une session active éternelle.
 *   • Une session active par agent ET par item de file (index uniques 0056).
 *
 * Ce module est PUR (aucune dépendance base/HTTP). L'exécuteur unique est
 * `server/services/calls.ts`.
 */

export const CALL_SESSION_STATES = ['dialing', 'in_call', 'ended'] as const;
export type CallSessionState = (typeof CALL_SESSION_STATES)[number];

export const TERMINAL_CALL_SESSION_STATES = ['ended'] as const;
export type TerminalCallSessionState = (typeof TERMINAL_CALL_SESSION_STATES)[number];

export const CALL_SESSION_EVENTS = ['connect', 'end', 'cancel', 'expire'] as const;
export type CallSessionEvent = (typeof CALL_SESSION_EVENTS)[number];

/**
 * Guards connus du manifeste.
 *
 *   - `session_owner` : l'acteur est le commercial de la session (ou admin) ;
 *   - `system`        : transition réservée au balayage d'expiration.
 */
export const CALL_SESSION_GUARDS = ['session_owner', 'system'] as const;
export type CallSessionGuard = (typeof CALL_SESSION_GUARDS)[number];

export const CALL_SESSION_EFFECTS = [
  'set_session_state',
  'set_connected_at',
  'set_ended_at',
  'write_call',
  'release_queue_item',
  'complete_queue_item',
  'append_transition',
  'audit',
  'emit_event',
] as const;
export type CallSessionEffect = (typeof CALL_SESSION_EFFECTS)[number];

export interface CallSessionAuditSpec {
  readonly entity: 'call_session';
  readonly action: CallSessionEvent;
}

export interface CallSessionTransitionDefinition {
  readonly event: CallSessionEvent;
  readonly from: CallSessionState;
  readonly to: CallSessionState;
  readonly label: string;
  readonly guard: CallSessionGuard;
  readonly systemOnly: boolean;
  readonly effects: readonly CallSessionEffect[];
  readonly audit: CallSessionAuditSpec;
}

export const CALL_SESSION_STATE_LABELS: Record<CallSessionState, string> = {
  dialing: 'Numérotation',
  in_call: 'En ligne',
  ended: 'Terminée',
};

export const CALL_SESSION_EVENT_LABELS: Record<CallSessionEvent, string> = {
  connect: 'Décroché',
  end: 'Terminer l’appel',
  cancel: 'Annuler l’appel',
  expire: 'Expiration automatique',
};

function auditFor(event: CallSessionEvent): CallSessionAuditSpec {
  return { entity: 'call_session', action: event };
}

function transition(
  event: CallSessionEvent,
  from: CallSessionState,
  to: CallSessionState,
  label: string,
  guard: CallSessionGuard,
  systemOnly: boolean,
  effects: readonly CallSessionEffect[],
): CallSessionTransitionDefinition {
  return { event, from, to, label, guard, systemOnly, effects, audit: auditFor(event) };
}

const BASE_EFFECTS: readonly CallSessionEffect[] = ['append_transition', 'audit', 'emit_event'];

export const CALL_SESSION_TRANSITIONS: readonly CallSessionTransitionDefinition[] = [
  transition('connect', 'dialing', 'in_call', 'Marquer le décrochage', 'session_owner', false, [
    'set_session_state',
    'set_connected_at',
    ...BASE_EFFECTS,
  ]),
  transition('end', 'dialing', 'ended', 'Terminer sans conversation', 'session_owner', false, [
    'set_session_state',
    'set_ended_at',
    'write_call',
    'complete_queue_item',
    ...BASE_EFFECTS,
  ]),
  transition('end', 'in_call', 'ended', 'Terminer l’appel', 'session_owner', false, [
    'set_session_state',
    'set_ended_at',
    'write_call',
    'complete_queue_item',
    ...BASE_EFFECTS,
  ]),
  transition('cancel', 'dialing', 'ended', 'Annuler l’appel', 'session_owner', false, [
    'set_session_state',
    'set_ended_at',
    'release_queue_item',
    ...BASE_EFFECTS,
  ]),
  transition('cancel', 'in_call', 'ended', 'Annuler l’appel', 'session_owner', false, [
    'set_session_state',
    'set_ended_at',
    'release_queue_item',
    ...BASE_EFFECTS,
  ]),
  transition('expire', 'dialing', 'ended', 'Expiration de la session', 'system', true, [
    'set_session_state',
    'set_ended_at',
    'release_queue_item',
    ...BASE_EFFECTS,
  ]),
  transition('expire', 'in_call', 'ended', 'Expiration de la session', 'system', true, [
    'set_session_state',
    'set_ended_at',
    'release_queue_item',
    ...BASE_EFFECTS,
  ]),
];

/* ------------------------------------------------------------------------- *
 * CODES D'ERREUR STABLES
 * ------------------------------------------------------------------------- */

export const CALL_SESSION_ERROR_CODES = {
  sessionExpired: 'session_expired',
  invalidTransition: 'invalid_transition',
  alreadyEnded: 'session_already_ended',
  notFound: 'session_not_found',
  activeSession: 'session_active',
  clientRefConflict: 'client_ref_conflict',
} as const;
export type CallSessionErrorCode =
  (typeof CALL_SESSION_ERROR_CODES)[keyof typeof CALL_SESSION_ERROR_CODES];

/* ------------------------------------------------------------------------- *
 * MANIFESTE JSON-SAFE POUR L'UI
 * ------------------------------------------------------------------------- */

export interface CallSessionStateManifest {
  readonly id: CallSessionState;
  readonly label: string;
  readonly terminal: boolean;
}

export interface CallSessionEventManifest {
  readonly id: CallSessionEvent;
  readonly label: string;
}

export interface CallSessionTransitionManifest {
  readonly event: CallSessionEvent;
  readonly from: CallSessionState;
  readonly to: CallSessionState;
  readonly label: string;
  readonly guard: CallSessionGuard;
  readonly systemOnly: boolean;
  readonly effects: readonly CallSessionEffect[];
  readonly audit: CallSessionAuditSpec;
}

export interface CallMachineManifest {
  readonly version: 1;
  readonly entity: 'call_session';
  readonly initial: 'dialing';
  readonly states: readonly CallSessionStateManifest[];
  readonly events: readonly CallSessionEventManifest[];
  readonly transitions: readonly CallSessionTransitionManifest[];
  readonly terminalStates: readonly TerminalCallSessionState[];
  readonly manualEvents: Readonly<Record<CallSessionState, readonly CallSessionEvent[]>>;
}

function buildManualEvents(): Record<CallSessionState, CallSessionEvent[]> {
  const events = Object.fromEntries(
    CALL_SESSION_STATES.map((state) => [state, [] as CallSessionEvent[]]),
  ) as Record<CallSessionState, CallSessionEvent[]>;

  for (const definition of CALL_SESSION_TRANSITIONS) {
    if (definition.systemOnly) continue;
    if (!events[definition.from].includes(definition.event)) {
      events[definition.from].push(definition.event);
    }
  }
  return events;
}

export const CALL_MACHINE_MANIFEST: CallMachineManifest = {
  version: 1,
  entity: 'call_session',
  initial: 'dialing',
  states: CALL_SESSION_STATES.map((id) => ({
    id,
    label: CALL_SESSION_STATE_LABELS[id],
    terminal: (TERMINAL_CALL_SESSION_STATES as readonly string[]).includes(id),
  })),
  events: CALL_SESSION_EVENTS.map((id) => ({ id, label: CALL_SESSION_EVENT_LABELS[id] })),
  transitions: CALL_SESSION_TRANSITIONS.map((definition) => ({ ...definition })),
  terminalStates: [...TERMINAL_CALL_SESSION_STATES],
  manualEvents: buildManualEvents(),
};

/* ------------------------------------------------------------------------- *
 * LECTURES PURES
 * ------------------------------------------------------------------------- */

export function isCallSessionState(value: unknown): value is CallSessionState {
  return typeof value === 'string' && (CALL_SESSION_STATES as readonly string[]).includes(value);
}

export function isCallSessionEvent(value: unknown): value is CallSessionEvent {
  return typeof value === 'string' && (CALL_SESSION_EVENTS as readonly string[]).includes(value);
}

export function isTerminalCallSessionState(value: unknown): value is TerminalCallSessionState {
  return (
    typeof value === 'string'
    && (TERMINAL_CALL_SESSION_STATES as readonly string[]).includes(value)
  );
}

export function findCallSessionTransition(
  from: CallSessionState,
  event: CallSessionEvent,
): CallSessionTransitionDefinition | null {
  return (
    CALL_SESSION_TRANSITIONS.find(
      (definition) => definition.from === from && definition.event === event,
    ) ?? null
  );
}

export function allowedCallSessionEvents(
  from: string | null | undefined,
  options: { system?: boolean } = {},
): CallSessionEvent[] {
  if (!isCallSessionState(from)) return [];
  return CALL_SESSION_TRANSITIONS.filter(
    (definition) =>
      definition.from === from && (options.system === true || !definition.systemOnly),
  ).map((definition) => definition.event);
}

export function callSessionStateLabel(value: string | null | undefined): string {
  return isCallSessionState(value) ? CALL_SESSION_STATE_LABELS[value] : 'Inconnu';
}

export function callSessionEventLabel(value: CallSessionEvent): string {
  return CALL_SESSION_EVENT_LABELS[value];
}
