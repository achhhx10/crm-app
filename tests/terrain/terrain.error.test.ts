import { describe, expect, it } from 'vitest';
import {
  TERRAIN_BLOCK_LABELS,
  terrainErrorsSummary,
  terrainLoadErrorMessage,
  terrainUpdatedLabel,
} from '../../src/pages/TerrainPage';
import { ApiError, ApiTimeoutError } from '../../src/lib/api';

/**
 * V1-F — TERRAIN : `.catch(() => setX([]))` FABRIQUAIT DE FAUX ZÉROS.
 *
 * Un agenda injoignable affichait « 0 rendez-vous sur 7 jours », un échec des
 * devis affichait « Aucun devis partagé », et une erreur d'argumentaires
 * affichait « Aucun argumentaire pour cette langue ». Aucun bandeau, aucune
 * reprise, et les données valides étaient écrasées par un tableau vide.
 */
describe('terrain — erreur ≠ vide, données valides conservées', () => {
  it('nomme uniquement les blocs réellement en échec', () => {
    const summary = terrainErrorsSummary({ meetings: 'boom', quotes: null, scripts: null });
    expect(summary).toContain('l’agenda');
    expect(summary).not.toContain('les devis partagés');
    expect(summary).not.toContain('les argumentaires');

    expect(terrainErrorsSummary({})).toBeNull();
    expect(
      terrainErrorsSummary({
        meetings: 'boom',
        quotes: 'boom',
        scripts: 'boom',
      }),
    ).toBe(
      `Certaines données n’ont pas pu être chargées : ${TERRAIN_BLOCK_LABELS.scripts}, ${TERRAIN_BLOCK_LABELS.meetings}, ${TERRAIN_BLOCK_LABELS.quotes}.`,
    );
  });

  it('traduit les pannes en nommant la ressource', () => {
    expect(terrainLoadErrorMessage(new TypeError('Failed to fetch'), 'l’agenda')).toContain(
      'Connexion au serveur impossible pour l’agenda',
    );
    expect(terrainLoadErrorMessage(new ApiError(500, 'boom'), 'les devis partagés')).toContain(
      'Le serveur a rencontré une erreur sur les devis partagés',
    );
    expect(terrainLoadErrorMessage(new ApiTimeoutError(15_000), 'les argumentaires')).toContain(
      'n’a pas répondu à temps pour les argumentaires',
    );
  });

  it('date le bandeau du dernier chargement réussi', () => {
    expect(terrainUpdatedLabel(null)).toBeNull();
    expect(terrainUpdatedLabel(Date.UTC(2026, 9, 24, 12, 30))).toMatch(/^\d{2}:\d{2}$/);
  });
});
