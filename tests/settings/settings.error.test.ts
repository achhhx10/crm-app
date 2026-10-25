import { describe, expect, it } from 'vitest';
import {
  settingsLoadErrorMessage,
  settingsUpdatedLabel,
  settingsViewState,
} from '../../src/pages/SettingsPage';
import { ApiError } from '../../src/lib/api';

/**
 * V1-F — RÉGLAGES : UNE ERREUR LAISSAIT UN FORMULAIRE VIDE.
 *
 * Avant : le catch ne faisait qu'un toast, `me` restait `null`, et l'écran
 * affichait « Chargement... » indéfiniment. Pire, si l'on forçait le rendu du
 * formulaire, le champ « Nom affiché » était vide et « Enregistrer » aurait
 * écrasé le vrai nom par une chaîne vide.
 */
describe('réglages — pas de formulaire sans valeurs serveur', () => {
  it('sans profil chargé, une erreur affiche l’erreur — jamais le formulaire', () => {
    expect(settingsViewState(true, false, null)).toBe('loading');
    expect(settingsViewState(false, false, 'Service indisponible')).toBe('error');
    // Le contrat clé : une erreur sans profil n'est pas un état « prêt ».
    expect(settingsViewState(false, false, null)).toBe('error');
  });

  it('un profil déjà chargé reste éditable, avec un bandeau daté', () => {
    expect(settingsViewState(false, true, null)).toBe('ready');
    expect(settingsViewState(false, true, 'Service indisponible')).toBe('ready');
  });

  it('traduit les pannes en français', () => {
    expect(settingsLoadErrorMessage(new ApiError(500, 'boom'))).toContain(
      'Le serveur a rencontré une erreur',
    );
    expect(settingsLoadErrorMessage(new TypeError('Failed to fetch'))).toContain(
      'Connexion au serveur impossible',
    );
  });

  it('date le bandeau du dernier chargement réussi', () => {
    expect(settingsUpdatedLabel(null)).toBeNull();
    expect(settingsUpdatedLabel(Date.UTC(2026, 9, 24, 12, 30))).toMatch(/^\d{2}:\d{2}$/);
  });
});
