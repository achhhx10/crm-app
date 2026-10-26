/**
 * SÉLECTION CONTEXTUELLE DES SCRIPTS — fonctions pures.
 *
 * Le poste d'appel charge les scripts actifs de la langue du prospect, puis
 * choisit *localement* lequel afficher. Toute la décision vit ici : le
 * composant `ScriptPanel` ne fait que rendre le résultat, ce qui permet de
 * tester les règles (stade, priorité d'objection, langue) sans DOM ni réseau.
 *
 * Règles :
 * - ouverture (`appel`) : stade NULL (tous) ou égal au stade du prospect,
 *   triée par `position`, la première gagne ;
 * - objections : l'objection en cours de saisie passe devant, puis `position`,
 *   plafonnées à 3 ;
 * - relance (`relance`) : seulement si une suite commerciale existe déjà ;
 * - RDV (`rdv`) : seulement si la disposition est `rdv_obtenu` ou `interesse`.
 *
 * Aucun repli sur le contenu codé en dur ici : si la sélection est vide, le
 * panneau garde son fallback historique. Cette séparation évite d'afficher
 * deux fois le même bloc.
 */

import type { AgentCallContact } from '../../lib/api';

/** Forme minimale d'un script, compatible avec la ligne API et le fallback. */
export interface SelectableScript {
  id: number | string;
  language: string;
  kind: string;
  title: string;
  body: string;
  position: number;
  stage?: string | null;
  objection?: string | null;
  /** `undefined` compte comme actif : les données de test l'omettent souvent. */
  active?: boolean | number | null;
}

export interface ScriptContactContext {
  businessName?: string | null;
  city?: string | null;
  activity?: string | null;
  stage?: string | null;
  language?: string | null;
  nextStepAt?: string | null;
}

export interface ScriptDraftContext {
  objection?: string | null;
  disposition?: string | null;
  nextStep?: string | null;
  nextStepAt?: string | null;
}

export interface ScriptSelection {
  /** Langue retenue après repli éventuel. */
  language: string;
  /** true quand la langue demandée n'avait aucun script et que `fr` a servi. */
  languageFallback: boolean;
  opener: SelectableScript | null;
  objections: SelectableScript[];
  relance: SelectableScript | null;
  rdv: SelectableScript | null;
}

/** Trois objections maximum : au-delà, l'agent ne lit plus, il scrolle. */
export const MAX_CONTEXTUAL_OBJECTIONS = 3;

export const DEFAULT_SCRIPT_LANGUAGE = 'fr';

/** Dispositions qui justifient d'afficher le script de prise de RDV. */
export const RDV_DISPOSITIONS: readonly string[] = ['rdv_obtenu', 'interesse'];

function normalizeLanguage(language: string | null | undefined): string {
  return (language ?? '').trim().toLowerCase() || DEFAULT_SCRIPT_LANGUAGE;
}

function isActive(script: SelectableScript): boolean {
  return script.active !== false && script.active !== 0;
}

/** Ordre déterministe : `position`, puis `id` pour départager. */
function byPosition(a: SelectableScript, b: SelectableScript): number {
  const positionDelta = Number(a.position ?? 0) - Number(b.position ?? 0);
  if (positionDelta !== 0) return positionDelta;
  const aId = typeof a.id === 'number' ? a.id : Number.MAX_SAFE_INTEGER;
  const bId = typeof b.id === 'number' ? b.id : Number.MAX_SAFE_INTEGER;
  return aId - bId;
}

/**
 * Un script d'ouverture est valable si son stade est NULL (tous les stades),
 * vide, ou exactement celui du prospect. Un script tagué sur un autre stade ne
 * doit jamais apparaître : c'est la promesse « contextualisé ».
 */
export function matchesStage(script: SelectableScript, stage: string | null | undefined): boolean {
  const target = (script.stage ?? '').trim();
  if (!target) return true;
  return target === (stage ?? '').trim();
}

/** Une suite commerciale existe-t-elle (déjà planifiée ou en cours de saisie) ? */
export function hasNextStep(contact: ScriptContactContext, draft: ScriptDraftContext): boolean {
  return Boolean(
    (contact.nextStepAt ?? '').trim() ||
      (draft.nextStep ?? '').trim() ||
      (draft.nextStepAt ?? '').trim(),
  );
}

/** La disposition courante justifie-t-elle le script de RDV ? */
export function wantsRdvScript(disposition: string | null | undefined): boolean {
  return disposition !== null && disposition !== undefined && RDV_DISPOSITIONS.includes(disposition);
}

/**
 * Sélectionne le jeu de scripts à afficher.
 *
 * `language` est la langue demandée (celle du prospect). À défaut, la langue
 * du contact, puis `fr`. Si la langue demandée n'a AUCUN script actif, on
 * retombe sur `fr` — un prospect germanophone ne doit pas se retrouver sans
 * ouverture parce que le référentiel allemand est vide.
 */
export function selectScripts(
  scripts: SelectableScript[],
  contact: ScriptContactContext = {},
  draft: ScriptDraftContext = {},
  language?: string | null,
): ScriptSelection {
  const requested = normalizeLanguage(language ?? contact.language);
  const active = scripts.filter(isActive);

  let pool = active.filter((script) => normalizeLanguage(script.language) === requested);
  let languageFallback = false;
  if (pool.length === 0 && requested !== DEFAULT_SCRIPT_LANGUAGE) {
    pool = active.filter((script) => normalizeLanguage(script.language) === DEFAULT_SCRIPT_LANGUAGE);
    languageFallback = pool.length > 0;
  }

  const opener = pool
    .filter((script) => script.kind === 'appel' && matchesStage(script, contact.stage))
    .sort(byPosition)[0] ?? null;

  const currentObjection = (draft.objection ?? '').trim();
  const objections = pool
    .filter((script) => script.kind === 'objection')
    .sort((a, b) => {
      // L'objection sélectionnée dans le compte rendu passe devant toutes les
      // autres, quelle que soit sa position éditoriale.
      const aRank = currentObjection && (a.objection ?? '') === currentObjection ? 0 : 1;
      const bRank = currentObjection && (b.objection ?? '') === currentObjection ? 0 : 1;
      if (aRank !== bRank) return aRank - bRank;
      return byPosition(a, b);
    })
    .slice(0, MAX_CONTEXTUAL_OBJECTIONS);

  const relance = hasNextStep(contact, draft)
    ? pool.filter((script) => script.kind === 'relance').sort(byPosition)[0] ?? null
    : null;

  const rdv = wantsRdvScript(draft.disposition)
    ? pool.filter((script) => script.kind === 'rdv').sort(byPosition)[0] ?? null
    : null;

  return {
    language: languageFallback ? DEFAULT_SCRIPT_LANGUAGE : requested,
    languageFallback,
    opener,
    objections,
    relance,
    rdv,
  };
}

/** Contexte de rendu des placeholders. */
export interface ScriptRenderContext {
  contact?: ScriptContactContext | null;
  /** Nom de l'agent connecté (`useAuth().user.name`). */
  userName?: string | null;
}

/**
 * Remplace les placeholders d'un corps de script.
 *
 * Les valeurs manquantes reçoivent un libellé neutre : un texte affiché avec
 * `{ville}` en clair donne l'impression d'un bug et casse la lecture à voix
 * haute. `{agence}` est couvert au passage parce que les seeds historiques
 * l'utilisent.
 */
export function renderScriptBody(body: string, context: ScriptRenderContext = {}): string {
  const contact = context.contact ?? {};
  const values: Record<string, string> = {
    entreprise: contact.businessName?.trim() || 'votre entreprise',
    ville: contact.city?.trim() || 'votre ville',
    activite: contact.activity?.trim() || 'votre activité',
    'votre nom': context.userName?.trim() || 'votre interlocuteur',
    agence: 'notre agence',
  };

  return body.replace(/\{(entreprise|ville|activite|votre nom|agence)\}/gi, (match, key: string) => {
    return values[key.toLowerCase()] ?? match;
  });
}

/** Placeholders couverts, exposés pour l'aide de l'écran admin. */
export const SCRIPT_PLACEHOLDERS = ['{entreprise}', '{ville}', '{activite}', '{votre nom}'] as const;

/** Contexte de prévisualisation neutre pour l'écran d'administration. */
export function previewContact(overrides: Partial<AgentCallContact> = {}): AgentCallContact {
  return {
    id: 0,
    businessName: 'Boulangerie Dupont',
    contactName: null,
    phone: null,
    email: null,
    city: 'Lausanne',
    activity: 'boulangerie',
    googleRating: null,
    googleReviews: null,
    hasSite: null,
    siteUrl: null,
    siteStatus: null,
    stage: 'contacte',
    language: 'fr',
    notes: null,
    assignedTo: null,
    lastCallAt: null,
    nextStepAt: null,
    dnc: null,
    ...overrides,
  };
}
