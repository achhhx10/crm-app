import { describe, expect, it } from 'vitest';
import {
  isTypingTarget,
  resolveShortcut,
  type CockpitPhase,
  type KeyTargetLike,
} from '../../src/pages/phoning/keyboard';
import { DISPOSITIONS } from '../../src/pages/phoning/dispositions';

const phase = (value: CockpitPhase) => value;

function press(key: string, current: CockpitPhase, target?: KeyTargetLike) {
  return resolveShortcut({ key, phase: current, target });
}

describe('raccourcis du poste d’appel', () => {
  it('mappe 1 à 8 sur les dispositions pendant le compte rendu', () => {
    for (let index = 0; index < DISPOSITIONS.length; index += 1) {
      const action = press(String(index + 1), phase('wrap_up'));
      expect(action).toEqual({
        type: 'disposition',
        index,
        disposition: DISPOSITIONS[index],
      });
    }
  });

  it('ignore les chiffres hors compte rendu', () => {
    for (const current of ['lead', 'dialing', 'in_call', 'empty', 'loading'] as CockpitPhase[]) {
      expect(press('1', current)).toBeNull();
      expect(press('8', current)).toBeNull();
    }
  });

  it('ignore 0, 9 et les chiffres avec modificateur', () => {
    expect(press('0', phase('wrap_up'))).toBeNull();
    expect(press('9', phase('wrap_up'))).toBeNull();
    expect(resolveShortcut({ key: '3', phase: 'wrap_up', ctrlKey: true })).toBeNull();
    expect(resolveShortcut({ key: '3', phase: 'wrap_up', metaKey: true })).toBeNull();
    expect(resolveShortcut({ key: '3', phase: 'wrap_up', altKey: true })).toBeNull();
  });

  it('mappe S et R seulement quand une fiche attend, sans appel en cours', () => {
    expect(press('s', phase('lead'))).toEqual({ type: 'skip' });
    expect(press('S', phase('lead'))).toEqual({ type: 'skip' });
    expect(press('ArrowRight', phase('lead'))).toEqual({ type: 'skip' });
    expect(press('ArrowLeft', phase('lead'))).toEqual({ type: 'previous' });
    expect(press('r', phase('lead'))).toEqual({ type: 'release' });
    expect(press('R', phase('lead'))).toEqual({ type: 'release' });

    expect(press('s', phase('dialing'))).toBeNull();
    expect(press('r', phase('in_call'))).toBeNull();
    expect(press('s', phase('wrap_up'))).toBeNull();
    expect(press('r', phase('empty'))).toBeNull();
  });

  it('ferme les panneaux avec Échap, sans toucher à un appel', () => {
    expect(press('Escape', phase('lead'))).toEqual({ type: 'close' });
    expect(press('Escape', phase('in_call'))).toEqual({ type: 'close' });
    expect(press('Escape', phase('wrap_up'))).toEqual({ type: 'close' });
    expect(press('Escape', phase('dialing'))).toEqual({ type: 'close' });
  });

  it('ignore Échap pendant le chargement ou l’enregistrement', () => {
    expect(press('Escape', phase('loading'))).toBeNull();
    expect(press('Escape', phase('submitting'))).toBeNull();
  });

  it('ignore TOUTES les frappes dans un champ de saisie', () => {
    const targets: KeyTargetLike[] = [
      { tagName: 'INPUT' },
      { tagName: 'input' },
      { tagName: 'TEXTAREA' },
      { tagName: 'SELECT' },
      { tagName: 'DIV', isContentEditable: true },
    ];

    for (const target of targets) {
      expect(isTypingTarget(target)).toBe(true);
      expect(press('1', phase('wrap_up'), target)).toBeNull();
      expect(press('s', phase('lead'), target)).toBeNull();
      expect(press('Escape', phase('wrap_up'), target)).toBeNull();
    }
  });

  it('laisse les boutons et le corps de page actifs', () => {
    expect(isTypingTarget({ tagName: 'BUTTON' })).toBe(false);
    expect(isTypingTarget({ tagName: 'BODY' })).toBe(false);
    expect(isTypingTarget(null)).toBe(false);
    expect(press('1', phase('wrap_up'), { tagName: 'BUTTON' })?.type).toBe('disposition');
  });

  it('ignore un appui maintenu (répétition clavier)', () => {
    expect(
      resolveShortcut({ key: 's', phase: 'lead', repeat: true }),
    ).toBeNull();
    expect(
      resolveShortcut({ key: '1', phase: 'wrap_up', repeat: true }),
    ).toBeNull();
  });

  it('mappe A, D, T et Entrée sur le cycle d’appel', () => {
    expect(press('a', phase('lead'))).toEqual({ type: 'call' });
    expect(press('A', phase('lead'))).toEqual({ type: 'call' });

    expect(press('d', phase('dialing'))).toEqual({ type: 'connect' });
    expect(press('D', phase('dialing'))).toEqual({ type: 'connect' });

    expect(press('t', phase('dialing'))).toEqual({ type: 'wrap_up' });
    expect(press('T', phase('in_call'))).toEqual({ type: 'wrap_up' });

    expect(press('Enter', phase('wrap_up'))).toEqual({ type: 'save' });
  });

  it('ne déclenche une action que dans sa phase', () => {
    expect(press('a', phase('dialing'))).toBeNull();
    expect(press('a', phase('in_call'))).toBeNull();
    expect(press('a', phase('wrap_up'))).toBeNull();
    expect(press('d', phase('lead'))).toBeNull();
    expect(press('d', phase('in_call'))).toBeNull();
    expect(press('t', phase('lead'))).toBeNull();
    expect(press('Enter', phase('lead'))).toBeNull();
    expect(press('Enter', phase('in_call'))).toBeNull();
  });

  it('ignore les touches sans signification', () => {
    expect(press('x', phase('lead'))).toBeNull();
    expect(press(' ', phase('lead'))).toBeNull();
    expect(press('ArrowDown', phase('in_call'))).toBeNull();
  });
});
