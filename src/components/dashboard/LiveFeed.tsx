import React from 'react';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '../ui/card';
import { Radio } from 'lucide-react';
import { useLiveEvents } from '../../hooks/useLiveEvents';
import { Link } from 'react-router-dom';

/**
 * Bandeau « En direct » (P0, §5/§10) : les dernières actions commerciales de
 * l'utilisateur, poussées par SSE sans actualisation. Volontairement discret :
 * repli par défaut quand la liste dépasse 5 lignes, aria-live poli pour ne pas
 * voler le focus au rep en plein appel.
 */
const timeFmt = new Intl.DateTimeFormat('fr-CH', { hour: '2-digit', minute: '2-digit' });

export function LiveFeed({ limit = 6 }: { limit?: number }) {
  const { events, connected, ready } = useLiveEvents(30);
  const [expanded, setExpanded] = React.useState(false);
  const visible = expanded ? events.slice(0, 12) : events.slice(0, limit);

  return (
    <Card>
      <CardHeader>
        <div className="flex items-center justify-between gap-2">
          <CardTitle className="flex items-center gap-2">
            <Radio className="h-4 w-4 text-primary" aria-hidden="true" />
            En direct
            <span
              className={`h-2 w-2 rounded-full ${connected ? 'bg-success' : 'bg-muted-foreground/50'}`}
              aria-label={connected ? 'Flux temps réel connecté' : 'Flux temps réel interrompu, repli en polling'}
              role="img"
            />
          </CardTitle>
          {events.length > limit && (
            <button
              type="button"
              onClick={() => setExpanded((v) => !v)}
              className="rounded-md px-2 py-1 text-xs text-muted-foreground underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {expanded ? 'Réduire' : 'Tout voir'}
            </button>
          )}
        </div>
        <CardDescription>
          Les actions de l'équipe arrivent ici sans actualiser la page.
        </CardDescription>
      </CardHeader>
      <CardContent>
        {!ready ? (
          <p className="text-sm text-muted-foreground">Chargement du fil…</p>
        ) : visible.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            Aucun mouvement pour l'instant. Ils apparaîtront ici dès qu'une action sera enregistrée.
          </p>
        ) : (
          <ul aria-live="polite" className="divide-y" data-testid="live-feed">
            {visible.map((e) => (
              <li key={e.id} className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 py-2 text-sm">
                <time className="w-12 shrink-0 text-xs tabular-nums text-muted-foreground" dateTime={e.createdAt}>
                  {timeFmt.format(new Date(e.createdAt))}
                </time>
                {e.actorName && <span className="font-medium">{e.actorName}</span>}
                <span className="min-w-0 flex-1 text-muted-foreground">
                  {e.contactId ? (
                    <Link to={`/contacts/${e.contactId}`} className="underline-offset-2 hover:underline">
                      {e.summary}
                    </Link>
                  ) : (
                    e.summary
                  )}
                </span>
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}