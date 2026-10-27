import { describe, expect, it } from 'vitest';
import { formatSessionElapsed, sessionElapsedSeconds, sessionRatio } from '../../src/pages/phoning/session';

const base = {
  startedAt: '2026-10-27T08:00:00.000Z',
  endedAt: null,
  pausedAt: null,
  pausedSeconds: 0,
  status: 'active' as const,
};

describe('chrono de session de prospection', () => {
  it('compte le temps actif depuis le démarrage', () => {
    expect(sessionElapsedSeconds(base, Date.parse('2026-10-27T08:01:30.000Z'))).toBe(90);
  });

  it('soustrait les pauses déjà terminées', () => {
    expect(
      sessionElapsedSeconds(
        { ...base, pausedSeconds: 30 },
        Date.parse('2026-10-27T08:02:00.000Z'),
      ),
    ).toBe(90);
  });

  it('fige le chrono pendant une pause en cours', () => {
    const pausedAt = '2026-10-27T08:01:00.000Z';
    const session = { ...base, status: 'paused' as const, pausedAt };
    expect(sessionElapsedSeconds(session, Date.parse('2026-10-27T08:01:30.000Z'))).toBe(60);
    expect(sessionElapsedSeconds(session, Date.parse('2026-10-27T08:05:00.000Z'))).toBe(60);
  });

  it('utilise la durée figée quand la session est terminée', () => {
    const session = {
      ...base,
      status: 'ended' as const,
      endedAt: '2026-10-27T08:10:00.000Z',
      pausedSeconds: 120,
    };
    expect(sessionElapsedSeconds(session, Date.parse('2026-10-27T12:00:00.000Z'))).toBe(480);
  });

  it('ne produit jamais de valeur négative', () => {
    expect(sessionElapsedSeconds(base, Date.parse('2026-10-27T07:00:00.000Z'))).toBe(0);
    expect(sessionElapsedSeconds({ ...base, startedAt: 'invalide' }, 0)).toBe(0);
  });

  it('formate sous une heure et au-delà', () => {
    expect(formatSessionElapsed(90)).toBe('01:30');
    expect(formatSessionElapsed(3_661)).toBe('1:01:01');
    expect(formatSessionElapsed(null)).toBe('00:00');
  });

  it('borne la progression d’objectif', () => {
    expect(sessionRatio(3, 15)).toBeCloseTo(0.2);
    expect(sessionRatio(20, 15)).toBe(1);
    expect(sessionRatio(3, 0)).toBe(0);
  });
});
