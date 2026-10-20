import { beforeEach, describe, expect, it } from 'vitest';
import {
  decrementSseConnection,
  getSseConnectionCount,
  incrementSseConnection,
  resetSseMetricsForTests,
} from '../../server/utils/sseMetrics.js';

/**
 * Le compteur SSE est la seule mesure « temps réel » du cockpit admin. Ses
 * deux propriétés critiques :
 *   1. une connexion ouverte puis fermée revient à zéro ;
 *   2. un double `close`/`error` ne rend jamais le compteur négatif (sinon le
 *      cockpit afficherait une connexion fantôme ou masquerait une fuite).
 */
describe('compteur de connexions SSE', () => {
  beforeEach(() => {
    resetSseMetricsForTests();
  });

  it('part de zéro et suit les ouvertures', () => {
    expect(getSseConnectionCount()).toBe(0);
    expect(incrementSseConnection()).toBe(1);
    expect(incrementSseConnection()).toBe(2);
    expect(getSseConnectionCount()).toBe(2);
  });

  it('décrémente une fermeture normale', () => {
    incrementSseConnection();
    incrementSseConnection();
    expect(decrementSseConnection()).toBe(1);
    expect(decrementSseConnection()).toBe(0);
  });

  it('ne descend jamais sous zéro sur une fermeture idempotente', () => {
    incrementSseConnection();
    expect(decrementSseConnection()).toBe(0);
    // Deuxième appel (close puis error) : plancher à zéro, pas de -1.
    expect(decrementSseConnection()).toBe(0);
    expect(decrementSseConnection()).toBe(0);
    expect(getSseConnectionCount()).toBe(0);
  });

  it('reste cohérent après plusieurs cycles ouverts/fermés', () => {
    for (let i = 0; i < 25; i += 1) {
      incrementSseConnection();
      decrementSseConnection();
    }
    expect(getSseConnectionCount()).toBe(0);
  });
});
