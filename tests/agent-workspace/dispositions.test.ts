import { describe, expect, it } from 'vitest';
import {
  DISPOSITIONS,
  EMPTY_DRAFT,
  defaultNextStepFor,
  formatNextStepDate,
  isCallDisposition,
  isValidDateInput,
  localDateInput,
  requiresNextStep,
  requiresNextStepAt,
  toEndPayload,
  validateDispositionDraft,
  type DispositionDraft,
} from '../../src/pages/phoning/dispositions';

const draft = (overrides: Partial<DispositionDraft> = {}): DispositionDraft => ({
  ...EMPTY_DRAFT,
  ...overrides,
});

describe('taxonomie des dispositions', () => {
  it('expose exactement les huit valeurs du contrat serveur', () => {
    expect(DISPOSITIONS.map((item) => item.key)).toEqual([
      'pas_decroche',
      'messagerie',
      'pas_interesse',
      'interesse',
      'rdv_obtenu',
      'refus',
      'a_rappeler',
      'numero_invalide',
    ]);
  });

  it('associe les raccourcis 1 à 8 dans l’ordre du panneau', () => {
    expect(DISPOSITIONS.map((item) => item.shortcut)).toEqual([
      '1',
      '2',
      '3',
      '4',
      '5',
      '6',
      '7',
      '8',
    ]);
  });

  it('ne reconnaît aucune valeur hors taxonomie', () => {
    expect(isCallDisposition('pas_decroche')).toBe(true);
    expect(isCallDisposition('decroche')).toBe(false);
    expect(isCallDisposition('')).toBe(false);
    expect(isCallDisposition(null)).toBe(false);
  });
});

describe('règles de suite commerciale', () => {
  it('exige une suite pour interesse, rdv_obtenu et a_rappeler', () => {
    expect(requiresNextStep('interesse')).toBe(true);
    expect(requiresNextStep('rdv_obtenu')).toBe(true);
    expect(requiresNextStep('a_rappeler')).toBe(true);
    expect(requiresNextStep('pas_decroche')).toBe(false);
    expect(requiresNextStep('refus')).toBe(false);
  });

  it('n’exige une date que pour a_rappeler', () => {
    expect(requiresNextStepAt('a_rappeler')).toBe(true);
    expect(requiresNextStepAt('interesse')).toBe(false);
    expect(requiresNextStepAt('rdv_obtenu')).toBe(false);
  });
});

describe('validation du compte rendu', () => {
  it('refuse un compte rendu sans disposition', () => {
    const result = validateDispositionDraft(draft({ notes: 'Rien à signaler' }));
    expect(result.ok).toBe(false);
    expect(result.errors.disposition).toMatch(/disposition/i);
  });

  it('refuse interesse sans prochaine action', () => {
    const result = validateDispositionDraft(draft({ disposition: 'interesse' }));
    expect(result.ok).toBe(false);
    expect(result.errors.nextStep).toBeTruthy();
  });

  it('refuse rdv_obtenu sans prochaine action', () => {
    const result = validateDispositionDraft(draft({ disposition: 'rdv_obtenu' }));
    expect(result.ok).toBe(false);
    expect(result.errors.nextStep).toBeTruthy();
  });

  it('refuse a_rappeler sans date, même avec une action', () => {
    const result = validateDispositionDraft(
      draft({ disposition: 'a_rappeler', nextStep: 'Rappeler le prospect' }),
    );
    expect(result.ok).toBe(false);
    expect(result.errors.nextStepAt).toBeTruthy();
  });

  it('accepte a_rappeler avec action et date', () => {
    const result = validateDispositionDraft(
      draft({ disposition: 'a_rappeler', nextStep: 'Rappeler', nextStepAt: '2026-10-21' }),
    );
    expect(result.ok).toBe(true);
    expect(result.errors).toEqual({});
  });

  it('accepte une issue négative sans suite', () => {
    expect(validateDispositionDraft(draft({ disposition: 'pas_interesse' })).ok).toBe(true);
    expect(validateDispositionDraft(draft({ disposition: 'refus' })).ok).toBe(true);
    expect(validateDispositionDraft(draft({ disposition: 'numero_invalide' })).ok).toBe(true);
  });

  it('rejette une date impossible ou mal formée', () => {
    expect(isValidDateInput('2026-02-31')).toBe(false);
    expect(isValidDateInput('21/10/2026')).toBe(false);
    expect(isValidDateInput('2026-10-21')).toBe(true);
    expect(isValidDateInput('2026-10-21T10:00:00.000Z')).toBe(true);

    const result = validateDispositionDraft(
      draft({ disposition: 'a_rappeler', nextStep: 'Rappeler', nextStepAt: '2026-02-31' }),
    );
    expect(result.ok).toBe(false);
    expect(result.errors.nextStepAt).toMatch(/invalide/i);
  });

  it('ignore une date fournie pour une issue qui n’en a pas besoin', () => {
    const result = validateDispositionDraft(
      draft({ disposition: 'pas_interesse', nextStepAt: '2026-10-21' }),
    );
    expect(result.ok).toBe(true);
  });
});

describe('payload envoyé au serveur', () => {
  it('ne contient JAMAIS de durée', () => {
    const payload = toEndPayload(
      draft({
        disposition: 'rdv_obtenu',
        nextStep: 'Préparer le rendez-vous',
        nextStepAt: '2026-10-22',
        notes: '  Intéressé par une refonte  ',
      }),
    );
    expect(payload).not.toHaveProperty('duration');
    expect(payload).not.toHaveProperty('durationSeconds');
  });

  it('trime les champs et transforme le vide en null', () => {
    const payload = toEndPayload(
      draft({
        disposition: 'interesse',
        nextStep: '  Envoyer une proposition  ',
        nextStepAt: '',
        notes: '   ',
        objection: '',
      }),
    );
    expect(payload).toEqual({
      disposition: 'interesse',
      nextStep: 'Envoyer une proposition',
      nextStepAt: null,
      notes: null,
      objection: null,
    });
  });

  it('refuse de construire un payload sans disposition valide', () => {
    expect(() => toEndPayload(draft())).toThrow(/disposition/i);
  });
});

describe('aides de saisie', () => {
  it('suggère une action cohérente avec l’issue', () => {
    expect(defaultNextStepFor('interesse')).toMatch(/proposition/i);
    expect(defaultNextStepFor('rdv_obtenu')).toMatch(/rendez-vous/i);
    expect(defaultNextStepFor('a_rappeler')).toMatch(/rappeler/i);
    expect(defaultNextStepFor('refus')).toBe('');
  });

  it('calcule une date locale sans dérive UTC', () => {
    const now = new Date(2026, 11, 31, 23, 30);
    expect(localDateInput(0, now)).toBe('2026-12-31');
    expect(localDateInput(1, now)).toBe('2027-01-01');
  });

  it('affiche une date de rappel lisible, ou un tiret', () => {
    expect(formatNextStepDate('2026-10-21')).toMatch(/21\/10\/2026/);
    expect(formatNextStepDate(null)).toBe('—');
  });
});
