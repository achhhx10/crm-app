import { useEffect, useState } from 'react';
import { cn } from '../../lib/utils';

/**
 * Chronomètre d'appel en direct.
 *
 * Il est purement dérivé d'un horodatage SERVEUR (`connectedAt`, sinon
 * `startedAt`) : aucun compteur local n'est incrémenté, donc un onglet gelé,
 * un retour de veille ou un composant remonté retrouve immédiatement la bonne
 * durée. Le tick d'une seconde ne sert qu'à rafraîchir l'affichage.
 */
export function formatElapsed(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const two = (n: number) => String(n).padStart(2, '0');
  return hours > 0 ? `${hours}:${two(minutes)}:${two(seconds)}` : `${two(minutes)}:${two(seconds)}`;
}

export interface LiveTimerProps {
  /** ISO string ou Date ; null/undefined ⇒ 00:00. */
  since: string | Date | null | undefined;
  className?: string;
  label?: string;
}

export function LiveTimer({ since, className, label = 'Durée' }: LiveTimerProps) {
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, []);

  const startedAt = since ? new Date(since).getTime() : NaN;
  const elapsed = Number.isFinite(startedAt) ? now - startedAt : 0;

  return (
    <span
      className={cn('font-mono text-xs tabular-nums', className)}
      aria-label={`${label} écoulée`}
      data-testid="live-timer"
    >
      {formatElapsed(elapsed)}
    </span>
  );
}
