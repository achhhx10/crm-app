/**
 * DISPOSITIONS D'APPEL — miroir EXACT de la taxonomie serveur P1.2.
 *
 * Cette liste est fermée : le serveur refuse toute valeur hors des huit
 * ci-dessous (`CALL_DISPOSITIONS`, CHECK PostgreSQL). L'interface ne peut donc
 * pas inventer un bouton « Autre » : un tel bouton produirait un 400 après que
 * l'agent a déjà raccroché.
 *
 * Les règles de suite commerciale sont dupliquées ici UNIQUEMENT pour bloquer
 * avant l'envoi et afficher un message utile. Le serveur revalide : ce module
 * n'est jamais la garantie de dernier ressort.
 */

import type { CallDisposition } from '../../lib/api';

export interface DispositionMeta {
  key: CallDisposition;
  /** Raccourci clavier affiché, 1-indexé dans l'ordre du panneau. */
  shortcut: string;
  label: string;
  description: string;
  /** Ton visuel : positif, négatif, neutre ou rappel. */
  tone: 'neutral' | 'negative' | 'positive' | 'callback';
  /** Une suite commerciale textuelle est obligatoire. */
  requiresNextStep: boolean;
  /** Une date de rappel est obligatoire (en plus de la suite). */
  requiresNextStepAt: boolean;
}

export const DISPOSITIONS: DispositionMeta[] = [
  {
    key: 'pas_decroche',
    shortcut: '1',
    label: 'Pas décroché',
    description: 'Personne au bout du fil.',
    tone: 'neutral',
    requiresNextStep: false,
    requiresNextStepAt: false,
  },
  {
    key: 'messagerie',
    shortcut: '2',
    label: 'Messagerie',
    description: 'Répondeur ou boîte vocale.',
    tone: 'neutral',
    requiresNextStep: false,
    requiresNextStepAt: false,
  },
  {
    key: 'pas_interesse',
    shortcut: '3',
    label: 'Pas intéressé',
    description: 'Refus commercial clair.',
    tone: 'negative',
    requiresNextStep: false,
    requiresNextStepAt: false,
  },
  {
    key: 'interesse',
    shortcut: '4',
    label: 'Intéressé',
    description: 'À travailler, suite à définir.',
    tone: 'positive',
    requiresNextStep: true,
    requiresNextStepAt: false,
  },
  {
    key: 'rdv_obtenu',
    shortcut: '5',
    label: 'RDV obtenu',
    description: 'Rendez-vous accepté.',
    tone: 'positive',
    requiresNextStep: true,
    requiresNextStepAt: false,
  },
  {
    key: 'refus',
    shortcut: '6',
    label: 'Refus',
    description: 'Opposition explicite, ne plus rappeler.',
    tone: 'negative',
    requiresNextStep: false,
    requiresNextStepAt: false,
  },
  {
    key: 'a_rappeler',
    shortcut: '7',
    label: 'À rappeler',
    description: 'Promesse de rappel à une date précise.',
    tone: 'callback',
    requiresNextStep: true,
    requiresNextStepAt: true,
  },
  {
    key: 'numero_invalide',
    shortcut: '8',
    label: 'Numéro invalide',
    description: 'Le numéro ne peut pas aboutir.',
    tone: 'neutral',
    requiresNextStep: false,
    requiresNextStepAt: false,
  },
];

/** Dispositions positives qui exigent une suite écrite (contrat P1.2). */
export const NEXT_STEP_REQUIRED: readonly CallDisposition[] = ['interesse', 'rdv_obtenu', 'a_rappeler'];

/** Seule `a_rappeler` exige en plus une date (contrat P1.2). */
export const NEXT_STEP_AT_REQUIRED: readonly CallDisposition[] = ['a_rappeler'];

export function dispositionMeta(key: string | null | undefined): DispositionMeta | undefined {
  return DISPOSITIONS.find((item) => item.key === key);
}

export function isCallDisposition(value: unknown): value is CallDisposition {
  return typeof value === 'string' && DISPOSITIONS.some((item) => item.key === value);
}

export function requiresNextStep(value: string | null | undefined): boolean {
  return isCallDisposition(value) && NEXT_STEP_REQUIRED.includes(value);
}

export function requiresNextStepAt(value: string | null | undefined): boolean {
  return isCallDisposition(value) && NEXT_STEP_AT_REQUIRED.includes(value);
}

/** Brouillon du panneau de compte rendu. */
export interface DispositionDraft {
  disposition: CallDisposition | '';
  notes: string;
  objection: string;
  nextStep: string;
  /** `YYYY-MM-DD` ou ISO. */
  nextStepAt: string;
}

export const EMPTY_DRAFT: DispositionDraft = {
  disposition: '',
  notes: '',
  objection: '',
  nextStep: '',
  nextStepAt: '',
};

export interface DraftErrors {
  disposition?: string;
  nextStep?: string;
  nextStepAt?: string;
}

export interface DraftValidation {
  ok: boolean;
  errors: DraftErrors;
}

/**
 * Valide AVANT l'appel réseau.
 *
 * Sans ce garde-fou, un `rdv_obtenu` sans suite partait au serveur et revenait
 * en 400 après que l'agent avait déjà enchaîné — la fiche restait bloquée en
 * `wrap_up` et le prospect ne recevait jamais sa relance.
 */
export function validateDispositionDraft(draft: DispositionDraft): DraftValidation {
  const errors: DraftErrors = {};

  if (!isCallDisposition(draft.disposition)) {
    errors.disposition = 'Choisissez une disposition avant d’enregistrer.';
  }

  if (requiresNextStep(draft.disposition) && !draft.nextStep.trim()) {
    errors.nextStep = 'La prochaine action est obligatoire pour ce résultat.';
  }

  if (requiresNextStepAt(draft.disposition) && !draft.nextStepAt.trim()) {
    errors.nextStepAt = 'La date de rappel est obligatoire pour « À rappeler ».';
  }

  if (draft.nextStepAt.trim() && !isValidDateInput(draft.nextStepAt.trim())) {
    errors.nextStepAt = 'Date invalide (attendu : AAAA-MM-JJ).';
  }

  return { ok: Object.keys(errors).length === 0, errors };
}

/** `YYYY-MM-DD` valide, ou ISO avec offset accepté par le serveur. */
export function isValidDateInput(value: string): boolean {
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const date = new Date(`${value}T12:00:00`);
    return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
  }
  return Number.isFinite(Date.parse(value));
}

/**
 * Corps exact de `POST /api/calls/sessions/:id/end`.
 *
 * `duration` et `durationSeconds` sont volontairement ABSENTS : le serveur
 * calcule la durée. Les champs vides deviennent `null`, jamais `''` — une
 * chaîne vide passerait la validation zod mais écrirait une suite fantôme.
 */
export function toEndPayload(draft: DispositionDraft) {
  if (!isCallDisposition(draft.disposition)) {
    throw new Error('Disposition invalide');
  }
  return {
    disposition: draft.disposition,
    notes: draft.notes.trim() ? draft.notes.trim() : null,
    objection: draft.objection.trim() ? draft.objection.trim() : null,
    nextStep: draft.nextStep.trim() ? draft.nextStep.trim() : null,
    nextStepAt: draft.nextStepAt.trim() ? draft.nextStepAt.trim() : null,
  };
}

/** Suggestion de suite commerciale, sans jamais écraser une saisie. */
export function defaultNextStepFor(disposition: string | null | undefined): string {
  switch (disposition) {
    case 'interesse':
      return 'Envoyer une proposition commerciale';
    case 'rdv_obtenu':
      return 'Préparer le rendez-vous';
    case 'a_rappeler':
      return 'Rappeler le prospect';
    default:
      return '';
  }
}

/** Date locale `YYYY-MM-DD`, décalée de `days` jours (sans passer par UTC). */
export function localDateInput(days = 0, now: Date = new Date()): string {
  const date = new Date(now.getFullYear(), now.getMonth(), now.getDate() + days);
  const yyyy = date.getFullYear();
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

/** Format lisible d'une date de rappel, sans dépendre du fuseau du serveur. */
export function formatNextStepDate(value: string | null | undefined): string {
  if (!value) return '—';
  const anchor = /^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T12:00:00` : value;
  const date = new Date(anchor);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleDateString('fr-FR', { day: '2-digit', month: '2-digit', year: 'numeric' });
}
