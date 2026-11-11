/**
 * MACHINE À ÉTATS EXPLICITE — PROSPECT (`contacts.stage` + cycle de vie)
 *
 * Le prospect n'a pas un seul axe d'état :
 *
 *   1. `contacts.stage` décrit l'avancement commercial :
 *        identifie → contacte → interesse → rdv_programme → proposition_envoyee
 *      et deux étapes finales : `signe`, `perdu`.
 *
 *   2. Le cycle de vie est porté par des colonnes orthogonales :
 *        `merged_into`      → fusionné dans un survivant ;
 *        `anonymized_at`    → effacement RGPD irréversible ;
 *        `archived_at`      → archivé, réversible sous conditions (0051).
 *
 * DÉCISIONS PRODUIT (volontairement explicites)
 *   • Les cinq étapes ouvertes sont toutes atteignables entre elles, dans les
 *     deux sens. Un commercial qui s'est trompé doit pouvoir revenir en
 *     arrière : l'étape est une photo, pas un compteur monotone.
 *   • `signe` et `perdu` sont TERMINAUX pour une action manuelle. Aucune
 *     réouverture par l'UI ou l'API : seule la machine de vente
 *     (`server/services/deals.ts`) peut les poser, avec `system: true`.
 *   • `merged` et `anonymized` sont TERMINAUX pour les changements d'étape.
 *     L'annulation de fusion reste une route dédiée, auditée ; l'anonymisation
 *     n'est jamais annulable.
 *   • `archived` est ORTHOGONAL : archiver ne fige pas l'étape. La
 *     restauration reste gardée par 0051 (fusionné/anonymisé refusé).
 *
 * Ce module est PUR : aucune dépendance base, HTTP ou Express. Il expose un
 * manifeste JSON-safe que l'UI peut consommer pour n'afficher que les cibles
 * réellement autorisées. `server/services/contacts.ts` est le seul exécuteur :
 * aucune autre route ne doit écrire `contacts.stage`.
 */

export const CONTACT_STAGES = [
  'identifie',
  'contacte',
  'interesse',
  'rdv_programme',
  'proposition_envoyee',
  'signe',
  'perdu',
] as const;
export type ContactStage = (typeof CONTACT_STAGES)[number];

/** Étapes qui décrivent un prospect encore en cours de travail. */
export const OPEN_CONTACT_STAGES = [
  'identifie',
  'contacte',
  'interesse',
  'rdv_programme',
  'proposition_envoyee',
] as const;

/** États finaux de l'axe commercial (jamais modifiables manuellement). */
export const TERMINAL_CONTACT_STAGES = ['signe', 'perdu'] as const;
export type TerminalContactStage = (typeof TERMINAL_CONTACT_STAGES)[number];

/**
 * États de cycle de vie, hors `contacts.stage`. `merged` et `anonymized` sont
 * terminaux ; `archived` est orthogonal (l'étape continue de vivre).
 */
export const CONTACT_LIFECYCLE_STATES = ['merged', 'anonymized', 'archived'] as const;
export type ContactLifecycleState = (typeof CONTACT_LIFECYCLE_STATES)[number];

export const CONTACT_STATES = [...CONTACT_STAGES, ...CONTACT_LIFECYCLE_STATES] as const;
export type ContactState = (typeof CONTACT_STATES)[number];

export const CONTACT_EVENTS = ['move', 'sign', 'lose'] as const;
export type ContactEvent = (typeof CONTACT_EVENTS)[number];

/**
 * Effets d'une transition. Les identifiants sont sérialisables : l'UI peut les
 * afficher, l'exécuteur les traduit en SQL.
 *
 *   - `update_stage`          : `contacts.stage = to` ;
 *   - `append_stage_history`  : ligne append-only dans `contact_stage_history` ;
 *   - `audit`                 : ligne `audit_log` (entity contact) ;
 *   - `sse`                   : événement `contact.stage_changed` après COMMIT.
 */
export const CONTACT_EFFECTS = [
  'update_stage',
  'append_stage_history',
  'audit',
  'sse',
] as const;
export type ContactEffect = (typeof CONTACT_EFFECTS)[number];

/**
 * Guards connus du manifeste.
 *
 *   - `contact_writable` : l'acteur doit pouvoir écrire la fiche (admin, ou
 *     propriétaire / file partagée). Cet accès est vérifié par la route HTTP ;
 *     les appels internes doivent l'avoir vérifié avant d'appeler l'exécuteur.
 *   - `system`           : transition réservée à l'exécuteur de vente.
 */
export const CONTACT_GUARDS = ['contact_writable', 'system'] as const;
export type ContactGuard = (typeof CONTACT_GUARDS)[number];

export interface ContactAuditSpec {
  readonly entity: 'contact';
  readonly action: 'stage_change';
}

export interface ContactTransitionDefinition {
  readonly event: ContactEvent;
  readonly from: ContactStage;
  readonly to: ContactStage;
  readonly label: string;
  readonly guard: ContactGuard;
  /** `true` = seule une transition système (`system: true`) peut l'appliquer. */
  readonly systemOnly: boolean;
  readonly effects: readonly ContactEffect[];
  readonly audit: ContactAuditSpec;
}

export const CONTACT_STAGE_LABELS: Record<ContactStage, string> = {
  identifie: 'Identifié',
  contacte: 'Contacté',
  interesse: 'Intéressé',
  rdv_programme: 'RDV programmé',
  proposition_envoyee: 'Proposition envoyée',
  signe: 'Signé',
  perdu: 'Perdu',
};

export const CONTACT_LIFECYCLE_LABELS: Record<ContactLifecycleState, string> = {
  merged: 'Fusionné',
  anonymized: 'Anonymisé',
  archived: 'Archivé',
};

export const CONTACT_EVENT_LABELS: Record<ContactEvent, string> = {
  move: 'Changer l’étape',
  sign: 'Signer la vente',
  lose: 'Marquer la vente perdue',
};

/** Audit attendu pour toute transition d'étape. */
const STAGE_AUDIT: ContactAuditSpec = { entity: 'contact', action: 'stage_change' };

/**
 * LA table de transition — source unique de vérité.
 *
 * Les transitions ouvertes → ouvertes sont manuelles. Les entrées vers
 * `signe`/`perdu` sont générées pour TOUTES les étapes, y compris depuis une
 * étape finale : la machine de vente doit pouvoir corriger une fiche (par
 * exemple un second contrat signé après une perte). Aucune de ces entrées
 * n'est proposée à l'UI, et l'exécuteur refuse `system: false`.
 */
function buildTransitions(): ContactTransitionDefinition[] {
  const transitions: ContactTransitionDefinition[] = [];

  for (const from of OPEN_CONTACT_STAGES) {
    for (const to of OPEN_CONTACT_STAGES) {
      if (from === to) continue;
      transitions.push({
        event: 'move',
        from,
        to,
        label: `Déplacer vers « ${CONTACT_STAGE_LABELS[to]} »`,
        guard: 'contact_writable',
        systemOnly: false,
        effects: ['update_stage', 'append_stage_history', 'audit', 'sse'],
        audit: STAGE_AUDIT,
      });
    }
  }

  for (const from of CONTACT_STAGES) {
    for (const to of TERMINAL_CONTACT_STAGES) {
      if (from === to) continue;
      const event: ContactEvent = to === 'signe' ? 'sign' : 'lose';
      transitions.push({
        event,
        from,
        to,
        label: event === 'sign'
          ? 'Signer la vente (étape finale)'
          : 'Marquer perdu (étape finale)',
        guard: 'system',
        systemOnly: true,
        effects: ['update_stage', 'append_stage_history', 'audit', 'sse'],
        audit: STAGE_AUDIT,
      });
    }
  }

  return transitions;
}

export const CONTACT_TRANSITIONS: readonly ContactTransitionDefinition[] = buildTransitions();

/* ------------------------------------------------------------------------- *
 * MANIFESTE JSON-SAFE POUR L'UI
 * ------------------------------------------------------------------------- */

export interface ContactStateManifest {
  readonly id: ContactState;
  readonly kind: 'stage' | 'lifecycle';
  readonly label: string;
  /** Terminal pour une action MANUELLE (system peut encore écrire). */
  readonly terminal: boolean;
  /** `true` = aucune transition manuelle entrante n'est proposée. */
  readonly systemOnlyEntry: boolean;
  /** `true` = état orthogonal à l'étape (archivage). */
  readonly orthogonal: boolean;
}

export interface ContactEventManifest {
  readonly id: ContactEvent;
  readonly label: string;
}

export interface ContactTransitionManifest {
  readonly event: ContactEvent;
  readonly from: ContactStage;
  readonly to: ContactStage;
  readonly label: string;
  readonly guard: ContactGuard;
  readonly systemOnly: boolean;
  readonly effects: readonly ContactEffect[];
  readonly audit: ContactAuditSpec;
}

export interface ContactMachineManifest {
  readonly version: 1;
  readonly entity: 'contact';
  readonly initial: 'identifie';
  readonly stages: readonly ContactStage[];
  readonly openStages: readonly ContactStage[];
  readonly terminalStates: readonly TerminalContactStage[];
  readonly lifecycleStates: readonly ContactLifecycleState[];
  readonly states: readonly ContactStateManifest[];
  readonly events: readonly ContactEventManifest[];
  readonly transitions: readonly ContactTransitionManifest[];
  readonly manualTargets: Readonly<Record<ContactStage, readonly ContactStage[]>>;
}

function buildManualTargets(): Record<ContactStage, ContactStage[]> {
  const targets = Object.fromEntries(
    CONTACT_STAGES.map((stage) => [stage, [] as ContactStage[]]),
  ) as Record<ContactStage, ContactStage[]>;

  for (const transition of CONTACT_TRANSITIONS) {
    if (transition.systemOnly) continue;
    targets[transition.from].push(transition.to);
  }
  return targets;
}

export const CONTACT_MACHINE_MANIFEST: ContactMachineManifest = {
  version: 1,
  entity: 'contact',
  initial: 'identifie',
  stages: [...CONTACT_STAGES],
  openStages: [...OPEN_CONTACT_STAGES],
  terminalStates: [...TERMINAL_CONTACT_STAGES],
  lifecycleStates: [...CONTACT_LIFECYCLE_STATES],
  states: CONTACT_STATES.map((id) => {
    const stage = (CONTACT_STAGES as readonly string[]).includes(id);
    const lifecycle = id as ContactLifecycleState;
    return {
      id,
      kind: stage ? 'stage' : 'lifecycle',
      label: stage
        ? CONTACT_STAGE_LABELS[id as ContactStage]
        : CONTACT_LIFECYCLE_LABELS[lifecycle],
      terminal: stage
        ? (TERMINAL_CONTACT_STAGES as readonly string[]).includes(id)
        : lifecycle !== 'archived',
      systemOnlyEntry: stage
        ? (TERMINAL_CONTACT_STAGES as readonly string[]).includes(id)
        : lifecycle !== 'archived',
      orthogonal: lifecycle === 'archived',
    };
  }),
  events: CONTACT_EVENTS.map((id) => ({ id, label: CONTACT_EVENT_LABELS[id] })),
  transitions: CONTACT_TRANSITIONS.map((transition) => ({ ...transition })),
  manualTargets: buildManualTargets(),
};

/* ------------------------------------------------------------------------- *
 * LECTURES PURES
 * ------------------------------------------------------------------------- */

export function isContactStage(value: unknown): value is ContactStage {
  return typeof value === 'string' && (CONTACT_STAGES as readonly string[]).includes(value);
}

export function isTerminalContactStage(value: unknown): value is TerminalContactStage {
  return typeof value === 'string' && (TERMINAL_CONTACT_STAGES as readonly string[]).includes(value);
}

export function isOpenContactStage(value: unknown): value is (typeof OPEN_CONTACT_STAGES)[number] {
  return typeof value === 'string' && (OPEN_CONTACT_STAGES as readonly string[]).includes(value);
}

export function isContactLifecycleState(value: unknown): value is ContactLifecycleState {
  return typeof value === 'string' && (CONTACT_LIFECYCLE_STATES as readonly string[]).includes(value);
}

export function isContactState(value: unknown): value is ContactState {
  return isContactStage(value) || isContactLifecycleState(value);
}

/**
 * Normalise une étape lue en base. `NULL` est une étape historique valide :
 * la colonne a un défaut mais d'anciennes lignes peuvent être vides, et tout
 * le reste du code les lit comme `identifie`. Une valeur inconnue reste
 * inconnue (`null`) : l'exécuteur la refuse au lieu de l'inventer.
 */
export function normalizeContactStage(value: unknown): ContactStage | null {
  if (value === null || value === undefined || value === '') return 'identifie';
  return isContactStage(value) ? value : null;
}

/** Libellé d'une étape, y compris pour une valeur héritée inconnue. */
export function contactStageLabel(value: string | null | undefined): string {
  if (value === null || value === undefined || value === '') return CONTACT_STAGE_LABELS.identifie;
  return isContactStage(value) ? CONTACT_STAGE_LABELS[value] : String(value);
}

/** Libellé d'un état complet (étape ou cycle de vie). */
export function contactStateLabel(value: string | null | undefined): string {
  if (isContactLifecycleState(value)) return CONTACT_LIFECYCLE_LABELS[value];
  return contactStageLabel(value);
}

export function contactEventLabel(value: ContactEvent): string {
  return CONTACT_EVENT_LABELS[value];
}

/** Transition exacte, ou `null` si elle n'est pas déclarée. */
export function findContactTransition(
  from: ContactStage,
  to: ContactStage,
): ContactTransitionDefinition | null {
  return CONTACT_TRANSITIONS.find(
    (transition) => transition.from === from && transition.to === to,
  ) ?? null;
}

export interface ContactTargetOptions {
  /** Inclure les transitions réservées au système (vente). */
  readonly system?: boolean;
  readonly merged?: boolean;
  readonly anonymized?: boolean;
}

/**
 * Cibles autorisées depuis une étape. Un prospect fusionné/anonymisé n'en a
 * aucune. Une étape terminale n'en a aucune en mode manuel ; en mode système,
 * les deux étapes finales restent atteignables (compatibilité machine vente).
 */
export function allowedContactTargets(
  from: string | null | undefined,
  options: ContactTargetOptions = {},
): ContactStage[] {
  if (options.merged || options.anonymized) return [];
  const normalized = normalizeContactStage(from);
  if (!normalized) return [];

  return CONTACT_TRANSITIONS.filter(
    (transition) =>
      transition.from === normalized
      && (options.system === true || !transition.systemOnly),
  ).map((transition) => transition.to);
}

/** Compatibilité avec les imports historiques (`allowedContactTargets`). */
export const manualContactTargets = (from: string | null | undefined): ContactStage[] =>
  allowedContactTargets(from);
