import { describe, expect, it } from 'vitest';
import {
  affairesLoadErrorMessage,
  affairesUpdatedLabel,
  affairesViewState,
} from '../../src/pages/AffairesPage';
import { ApiError, ApiTimeoutError } from '../../src/lib/api';

/**
 * V1-F — AFFAIRES : L'ERREUR N'EST PAS LE VIDE.
 *
 * Contrats hérités de l'ancien écran `DealsPage` (désormais une redirection).
 * Avant : `loadData` avalait l'échec (`console.error`) et le tableau affichait
 * « Aucun deal trouvé ». Une panne serveur se lisait comme un portefeuille
 * vide. La page unifiée `/affaires` conserve la règle : l'erreur prime.
 */
describe('affaires — erreur ≠ vide', () => {
  it('l’erreur prime sur le vide, les lignes déjà chargées restent affichées', () => {
    expect(affairesViewState(true, false, null)).toBe('loading');
    expect(affairesViewState(false, false, 'Service indisponible')).toBe('error');
    expect(affairesViewState(false, false, null)).toBe('empty');
    // Des lignes déjà affichées restent affichées : le bandeau s'ajoute.
    expect(affairesViewState(false, true, 'Service indisponible')).toBe('content');
  });

  it('traduit les pannes sans divulguer de code brut', () => {
    expect(affairesLoadErrorMessage(new ApiError(429, 'Trop de requêtes'))).toContain(
      'Trop de requêtes',
    );
    expect(affairesLoadErrorMessage(new ApiError(500, 'boom'))).toContain(
      'Le serveur a rencontré une erreur',
    );
    expect(affairesLoadErrorMessage(new TypeError('Failed to fetch'))).toContain(
      'Connexion au serveur impossible',
    );
    expect(affairesLoadErrorMessage(new ApiTimeoutError(15_000))).toContain(
      'n’a pas répondu à temps',
    );
  });

  it('date le bandeau du dernier chargement réussi', () => {
    expect(affairesUpdatedLabel(null)).toBeNull();
    expect(affairesUpdatedLabel(Date.UTC(2026, 9, 24, 12, 30))).toMatch(/^\d{2}:\d{2}$/);
  });
});
