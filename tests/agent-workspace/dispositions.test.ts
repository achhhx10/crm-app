import { describe, expect, it } from 'vitest';
import {
  DISPOSITIONS,
  EMPTY_DRAFT,
  NEXT_STEP_MODES,
  defaultFollowUpFor,
  defaultNextStepFor,
  formatNextStepDate,
  isCallDisposition,
  isNextStepMode,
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

/* ------------------------------------------------------------------ *
 * V2 E2.4 — la décision de prochaine action
 * ------------------------------------------------------------------ */

describe('décision de prochaine action', () => {
  it('propose exactement trois issues, dont l’échappatoire justifiée', () => {
    expect(NEXT_STEP_MODES.map((item) => item.key)).toEqual(['date', 'later', 'none']);
    expect(isNextStepMode('date')).toBe(true);
    expect(isNextStepMode('later')).toBe(true);
    expect(isNextStepMode('none')).toBe(true);
    expect(isNextStepMode('jamais')).toBe(false);
    expect(isNextStepMode('')).toBe(false);
  });

  it('refuse d’enregistrer sans décision : impossible de finir sans suite', () => {
    const result = validateDispositionDraft(draft({ disposition: 'interesse' }));
    expect(result.ok).toBe(false);
    expect(result.errors.nextStepMode).toMatch(/prochaine action/i);
  });

  it('refuse « pas de relance » sans justification : l’échappatoire s’audite', () => {
    const result = validateDispositionDraft(draft({ disposition: 'refus', nextStepMode: 'none' }));
    expect(result.ok).toBe(false);
    expect(result.errors.nextStepReason).toBeTruthy();
  });

  it('accepte « pas de relance » JUSTIFIÉE, sans date ni suite', () => {
    const result = validateDispositionDraft(
      draft({ disposition: 'refus', nextStepMode: 'none', nextStepReason: 'Opposition explicite.' }),
    );
    expect(result.ok).toBe(true);
    expect(result.errors).toEqual({});
  });

  it('exige une date quand l’agent choisit « relancer à une date »', () => {
    const sansDate = validateDispositionDraft(
      draft({ disposition: 'interesse', nextStepMode: 'date', nextStep: 'Envoyer une proposition' }),
    );
    expect(sansDate.ok).toBe(false);
    expect(sansDate.errors.nextStepAt).toBeTruthy();

    const avecDate = validateDispositionDraft(
      draft({
        disposition: 'interesse',
        nextStepMode: 'date',
        nextStep: 'Envoyer une proposition',
        nextStepAt: '2026-10-22',
      }),
    );
    expect(avecDate.ok).toBe(true);
  });

  it('exige une action écrite pour les deux relances', () => {
    const date = validateDispositionDraft(draft({ disposition: 'interesse', nextStepMode: 'date' }));
    expect(date.ok).toBe(false);
    expect(date.errors.nextStep).toBeTruthy();

    const later = validateDispositionDraft(draft({ disposition: 'interesse', nextStepMode: 'later' }));
    expect(later.ok).toBe(false);
    expect(later.errors.nextStep).toBeTruthy();
  });

  it('n’exige pas de date pour « relancer plus tard » : la cadence la programme', () => {
    const result = validateDispositionDraft(
      draft({ disposition: 'a_rappeler', nextStepMode: 'later', nextStep: 'Rappeler le prospect' }),
    );
    expect(result.ok).toBe(true);
    expect(result.errors).toEqual({});
  });

  it('refuse « pas de relance » pour « À rappeler » : la promesse exige une date', () => {
    const result = validateDispositionDraft(
      draft({
        disposition: 'a_rappeler',
        nextStepMode: 'none',
        nextStepReason: 'Finalement pas besoin.',
      }),
    );
    expect(result.ok).toBe(false);
    expect(result.errors.nextStepMode).toMatch(/date/i);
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
      draft({
        disposition: 'a_rappeler',
        nextStepMode: 'date',
        nextStep: 'Rappeler',
        nextStepAt: '2026-10-21',
      }),
    );
    expect(result.ok).toBe(true);
    expect(result.errors).toEqual({});
  });

  it('accepte une issue négative sans suite quand la relance est justifiée', () => {
    expect(
      validateDispositionDraft(
        draft({ disposition: 'pas_interesse', nextStepMode: 'none', nextStepReason: 'Déjà en relation.' }),
      ).ok,
    ).toBe(true);
    expect(
      validateDispositionDraft(
        draft({ disposition: 'refus', nextStepMode: 'none', nextStepReason: 'Opposition.' }),
      ).ok,
    ).toBe(true);
    expect(
      validateDispositionDraft(
        draft({
          disposition: 'numero_invalide',
          nextStepMode: 'later',
          nextStep: 'Corriger le numéro puis rappeler',
        }),
      ).ok,
    ).toBe(true);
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
      draft({
        disposition: 'pas_interesse',
        nextStepMode: 'later',
        nextStep: 'Rappeler plus tard',
        nextStepAt: '2026-10-21',
      }),
    );
    expect(result.ok).toBe(true);
  });
});

describe('payload envoyé au serveur', () => {
  it('ne contient JAMAIS de durée', () => {
    const payload = toEndPayload(
      draft({
        disposition: 'rdv_obtenu',
        nextStepMode: 'date',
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
        nextStepMode: 'date',
        nextStep: '  Envoyer une proposition  ',
        nextStepAt: '',
        notes: '   ',
        objection: '',
      }),
    );
    expect(payload).toEqual({
      disposition: 'interesse',
      nextStepMode: 'date',
      nextStep: 'Envoyer une proposition',
      nextStepAt: null,
      nextStepReason: null,
      notes: null,
      objection: null,
    });
  });

  it('porte la décision et la justification de l’absence de relance', () => {
    const payload = toEndPayload(
      draft({
        disposition: 'refus',
        nextStepMode: 'none',
        nextStep: 'ne doit pas être envoyé',
        nextStepAt: '2026-10-22',
        nextStepReason: '  Opposition explicite.  ',
      }),
    );
    expect(payload.nextStepMode).toBe('none');
    expect(payload.nextStepReason).toBe('Opposition explicite.');
    // Pas de relance : ni suite, ni date — la fiche ne doit pas apparaître
    // dans « À relancer ».
    expect(payload.nextStep).toBeNull();
    expect(payload.nextStepAt).toBeNull();
  });

  it('n’envoie aucune date en mode « relancer plus tard » : la cadence la programme', () => {
    const payload = toEndPayload(
      draft({
        disposition: 'pas_decroche',
        nextStepMode: 'later',
        nextStep: 'Rappeler — non décroché',
        nextStepAt: '2026-10-22',
      }),
    );
    expect(payload.nextStepMode).toBe('later');
    expect(payload.nextStep).toBe('Rappeler — non décroché');
    expect(payload.nextStepAt).toBeNull();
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

  it('propose un rappel par défaut aligné sur le flux « À rappeler »', () => {
    expect(defaultFollowUpFor('a_rappeler')).toMatch(/rappeler/i);
    expect(defaultFollowUpFor('interesse')).toMatch(/proposition/i);
    expect(defaultFollowUpFor('pas_decroche')).toMatch(/non décroché/i);
    expect(defaultFollowUpFor('messagerie')).toMatch(/messagerie/i);
    expect(defaultFollowUpFor('refus')).toMatch(/rappeler/i);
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
