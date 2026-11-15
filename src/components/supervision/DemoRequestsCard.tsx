import React, { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Loader2, MonitorPlay, RefreshCw } from 'lucide-react';
import {
  api,
  userFacingErrorMessage,
  type DemoRequest,
  type DemoRequestStatus,
  type DemoTransitionEvent,
} from '../../lib/api';
import { demoActionsFor, demoAge, demoStatusLabel } from '../../lib/demos';
import { subscribeLiveStream } from '../../hooks/useLiveEvents';
import { Badge, type BadgeVariant } from '../ui/badge';
import { Button } from '../ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../ui/card';
import { ErrorState } from '../ui/error-state';
import { useToast } from '../ui/toast';

const STATUS_VARIANT: Record<DemoRequestStatus, BadgeVariant> = {
  requested: 'warning',
  preparing: 'info',
  ready: 'success',
  done: 'secondary',
  cancelled: 'outline',
};

export interface DemoRequestsViewProps {
  requests: DemoRequest[];
  loading: boolean;
  error: string | null;
  /** Demande dont une transition est en vol (boutons désactivés). */
  busyId: number | null;
  onTransition: (request: DemoRequest, event: DemoTransitionEvent) => void;
  onRetry: () => void;
}

/**
 * CARTE « Démos à préparer » — rendu PUR.
 *
 * Elle vit AU-DESSUS des demandes des commerciaux : une démo est un engagement
 * client avec une heure, pas une question interne. L'ordre est celui du serveur
 * (plus récente d'abord), donc une demande qui vient d'arriver est visible sans
 * faire défiler.
 */
export function DemoRequestsView({
  requests,
  loading,
  error,
  busyId,
  onTransition,
  onRetry,
}: DemoRequestsViewProps) {
  return (
    <Card data-testid="demo-requests-card">
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <MonitorPlay className="h-4 w-4 text-primary" aria-hidden="true" />
          Démos à préparer
          {requests.length > 0 && <Badge variant="warning">{requests.length}</Badge>}
        </CardTitle>
        <CardDescription>
          L’agent reste au téléphone : préparez la démo, marquez-la prête puis terminée.
        </CardDescription>
      </CardHeader>
      <CardContent>
        {error && requests.length === 0 ? (
          <ErrorState
            variant="inline"
            title="Démos indisponibles"
            description={error}
            onRetry={onRetry}
          />
        ) : loading && requests.length === 0 ? (
          <p className="flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
            Chargement des demandes…
          </p>
        ) : requests.length === 0 ? (
          <p className="text-sm text-muted-foreground">Aucune démo demandée pour le moment.</p>
        ) : (
          <ul className="max-h-[420px] divide-y overflow-y-auto">
            {requests.map((request) => {
              const actions = demoActionsFor(request.status);
              const busy = busyId === request.id;
              return (
                <li key={request.id} className="py-3" data-testid={`demo-request-${request.id}`}>
                  <div className="flex flex-wrap items-start gap-2">
                    <div className="min-w-0 flex-1">
                      <p className="flex flex-wrap items-center gap-2 text-sm">
                        <Link
                          to={`/contacts/${request.contactId}`}
                          className="font-medium underline-offset-2 hover:underline"
                        >
                          {request.contactName || `Prospect #${request.contactId}`}
                        </Link>
                        <Badge variant={STATUS_VARIANT[request.status]}>{demoStatusLabel(request.status)}</Badge>
                      </p>
                      <p className="mt-0.5 text-xs text-muted-foreground">
                        Demandée par {request.requestedByName ?? 'un commercial'} ·{' '}
                        {demoAge(request.createdAt)}
                        {request.handledByName ? ` · prise par ${request.handledByName}` : ''}
                      </p>
                      <p className="mt-1 whitespace-pre-wrap rounded-md bg-muted/50 px-2 py-1.5 text-xs">
                        {request.note}
                      </p>
                    </div>
                  </div>
                  {actions.length > 0 && (
                    <div className="mt-2 flex flex-wrap gap-2">
                      {actions.map((action) => (
                        <Button
                          key={action.event}
                          size="sm"
                          variant={action.variant === 'default' ? 'default' : action.variant}
                          onClick={() => onTransition(request, action.event)}
                          disabled={busy}
                        >
                          {action.label}
                        </Button>
                      ))}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
        {error && requests.length > 0 && (
          <p role="alert" className="mt-2 text-xs text-destructive">
            {error}
          </p>
        )}
      </CardContent>
    </Card>
  );
}

/**
 * CARTE AUTONOME — chargement, SSE et polling 60 s.
 *
 * L'admin n'a rien à actualiser : `demo.requested` arrive dès que l'agent
 * appuie sur le bouton ; `demo.updated` couvre les transitions des autres
 * admins. Le polling reste le filet de sécurité si le flux tombe.
 */
export function DemoRequestsCard() {
  const { toast } = useToast();
  const [requests, setRequests] = useState<DemoRequest[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<number | null>(null);

  const load = useCallback(async () => {
    if (api.isRateLimited()) return;
    try {
      const result = await api.demos.active();
      setRequests(result.requests ?? []);
      setError(null);
    } catch (err) {
      setError(userFacingErrorMessage(err, 'Impossible de charger les demandes de démo.'));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
    // Les serveurs émettent `demo.requested` / `demo.updated` comme des
    // événements d'ACTIVITÉ persistés (SSE `event: activity`). On écoute donc
    // le canal activité en filtrant sur `kind`, et on garde les noms dédiés
    // au cas où ils seraient poussés en éphémère.
    const onActivity = (event: MessageEvent) => {
      try {
        const payload = JSON.parse(event.data) as { kind?: string };
        if (payload.kind === 'demo.requested' || payload.kind === 'demo.updated') void load();
      } catch {
        /* charge utile illisible : le polling 60 s reprend */
      }
    };
    const off = subscribeLiveStream({
      events: {
        activity: onActivity,
        'demo.requested': () => void load(),
        'demo.updated': () => void load(),
      },
    });
    const onVisible = () => {
      if (document.visibilityState === 'visible') void load();
    };
    document.addEventListener('visibilitychange', onVisible);
    const poll = setInterval(() => void load(), 60_000);
    return () => {
      off();
      document.removeEventListener('visibilitychange', onVisible);
      clearInterval(poll);
    };
  }, [load]);

  const transition = useCallback(
    async (request: DemoRequest, event: DemoTransitionEvent) => {
      setBusyId(request.id);
      setError(null);
      try {
        const result = await api.demos.transition(request.id, event, request.status);
        const next = result.request;
        setRequests((prev) => {
          // Une demande terminée/annulée sort de la file active.
          const active = next.status !== 'done' && next.status !== 'cancelled';
          return active
            ? prev.map((row) => (row.id === next.id ? next : row))
            : prev.filter((row) => row.id !== next.id);
        });
        toast(`Démo ${demoStatusLabel(next.status).toLowerCase()} — l’agent est notifié.`, 'success');
      } catch (err) {
        const message = userFacingErrorMessage(err, 'Transition impossible.');
        setError(message);
        toast(`Démo non mise à jour : ${message}`, 'error');
        void load();
      } finally {
        setBusyId(null);
      }
    },
    [toast, load],
  );

  return (
    <DemoRequestsView
      requests={requests}
      loading={loading}
      error={error}
      busyId={busyId}
      onTransition={(request, event) => void transition(request, event)}
      onRetry={() => void load()}
    />
  );
}

/** Re-export pour les écrans qui veulent seulement rafraîchir (tests). */
export const DEMO_REQUESTS_POLL_MS = 60_000;

export function DemoRequestsRefreshButton({ onRefresh }: { onRefresh: () => void }) {
  return (
    <Button size="sm" variant="ghost" onClick={onRefresh}>
      <RefreshCw className="mr-1 h-3.5 w-3.5" aria-hidden="true" /> Actualiser
    </Button>
  );
}
