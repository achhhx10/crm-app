import { describe, expect, it } from 'vitest';
import {
  TIMER_ANOMALY_SECONDS,
  elapsedSeconds,
  formatElapsed,
  isAnomalousDuration,
  timerLabel,
  toTimestamp,
  type TimerSession,
} from '../../src/pages/phoning/timer';

const base = Date.parse('2026-10-20T10:00:00.000Z');

function session(overrides: Partial<TimerSession> = {}): TimerSession {
  return {
    state: 'dialing',
    startedAt: '2026-10-20T10:00:00.000Z',
    connectedAt: null,
    endedAt: null,
    durationSeconds: null,
    ...overrides,
  };
}

describe('chrono du poste d’appel', () => {
  it('formate en mm:ss sans plafonner les minutes', () => {
    expect(formatElapsed(0)).toBe('00:00');
    expect(formatElapsed(9)).toBe('00:09');
    expect(formatElapsed(65)).toBe('01:05');
    expect(formatElapsed(3_599)).toBe('59:59');
    expect(formatElapsed(3_661)).toBe('61:01');
    expect(formatElapsed(7_200)).toBe('120:00');
  });

  it('traite une valeur absente ou invalide comme zéro', () => {
    expect(formatElapsed(null)).toBe('00:00');
    expect(formatElapsed(undefined)).toBe('00:00');
    expect(formatElapsed(Number.NaN)).toBe('00:00');
    expect(formatElapsed(-4)).toBe('00:00');
  });

  it('compte la sonnerie depuis startedAt', () => {
    expect(elapsedSeconds(session(), base + 12_000)).toBe(12);
  });

  it('compte la conversation depuis connectedAt, pas depuis le début de sonnerie', () => {
    const inCall = session({
      state: 'in_call',
      startedAt: '2026-10-20T09:59:00.000Z',
      connectedAt: '2026-10-20T10:00:30.000Z',
    });
    expect(elapsedSeconds(inCall, base + 60_000)).toBe(30);
  });

  it('garde le temps de conversation pendant le compte rendu', () => {
    const wrapUp = session({
      state: 'wrap_up',
      startedAt: '2026-10-20T09:00:00.000Z',
      connectedAt: '2026-10-20T10:00:00.000Z',
    });
    expect(elapsedSeconds(wrapUp, base + 45_000)).toBe(45);
  });

  it('utilise la durée figée par le serveur pour une session terminée', () => {
    const ended = session({
      state: 'ended',
      endedAt: '2026-10-20T10:05:00.000Z',
      durationSeconds: 123,
    });
    expect(elapsedSeconds(ended, base + 999_000)).toBe(123);
  });

  it('retombe sur les horodatages si le serveur n’a pas fourni de durée', () => {
    const ended = session({
      state: 'ended',
      connectedAt: '2026-10-20T10:00:00.000Z',
      endedAt: '2026-10-20T10:02:00.000Z',
      durationSeconds: null,
    });
    expect(elapsedSeconds(ended, base + 999_000)).toBe(120);
  });

  it('ne descend jamais sous zéro quand l’horloge cliente est en retard', () => {
    expect(elapsedSeconds(session(), base - 10_000)).toBe(0);
  });

  it('ne signale une anomalie qu’au-delà de deux heures', () => {
    expect(isAnomalousDuration(TIMER_ANOMALY_SECONDS)).toBe(false);
    expect(isAnomalousDuration(TIMER_ANOMALY_SECONDS + 1)).toBe(true);
    expect(isAnomalousDuration(null)).toBe(false);
  });

  it('lit les dates ISO et rejette le reste', () => {
    expect(toTimestamp('2026-10-20T10:00:00.000Z')).toBe(base);
    expect(toTimestamp('pas une date')).toBeNull();
    expect(toTimestamp(null)).toBeNull();
  });

  it('nomme le chrono selon l’étape', () => {
    expect(timerLabel('dialing')).toBe('Sonnerie');
    expect(timerLabel('in_call')).toBe('Conversation');
    expect(timerLabel('wrap_up')).toBe('Conversation');
    expect(timerLabel('ended')).toBe('Durée');
    expect(timerLabel('idle')).toBe('Prêt');
  });
});
