import { describe, expect, it } from 'vitest';
import { formatElapsed } from '../../src/components/supervision/LiveTimer';

/**
 * P2 — chronomètre du tableau « Équipe en direct ».
 *
 * Le composant est purement dérivé d'un horodatage serveur ; seule la
 * présentation mm:ss (ou h:mm:ss au-delà d'une heure) est testable sans DOM.
 */
describe('LiveTimer — format mm:ss', () => {
  it('formate les durées courtes en mm:ss', () => {
    expect(formatElapsed(0)).toBe('00:00');
    expect(formatElapsed(9_000)).toBe('00:09');
    expect(formatElapsed(65_000)).toBe('01:05');
    expect(formatElapsed(3_599_000)).toBe('59:59');
  });

  it('ajoute les heures au-delà de 60 minutes', () => {
    expect(formatElapsed(3_600_000)).toBe('1:00:00');
    expect(formatElapsed(3_661_000)).toBe('1:01:01');
    expect(formatElapsed(7_200_000)).toBe('2:00:00');
  });

  it('ne descend jamais sous zéro (horloge client en retard)', () => {
    expect(formatElapsed(-5_000)).toBe('00:00');
  });
});
