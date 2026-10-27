import React, { useEffect, useState } from 'react';
import { History } from 'lucide-react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../../components/ui/card';
import { api, type ProspectingSessionDebrief } from '../../lib/api';
import { formatSessionElapsed } from './session';

function formatDay(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleDateString('fr-CH', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
  });
}

/**
 * HISTORIQUE DES DÉBRIEFS — la mémoire de la prospection.
 *
 * Les sessions terminées sont lues au serveur ; le navigateur ne recalcule
 * aucun compteur. Le panneau reste compact : les cinq dernières sessions.
 */
export function ProspectingHistoryCard() {
  const [sessions, setSessions] = useState<ProspectingSessionDebrief[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    api.prospectingSessions
      .history(5)
      .then((result) => {
        if (!cancelled) setSessions(result.sessions ?? []);
      })
      .catch((err) => {
        if (!cancelled) {
          setSessions([]);
          setError(err instanceof Error ? err.message : 'Historique indisponible.');
        }
      });
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <Card data-testid="prospecting-history">
      <CardHeader className="p-4 pb-2">
        <CardTitle className="flex items-center gap-2 text-sm">
          <History className="h-4 w-4 text-primary" aria-hidden="true" />
          Mes dernières sessions
        </CardTitle>
        <CardDescription>
          Les débriefs sont calculés côté serveur et conservés.
        </CardDescription>
      </CardHeader>
      <CardContent className="p-4 pt-1">
        {sessions === null ? (
          <p className="text-sm text-muted-foreground">Chargement…</p>
        ) : sessions.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            {error ?? 'Aucune session terminée pour le moment.'}
          </p>
        ) : (
          <ul className="divide-y">
            {sessions.map(({ session, stats, coaching }) => (
              <li key={session.id} className="flex flex-wrap items-baseline gap-x-4 gap-y-1 py-2 text-sm">
                <span className="min-w-[7.5rem] font-medium">{formatDay(session.startedAt)}</span>
                <span className="tabular-nums text-muted-foreground">
                  {formatSessionElapsed(stats.durationSeconds)} · {stats.calls} appels · {stats.rdv} RDV
                </span>
                <span className="w-full text-xs text-muted-foreground sm:w-auto sm:flex-1 sm:text-right">
                  {coaching[0] ?? ''}
                </span>
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}
