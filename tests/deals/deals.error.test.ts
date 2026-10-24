import { describe, expect, it } from 'vitest';
import {
  dealsLoadErrorMessage,
  dealsUpdatedLabel,
  dealsViewState,
} from '../../src/pages/DealsPage';
import { ApiError, ApiTimeoutError } from '../../src/lib/api';

/**
 * V1-F — DEALS : L'ERREUR N'EST PAS LE VIDE.
 *
 * Avant : `loadData` avalait l'échec (`console.error`) et le tableau affichait
 * « Aucun deal trouvé ». Une panne serveur se lisait comme un portefeuille vide.
 */
describe('deals — erreur ≠ vide', () => {
  it('l’erreur prime sur le vide, les lignes déjà chargées restent affichées', () => {
    expect(dealsViewState(true, false, null)).toBe('loading');
    expect(dealsViewState(false, false, 'Service indisponible')).toBe('error');
    expect(dealsViewState(false, false, null)).toBe('empty');
    // Des lignes déjà affichées restent affichées : le bandeau s'ajoute.
    expect(dealsViewState(false, true, 'Service indisponible')).toBe('table');
  });

  it('traduit les pannes sans divulguer de code brut', () => {
    expect(dealsLoadErrorMessage(new ApiError(429, 'Trop de requêtes'))).toContain(
      'Trop de requêtes',
    );
    expect(dealsLoadErrorMessage(new ApiError(500, 'boom'))).toContain(
      'Le serveur a rencontré une erreur',
    );
    expect(dealsLoadErrorMessage(new TypeError('Failed to fetch'))).toContain(
      'Connexion au serveur impossible',
    );
    expect(dealsLoadErrorMessage(new ApiTimeoutError(15_000))).toContain(
      'n’a pas répondu à temps',
    );
  });

  it('date le bandeau du dernier chargement réussi', () => {
    expect(dealsUpdatedLabel(null)).toBeNull();
    expect(dealsUpdatedLabel(Date.UTC(2026, 9, 24, 12, 30))).toMatch(/^\d{2}:\d{2}$/);
  });
});
