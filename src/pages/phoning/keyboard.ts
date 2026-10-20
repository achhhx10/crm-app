/**
 * RACCOURCIS CLAVIER DU POSTE D'APPEL — logique pure, testable sans DOM.
 *
 * L'agent garde les mains sur le clavier pendant l'appel. Les règles sont donc
 * volontairement étroites :
 *   - `1`–`8` ne choisissent une disposition QUE pendant le compte rendu ;
 *   - `S` / `R` ne touchent à la file QUE lorsqu'aucun appel n'est en cours ;
 *   - `Échap` ferme le panneau ouvert, jamais un appel.
 *
 * Une frappe dans un champ de saisie est TOUJOURS ignorée : sans cette garde,
 * taper « 3 » dans une note changerait la disposition sous les yeux de l'agent.
 */

import { DISPOSITIONS, type DispositionMeta } from './dispositions';

export type CockpitPhase =
  | 'loading'
  | 'empty'
  | 'lead'
  | 'dialing'
  | 'in_call'
  | 'wrap_up'
  | 'submitting';

export type CockpitAction =
  | { type: 'disposition'; index: number; disposition: DispositionMeta }
  | { type: 'skip' }
  | { type: 'release' }
  | { type: 'close' };

/** Forme minimale d'un `EventTarget`, pour ne pas dépendre du DOM en test. */
export interface KeyTargetLike {
  tagName?: string | null;
  isContentEditable?: boolean | null;
}

export interface ShortcutInput {
  key: string;
  target?: KeyTargetLike | null;
  phase: CockpitPhase;
  /** Un appui maintenu ne doit pas enchaîner les sauts de fiche. */
  repeat?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
}

/** Un champ éditable absorbe les raccourcis (inputs, textarea, select, contenteditable). */
export function isTypingTarget(target: KeyTargetLike | null | undefined): boolean {
  if (!target) return false;
  if (target.isContentEditable) return true;
  const tag = (target.tagName || '').toUpperCase();
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
}

/**
 * Traduit une frappe en action du poste, ou `null` si elle ne concerne pas le
 * cockpit (ou si elle arrive dans un champ de saisie).
 */
export function resolveShortcut(input: ShortcutInput): CockpitAction | null {
  const { key, phase, target, repeat, ctrlKey, metaKey, altKey } = input;

  if (isTypingTarget(target)) return null;
  if (repeat) return null;
  // Les raccourcis d'un navigateur (Ctrl+S, Cmd+R…) restent au navigateur.
  if (ctrlKey || metaKey || altKey) return null;
  if (phase === 'loading' || phase === 'empty' || phase === 'submitting') return null;

  if (phase === 'wrap_up') {
    const index = Number(key) - 1;
    if (Number.isInteger(index) && index >= 0 && index < DISPOSITIONS.length) {
      return { type: 'disposition', index, disposition: DISPOSITIONS[index] };
    }
  }

  if (key === 'Escape') {
    // Fermer un panneau est toujours sûr ; aucun appel n'est annulé ici.
    return { type: 'close' };
  }

  if (phase === 'lead') {
    if (key === 's' || key === 'S') return { type: 'skip' };
    if (key === 'r' || key === 'R') return { type: 'release' };
  }

  return null;
}
