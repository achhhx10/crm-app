import { describe, expect, it } from 'vitest';
import {
  pipelineLoadErrorMessage,
  pipelineMoveErrorMessage,
  pipelineUpdatedLabel,
  pipelineViewState,
} from '../../src/pages/PipelinePage';
import { ApiError, ApiTimeoutError } from '../../src/lib/api';

/**
 * V1-F — PIPELINE : LE `catch` SILENCIEUX DEVENAIT « AUCUN PROSPECT ».
 *
 * Avant : `loadPipeline` faisait `console.error` + toast, l'état restait vide et
 * la page affichait « Aucun prospect à afficher ». Le drop qui échouait, lui,
 * ne produisait AUCUN message : la carte revenait simplement à sa place.
 */
describe('pipeline — erreur ≠ vide', () => {
  it('l’erreur prime sur le vide, les cartes déjà chargées restent affichées', () => {
    expect(pipelineViewState(true, 0, null)).toBe('loading');
    expect(pipelineViewState(false, 0, 'Service indisponible')).toBe('error');
    expect(pipelineViewState(false, 0, null)).toBe('empty');
    expect(pipelineViewState(false, 4, 'Service indisponible')).toBe('board');
  });

  it('traduit un échec de chargement sans parler de portefeuille vide', () => {
    const network = pipelineLoadErrorMessage(new TypeError('Failed to fetch'));
    expect(network).toContain('Connexion au serveur impossible');
    expect(network).not.toContain('Aucun prospect');

    expect(pipelineLoadErrorMessage(new ApiError(500, 'boom'))).toContain(
      'Le serveur a rencontré une erreur',
    );
    expect(pipelineLoadErrorMessage(new ApiTimeoutError(15_000))).toContain(
      'n’a pas répondu à temps',
    );
  });

  it('un déplacement refusé produit un message explicite et nomme le prospect', () => {
    const message = pipelineMoveErrorMessage('Boulangerie Martin', 'interesse', new ApiError(500, 'boom'));
    expect(message).toContain('Boulangerie Martin');
    expect(message).toContain('Intéressé');
    expect(message).toContain('erreur serveur');
    expect(message).toContain('remis à sa place');

    const offline = pipelineMoveErrorMessage('Studio Léman', 'contacte', new TypeError('Failed to fetch'));
    expect(offline).toContain('Studio Léman');
    expect(offline).toContain('connexion au serveur impossible');
  });

  it('date le bandeau du dernier chargement réussi', () => {
    expect(pipelineUpdatedLabel(null)).toBeNull();
    expect(pipelineUpdatedLabel(Date.UTC(2026, 9, 24, 12, 30))).toMatch(/^\d{2}:\d{2}$/);
  });
});
