import type { ProspectingSessionRow } from '../../lib/api';
import { toTimestamp } from './timer';

/**
 * Chrono de SESSION — fonctions pures, sans horloge implicite.
 *
 * Le serveur reste la source des durées facturées. Ici on n'affiche que le
 * temps de travail : `started_at` moins les pauses déjà cumulées, moins la
 * pause en cours. Une horloge cliente en retard ne doit jamais produire un
 * compteur négatif.
 */
export function sessionElapsedSeconds(
  session: Pick<
    ProspectingSessionRow,
    'startedAt' | 'pausedAt' | 'pausedSeconds' | 'endedAt' | 'status'
  >,
  nowMs: number,
): number {
  const started = toTimestamp(session.startedAt);
  if (started === null) return 0;

  const ended = session.endedAt ? toTimestamp(session.endedAt) : null;
  const reference = ended ?? nowMs;
  let paused = Math.max(0, session.pausedSeconds ?? 0);

  if (!ended && session.status === 'paused') {
    const pausedAt = toTimestamp(session.pausedAt);
    if (pausedAt !== null) paused += Math.max(0, (nowMs - pausedAt) / 1_000);
  }

  return Math.max(0, Math.floor((reference - started) / 1_000 - paused));
}

/** `mm:ss` sous une heure, `h:mm:ss` au-delà. */
export function formatSessionElapsed(seconds: number | null | undefined): string {
  const total = Number.isFinite(seconds) ? Math.max(0, Math.floor(seconds as number)) : 0;
  const hours = Math.floor(total / 3_600);
  const minutes = Math.floor((total % 3_600) / 60);
  const rest = total % 60;
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, '0')}:${String(rest).padStart(2, '0')}`;
  }
  return `${String(minutes).padStart(2, '0')}:${String(rest).padStart(2, '0')}`;
}

/** Part réalisée d'un objectif, bornée [0, 1]. */
export function sessionRatio(done: number, goal: number): number {
  if (!Number.isFinite(done) || !Number.isFinite(goal) || goal <= 0) return 0;
  return Math.min(1, Math.max(0, done / goal));
}
