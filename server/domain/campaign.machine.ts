/**
 * MACHINE À ÉTATS EXPLICITE — CAMPAGNE (`campaigns.status`)
 *
 * Une campagne n'est pas un champ libre : son statut est une décision de
 * pilotage. Le cycle est volontairement fermé :
 *
 *   draft --activate--> active <--resume-- paused
 *                         |  \--pause-->  /  |
 *                         |                |
 *                         +-----close------+--close--> closed (terminal)
 *
 * DÉCISIONS PRODUIT
 *   • `draft` ne se ferme pas directement : une campagne jamais démarrée se
 *     SUPPRIME (aucun travail, aucun claim). La fermeture est la sortie d'une
 *     campagne qui a servi.
 *   • `active` est le seul état qui sert des fiches. Pause et reprise sont les
 *     deux transitions symétriques.
 *   • `closed` est TERMINAL : aucune réouverture, aucun retour en pause. Une
 *     relance produit une NOUVELLE campagne.
 *   • Toute route qui écrit `campaigns.status` passe par ce manifeste. Le
 *     PATCH générique est autorisé seulement s'il correspond à une transition
 *     déclarée ; il ne peut donc pas contourner la matrice.
 *
 * Le module est PUR : aucune dépendance base, HTTP ou Express. Le service
 * `server/services/queue.ts` est le seul exécuteur (verrou de ligne, audit,
 * `endAt` à la fermeture).
 */

export const CAMPAIGN_STATES = ['draft', 'active', 'paused', 'closed'] as const;
export type CampaignState = (typeof CAMPAIGN_STATES)[number];

/** États finaux : aucune transition sortante, même système. */
export const TERMINAL_CAMPAIGN_STATES = ['closed'] as const;
export type TerminalCampaignState = (typeof TERMINAL_CAMPAIGN_STATES)[number];

/** États acceptés à la création. Une campagne naît brouillon ou déjà active. */
export const CAMPAIGN_INITIAL_STATES = ['draft', 'active'] as const;
export type CampaignInitialState = (typeof CAMPAIGN_INITIAL_STATES)[number];

export const CAMPAIGN_EVENTS = ['activate', 'pause', 'resume', 'close'] as const;
export type CampaignEvent = (typeof CAMPAIGN_EVENTS)[number];

export const CAMPAIGN_STATE_LABELS: Record<CampaignState, string> = {
  draft: 'Brouillon',
  active: 'Active',
  paused: 'En pause',
  closed: 'Fermée',
};

export const CAMPAIGN_EVENT_LABELS: Record<CampaignEvent, string> = {
  activate: 'Démarrer la campagne',
  pause: 'Mettre en pause',
  resume: 'Reprendre',
  close: 'Fermer la campagne',
};

export interface CampaignTransitionDefinition {
  readonly event: CampaignEvent;
  readonly from: CampaignState;
  readonly to: CampaignState;
  readonly label: string;
}

/**
 * LA matrice de transition — source unique de vérité. Toute écriture de
 * `campaigns.status` doit correspondre à une ligne ci-dessous.
 */
export const CAMPAIGN_TRANSITIONS: readonly CampaignTransitionDefinition[] = [
  { event: 'activate', from: 'draft', to: 'active', label: CAMPAIGN_EVENT_LABELS.activate },
  { event: 'pause', from: 'active', to: 'paused', label: CAMPAIGN_EVENT_LABELS.pause },
  { event: 'resume', from: 'paused', to: 'active', label: CAMPAIGN_EVENT_LABELS.resume },
  { event: 'close', from: 'active', to: 'closed', label: CAMPAIGN_EVENT_LABELS.close },
  { event: 'close', from: 'paused', to: 'closed', label: CAMPAIGN_EVENT_LABELS.close },
];

export function isCampaignState(value: unknown): value is CampaignState {
  return typeof value === 'string' && (CAMPAIGN_STATES as readonly string[]).includes(value);
}

export function isCampaignInitialState(value: unknown): value is CampaignInitialState {
  return (
    typeof value === 'string' && (CAMPAIGN_INITIAL_STATES as readonly string[]).includes(value)
  );
}

export function isTerminalCampaignState(value: unknown): value is TerminalCampaignState {
  return (
    typeof value === 'string' && (TERMINAL_CAMPAIGN_STATES as readonly string[]).includes(value)
  );
}

/** Transition exacte (`from` + `event`), ou `null` si elle n'est pas déclarée. */
export function findCampaignTransition(
  from: CampaignState,
  event: CampaignEvent,
): CampaignTransitionDefinition | null {
  return (
    CAMPAIGN_TRANSITIONS.find(
      (definition) => definition.from === from && definition.event === event,
    ) ?? null
  );
}

/**
 * Événement qui mène de `from` à `to`, ou `null` si le couple n'est pas dans la
 * matrice. Sert au PATCH générique : le statut reçu est traduit en ÉVÉNEMENT,
 * jamais écrit tel quel.
 */
export function findCampaignTransitionTo(
  from: CampaignState,
  to: CampaignState,
): CampaignTransitionDefinition | null {
  return CAMPAIGN_TRANSITIONS.find(
    (definition) => definition.from === from && definition.to === to,
  ) ?? null;
}

/** Événements autorisés depuis un état. `closed` ⇒ tableau vide. */
export function allowedCampaignEvents(from: string | null | undefined): CampaignEvent[] {
  if (!isCampaignState(from)) return [];
  return CAMPAIGN_TRANSITIONS.filter((definition) => definition.from === from).map(
    (definition) => definition.event,
  );
}

/** Statuts cibles autorisés depuis un état (pour l'UI). */
export function allowedCampaignTargets(from: string | null | undefined): CampaignState[] {
  if (!isCampaignState(from)) return [];
  return CAMPAIGN_TRANSITIONS.filter((definition) => definition.from === from).map(
    (definition) => definition.to,
  );
}

/** Libellé d'un état, y compris pour une valeur héritée inconnue. */
export function campaignStateLabel(value: string | null | undefined): string {
  return isCampaignState(value) ? CAMPAIGN_STATE_LABELS[value] : 'Inconnu';
}
