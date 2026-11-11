/**
 * MACHINE À ÉTATS EXPLICITE — VENTE (`deals.status`)
 *
 * Une vente suit un cycle fermé : `en_cours` → `signe` OU `perdu`.
 * `signe` et `perdu` sont TERMINAUX : aucune réouverture n'est possible.
 * C'est une décision produit, pas un oubli d'implémentation — rouvrir une
 * vente signée réécrirait l'historique commercial et le chiffre d'affaires.
 *
 * Ce module est PUR : aucune dépendance base, HTTP ou Express. Il décrit :
 *   - les états et événements autorisés ;
 *   - les transitions (from/to), leur libellé, leur guard et leurs effets ;
 *   - l'audit attendu par transition ;
 *   - un manifeste JSON-safe destiné à l'UI (mêmes métadonnées, sans fonction).
 *
 * `server/services/deals.ts` est le seul exécuteur : il verrouille l'affaire,
 * rejoue la même décision puis applique les effets. L'UI ne doit jamais écrire
 * `deals.status` directement.
 */

export const DEAL_STATES = ['en_cours', 'signe', 'perdu'] as const;
export type DealState = (typeof DEAL_STATES)[number];

export const DEAL_EVENTS = ['sign', 'lose'] as const;
export type DealEvent = (typeof DEAL_EVENTS)[number];

/** États depuis lesquels aucune transition n'est possible (pas de reopen). */
export const TERMINAL_DEAL_STATES = ['signe', 'perdu'] as const;
export type TerminalDealState = (typeof TERMINAL_DEAL_STATES)[number];

/**
 * Effets métier d'une transition. Les identifiants sont volontairement
 * sérialisables : l'UI peut les afficher, l'exécuteur les traduit en SQL.
 *
 *   - `set_signed_at`          : `deals.signed_at = now()` (jamais effacé) ;
 *   - `contact_stage_signed`   : `contacts.stage = 'signe'` + historique ;
 *   - `contact_stage_lost`     : `contacts.stage = 'perdu'` + historique ;
 *   - `deal_transition_row`    : ligne append-only dans `deal_transitions` ;
 *   - `audit`                  : ligne dans `audit_log`.
 */
export const DEAL_EFFECTS = [
  'set_signed_at',
  'contact_stage_signed',
  'contact_stage_lost',
  'deal_transition_row',
  'audit',
] as const;
export type DealEffect = (typeof DEAL_EFFECTS)[number];

/** Guard d'autorisation attaché à une transition (ou `null`). */
export const DEAL_GUARDS = ['can_close'] as const;
export type DealGuard = (typeof DEAL_GUARDS)[number];

/** Audit attendu, exprimé en données pures (aucune dépendance). */
export interface DealAuditSpec {
  readonly entity: 'deal';
  readonly action: 'sign' | 'lose';
}

/** Définition d'une transition autorisée. */
export interface DealTransitionDefinition {
  readonly event: DealEvent;
  readonly from: DealState;
  readonly to: DealState;
  readonly label: string;
  /** `null` = pas d'autorisation supplémentaire au-delà de l'écriture. */
  readonly guard: DealGuard | null;
  readonly effects: readonly DealEffect[];
  readonly audit: DealAuditSpec;
}

/**
 * LA table de transition — source unique de vérité.
 *
 * Signer synchronise l'étape du prospect sur `signe` ; perdre la synchronise
 * sur `perdu`. Les deux écrivent la transition et l'audit.
 */
export const DEAL_TRANSITIONS: readonly DealTransitionDefinition[] = [
  {
    event: 'sign',
    from: 'en_cours',
    to: 'signe',
    label: 'Signer la vente',
    guard: 'can_close',
    effects: ['set_signed_at', 'contact_stage_signed', 'deal_transition_row', 'audit'],
    audit: { entity: 'deal', action: 'sign' },
  },
  {
    event: 'lose',
    from: 'en_cours',
    to: 'perdu',
    label: 'Marquer la vente comme perdue',
    guard: null,
    effects: ['contact_stage_lost', 'deal_transition_row', 'audit'],
    audit: { entity: 'deal', action: 'lose' },
  },
];

/* ------------------------------------------------------------------------- *
 * MANIFESTE JSON-SAFE POUR L'UI
 * ------------------------------------------------------------------------- */

export interface DealStateManifest {
  readonly id: DealState;
  readonly label: string;
  readonly terminal: boolean;
}

export interface DealEventManifest {
  readonly id: DealEvent;
  readonly label: string;
}

export interface DealTransitionManifest {
  readonly event: DealEvent;
  readonly from: DealState;
  readonly to: DealState;
  readonly label: string;
  readonly guard: DealGuard | null;
  readonly effects: readonly DealEffect[];
  readonly audit: DealAuditSpec;
}

export interface DealMachineManifest {
  readonly version: 1;
  readonly entity: 'deal';
  readonly initial: 'en_cours';
  readonly states: readonly DealStateManifest[];
  readonly events: readonly DealEventManifest[];
  readonly transitions: readonly DealTransitionManifest[];
  readonly terminalStates: readonly TerminalDealState[];
}

const DEAL_STATE_LABELS: Record<DealState, string> = {
  en_cours: 'En cours',
  signe: 'Signée',
  perdu: 'Perdue',
};

const DEAL_EVENT_LABELS: Record<DealEvent, string> = {
  sign: 'Signer',
  lose: 'Marquer perdue',
};

/**
 * Manifeste complet, sérialisable tel quel (`JSON.stringify`), sans fonction
 * ni référence à la base. L'UI peut s'en servir pour n'afficher que les
 * actions réellement possibles et pour libeller les états.
 */
export const DEAL_MACHINE_MANIFEST: DealMachineManifest = {
  version: 1,
  entity: 'deal',
  initial: 'en_cours',
  states: DEAL_STATES.map((id) => ({
    id,
    label: DEAL_STATE_LABELS[id],
    terminal: (TERMINAL_DEAL_STATES as readonly string[]).includes(id),
  })),
  events: DEAL_EVENTS.map((id) => ({ id, label: DEAL_EVENT_LABELS[id] })),
  transitions: DEAL_TRANSITIONS.map((transition) => ({ ...transition })),
  terminalStates: [...TERMINAL_DEAL_STATES],
};

/* ------------------------------------------------------------------------- *
 * LECTURES PURES
 * ------------------------------------------------------------------------- */

export function isDealState(value: unknown): value is DealState {
  return typeof value === 'string' && (DEAL_STATES as readonly string[]).includes(value);
}

export function isDealEvent(value: unknown): value is DealEvent {
  return typeof value === 'string' && (DEAL_EVENTS as readonly string[]).includes(value);
}

export function isTerminalDealState(value: unknown): value is TerminalDealState {
  return typeof value === 'string' && (TERMINAL_DEAL_STATES as readonly string[]).includes(value);
}

/** Transition exacte (from + event), ou `null` si elle n'est pas autorisée. */
export function findDealTransition(
  from: DealState,
  event: DealEvent,
): DealTransitionDefinition | null {
  return DEAL_TRANSITIONS.find((transition) => transition.from === from && transition.event === event) ?? null;
}

/** Événements autorisés depuis un état. État terminal ⇒ tableau vide. */
export function allowedDealEvents(from: DealState): DealEvent[] {
  return DEAL_TRANSITIONS.filter((transition) => transition.from === from).map(
    (transition) => transition.event,
  );
}

/** Libellé d'un état, y compris pour une valeur héritée inconnue. */
export function dealStateLabel(value: string | null | undefined): string {
  return isDealState(value) ? DEAL_STATE_LABELS[value] : 'Inconnu';
}

/** Libellé d'un événement. */
export function dealEventLabel(value: DealEvent): string {
  return DEAL_EVENT_LABELS[value];
}
