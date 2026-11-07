import { CALL_RESULTS, SITE_STATUSES, STAGES } from './utils';

/**
 * Glossaire UX — source unique du vocabulaire métier affiché aux agents.
 *
 * L'agent manipule des PROSPECTS, des VENTES et des ÉTAPES. Les codes de
 * l'API (`rdv_programme`, `pas_decroche`, `en_cours`…) restent inchangés :
 * seuls les libellés visibles passent par ce module. Aucun jargon interne
 * (DNC, claim, pipeline, stage, KPI, SLA, N1, MFA, cockpit, digest, pool) ne
 * doit être rendu tel quel dans un libellé primaire.
 */

/* ------------------------------------------------------------------ *
 * Termes métier
 * ------------------------------------------------------------------ */

export const PROSPECT = 'Prospect' as const;
export const VENTE = 'Vente' as const;
export const ÉTAPE = 'Étape' as const;
export const NE_PAS_APPELER = 'Ne pas appeler' as const;
export const FICHE_EN_COURS = 'Fiche en cours' as const;
export const A_ATTRIBUER = 'À attribuer' as const;
export const MES_PROSPECTS = 'Mes prospects' as const;
export const MES_VENTES = 'Mes ventes' as const;
export const POSTE_APPEL = 'Poste d’appel' as const;
export const RESULTAT_APPEL = 'Résultat de l’appel' as const;
export const FIN_APPEL = 'Fin d’appel' as const;
export const FORMATION_INITIALE = 'Formation initiale' as const;
export const LEÇON = 'Leçon' as const;
export const EXERCICE = 'Exercice' as const;
export const MISE_EN_SITUATION = 'Mise en situation' as const;
export const DOUBLE_AUTHENTIFICATION = 'Double authentification' as const;
export const RESUME_DU_JOUR = 'Résumé du jour' as const;

/* ------------------------------------------------------------------ *
 * Tables de correspondance code API → libellé
 * ------------------------------------------------------------------ */

/**
 * Les étapes et résultats d'appel vivent déjà dans `lib/utils` : on les
 * ré-exporte pour que ce module reste le point d'entrée du vocabulaire,
 * sans en recopier les valeurs.
 */
export { CALL_RESULTS, SITE_STATUSES, STAGES } from './utils';

/** Statuts d'une vente (table `deals.status`). */
export const SALE_STATUSES: Record<string, string> = {
  en_cours: 'En cours',
  signe: 'Signé',
  perdu: 'Perdu',
};

/** Motifs d'une demande envoyée à l'admin (`reasonCode`). */
export const REQUEST_REASON_LABELS: Record<string, string> = {
  lead_fraude: 'Prospect douteux / fraude',
  recherche_technique: 'Recherche technique',
  refus_appel: 'Refus d’être appelé',
  autre: 'Autre',
};

/** Statut d'une demande à l'admin. */
export const REQUEST_STATUS_LABELS: Record<string, string> = {
  open: 'En attente',
  answered: 'Répondue',
  closed: 'Clôturée',
};

/** Canal d'un rendez-vous. */
export const MEETING_MODE_LABELS: Record<string, string> = {
  visite: 'Visite',
  visio: 'Visio',
  telephone: 'Téléphone',
};

/** Statut d'un rendez-vous. */
export const MEETING_STATUS_LABELS: Record<string, string> = {
  planifie: 'Planifié',
  honore: 'Honoré',
  annule: 'Annulé',
  manque: 'Raté',
};

/** Motifs d'opt-out (ne plus appeler). */
export const DNC_REASON_LABELS: Record<string, string> = {
  refus_appel: 'Refus d’être rappelé',
  interesse: 'Intéressé, mais pas maintenant',
  mauvais_numero: 'Mauvais numéro',
  anonymisation: 'Anonymisation',
  autre: 'Autre',
};

/* ------------------------------------------------------------------ *
 * Helpers
 * ------------------------------------------------------------------ */

/**
 * Transforme un code brut inconnu en libellé lisible : `site_vetuste` →
 * « Site vetuste ». Les codes connus passent toujours par une table dédiée,
 * jamais par ce repli.
 */
function humanizeCode(code: string): string {
  const cleaned = code.replace(/[_-]+/g, ' ').trim();
  if (!cleaned) return code;
  return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
}

function labelFrom(map: Record<string, string>, code: string | null | undefined, fallback = '—'): string {
  if (!code) return fallback;
  return map[code] ?? humanizeCode(code);
}

/** Libellé d'une étape de prospection (`identifie`, `rdv_programme`…). */
export function stageLabel(stage: string | null | undefined): string {
  const key = stage || 'identifie';
  return STAGES[key]?.label ?? humanizeCode(key);
}

/** Couleur de l'étape — même source que `stageLabel`, pour ne pas diverger. */
export function stageColor(stage: string | null | undefined): string {
  return STAGES[stage || 'identifie']?.color ?? STAGES.identifie.color;
}

/** Libellé d'un statut de vente (`en_cours`, `signe`, `perdu`). */
export function saleStatusLabel(status: string | null | undefined): string {
  if (!status) return '—';
  return SALE_STATUSES[status] ?? `${VENTE} — ${humanizeCode(status)}`;
}

/** Libellé de l'état d'un site (`pas_de_site`, `site_vetuste`…). */
export function siteStatusLabel(status: string | null | undefined): string {
  return labelFrom(SITE_STATUSES, status, 'Non renseigné');
}

/** Libellé d'un résultat d'appel (`rdv_obtenu`, `pas_decroche`…). */
export function callResultLabel(result: string | null | undefined): string {
  return labelFrom(CALL_RESULTS, result);
}

/** Libellé d'un motif de demande à l'admin. */
export function reasonLabel(code: string | null | undefined): string {
  return labelFrom(REQUEST_REASON_LABELS, code);
}

/** Libellé du statut d'une demande à l'admin (`open`, `answered`, `closed`). */
export function requestStatusLabel(status: string | null | undefined): string {
  return labelFrom(REQUEST_STATUS_LABELS, status);
}

/** Libellé du canal d'un rendez-vous. */
export function meetingModeLabel(mode: string | null | undefined): string {
  return labelFrom(MEETING_MODE_LABELS, mode);
}

/** Libellé du statut d'un rendez-vous. */
export function meetingStatusLabel(status: string | null | undefined): string {
  return labelFrom(MEETING_STATUS_LABELS, status);
}

/** Libellé du motif d'opt-out (ne plus appeler). */
export function dncReasonLabel(reason: string | null | undefined): string {
  return labelFrom(DNC_REASON_LABELS, reason, NE_PAS_APPELER);
}
