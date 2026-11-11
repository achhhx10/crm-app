/**
 * MACHINE À ÉTATS EXPLICITE — ITEM DE FILE (`queue_items.status`)
 *
 * Un item de file est une UNITÉ DE TRAVAIL, pas un prospect. Son cycle est
 * volontairement court et fermé :
 *
 *   pending --claim--> claimed --start--> in_progress
 *      ^                    |                  |
 *      |                    |                  |
 *      +---- release -------+------------------+
 *      +---- expire --------+------------------+   (système / balayage)
 *      |                    |                  |
 *      |                    +---- complete ----> done      (terminal)
 *      |                    +---- skip --------> skipped   (terminal)
 *
 * DÉCISIONS PRODUIT
 *   • `in_progress` est écrit par le DÉMARRAGE D'UNE SESSION D'APPEL, et par
 *     personne d'autre. Sans cela c'était un état mort : déclaré, jamais posé.
 *   • `done` et `skipped` sont TERMINAUX. On ne rouvre jamais un item : une
 *     relance ou une reprise crée un NOUVEL item (même campagne, même contact).
 *     L'index unique partiel de 0056 ne porte que sur les états actifs.
 *   • Un item n'a qu'un claim actif à la fois ; `claim_expires_at` est
 *     l'échéance de travail. Une complétion APRÈS échéance est refusée en 409
 *     `claim_expired`, et le claim/item sont relâchés pour que l'agent puisse
 *     reprendre la fiche.
 *   • `release` et `expire` partagent la même cible (`pending`) mais pas le
 *     même événement : l'un est volontaire, l'autre est système et audité.
 *
 * Ce module est PUR : aucune dépendance base, HTTP ou Express. Il expose un
 * manifeste JSON-safe que l'UI peut consommer pour n'afficher que les actions
 * réellement autorisées. `server/services/queue.ts` est le seul exécuteur.
 */

export const QUEUE_ITEM_STATES = [
  'pending',
  'claimed',
  'in_progress',
  'done',
  'skipped',
] as const;
export type QueueItemState = (typeof QUEUE_ITEM_STATES)[number];

/** États finaux : aucune transition sortante, même système. */
export const TERMINAL_QUEUE_ITEM_STATES = ['done', 'skipped'] as const;
export type TerminalQueueItemState = (typeof TERMINAL_QUEUE_ITEM_STATES)[number];

export const QUEUE_ITEM_EVENTS = [
  'claim',
  'start',
  'release',
  'expire',
  'complete',
  'skip',
] as const;
export type QueueItemEvent = (typeof QUEUE_ITEM_EVENTS)[number];

/**
 * Guards connus du manifeste.
 *
 *   - `claimable`  : l'item est encore dans la file et personne ne le tient ;
 *   - `agent_owned`: l'acteur est le claim actif ou le propriétaire réservé ;
 *   - `system`     : transition réservée au balayage d'expiration.
 */
export const QUEUE_ITEM_GUARDS = ['claimable', 'agent_owned', 'system'] as const;
export type QueueItemGuard = (typeof QUEUE_ITEM_GUARDS)[number];

/**
 * Effets d'une transition. Identifiants sérialisables : l'UI peut les
 * afficher, l'exécuteur les traduit en SQL/événements.
 */
export const QUEUE_ITEM_EFFECTS = [
  'set_item_status',
  'release_claim',
  'restore_contact_ownership',
  'append_transition',
  'audit',
  'emit_event',
] as const;
export type QueueItemEffect = (typeof QUEUE_ITEM_EFFECTS)[number];

export interface QueueItemAuditSpec {
  readonly entity: 'queue_item';
  readonly action: QueueItemEvent;
}

export interface QueueItemTransitionDefinition {
  readonly event: QueueItemEvent;
  readonly from: QueueItemState;
  readonly to: QueueItemState;
  readonly label: string;
  readonly guard: QueueItemGuard;
  /** `true` = seul le balayage système peut l'appliquer. */
  readonly systemOnly: boolean;
  readonly effects: readonly QueueItemEffect[];
  readonly audit: QueueItemAuditSpec;
}

export const QUEUE_ITEM_STATE_LABELS: Record<QueueItemState, string> = {
  pending: 'En attente',
  claimed: 'Réclamée',
  in_progress: 'En cours',
  done: 'Terminée',
  skipped: 'Passée',
};

export const QUEUE_ITEM_EVENT_LABELS: Record<QueueItemEvent, string> = {
  claim: 'Réclamer la fiche',
  start: 'Démarrer l’appel',
  release: 'Libérer la fiche',
  expire: 'Expiration automatique',
  complete: 'Terminer la fiche',
  skip: 'Passer la fiche',
};

function auditFor(event: QueueItemEvent): QueueItemAuditSpec {
  return { entity: 'queue_item', action: event };
}

function transition(
  event: QueueItemEvent,
  from: QueueItemState,
  to: QueueItemState,
  label: string,
  guard: QueueItemGuard,
  systemOnly = false,
  effects: readonly QueueItemEffect[] = [
    'set_item_status',
    'append_transition',
    'audit',
    'emit_event',
  ],
): QueueItemTransitionDefinition {
  return { event, from, to, label, guard, systemOnly, effects, audit: auditFor(event) };
}

/**
 * LA table de transition — source unique de vérité. Toute route ou service qui
 * écrit `queue_items.status` doit passer par l'un de ces cas.
 */
export const QUEUE_ITEM_TRANSITIONS: readonly QueueItemTransitionDefinition[] = [
  transition('claim', 'pending', 'claimed', 'Réclamer la fiche', 'claimable'),
  transition('start', 'claimed', 'in_progress', 'Démarrer l’appel', 'agent_owned'),
  transition('release', 'claimed', 'pending', 'Libérer la fiche', 'agent_owned', false, [
    'set_item_status',
    'release_claim',
    'restore_contact_ownership',
    'append_transition',
    'audit',
    'emit_event',
  ]),
  transition('release', 'in_progress', 'pending', 'Libérer la fiche', 'agent_owned', false, [
    'set_item_status',
    'release_claim',
    'restore_contact_ownership',
    'append_transition',
    'audit',
    'emit_event',
  ]),
  transition('expire', 'claimed', 'pending', 'Expiration de la réservation', 'system', true, [
    'set_item_status',
    'release_claim',
    'restore_contact_ownership',
    'append_transition',
    'audit',
    'emit_event',
  ]),
  transition('expire', 'in_progress', 'pending', 'Expiration de la réservation', 'system', true, [
    'set_item_status',
    'release_claim',
    'restore_contact_ownership',
    'append_transition',
    'audit',
    'emit_event',
  ]),
  transition('complete', 'claimed', 'done', 'Terminer la fiche', 'agent_owned', false, [
    'set_item_status',
    'release_claim',
    'append_transition',
    'audit',
    'emit_event',
  ]),
  transition('complete', 'in_progress', 'done', 'Terminer la fiche', 'agent_owned', false, [
    'set_item_status',
    'release_claim',
    'append_transition',
    'audit',
    'emit_event',
  ]),
  /**
   * Sortie SYSTÈME d'une fiche jamais claimée (test candidat refusé,
   * anonymisation RGPD, campagne annulée). L'ancien code écrivait un UPDATE
   * `status='skipped'` brut : ni journal, ni audit, ni invariant machine.
   * `systemOnly` la garde hors de l'UI et des routes agent : depuis `pending`,
   * la seule action manuelle reste `claim`.
   */
  transition('skip', 'pending', 'skipped', 'Retirer la fiche de la file', 'system', true, [
    'set_item_status',
    'append_transition',
    'audit',
    'emit_event',
  ]),
  transition('skip', 'claimed', 'skipped', 'Passer la fiche', 'agent_owned', false, [
    'set_item_status',
    'release_claim',
    'restore_contact_ownership',
    'append_transition',
    'audit',
    'emit_event',
  ]),
  transition('skip', 'in_progress', 'skipped', 'Passer la fiche', 'agent_owned', false, [
    'set_item_status',
    'release_claim',
    'restore_contact_ownership',
    'append_transition',
    'audit',
    'emit_event',
  ]),
];

/* ------------------------------------------------------------------------- *
 * CODES D'ERREUR STABLES
 * ------------------------------------------------------------------------- */

export const QUEUE_ERROR_CODES = {
  claimExpired: 'claim_expired',
  invalidTransition: 'invalid_transition',
  itemTerminal: 'item_terminal',
  idempotencyConflict: 'idempotency_conflict',
  notOwned: 'not_owned',
  notAvailable: 'not_available',
  staleState: 'stale_state',
} as const;
export type QueueErrorCode = (typeof QUEUE_ERROR_CODES)[keyof typeof QUEUE_ERROR_CODES];

/* ------------------------------------------------------------------------- *
 * MANIFESTE JSON-SAFE POUR L'UI
 * ------------------------------------------------------------------------- */

export interface QueueItemStateManifest {
  readonly id: QueueItemState;
  readonly label: string;
  readonly terminal: boolean;
}

export interface QueueItemEventManifest {
  readonly id: QueueItemEvent;
  readonly label: string;
}

export interface QueueItemTransitionManifest {
  readonly event: QueueItemEvent;
  readonly from: QueueItemState;
  readonly to: QueueItemState;
  readonly label: string;
  readonly guard: QueueItemGuard;
  readonly systemOnly: boolean;
  readonly effects: readonly QueueItemEffect[];
  readonly audit: QueueItemAuditSpec;
}

export interface QueueMachineManifest {
  readonly version: 1;
  readonly entity: 'queue_item';
  readonly initial: 'pending';
  readonly states: readonly QueueItemStateManifest[];
  readonly events: readonly QueueItemEventManifest[];
  readonly transitions: readonly QueueItemTransitionManifest[];
  readonly terminalStates: readonly TerminalQueueItemState[];
  /**
   * Événements que l'UI agent peut proposer depuis chaque état. Les événements
   * système (`expire`) n'y figurent jamais.
   */
  readonly manualEvents: Readonly<Record<QueueItemState, readonly QueueItemEvent[]>>;
}

function buildManualEvents(): Record<QueueItemState, QueueItemEvent[]> {
  const events = Object.fromEntries(
    QUEUE_ITEM_STATES.map((state) => [state, [] as QueueItemEvent[]]),
  ) as Record<QueueItemState, QueueItemEvent[]>;

  for (const definition of QUEUE_ITEM_TRANSITIONS) {
    if (definition.systemOnly) continue;
    if (!events[definition.from].includes(definition.event)) {
      events[definition.from].push(definition.event);
    }
  }
  return events;
}

export const QUEUE_MACHINE_MANIFEST: QueueMachineManifest = {
  version: 1,
  entity: 'queue_item',
  initial: 'pending',
  states: QUEUE_ITEM_STATES.map((id) => ({
    id,
    label: QUEUE_ITEM_STATE_LABELS[id],
    terminal: (TERMINAL_QUEUE_ITEM_STATES as readonly string[]).includes(id),
  })),
  events: QUEUE_ITEM_EVENTS.map((id) => ({ id, label: QUEUE_ITEM_EVENT_LABELS[id] })),
  transitions: QUEUE_ITEM_TRANSITIONS.map((definition) => ({ ...definition })),
  terminalStates: [...TERMINAL_QUEUE_ITEM_STATES],
  manualEvents: buildManualEvents(),
};

/* ------------------------------------------------------------------------- *
 * LECTURES PURES
 * ------------------------------------------------------------------------- */

export function isQueueItemState(value: unknown): value is QueueItemState {
  return typeof value === 'string' && (QUEUE_ITEM_STATES as readonly string[]).includes(value);
}

export function isQueueItemEvent(value: unknown): value is QueueItemEvent {
  return typeof value === 'string' && (QUEUE_ITEM_EVENTS as readonly string[]).includes(value);
}

export function isTerminalQueueItemState(value: unknown): value is TerminalQueueItemState {
  return (
    typeof value === 'string'
    && (TERMINAL_QUEUE_ITEM_STATES as readonly string[]).includes(value)
  );
}

/** Transition exacte (`from` + `event`), ou `null` si elle n'est pas déclarée. */
export function findQueueItemTransition(
  from: QueueItemState,
  event: QueueItemEvent,
): QueueItemTransitionDefinition | null {
  return (
    QUEUE_ITEM_TRANSITIONS.find(
      (definition) => definition.from === from && definition.event === event,
    ) ?? null
  );
}

/**
 * Événements autorisés depuis un état. État terminal ⇒ tableau vide.
 * `system: true` inclut les événements du balayage d'expiration.
 */
export function allowedQueueItemEvents(
  from: string | null | undefined,
  options: { system?: boolean } = {},
): QueueItemEvent[] {
  if (!isQueueItemState(from)) return [];
  return QUEUE_ITEM_TRANSITIONS.filter(
    (definition) =>
      definition.from === from && (options.system === true || !definition.systemOnly),
  ).map((definition) => definition.event);
}

/** Libellé d'un état, y compris pour une valeur héritée inconnue. */
export function queueItemStateLabel(value: string | null | undefined): string {
  return isQueueItemState(value) ? QUEUE_ITEM_STATE_LABELS[value] : 'Inconnu';
}

export function queueItemEventLabel(value: QueueItemEvent): string {
  return QUEUE_ITEM_EVENT_LABELS[value];
}
