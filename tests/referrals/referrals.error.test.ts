import { describe, expect, it } from 'vitest';
import {
  referralsLoadErrorMessage,
  referralsUpdatedLabel,
  referralsViewState,
} from '../../src/pages/ReferralsPage';
import { ApiError, ApiTimeoutError } from '../../src/lib/api';

/**
 * V1-F — RECOMMANDATIONS : L'ERREUR N'EST PAS LE VIDE.
 *
 * Avant : un échec de `loadReferrals` était avalé (`console.error`) et le
 * cahier affichait « Aucune recommandation enregistrée ».
 */
describe('recommandations — erreur ≠ vide', () => {
  it('l’erreur prime sur le vide, les lignes déjà chargées restent affichées', () => {
    expect(referralsViewState(true, false, null)).toBe('loading');
    expect(referralsViewState(false, false, 'Service indisponible')).toBe('error');
    expect(referralsViewState(false, false, null)).toBe('empty');
    expect(referralsViewState(false, true, 'Service indisponible')).toBe('table');
  });

  it('traduit les pannes en français', () => {
    expect(referralsLoadErrorMessage(new ApiError(500, 'boom'))).toContain(
      'Le serveur a rencontré une erreur',
    );
    expect(referralsLoadErrorMessage(new TypeError('Failed to fetch'))).toContain(
      'Connexion au serveur impossible',
    );
    expect(referralsLoadErrorMessage(new ApiTimeoutError(15_000))).toContain(
      'n’a pas répondu à temps',
    );
  });

  it('date le bandeau du dernier chargement réussi', () => {
    expect(referralsUpdatedLabel(null)).toBeNull();
    expect(referralsUpdatedLabel(Date.UTC(2026, 9, 24, 12, 30))).toMatch(/^\d{2}:\d{2}$/);
  });
});
