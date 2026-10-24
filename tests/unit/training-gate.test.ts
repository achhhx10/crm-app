import { describe, expect, it } from 'vitest';
import {
  ApiError,
  isTrainingRequiredError,
  trainingRequiredMissing,
} from '../../src/lib/api';

/**
 * GATE DE FORMATION — lecture du refus « formation requise ».
 *
 * Le garde-fou du phoning répond `403` avec un corps métier
 * `{ error: 'training_required', … }`. Ce n'est PAS une panne : l'interface
 * doit distinguer ce refus d'une interdiction de rôle (403 « accès refusé »)
 * et d'une erreur serveur, sinon l'agent voit une page rouge au lieu d'un
 * chemin de formation.
 *
 * Ces helpers sont le contrat partagé entre le poste d'appel et l'académie :
 * ils sont donc testés pour TOUTES les formes possibles du refus.
 */
describe('Gate de formation — lecture du 403 « training_required »', () => {
  it('reconnaît le refus métier du garde-fou', () => {
    expect(
      isTrainingRequiredError(new ApiError(403, 'Formation requise', { error: 'training_required' })),
    ).toBe(true);
    // Le serveur peut nommer la chose par `code` plutôt que par `error`.
    expect(
      isTrainingRequiredError(new ApiError(403, 'Formation requise', { code: 'training_required' })),
    ).toBe(true);
  });

  it('ne confond pas le refus métier avec une autre erreur', () => {
    // Interdiction de rôle : l'admin sur un espace agent.
    expect(isTrainingRequiredError(new ApiError(403, 'Accès refusé', { error: 'forbidden' }))).toBe(
      false,
    );
    // Session expirée.
    expect(isTrainingRequiredError(new ApiError(401, 'Session expirée'))).toBe(false);
    // Panne serveur.
    expect(isTrainingRequiredError(new ApiError(500, 'Erreur serveur'))).toBe(false);
    // Pas une ApiError du tout.
    expect(isTrainingRequiredError(new Error('boom'))).toBe(false);
    expect(isTrainingRequiredError(null)).toBe(false);
  });

  it('lit la liste d’étapes explicite quand le serveur la fournit', () => {
    const error = new ApiError(403, 'Formation requise', {
      error: 'training_required',
      details: [
        { code: 'module_not_completed', label: 'Module « Préparation » non terminé' },
        { code: 'roleplays_missing', label: '3 jeux de rôle à publier' },
      ],
    });
    expect(trainingRequiredMissing(error)).toEqual([
      { code: 'module_not_completed', label: 'Module « Préparation » non terminé' },
      { code: 'roleplays_missing', label: '3 jeux de rôle à publier' },
    ]);
  });

  it('lit la forme groupée quand le serveur ne fournit pas de détails', () => {
    const error = new ApiError(403, 'Formation requise', {
      error: 'training_required',
      missing: {
        modules: ['m1-preparation'],
        quizzes: ['m2-ouverture'],
        roleplays: 2,
      },
    });
    const missing = trainingRequiredMissing(error);
    expect(missing).toEqual([
      { code: 'modules', label: 'm1-preparation' },
      { code: 'quizzes', label: 'm2-ouverture' },
      { code: 'roleplays', label: '2' },
    ]);
  });

  it('reste vide — sans planter — devant un refus inconnu', () => {
    expect(trainingRequiredMissing(new ApiError(403, 'Accès refusé', { error: 'forbidden' }))).toEqual(
      [],
    );
    expect(trainingRequiredMissing(new Error('boom'))).toEqual([]);
  });
});
