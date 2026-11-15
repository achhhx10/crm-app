/**
 * MACHINE À ÉTATS EXPLICITE — DEMANDE DE DÉMONSTRATION (`demo_requests.status`)
 *
 *   requested --start--> preparing --ready--> ready --done--> done (terminal)
 *       |                    |                 |
 *       +--------------------+-----------------+--cancel--> cancelled (terminal)
 *
 * DÉCISIONS PRODUIT
 *   • `done` et `cancelled` sont TERMINAUX : aucun retour en arrière, aucune
 *     réouverture. Une nouvelle démo se demande, elle ne ressuscite pas
 *     l'ancienne (l'index unique partiel 0058 autorise une nouvelle demande
 *     active dès que l'ancienne est terminée).
 *   • `cancel` est la seule transition ouverte au demandeur (et uniquement
 *     depuis `requested`) : une fois la préparation commencée, seul un admin
 *     peut annuler — le travail engagé ne doit pas disparaître en silence.
 *   • `ready` (et non `prepared`) est le nom d'état : c'est le vocabulaire de
 *     la file admin (« prête à présenter ») et de l'index partiel.
 *
 * Ce module est PUR : aucune dépendance base, HTTP ou Express. Il expose un
 * manifeste JSON-safe que l'UI peut consommer pour n'afficher que les actions
 * réellement autorisées. `server/services/demos.ts` est le seul exécuteur :
 * aucune route ne doit écrire `demo_requests.status` directement.
 */

export const DEMO_STATES = ['requested', 'preparing', 'ready', 'done', 'cancelled'] as const;
export type DemoState = (typeof DEMO_STATES)[number];

/** États pendant lesquels une demande « occupe » le prospect. */
export const DEMO_ACTIVE_STATES = ['requested', 'preparing', 'ready'] as const;
export type DemoActiveState = (typeof DEMO_ACTIVE_STATES)[number];

/** États finaux : plus aucune transition. */
export const DEMO_TERMINAL_STATES = ['done', 'cancelled'] as const;
export type DemoTerminalState = (typeof DEMO_TERMINAL_STATES)[number];

export const DEMO_EVENTS = ['start', 'ready', 'done', 'cancel'] as const;
export type DemoEvent = (typeof DEMO_EVENTS)[number];

export const DEMO_STATE_LABELS: Record<DemoState, string> = {
  requested: 'Demandée',
  preparing: 'En préparation',
  ready: 'Prête',
  done: 'Terminée',
  cancelled: 'Annulée',
};

export const DEMO_EVENT_LABELS: Record<DemoEvent, string> = {
  start: 'Commencer la préparation',
  ready: 'Marquer prête',
  done: 'Terminer la démo',
  cancel: 'Annuler la demande',
};

export interface DemoAuditSpec {
  readonly entity: 'demo_request';
  readonly action: 'transition';
}

export interface DemoTransitionDefinition {
  readonly event: DemoEvent;
  readonly from: DemoState;
  readonly to: DemoState;
  readonly label: string;
  readonly audit: DemoAuditSpec;
}

const DEMO_AUDIT: DemoAuditSpec = { entity: 'demo_request', action: 'transition' };

/**
 * LA table de transition — source unique de vérité.
 * `cancel` est déclaré une fois par état actif : c'est la même action produit
 * avec trois origines, pas trois actions distinctes.
 */
export const DEMO_TRANSITIONS: readonly DemoTransitionDefinition[] = [
  {
    event: 'start',
    from: 'requested',
    to: 'preparing',
    label: 'Commencer la préparation',
    audit: DEMO_AUDIT,
  },
  {
    event: 'ready',
    from: 'preparing',
    to: 'ready',
    label: 'Marquer prête',
    audit: DEMO_AUDIT,
  },
  {
    event: 'done',
    from: 'ready',
    to: 'done',
    label: 'Terminer la démo',
    audit: DEMO_AUDIT,
  },
  {
    event: 'cancel',
    from: 'requested',
    to: 'cancelled',
    label: 'Annuler la demande',
    audit: DEMO_AUDIT,
  },
  {
    event: 'cancel',
    from: 'preparing',
    to: 'cancelled',
    label: 'Annuler la demande',
    audit: DEMO_AUDIT,
  },
  {
    event: 'cancel',
    from: 'ready',
    to: 'cancelled',
    label: 'Annuler la demande',
    audit: DEMO_AUDIT,
  },
];

/* ------------------------------------------------------------------------- *
 * MANIFESTE JSON-SAFE POUR L'UI
 * ------------------------------------------------------------------------- */

export interface DemoStateManifest {
  readonly id: DemoState;
  readonly label: string;
  /** `true` = aucune transition sortante. */
  readonly terminal: boolean;
  /** `true` = la demande occupe encore le prospect (index unique partiel). */
  readonly active: boolean;
}

export interface DemoEventManifest {
  readonly id: DemoEvent;
  readonly label: string;
}

export interface DemoTransitionManifest {
  readonly event: DemoEvent;
  readonly from: DemoState;
  readonly to: DemoState;
  readonly label: string;
  readonly audit: DemoAuditSpec;
}

export interface DemoMachineManifest {
  readonly version: 1;
  readonly entity: 'demo_request';
  readonly initial: 'requested';
  readonly states: readonly DemoStateManifest[];
  readonly activeStates: readonly DemoActiveState[];
  readonly terminalStates: readonly DemoTerminalState[];
  readonly events: readonly DemoEventManifest[];
  readonly transitions: readonly DemoTransitionManifest[];
}

export const DEMO_MACHINE_MANIFEST: DemoMachineManifest = {
  version: 1,
  entity: 'demo_request',
  initial: 'requested',
  states: DEMO_STATES.map((id) => ({
    id,
    label: DEMO_STATE_LABELS[id],
    terminal: (DEMO_TERMINAL_STATES as readonly string[]).includes(id),
    active: (DEMO_ACTIVE_STATES as readonly string[]).includes(id),
  })),
  activeStates: [...DEMO_ACTIVE_STATES],
  terminalStates: [...DEMO_TERMINAL_STATES],
  events: DEMO_EVENTS.map((id) => ({ id, label: DEMO_EVENT_LABELS[id] })),
  transitions: DEMO_TRANSITIONS.map((transition) => ({ ...transition })),
};

/* ------------------------------------------------------------------------- *
 * LECTURES PURES
 * ------------------------------------------------------------------------- */

export function isDemoState(value: unknown): value is DemoState {
  return typeof value === 'string' && (DEMO_STATES as readonly string[]).includes(value);
}

export function isActiveDemoState(value: unknown): value is DemoActiveState {
  return typeof value === 'string' && (DEMO_ACTIVE_STATES as readonly string[]).includes(value);
}

export function isTerminalDemoState(value: unknown): value is DemoTerminalState {
  return typeof value === 'string' && (DEMO_TERMINAL_STATES as readonly string[]).includes(value);
}

/**
 * Normalise un statut lu en base. Une valeur inconnue reste inconnue (`null`) :
 * l'exécuteur la refuse au lieu de l'inventer.
 */
export function normalizeDemoState(value: unknown): DemoState | null {
  return isDemoState(value) ? value : null;
}

/** Transition exacte, ou `null` si elle n'est pas déclarée. */
export function findDemoTransition(
  from: DemoState,
  event: DemoEvent,
): DemoTransitionDefinition | null {
  return (
    DEMO_TRANSITIONS.find(
      (transition) => transition.from === from && transition.event === event,
    ) ?? null
  );
}

/** Événements autorisés depuis un état. État terminal ⇒ tableau vide. */
export function allowedDemoEvents(from: string | null | undefined): DemoEvent[] {
  if (!isDemoState(from)) return [];
  return DEMO_TRANSITIONS.filter((transition) => transition.from === from).map(
    (transition) => transition.event,
  );
}

/** Libellé d'un état, y compris pour une valeur héritée inconnue. */
export function demoStateLabel(value: string | null | undefined): string {
  return isDemoState(value) ? DEMO_STATE_LABELS[value] : 'Inconnu';
}

export function demoEventLabel(value: DemoEvent): string {
  return DEMO_EVENT_LABELS[value];
}
