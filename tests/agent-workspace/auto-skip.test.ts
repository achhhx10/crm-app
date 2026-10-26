import { describe, expect, it } from 'vitest';
import { autoSkipReason } from '../../src/pages/phoning/autoSkip';

/**
 * L'auto-skip est une décision de distribution : il doit être aussi strict que
 * le bouton « Appeler ». Une fiche écartée sans raison ferait perdre un appel ;
 * une fiche gardée à tort ferait perdre la session.
 */
describe('auto-skip du cockpit', () => {
  it('garde une fiche joignable et non opposée', () => {
    expect(autoSkipReason({ phone: '+41 21 555 44 33', dnc: 0 })).toBeNull();
    expect(autoSkipReason({ phone: '+41215554433', dnc: null })).toBeNull();
    expect(autoSkipReason({ phone: '+41215554433', dnc: false })).toBeNull();
  });

  it('écarte une fiche sans numéro composable', () => {
    expect(autoSkipReason({ phone: null, dnc: 0 })).toBe('missing_phone');
    expect(autoSkipReason({ phone: '', dnc: 0 })).toBe('missing_phone');
    expect(autoSkipReason({ phone: '12', dnc: 0 })).toBe('missing_phone');
    expect(autoSkipReason({ phone: '—', dnc: 0 })).toBe('missing_phone');
  });

  it('écarte une opposition, même avec un numéro valide', () => {
    expect(autoSkipReason({ phone: '+41 21 555 44 33', dnc: 1 })).toBe('dnc');
    expect(autoSkipReason({ phone: '+41 21 555 44 33', dnc: true })).toBe('dnc');
  });
});
